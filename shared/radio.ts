/**
 * Contract between the renderer radio monitor and the Electron main/utilityProcess
 * speech detection & denoising (DPDFNet2 + TEN VAD) service.
 */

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
