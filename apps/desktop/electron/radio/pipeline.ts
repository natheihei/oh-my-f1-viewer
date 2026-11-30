/**
 * Core per-driver team radio speech detection & denoising pipeline.
 *
 * Pure and dependency-injected so both unit tests (with fake denoiser/VAD)
 * and real-audio integration tests (with sherpa-onnx-node DPDFNet2 + TEN VAD)
 * exercise the exact same alignment FIFO, pre-roll ring buffer, and hysteresis FSM.
 */
import type {
  RadioPushAudioArgs,
  RadioStartStreamArgs,
  RadioWorkerEvent,
} from '../../shared/radio';

export const SAMPLE_RATE = 16_000;
export const FRAME_SAMPLES = 512; // 32 ms @ 16 kHz
export const PRE_ROLL_MS = 350;
export const PRE_ROLL_SAMPLES = Math.round((PRE_ROLL_MS / 1000) * SAMPLE_RATE); // 5600 samples
/** A message that begins within this long of the pre-roll filling, after a start or a reset, is marked partial: the detector was cold and its opening is likely missing. */
export const COLD_START_SAMPLES = SAMPLE_RATE / 2;
export const ONSET_FRAMES_NORMAL = 3; // ~96 ms
export const ONSET_FRAMES_CORR = 2; // ~64 ms when stereoCorr > 0.65
export const STEREO_CORR_BOOST_THRESHOLD = 0.65;
export const HANGOVER_MS = 1100;
export const MAX_UTTERANCE_SEC = 45;
export const MAX_UTTERANCE_SAMPLES = MAX_UTTERANCE_SEC * SAMPLE_RATE;
export const LEVEL_EMIT_INTERVAL_MS = 90; // ~11 Hz per stream

export interface DenoiserInstance {
  run(samples: Float32Array): Float32Array;
  reset(): void;
  dispose?(): void;
}

export interface VadInstance {
  /** Feed a 16 kHz Float32 frame and return whether speech is currently detected. */
  acceptAndDetect(samples: Float32Array): boolean;
  reset(): void;
  dispose?(): void;
}

export interface RadioPipelineFactories {
  createDenoiser: () => DenoiserInstance;
  createVad: () => VadInstance;
  now?: () => number;
}

export interface RadioPipelineConfig {
  onsetFramesNormal?: number;
  onsetFramesCorr?: number;
  stereoCorrThreshold?: number;
  hangoverMs?: number;
  preRollSamples?: number;
  maxUtteranceSamples?: number;
  levelEmitIntervalMs?: number;
}

/** Fixed-capacity Float32 ring buffer for pre-roll audio. */
class Float32RingBuffer {
  private readonly buf: Float32Array;
  private writePos = 0;
  private filled = 0;

  constructor(private readonly capacity: number) {
    this.buf = new Float32Array(capacity);
  }

  push(samples: Float32Array): void {
    const n = samples.length;
    if (n === 0 || this.capacity === 0) return;
    if (n >= this.capacity) {
      this.buf.set(samples.subarray(n - this.capacity), 0);
      this.writePos = 0;
      this.filled = this.capacity;
      return;
    }
    const first = Math.min(n, this.capacity - this.writePos);
    this.buf.set(samples.subarray(0, first), this.writePos);
    const rem = n - first;
    if (rem > 0) {
      this.buf.set(samples.subarray(first), 0);
    }
    this.writePos = (this.writePos + n) % this.capacity;
    this.filled = Math.min(this.capacity, this.filled + n);
  }

  snapshot(): Float32Array {
    if (this.filled === 0) return new Float32Array(0);
    const out = new Float32Array(this.filled);
    const start = (this.writePos - this.filled + this.capacity) % this.capacity;
    const first = Math.min(this.filled, this.capacity - start);
    out.set(this.buf.subarray(start, start + first), 0);
    if (first < this.filled) {
      out.set(this.buf.subarray(0, this.filled - first), first);
    }
    return out;
  }

  clear(): void {
    this.writePos = 0;
    this.filled = 0;
  }
}

/** Simple chunked Float32 FIFO for sample-exact denoised/raw alignment & framing. */
class Float32Fifo {
  private chunks: Float32Array[] = [];
  private headOffset = 0;
  private total = 0;

  get length(): number {
    return this.total;
  }

  push(samples: Float32Array): void {
    if (samples.length === 0) return;
    this.chunks.push(samples);
    this.total += samples.length;
  }

  shift(count: number): Float32Array {
    const take = Math.min(count, this.total);
    const out = new Float32Array(take);
    let written = 0;
    while (written < take && this.chunks.length > 0) {
      const head = this.chunks[0];
      const avail = head.length - this.headOffset;
      const n = Math.min(avail, take - written);
      out.set(head.subarray(this.headOffset, this.headOffset + n), written);
      written += n;
      this.headOffset += n;
      if (this.headOffset >= head.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    this.total -= written;
    return out;
  }

  clear(): void {
    this.chunks = [];
    this.headOffset = 0;
    this.total = 0;
  }
}

function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    sum += v * v;
  }
  return Math.sqrt(sum / samples.length);
}

interface ActiveUtterance {
  id: string;
  startedAtSec: number;
  startedAtMs: number | null;
  lap: number | null;
  totalSamples: number;
  silenceMs: number;
}

interface StreamState {
  key: string;
  driver: number;
  denoiser: DenoiserInstance;
  vad: VadInstance;
  rawAlignFifo: Float32Fifo;
  denoisedFrameFifo: Float32Fifo;
  rawFrameFifo: Float32Fifo;
  preRollDenoised: Float32RingBuffer;
  preRollRaw: Float32RingBuffer;
  consecutiveSpeechFrames: number;
  active: ActiveUtterance | null;
  lastClockSec: number;
  lastPlayheadMs: number | null;
  lastLap: number | null;
  lastSessionKey: number | null;
  /** Samples processed since the stream started or was last reset: a message that begins too soon after is missing its opening. */
  samplesSinceReset: number;
  lastLevelEmitAt: number;
  utteranceSeq: number;
}

export class RadioPipeline {
  private readonly streams = new Map<string, StreamState>();
  private readonly factories: RadioPipelineFactories;
  private readonly emit: (event: RadioWorkerEvent) => void;
  private readonly cfg: Required<RadioPipelineConfig>;
  private readonly now: () => number;

  constructor(
    factories: RadioPipelineFactories,
    emit: (event: RadioWorkerEvent) => void,
    config: RadioPipelineConfig = {},
  ) {
    this.factories = factories;
    this.emit = emit;
    this.now = factories.now ?? (() => Date.now());
    this.cfg = {
      onsetFramesNormal: config.onsetFramesNormal ?? ONSET_FRAMES_NORMAL,
      onsetFramesCorr: config.onsetFramesCorr ?? ONSET_FRAMES_CORR,
      stereoCorrThreshold: config.stereoCorrThreshold ?? STEREO_CORR_BOOST_THRESHOLD,
      hangoverMs: config.hangoverMs ?? HANGOVER_MS,
      preRollSamples: config.preRollSamples ?? PRE_ROLL_SAMPLES,
      maxUtteranceSamples: config.maxUtteranceSamples ?? MAX_UTTERANCE_SAMPLES,
      levelEmitIntervalMs: config.levelEmitIntervalMs ?? LEVEL_EMIT_INTERVAL_MS,
    };
  }

  hasStream(key: string): boolean {
    return this.streams.has(key);
  }

  startStream(args: RadioStartStreamArgs): void {
    const existing = this.streams.get(args.key);
    if (existing) {
      existing.driver = args.driver;
      return;
    }

    const denoiser = this.factories.createDenoiser();
    const vad = this.factories.createVad();

    this.streams.set(args.key, {
      key: args.key,
      driver: args.driver,
      denoiser,
      vad,
      rawAlignFifo: new Float32Fifo(),
      denoisedFrameFifo: new Float32Fifo(),
      rawFrameFifo: new Float32Fifo(),
      preRollDenoised: new Float32RingBuffer(this.cfg.preRollSamples),
      preRollRaw: new Float32RingBuffer(this.cfg.preRollSamples),
      consecutiveSpeechFrames: 0,
      active: null,
      lastClockSec: 0,
      lastPlayheadMs: null,
      lastLap: null,
      lastSessionKey: null,
      samplesSinceReset: 0,
      lastLevelEmitAt: 0,
      utteranceSeq: 0,
    });
  }

  resetStream(key: string): void {
    const stream = this.streams.get(key);
    if (!stream) return;
    stream.denoiser.reset();
    stream.vad.reset();
    stream.rawAlignFifo.clear();
    stream.denoisedFrameFifo.clear();
    stream.rawFrameFifo.clear();
    stream.preRollDenoised.clear();
    stream.preRollRaw.clear();
    stream.consecutiveSpeechFrames = 0;
    stream.samplesSinceReset = 0;
    if (stream.active) {
      const ended = stream.active;
      stream.active = null;
      this.emit({
        type: 'speechEnd',
        key: stream.key,
        driver: stream.driver,
        utteranceId: ended.id,
        clockSec: stream.lastClockSec,
        playheadMs: stream.lastPlayheadMs,
        cut: true,
      });
    }
  }

  stopStream(key: string): void {
    const stream = this.streams.get(key);
    if (!stream) return;
    if (stream.active) {
      const ended = stream.active;
      stream.active = null;
      this.emit({
        type: 'speechEnd',
        key: stream.key,
        driver: stream.driver,
        utteranceId: ended.id,
        clockSec: stream.lastClockSec,
        playheadMs: stream.lastPlayheadMs,
        cut: true,
      });
    }
    stream.denoiser.dispose?.();
    stream.vad.dispose?.();
    this.streams.delete(key);
  }

  pushAudio(args: RadioPushAudioArgs): void {
    const stream = this.streams.get(args.key);
    if (!stream) return;

    const pcm = args.pcm instanceof Float32Array ? args.pcm : new Float32Array(args.pcm);
    if (pcm.length === 0) return;

    stream.lastClockSec = args.clockSec;
    stream.lastPlayheadMs = args.playheadMs;
    stream.lastLap = args.lap;
    stream.lastSessionKey = args.sessionKey ?? null;

    try {
      // Sample-exact alignment between causal denoiser output and raw PCM.
      stream.rawAlignFifo.push(pcm);
      const denoised = stream.denoiser.run(pcm);
      if (denoised.length === 0) return;

      const alignedRaw = stream.rawAlignFifo.shift(denoised.length);
      stream.denoisedFrameFifo.push(denoised);
      stream.rawFrameFifo.push(alignedRaw);

      while (stream.denoisedFrameFifo.length >= FRAME_SAMPLES) {
        const dFrame = stream.denoisedFrameFifo.shift(FRAME_SAMPLES);
        const rFrame = stream.rawFrameFifo.shift(FRAME_SAMPLES);
        this.processFrame(stream, dFrame, rFrame, args.stereoCorr, args.clockSec, args.playheadMs, args.lap);
      }
    } catch (e) {
      this.emit({
        type: 'error',
        key: stream.key,
        driver: stream.driver,
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }

  dispose(): void {
    for (const key of [...this.streams.keys()]) {
      this.stopStream(key);
    }
  }

  private processFrame(
    stream: StreamState,
    dFrame: Float32Array,
    rFrame: Float32Array,
    stereoCorr: number,
    clockSec: number,
    playheadMs: number | null,
    lap: number | null,
  ): void {
    const detected = stream.vad.acceptAndDetect(dFrame);
    const frameMs = (dFrame.length / SAMPLE_RATE) * 1000;
    const voiceRms = computeRms(dFrame);
    const heardBefore = stream.samplesSinceReset;
    stream.samplesSinceReset += dFrame.length;

    if (!stream.active) {
      // Maintain pre-roll ring buffer while idle so onset never clips the first syllable.
      stream.preRollDenoised.push(dFrame);
      stream.preRollRaw.push(rFrame);

      if (detected) {
        stream.consecutiveSpeechFrames++;
        const requiredFrames =
          stereoCorr > this.cfg.stereoCorrThreshold ? this.cfg.onsetFramesCorr : this.cfg.onsetFramesNormal;
        if (stream.consecutiveSpeechFrames >= requiredFrames) {
          this.beginUtterance(stream, clockSec, playheadMs, lap, heardBefore < this.cfg.preRollSamples + COLD_START_SAMPLES);
        }
      } else {
        stream.consecutiveSpeechFrames = 0;
      }
    } else {
      const utt = stream.active;
      utt.totalSamples += dFrame.length;

      if (detected) {
        utt.silenceMs = 0;
      } else {
        utt.silenceMs += frameMs;
      }

      // Stream audio immediately with zero waiting for clip end.
      this.emit({
        type: 'speechAudio',
        key: stream.key,
        driver: stream.driver,
        utteranceId: utt.id,
        pcm: dFrame,
        rawPcm: rFrame,
      });

      if (utt.silenceMs >= this.cfg.hangoverMs || utt.totalSamples >= this.cfg.maxUtteranceSamples) {
        this.endUtterance(stream, clockSec, playheadMs);
      }
    }

    const nowMs = this.now();
    if (nowMs - stream.lastLevelEmitAt >= this.cfg.levelEmitIntervalMs) {
      stream.lastLevelEmitAt = nowMs;
      this.emit({
        type: 'level',
        key: stream.key,
        driver: stream.driver,
        speechProb: detected ? 1 : 0,
        voiceRms,
        speaking: stream.active !== null,
      });
    }
  }

  private beginUtterance(
    stream: StreamState,
    clockSec: number,
    playheadMs: number | null,
    lap: number | null,
    partial: boolean,
  ): void {
    const preDenoised = stream.preRollDenoised.snapshot();
    const preRaw = stream.preRollRaw.snapshot();
    stream.preRollDenoised.clear();
    stream.preRollRaw.clear();
    stream.consecutiveSpeechFrames = 0;

    const preRollSec = preDenoised.length / SAMPLE_RATE;
    const startedAtSec = Math.max(0, clockSec - preRollSec);
    const startedAtMs = playheadMs != null ? Math.round(playheadMs - preRollSec * 1000) : null;
    const id = `${stream.key}:${++stream.utteranceSeq}:${Math.round(startedAtSec * 1000)}`;

    const utt: ActiveUtterance = {
      id,
      startedAtSec,
      startedAtMs,
      lap,
      totalSamples: preDenoised.length,
      silenceMs: 0,
    };
    stream.active = utt;

    this.emit({
      type: 'speechStart',
      key: stream.key,
      driver: stream.driver,
      utteranceId: id,
      clockSec: startedAtSec,
      playheadMs: startedAtMs,
      lap,
      sessionKey: stream.lastSessionKey,
      partial,
    });

    if (preDenoised.length > 0) {
      this.emit({
        type: 'speechAudio',
        key: stream.key,
        driver: stream.driver,
        utteranceId: id,
        pcm: preDenoised,
        rawPcm: preRaw,
        isPreRoll: true,
      });
    }
  }

  private endUtterance(stream: StreamState, clockSec: number, playheadMs: number | null): void {
    const utt = stream.active;
    if (!utt) return;
    stream.active = null;
    stream.consecutiveSpeechFrames = 0;

    this.emit({
      type: 'speechEnd',
      key: stream.key,
      driver: stream.driver,
      utteranceId: utt.id,
      clockSec,
      playheadMs,
    });
  }
}

/**
 * Native sherpa-onnx-node denoiser + TEN VAD factories.
 * CRITICAL: Always passes `enableExternalBuffer: false` to stay safe under
 * Electron's V8 memory cage (sandboxed external array buffers throw otherwise).
 */
export function createSherpaFactories(paths: { denoiser: string; vad: string }): {
  createDenoiser: () => DenoiserInstance;
  createVad: () => VadInstance;
} {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const sherpa = require('sherpa-onnx-node');

  return {
    createDenoiser(): DenoiserInstance {
      const denoiser = new sherpa.OnlineSpeechDenoiser({
        model: {
          dpdfnet: { model: paths.denoiser },
          numThreads: 1,
          provider: 'cpu',
        },
      });
      return {
        run(samples: Float32Array): Float32Array {
          const res = denoiser.run({
            samples,
            sampleRate: SAMPLE_RATE,
            enableExternalBuffer: false,
          });
          return res?.samples instanceof Float32Array ? res.samples : new Float32Array(0);
        },
        reset(): void {
          denoiser.reset();
        },
      };
    },
    createVad(): VadInstance {
      // Keep TEN VAD's own silence/speech durations short so RadioPipeline's FSM
      // controls exact onset (64-96ms), pre-roll (350ms), and hangover (1.1s).
      const vad = new sherpa.Vad(
        {
          tenVad: {
            model: paths.vad,
            threshold: 0.5,
            minSilenceDuration: 0.05,
            minSpeechDuration: 0.032,
            windowSize: 256,
          },
          sampleRate: SAMPLE_RATE,
          numThreads: 1,
          provider: 'cpu',
        },
        15,
      );
      return {
        acceptAndDetect(samples: Float32Array): boolean {
          // TEN VAD windowSize is 256 samples (16 ms); feed 256-sample sub-hops.
          let detected = false;
          for (let i = 0; i + 256 <= samples.length; i += 256) {
            vad.acceptWaveform(samples.subarray(i, i + 256));
            if (vad.isDetected()) detected = true;
          }
          // Drain internal segment queue so long sessions never accumulate audio in C++.
          while (!vad.isEmpty()) vad.pop();
          return detected;
        },
        reset(): void {
          vad.reset();
          vad.clear();
        },
      };
    },
  };
}
