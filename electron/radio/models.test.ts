import fs, { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RadioModelStatus } from '../../shared/radio';
import { RadioModelManager, type RadioModelSpec } from './models';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const TEST_SPECS: Record<RadioModelSpec['id'], RadioModelSpec> = {
  denoiser: { id: 'denoiser', label: 'Denoiser', filename: 'denoiser.onnx', url: 'https://example.test/denoiser.onnx', minBytes: 16, expectedMb: 1 },
  vad: { id: 'vad', label: 'VAD', filename: 'vad.onnx', url: 'https://example.test/vad.onnx', minBytes: 8, expectedMb: 1 },
};

function fakeFetch(payloads: Record<string, Buffer>, failUrls = new Set<string>()): { fn: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fn = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (failUrls.has(url)) {
      return new Response('boom', { status: 503 });
    }
    const data = payloads[url];
    if (!data) return new Response('not found', { status: 404 });
    const stream = new ReadableStream({
      start(controller) {
        const half = Math.max(1, Math.floor(data.length / 2));
        controller.enqueue(data.subarray(0, half));
        controller.enqueue(data.subarray(half));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-length': String(data.length) },
    });
  }) as typeof fetch;
  return { fn, calls };
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('RadioModelManager', () => {
  it('downloads VAD + denoiser bundle on demand, reports progress, and populates shared cache', async () => {
    const modelsDir = await makeTempDir('omfv-models-');
    const cacheDir = await makeTempDir('omfv-cache-');
    const statuses: RadioModelStatus[] = [];
    const { fn, calls } = fakeFetch({
      'https://example.test/denoiser.onnx': Buffer.alloc(64, 1),
      'https://example.test/vad.onnx': Buffer.alloc(32, 2),
    });

    const mgr = new RadioModelManager({ modelsDir, cacheDir, fetchFn: fn, specs: TEST_SPECS, onStatus: (s) => statuses.push(s) });
    expect(mgr.status()).toMatchObject({ state: 'idle', vadReady: false });

    const st = await mgr.ensureModels();
    expect(st).toMatchObject({ state: 'ready', vadReady: true, error: null });
    expect(calls).toEqual(['https://example.test/denoiser.onnx', 'https://example.test/vad.onnx']);
    expect(statuses.some((s) => s.state === 'downloading' && s.downloadingModel === 'denoiser.onnx')).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, 'denoiser.onnx'))).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, 'vad.onnx'))).toBe(true);

    // Second profile uses shared cache without any network calls!
    const modelsDir2 = await makeTempDir('omfv-models2-');
    const calls2: string[] = [];
    const mgr2 = new RadioModelManager({
      modelsDir: modelsDir2,
      cacheDir,
      fetchFn: (async (url: RequestInfo | URL) => {
        calls2.push(String(url));
        return new Response('should not fetch', { status: 500 });
      }) as typeof fetch,
      specs: TEST_SPECS,
    });
    const st2 = await mgr2.ensureModels();
    expect(st2).toMatchObject({ state: 'ready', vadReady: true });
    expect(calls2).toEqual([]);
    expect(fs.existsSync(path.join(modelsDir2, 'denoiser.onnx'))).toBe(true);
  });

  it('deduplicates concurrent ensureModels calls', async () => {
    const modelsDir = await makeTempDir('omfv-models-');
    const { fn, calls } = fakeFetch({
      'https://example.test/denoiser.onnx': Buffer.alloc(64, 1),
      'https://example.test/vad.onnx': Buffer.alloc(32, 2),
    });

    const mgr = new RadioModelManager({ modelsDir, cacheDir: null, fetchFn: fn, specs: TEST_SPECS });
    const [a, b] = await Promise.all([mgr.ensureModels(), mgr.ensureModels()]);
    expect(a).toMatchObject({ state: 'ready', vadReady: true });
    expect(b).toMatchObject({ state: 'ready', vadReady: true });
    expect(calls).toHaveLength(2);
  });

  it('cleans up partial files and reports failed status on HTTP error or truncated download', async () => {
    const modelsDir = await makeTempDir('omfv-models-');
    const { fn } = fakeFetch(
      {
        'https://example.test/denoiser.onnx': Buffer.alloc(4, 1), // too small (< minBytes 16)
      },
      new Set(['https://example.test/vad.onnx']),
    );
    const mgr = new RadioModelManager({ modelsDir, cacheDir: null, fetchFn: fn, specs: TEST_SPECS });
    await expect(mgr.ensureModels()).rejects.toThrow(/too small/i);
    expect(mgr.status().state).toBe('failed');
    expect(mgr.status().error).toMatch(/too small/i);
    const files = await fsp.readdir(modelsDir);
    expect(files).toEqual([]);
  });
});
