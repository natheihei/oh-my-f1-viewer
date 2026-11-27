/**
 * Contract between the renderer radio monitor and the Electron main/utilityProcess
 * speech detection & denoising (DPDFNet2 + TEN VAD) service.
 */

/**
 * How many drivers one worker process takes. A worker is one thread, and a driver's denoiser was measured
 * at about a fifth of a core, so one worker keeps up with five drivers at most. Past that it falls behind the
 * picture: with 22 in one worker, messages came too late to play and kept coming after a pause. Three leaves
 * each worker with room.
 */
export const STREAMS_PER_WORKER = 3;

/** How many worker processes a machine with this many cores may run: a core is left for the app. */
export const maxWorkers = (cores: number): number => Math.max(1, Math.min(8, cores - 1));

/** The most drivers ever listened to at once, on any machine: more than that and one channel can't play them in time. */
export const LISTEN_LIMIT_MOST = 6;

/** How many drivers a machine with this many cores can listen to at once: what its workers keep up with, and 6 at most. */
export const listenLimit = (cores: number): number => Math.min(LISTEN_LIMIT_MOST, maxWorkers(cores) * STREAMS_PER_WORKER);

export type RadioEngineState = 'idle' | 'downloading' | 'ready' | 'failed';

export interface RadioModelStatus {
  state: RadioEngineState;
  vadReady: boolean;
  downloadingModel: string | null;
  /** 0..1 when Content-Length is known, null otherwise. */
  progress: number | null;
  detail: string | null;
  error: string | null;
}

/** One team radio message, as the `radio_utterances` table holds it. Its id stays the same however often it's detected again. */
export interface RadioUtterance {
  id: string;
  driver: number;
  /** When it started and ended, in UTC milliseconds on the playhead's clock. */
  startDateMs: number;
  endDateMs: number;
  lap: number | null;
  durationMs: number;
  /** Its start or end was cut off by a seek, so some of it is missing. */
  partial: boolean;
  /** Whether its recording is still in the cache, to play again. */
  hasAudio: boolean;
}

export interface RadioUtteranceAudioArgs {
  sessionKey: number;
  id: string;
  /** The denoised voice, or the raw onboard audio. */
  denoise: boolean;
}

export interface RadioStartStreamArgs {
  key: string;
  driver: number;
}

export interface RadioPushAudioArgs {
  key: string;
  /** 16 kHz mono Float32 PCM (typically 512 or 1024 samples). */
  pcm: Float32Array;
  /** Stereo L/R Pearson correlation (-1..1) computed before mono downmix. */
  stereoCorr: number;
  /** Session video clock in seconds when this chunk was captured. */
  clockSec: number;
  /** Session playhead epoch ms, or null if not yet aligned. */
  playheadMs: number | null;
  /** Current lap number at this playhead, or null if unknown. */
  lap: number | null;
  /** The session database's key for the open session, or null while it isn't known. Messages are only stored with one. */
  sessionKey?: number | null;
}

export type RadioWorkerEvent =
  | { type: 'status'; status: RadioModelStatus }
  | {
      type: 'speechStart';
      key: string;
      driver: number;
      utteranceId: string;
      clockSec: number;
      playheadMs: number | null;
      lap: number | null;
      sessionKey?: number | null;
      /** It began so soon after the stream started or was reset that its opening is probably missing. */
      partial?: boolean;
      /**
       * The message's row id, added by the main process: an existing row's when this is a message heard before,
       * else a new one. Null when it can't be stored, as when the session's clock isn't known yet.
       */
      rowId?: string | null;
    }
  | {
      type: 'speechAudio';
      key: string;
      driver: number;
      utteranceId: string;
      /** DPDFNet2-denoised 16 kHz mono Float32 PCM. */
      pcm: Float32Array;
      /** Original 16 kHz mono Float32 PCM (pre-denoiser). */
      rawPcm: Float32Array;
      isPreRoll?: boolean;
    }
  | {
      type: 'speechEnd';
      key: string;
      driver: number;
      utteranceId: string;
      clockSec: number;
      playheadMs: number | null;
      /** Ended by a reset or a stop, not by silence: its end is missing. */
      cut?: boolean;
    }
  | {
      /** Sent by the main process after `speechEnd`, once the message is matched and stored. `row` is null when it wasn't stored. */
      type: 'utterance';
      key: string;
      driver: number;
      utteranceId: string;
      row: RadioUtterance | null;
    }
  | {
      type: 'level';
      key: string;
      driver: number;
      speechProb: number;
      voiceRms: number;
      speaking: boolean;
    }
  | {
      type: 'error';
      key: string;
      driver: number;
      message: string;
    };

export interface RadioApi {
  status(): Promise<RadioModelStatus>;
  ensureModels(): Promise<RadioModelStatus>;
  startStream(args: RadioStartStreamArgs): Promise<void>;
  stopStream(key: string): Promise<void>;
  resetStream(key: string): Promise<void>;
  pushAudio(args: RadioPushAudioArgs): void;
  /** A stored message's recording as 16 kHz mono, or null when it's no longer kept. */
  utteranceAudio(args: RadioUtteranceAudioArgs): Promise<Float32Array | null>;
  onEvent(cb: (event: RadioWorkerEvent) => void): () => void;
}

export const INITIAL_RADIO_MODEL_STATUS: RadioModelStatus = {
  state: 'idle',
  vadReady: false,
  downloadingModel: null,
  progress: null,
  detail: null,
  error: null,
};
