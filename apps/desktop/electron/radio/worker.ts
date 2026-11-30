/**
 * Electron `utilityProcess` entry point for Driver Team Radio speech detection & denoising.
 *
 * Runs DPDFNet2 + TEN VAD completely off the main and renderer threads so audio
 * inference never janks UI, playback sync, or window responsiveness.
 */
import type {
  RadioPushAudioArgs,
  RadioStartStreamArgs,
  RadioWorkerEvent,
} from '../../shared/radio';
import type { RadioModelPaths } from './models';
import { createSherpaFactories, RadioPipeline } from './pipeline';

export type WorkerCommand =
  | { type: 'initModels'; paths: RadioModelPaths }
  | { type: 'startStream'; args: RadioStartStreamArgs }
  | { type: 'stopStream'; key: string }
  | { type: 'resetStream'; key: string }
  | { type: 'pushAudio'; args: RadioPushAudioArgs }
  | { type: 'shutdown' };

interface ParentPortLike {
  on(event: 'message', listener: (ev: { data: WorkerCommand }) => void): void;
  postMessage(message: RadioWorkerEvent): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;

let modelPaths: RadioModelPaths | null = null;
let pipeline: RadioPipeline | null = null;

function emit(event: RadioWorkerEvent): void {
  parentPort?.postMessage(event);
}

function ensurePipeline(): RadioPipeline {
  if (pipeline) return pipeline;
  if (!modelPaths) {
    throw new Error('Radio worker received stream command before initModels');
  }
  const sherpaFactories = createSherpaFactories({
    denoiser: modelPaths.denoiser,
    vad: modelPaths.vad,
  });
  pipeline = new RadioPipeline(sherpaFactories, emit);
  return pipeline;
}

async function handleCommand(cmd: WorkerCommand): Promise<void> {
  switch (cmd.type) {
    case 'initModels': {
      modelPaths = cmd.paths;
      break;
    }
    case 'startStream': {
      const p = ensurePipeline();
      p.startStream(cmd.args);
      break;
    }
    case 'stopStream': {
      pipeline?.stopStream(cmd.key);
      break;
    }
    case 'resetStream': {
      pipeline?.resetStream(cmd.key);
      break;
    }
    case 'pushAudio': {
      pipeline?.pushAudio(cmd.args);
      break;
    }
    case 'shutdown': {
      pipeline?.dispose();
      pipeline = null;
      process.exit(0);
    }
  }
}

if (parentPort) {
  parentPort.on('message', (ev) => {
    void handleCommand(ev.data).catch((e) => {
      console.error('[radio-worker] command error:', e);
    });
  });
}

process.on('uncaughtException', (e) => {
  console.error('[radio-worker] uncaught exception:', e?.stack ?? e);
});
process.on('unhandledRejection', (e) => {
  console.error('[radio-worker] unhandled rejection:', e);
});
