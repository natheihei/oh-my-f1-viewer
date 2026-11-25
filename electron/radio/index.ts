/**
 * Main-process supervisor for the Driver Team Radio speech detection & denoising service.
 *
 * Owns on-demand model downloads (`RadioModelManager`), lazily spawns the
 * Electron `utilityProcess` (`worker.js`), forwards stream/audio commands, and
 * broadcasts `RadioWorkerEvent`s back to the renderer.
 */
import { utilityProcess, type UtilityProcess } from 'electron';
import path from 'node:path';
import type {
  RadioModelStatus,
  RadioPushAudioArgs,
  RadioStartStreamArgs,
  RadioWorkerEvent,
} from '../../shared/radio';
import { defaultModelsDir, RadioModelManager } from './models';
import type { WorkerCommand } from './worker';

export interface RadioServiceOptions {
  userDataDir: string;
  sendEvent: (event: RadioWorkerEvent) => void;
  workerPath?: string;
}

export class RadioService {
  private readonly models: RadioModelManager;
  private readonly sendEvent: (event: RadioWorkerEvent) => void;
  private readonly workerPath: string;
  private worker: UtilityProcess | null = null;
  private activeStreams = new Map<string, RadioStartStreamArgs>();
  private shuttingDown = false;

  constructor(opts: RadioServiceOptions) {
    this.sendEvent = opts.sendEvent;
    this.workerPath = opts.workerPath ?? path.join(__dirname, 'worker.js');
    this.models = new RadioModelManager({
      modelsDir: defaultModelsDir(opts.userDataDir),
      onStatus: (status) => this.sendEvent({ type: 'status', status }),
    });
  }

  status(): RadioModelStatus {
    return this.models.status();
  }

  async ensureModels(): Promise<RadioModelStatus> {
    const status = await this.models.ensureModels();
    if (this.worker) {
      this.post({ type: 'initModels', paths: this.models.paths() });
    }
    return status;
  }

  async startStream(args: RadioStartStreamArgs): Promise<void> {
    this.activeStreams.set(args.key, args);
    try {
      await this.models.ensureModels();
    } catch (e) {
      this.activeStreams.delete(args.key);
      throw e;
    }
    const latest = this.activeStreams.get(args.key);
    if (!latest || this.shuttingDown) return;
    this.ensureWorker();
    this.post({ type: 'initModels', paths: this.models.paths() });
    this.post({ type: 'startStream', args: latest });
  }

  async stopStream(key: string): Promise<void> {
    this.activeStreams.delete(key);
    if (this.worker) {
      this.post({ type: 'stopStream', key });
    }
  }

  async resetStream(key: string): Promise<void> {
    if (this.worker) {
      this.post({ type: 'resetStream', key });
    }
  }

  pushAudio(args: RadioPushAudioArgs): void {
    if (!this.worker || !this.activeStreams.has(args.key)) return;
    this.post({ type: 'pushAudio', args });
  }

  shutdown(): void {
    this.shuttingDown = true;
    this.activeStreams.clear();
    const w = this.worker;
    this.worker = null;
    if (!w) return;
    try {
      w.postMessage({ type: 'shutdown' } satisfies WorkerCommand);
    } catch {
      // Ignore if already exiting
    }
    setTimeout(() => {
      try {
        w.kill();
      } catch {
        // Already dead
      }
    }, 500).unref?.();
  }

  private ensureWorker(): void {
    if (this.worker || this.shuttingDown) return;
    const child = utilityProcess.fork(this.workerPath, [], {
      serviceName: 'omfv-radio-ml',
      stdio: 'pipe',
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      const line = chunk.toString().trim();
      if (line) console.log(`[radio-worker] ${line}`);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const line = chunk.toString().trim();
      if (line) console.warn(`[radio-worker] ${line}`);
    });
    child.on('message', (msg: unknown) => {
      if (msg && typeof msg === 'object' && 'type' in msg) {
        this.sendEvent(msg as RadioWorkerEvent);
      }
    });
    child.on('exit', (code) => {
      if (this.worker === child) {
        this.worker = null;
      }
      if (!this.shuttingDown && code !== 0) {
        console.warn(`[radio] worker exited unexpectedly (code ${code})`);
        const lost = [...this.activeStreams.values()];
        this.activeStreams.clear();
        for (const stream of lost) {
          this.sendEvent({
            type: 'error',
            key: stream.key,
            driver: stream.driver,
            message: `Radio speech worker exited (code ${code})`,
          });
        }
      }
    });
    this.worker = child;
    this.post({ type: 'initModels', paths: this.models.paths() });
  }

  private post(cmd: WorkerCommand): void {
    try {
      this.worker?.postMessage(cmd);
    } catch (e) {
      console.warn('[radio] failed to post to worker:', e);
    }
  }
}
