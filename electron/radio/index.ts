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
import type { RadioUtteranceAudioArgs } from '../../shared/radio';
import { defaultModelsDir, RadioModelManager } from './models';
import { UtteranceRecorder, type UtteranceIndex } from './utterances';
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
  private readonly cacheDir: string;
  /** Stores what's detected. Null until the session database is attached, and then nothing is kept. */
  private recorder: UtteranceRecorder | null = null;

  constructor(opts: RadioServiceOptions) {
    this.sendEvent = opts.sendEvent;
    this.workerPath = opts.workerPath ?? path.join(__dirname, 'worker.js');
    this.cacheDir = path.join(opts.userDataDir, 'radio-cache');
    this.models = new RadioModelManager({
      modelsDir: defaultModelsDir(opts.userDataDir),
      onStatus: (status) => this.sendEvent({ type: 'status', status }),
    });
  }

  /** Gives the service somewhere to keep messages: the session database's `radio_utterances` table. */
  attachIndex(index: UtteranceIndex): void {
    this.recorder = new UtteranceRecorder({ dir: this.cacheDir, index });
  }

  utteranceAudio(args: RadioUtteranceAudioArgs): Promise<Float32Array | null> {
    return this.recorder?.audioOf(args.sessionKey, args.id, args.denoise) ?? Promise.resolve(null);
  }

  /** Passes a worker's event on to the renderer, recording messages on the way. */
  private onWorkerEvent(event: RadioWorkerEvent): void {
    const recorder = this.recorder;
    switch (event.type) {
      case 'speechStart':
        this.sendEvent({ ...event, rowId: recorder?.start(event) ?? null });
        return;
      case 'speechAudio':
        recorder?.audio(event);
        this.sendEvent(event);
        return;
      case 'speechEnd': {
        this.sendEvent(event);
        const { key, driver, utteranceId } = event;
        void (recorder?.end(event) ?? Promise.resolve(null)).then((row) => this.sendEvent({ type: 'utterance', key, driver, utteranceId, row }));
        return;
      }
      default:
        this.sendEvent(event);
    }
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
    if (args.sessionKey != null) void this.recorder?.prepare(args.sessionKey);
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
        this.onWorkerEvent(msg as RadioWorkerEvent);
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
