/**
 * On-demand downloader & read-through cache for the local team radio speech detection models:
 *   - dpdfnet2.onnx (~9.8 MB): streaming neural speech denoiser
 *   - ten-vad.onnx (~325 KB): neural voice activity detector
 *
 * Models are stored under `process.env.OMFV_MODELS_DIR || path.join(userData, 'models', 'radio')`,
 * with a shared read-through cache at `~/.cache/omfv-models/radio` so isolated profiles and tests
 * never re-download ~10 MB over the network unnecessarily.
 */
import fs, { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { INITIAL_RADIO_MODEL_STATUS, type RadioModelStatus } from '../../shared/radio';

export interface RadioModelSpec {
  id: 'denoiser' | 'vad';
  label: string;
  filename: string;
  url: string;
  minBytes: number;
  expectedMb: number;
}

export const RADIO_MODELS: Record<RadioModelSpec['id'], RadioModelSpec> = {
  denoiser: {
    id: 'denoiser',
    label: 'DPDFNet2 speech denoiser',
    filename: 'dpdfnet2.onnx',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speech-enhancement-models/dpdfnet2.onnx',
    minBytes: 9_000_000,
    expectedMb: 9.8,
  },
  vad: {
    id: 'vad',
    label: 'TEN VAD voice detector',
    filename: 'ten-vad.onnx',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/ten-vad.onnx',
    minBytes: 250_000,
    expectedMb: 0.3,
  },
};

export interface RadioModelPaths {
  denoiser: string;
  vad: string;
}

export interface RadioModelManagerOptions {
  modelsDir: string;
  cacheDir?: string | null;
  fetchFn?: typeof fetch;
  onStatus?: (status: RadioModelStatus) => void;
  specs?: Record<RadioModelSpec['id'], RadioModelSpec>;
}

export function defaultModelsDir(userDataDir: string): string {
  return process.env.OMFV_MODELS_DIR?.trim() || path.join(userDataDir, 'models', 'radio');
}

export function defaultSharedCacheDir(): string {
  return process.env.OMFV_MODELS_CACHE_DIR?.trim() || path.join(os.homedir(), '.cache', 'omfv-models', 'radio');
}

function isValidFile(filePath: string, minBytes: number): boolean {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size >= minBytes;
  } catch {
    return false;
  }
}

async function copyAtomic(src: string, dest: string): Promise<void> {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fsp.copyFile(src, tmp);
    await fsp.rename(tmp, dest);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

export class RadioModelManager {
  readonly modelsDir: string;
  readonly cacheDir: string | null;
  private readonly fetchFn: typeof fetch;
  private readonly onStatus?: (status: RadioModelStatus) => void;
  private readonly specs: Record<RadioModelSpec['id'], RadioModelSpec>;
  private readonly inFlight = new Map<RadioModelSpec['id'], Promise<string>>();
  private current: RadioModelStatus;

  constructor(opts: RadioModelManagerOptions) {
    this.modelsDir = opts.modelsDir;
    this.cacheDir = opts.cacheDir === undefined ? defaultSharedCacheDir() : opts.cacheDir;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.onStatus = opts.onStatus;
    this.specs = opts.specs ?? RADIO_MODELS;
    this.current = this.computeIdleStatus();
  }

  paths(): RadioModelPaths {
    return {
      denoiser: path.join(this.modelsDir, this.specs.denoiser.filename),
      vad: path.join(this.modelsDir, this.specs.vad.filename),
    };
  }

  private hasModel(id: RadioModelSpec['id']): boolean {
    const spec = this.specs[id];
    const target = path.join(this.modelsDir, spec.filename);
    if (isValidFile(target, spec.minBytes)) return true;
    if (this.cacheDir && path.resolve(this.cacheDir) !== path.resolve(this.modelsDir)) {
      if (isValidFile(path.join(this.cacheDir, spec.filename), spec.minBytes)) return true;
    }
    return false;
  }

  private computeIdleStatus(error: string | null = null): RadioModelStatus {
    const vadReady = this.hasModel('denoiser') && this.hasModel('vad');
    const state = error ? 'failed' : vadReady ? 'ready' : 'idle';
    return {
      ...INITIAL_RADIO_MODEL_STATUS,
      state,
      vadReady,
      error,
    };
  }

  status(): RadioModelStatus {
    if (this.current.state === 'downloading') return { ...this.current };
    this.current = this.computeIdleStatus(this.current.state === 'failed' ? this.current.error : null);
    return { ...this.current };
  }

  private emit(next: RadioModelStatus): void {
    this.current = next;
    this.onStatus?.({ ...next });
  }

  async ensureModels(): Promise<RadioModelStatus> {
    const needed: RadioModelSpec['id'][] = ['denoiser', 'vad'];
    try {
      for (const id of needed) {
        await this.ensureOne(id);
      }
      const next = this.computeIdleStatus(null);
      this.emit(next);
      return { ...next };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const next = this.computeIdleStatus(msg);
      this.emit(next);
      throw e;
    }
  }

  private async ensureOne(id: RadioModelSpec['id']): Promise<string> {
    const existing = this.inFlight.get(id);
    if (existing) return existing;

    const promise = this.downloadOrCopy(id).finally(() => {
      this.inFlight.delete(id);
    });
    this.inFlight.set(id, promise);
    return promise;
  }

  private async downloadOrCopy(id: RadioModelSpec['id']): Promise<string> {
    const spec = this.specs[id];
    const target = path.join(this.modelsDir, spec.filename);
    if (isValidFile(target, spec.minBytes)) return target;

    if (this.cacheDir && path.resolve(this.cacheDir) !== path.resolve(this.modelsDir)) {
      const candidate = path.join(this.cacheDir, spec.filename);
      if (isValidFile(candidate, spec.minBytes)) {
        await copyAtomic(candidate, target);
        return target;
      }
    }

    await fsp.mkdir(this.modelsDir, { recursive: true });
    const tmp = `${target}.part.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;

    const report = (progress: number | null, detail: string) => {
      this.emit({
        state: 'downloading',
        vadReady:
          isValidFile(path.join(this.modelsDir, this.specs.denoiser.filename), this.specs.denoiser.minBytes) &&
          isValidFile(path.join(this.modelsDir, this.specs.vad.filename), this.specs.vad.minBytes),
        downloadingModel: spec.filename,
        progress,
        detail,
        error: null,
      });
    };

    report(0, `Downloading ${spec.label}...`);

    try {
      const res = await this.fetchFn(spec.url, {
        headers: { 'User-Agent': 'oh-my-f1-viewer' },
        redirect: 'follow',
      });
      if (!res.ok) {
        throw new Error(`Failed to download ${spec.filename}: HTTP ${res.status}`);
      }
      const totalHeader = res.headers.get('content-length');
      const totalBytes = totalHeader ? Number(totalHeader) : 0;
      const body = res.body;
      if (!body) {
        throw new Error(`Failed to download ${spec.filename}: empty response body`);
      }

      const out = fs.createWriteStream(tmp);
      let received = 0;
      let lastReportAt = 0;
      let lastPct = -1;

      const nodeStream = Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]);
      await new Promise<void>((resolve, reject) => {
        nodeStream.on('data', (chunk: Buffer) => {
          received += chunk.length;
          const now = Date.now();
          const progress = totalBytes > 0 ? Math.min(1, received / totalBytes) : null;
          const pct = progress != null ? Math.floor(progress * 100) : -1;
          if (now - lastReportAt >= 200 || (pct >= 0 && pct !== lastPct && pct % 5 === 0)) {
            lastReportAt = now;
            lastPct = pct;
            const mb = (received / (1024 * 1024)).toFixed(1);
            const totalMb = totalBytes > 0 ? (totalBytes / (1024 * 1024)).toFixed(1) : String(spec.expectedMb);
            report(progress, `Downloading ${spec.label} (${mb}/${totalMb} MB)...`);
          }
        });
        nodeStream.on('error', reject);
        out.on('error', reject);
        out.on('finish', resolve);
        nodeStream.pipe(out);
      });

      const stat = await fsp.stat(tmp);
      if (stat.size < spec.minBytes) {
        throw new Error(
          `Downloaded ${spec.filename} is too small (${stat.size} bytes, expected >= ${spec.minBytes})`,
        );
      }
      await fsp.rename(tmp, target);

      if (this.cacheDir && path.resolve(this.cacheDir) !== path.resolve(this.modelsDir)) {
        const cached = path.join(this.cacheDir, spec.filename);
        if (!isValidFile(cached, spec.minBytes)) {
          await copyAtomic(target, cached).catch(() => {});
        }
      }

      return target;
    } catch (e) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  }
}
