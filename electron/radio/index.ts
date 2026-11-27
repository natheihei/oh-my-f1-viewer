/**
 * Main-process supervisor for the Driver Team Radio speech detection & denoising service.
 *
 * Owns on-demand model downloads (`RadioModelManager`), lazily spawns the
 * Electron `utilityProcess` (`worker.js`), forwards stream/audio commands, and
 * broadcasts `RadioWorkerEvent`s back to the renderer.
 */
import { utilityProcess, type UtilityProcess } from 'electron';
import os from 'node:os';
import path from 'node:path';
import { maxWorkers, STREAMS_PER_WORKER } from '../../shared/radio';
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

/**
 * Which worker a new driver goes to: the least busy one with room, else a new one (`null`) while
 * more may be made, else the least busy one.
 */
export function pickWorker(loads: readonly number[], perWorker: number, most: number): number | null {
  let best = -1;
  for (let i = 0; i < loads.length; i++) if (best < 0 || loads[i] < loads[best]) best = i;
  if (best >= 0 && loads[best] < perWorker) return best;
  if (loads.length < most) return null;
  return best;
}

interface WorkerSlot {
  child: UtilityProcess;
  keys: Set<string>;
}

export interface RadioServiceOptions {
  userDataDir: string;
  sendEvent: (event: RadioWorkerEvent) => void;
  workerPath?: string;
}

export class RadioService {
  private readonly models: RadioModelManager;
  private readonly sendEvent: (event: RadioWorkerEvent) => void;
  private readonly workerPath: string;
  /** The worker processes, each with the drivers it was given. */
  private workers: WorkerSlot[] = [];
  private readonly workerOf = new Map<string, WorkerSlot>();
  private readonly mostWorkers = maxWorkers(os.availableParallelism?.() ?? os.cpus().length);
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
    for (const slot of this.workers) this.post(slot, { type: 'initModels', paths: this.models.paths() });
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
    const slot = this.workerOf.get(args.key) ?? this.assign(args.key);
    if (!slot) return;
    this.post(slot, { type: 'initModels', paths: this.models.paths() });
    this.post(slot, { type: 'startStream', args: latest });
  }

  async stopStream(key: string): Promise<void> {
    this.activeStreams.delete(key);
    const slot = this.workerOf.get(key);
    if (!slot) return;
    this.workerOf.delete(key);
    slot.keys.delete(key);
    this.post(slot, { type: 'stopStream', key });
  }

  async resetStream(key: string): Promise<void> {
    const slot = this.workerOf.get(key);
    if (slot) this.post(slot, { type: 'resetStream', key });
  }

  pushAudio(args: RadioPushAudioArgs): void {
    const slot = this.workerOf.get(args.key);
    if (!slot || !this.activeStreams.has(args.key)) return;
    if (args.sessionKey != null) void this.recorder?.prepare(args.sessionKey);
    this.post(slot, { type: 'pushAudio', args });
  }

  shutdown(): void {
    this.shuttingDown = true;
    this.activeStreams.clear();
    const all = this.workers;
    this.workers = [];
    this.workerOf.clear();
    for (const { child } of all) {
      try {
        child.postMessage({ type: 'shutdown' } satisfies WorkerCommand);
      } catch {
        // Ignore if already exiting
      }
      setTimeout(() => {
        try {
          child.kill();
        } catch {
          // Already dead
        }
      }, 500).unref?.();
    }
  }

  /** Gives a driver its worker, making one when the others are full. */
  private assign(key: string): WorkerSlot | null {
    if (this.shuttingDown) return null;
    const at = pickWorker(this.workers.map((w) => w.keys.size), STREAMS_PER_WORKER, this.mostWorkers);
    const slot = at == null ? this.spawnWorker() : this.workers[at];
    slot.keys.add(key);
    this.workerOf.set(key, slot);
    return slot;
  }

  private spawnWorker(): WorkerSlot {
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
      this.workers = this.workers.filter((w) => w !== slot);
      const lost: RadioStartStreamArgs[] = [];
      for (const key of slot.keys) {
        if (this.workerOf.get(key) === slot) this.workerOf.delete(key);
        const stream = this.activeStreams.get(key);
        if (stream) lost.push(stream);
        this.activeStreams.delete(key);
      }
      slot.keys.clear();
      if (!this.shuttingDown && code !== 0) {
        console.warn(`[radio] worker exited unexpectedly (code ${code})`);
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
    const slot: WorkerSlot = { child, keys: new Set() };
    this.workers.push(slot);
    this.post(slot, { type: 'initModels', paths: this.models.paths() });
    return slot;
  }

  private post(slot: WorkerSlot, cmd: WorkerCommand): void {
    try {
      slot.child.postMessage(cmd);
    } catch (e) {
      console.warn('[radio] failed to post to worker:', e);
    }
  }
}
