import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RadioWorkerEvent } from '../../shared/radio';
import {
  createSherpaFactories,
  FRAME_SAMPLES,
  RadioPipeline,
  SAMPLE_RATE,
  type DenoiserInstance,
  type VadInstance,
} from './pipeline';

function makeFrame(val: number, len = FRAME_SAMPLES): Float32Array {
  const arr = new Float32Array(len);
  arr.fill(val);
  return arr;
}

/** Fake denoiser that scales by 0.5 and optionally delays by `lagSamples` to test raw/denoised alignment. */
function makeFakeDenoiser(lagSamples = 0): DenoiserInstance {
  let pending = new Float32Array(0);
  return {
    run(samples: Float32Array): Float32Array {
      const scaled = new Float32Array(samples.length);
      for (let i = 0; i < samples.length; i++) scaled[i] = samples[i] * 0.5;
      if (lagSamples === 0) return scaled;
      const merged = new Float32Array(pending.length + scaled.length);
      merged.set(pending, 0);
      merged.set(scaled, pending.length);
      if (merged.length <= lagSamples) {
        pending = merged;
        return new Float32Array(0);
      }
      const outLen = merged.length - lagSamples;
      const out = merged.subarray(0, outLen).slice();
      pending = merged.subarray(outLen).slice();
      return out;
    },
    reset(): void {
      pending = new Float32Array(0);
    },
  };
}

/** Fake VAD that triggers whenever mean absolute amplitude > 0.2. */
function makeThresholdVad(threshold = 0.2): VadInstance {
  return {
    acceptAndDetect(samples: Float32Array): boolean {
      let sum = 0;
      for (let i = 0; i < samples.length; i++) sum += Math.abs(samples[i]);
      return sum / samples.length > threshold;
    },
    reset(): void {},
  };
}

describe('RadioPipeline unit tests', () => {
  it('requires 3 consecutive frames normally, emits pre-roll on onset, streams live audio, and bridges brief pauses within hangover', () => {
    const events: RadioWorkerEvent[] = [];
    let clockMs = 1000;
    const pipeline = new RadioPipeline(
      {
        createDenoiser: () => makeFakeDenoiser(160), // 10ms causal denoiser lag
        createVad: () => makeThresholdVad(0.2),
        now: () => (clockMs += 100),
      },
      (e) => events.push(e),
    );

    pipeline.startStream({ key: 'drv:44', driver: 44 });

    let tSec = 10.0;
    const push = (val: number, stereoCorr = 0.1) => {
      pipeline.pushAudio({
        key: 'drv:44',
        pcm: makeFrame(val),
        stereoCorr,
        clockSec: tSec,
        playheadMs: Math.round(tSec * 1000),
        lap: 12,
      });
      tSec += FRAME_SAMPLES / SAMPLE_RATE;
    };

    // 10 silence frames (~320ms) fill pre-roll; single glitch frame does NOT trigger
    for (let i = 0; i < 10; i++) push(0.05);
    push(0.8); // 1 frame glitch
    push(0.05); // back to silence
    push(0.05);
    expect(events.filter((e) => e.type === 'speechStart')).toHaveLength(0);

    // 3 consecutive voiced frames (+1 frame to flush the 160-sample causal denoiser lag) -> triggers speechStart + pre-roll
    push(0.8);
    push(0.8);
    expect(events.filter((e) => e.type === 'speechStart')).toHaveLength(0);
    push(0.8);
    if (events.filter((e) => e.type === 'speechStart').length === 0) push(0.8);
    const starts = events.filter((e) => e.type === 'speechStart');
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ key: 'drv:44', driver: 44, lap: 12 });

    const preRoll = events.find((e) => e.type === 'speechAudio' && e.isPreRoll);
    expect(preRoll).toBeDefined();
    if (preRoll && preRoll.type === 'speechAudio') {
      expect(preRoll.pcm.length).toBe(preRoll.rawPcm.length);
      expect(preRoll.pcm.length).toBeGreaterThanOrEqual(FRAME_SAMPLES * 5);
      // Sample-exact alignment: denoised == 0.5 * raw across the whole pre-roll!
      for (let i = 0; i < preRoll.pcm.length; i++) {
        expect(preRoll.pcm[i]).toBeCloseTo(preRoll.rawPcm[i] * 0.5, 5);
      }
    }

    // Brief 0.4s pause (12 silence frames) MUST stay inside the same utterance (hangover = 1.1s)
    for (let i = 0; i < 12; i++) push(0.05);
    expect(events.filter((e) => e.type === 'speechEnd')).toHaveLength(0);

    // Resume talking (5 frames) -> still same utterance, live audio emitted immediately
    const audioCountBefore = events.filter((e) => e.type === 'speechAudio').length;
    for (let i = 0; i < 5; i++) push(0.8);
    expect(events.filter((e) => e.type === 'speechAudio').length).toBe(audioCountBefore + 5);

    // 36 frames of silence (~1.15s > 1.1s hangover) -> closes utterance
    for (let i = 0; i < 36; i++) push(0.05);
    expect(events.filter((e) => e.type === 'speechEnd')).toHaveLength(1);
  });

  it('triggers faster onset (2 frames / ~64ms) when stereoCorr > 0.65', () => {
    const events: RadioWorkerEvent[] = [];
    const pipeline = new RadioPipeline(
      {
        createDenoiser: () => makeFakeDenoiser(0),
        createVad: () => makeThresholdVad(0.2),
      },
      (e) => events.push(e),
    );
    pipeline.startStream({ key: 'drv:44', driver: 44 });

    pipeline.pushAudio({ key: 'drv:44', pcm: makeFrame(0.8), stereoCorr: 0.92, clockSec: 1.0, playheadMs: 1000, lap: 5 });
    expect(events.filter((e) => e.type === 'speechStart')).toHaveLength(0);
    pipeline.pushAudio({ key: 'drv:44', pcm: makeFrame(0.8), stereoCorr: 0.92, clockSec: 1.032, playheadMs: 1032, lap: 5 });
    expect(events.filter((e) => e.type === 'speechStart')).toHaveLength(1);
  });

  it('marks a message that begins right after a start or reset as partial, one cut by a reset as cut, and carries the session key', () => {
    const events: RadioWorkerEvent[] = [];
    const pipeline = new RadioPipeline({ createDenoiser: () => makeFakeDenoiser(0), createVad: () => makeThresholdVad(0.2), now: () => 0 }, (e) => events.push(e));
    pipeline.startStream({ key: 'drv:44', driver: 44 });
    let tSec = 0;
    const push = (val: number, frames = 1) => {
      for (let i = 0; i < frames; i++) {
        pipeline.pushAudio({ key: 'drv:44', pcm: makeFrame(val), stereoCorr: 0.1, clockSec: tSec, playheadMs: Math.round(tSec * 1000), lap: 3, sessionKey: 9 });
        tSec += FRAME_SAMPLES / SAMPLE_RATE;
      }
    };
    const starts = () => events.filter((e) => e.type === 'speechStart');
    const ends = () => events.filter((e) => e.type === 'speechEnd');

    // Speech from the first frame: the stream joined mid-message.
    push(0.8, 4);
    expect(starts()[0]).toMatchObject({ partial: true, sessionKey: 9 });
    pipeline.resetStream('drv:44');
    expect(ends()[0]).toMatchObject({ cut: true });

    // A second of quiet first, and the message is whole. It ends on silence, so it isn't cut.
    push(0, 40);
    push(0.8, 4);
    expect(starts()[1]).toMatchObject({ partial: false });
    push(0, 50);
    expect(ends()).toHaveLength(2);
    expect(ends()[1]).not.toHaveProperty('cut');
  });

  it('resets active speech state cleanly on resetStream and stopStream', () => {
    const events: RadioWorkerEvent[] = [];
    const pipeline = new RadioPipeline(
      {
        createDenoiser: () => makeFakeDenoiser(0),
        createVad: () => makeThresholdVad(0.2),
      },
      (e) => events.push(e),
    );
    pipeline.startStream({ key: 'drv:44', driver: 44 });

    pipeline.pushAudio({ key: 'drv:44', pcm: makeFrame(0.8), stereoCorr: 0.9, clockSec: 10.0, playheadMs: 10_000, lap: 5 });
    pipeline.pushAudio({ key: 'drv:44', pcm: makeFrame(0.8), stereoCorr: 0.9, clockSec: 10.032, playheadMs: 10_032, lap: 5 });
    expect(events.filter((e) => e.type === 'speechStart')).toHaveLength(1);

    // Seeking resets denoiser/VAD/FSM and closes the in-progress utterance cleanly
    pipeline.resetStream('drv:44');
    expect(events.filter((e) => e.type === 'speechEnd')).toHaveLength(1);

    // New speech after seek starts a fresh utterance
    pipeline.pushAudio({ key: 'drv:44', pcm: makeFrame(0.8), stereoCorr: 0.9, clockSec: 50.0, playheadMs: 50_000, lap: 12 });
    pipeline.pushAudio({ key: 'drv:44', pcm: makeFrame(0.8), stereoCorr: 0.9, clockSec: 50.032, playheadMs: 50_032, lap: 12 });
    expect(events.filter((e) => e.type === 'speechStart')).toHaveLength(2);

    // Stopping while speaking emits a clean speechEnd
    pipeline.stopStream('drv:44');
    expect(events.filter((e) => e.type === 'speechEnd')).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Optional real F1 TV onboard integration test: point `OMFV_RADIO_TEST_AUDIO_DIR`
// at a directory containing `sample_engine_only.wav` and `sample_onboard_jargon.wav`
// (skips gracefully in CI when unset or absent).
// ---------------------------------------------------------------------------
const REAL_AUDIO_DIR = process.env.OMFV_RADIO_TEST_AUDIO_DIR?.trim() || '';
const VER_ENGINE_WAV = REAL_AUDIO_DIR ? path.join(REAL_AUDIO_DIR, 'sample_engine_only.wav') : '';
const HAM_ONBOARD_WAV = REAL_AUDIO_DIR ? path.join(REAL_AUDIO_DIR, 'sample_onboard_jargon.wav') : '';

function findLocalModels(): { denoiser: string; vad: string } | null {
  const candidates = [
    process.env.OMFV_MODELS_DIR,
    path.join(os.homedir(), '.cache', 'omfv-models', 'radio'),
    path.join(os.homedir(), '.cache', 'omfv-test-tmp', 'models'),
  ].filter(Boolean) as string[];
  for (const dir of candidates) {
    const denoiser = path.join(dir, 'dpdfnet2.onnx');
    const vad = path.join(dir, 'ten-vad.onnx');
    if (fs.existsSync(denoiser) && fs.existsSync(vad)) {
      return { denoiser, vad };
    }
  }
  return null;
}

/** Pure-JS 48 kHz stereo PCM16 WAV -> 16 kHz mono (L+R)/2 + stereo correlation chunks (zero ffmpeg). */
function readStereo48kWavTo16kChunks(wavPath: string): { pcm: Float32Array; stereoCorr: number; clockSec: number }[] {
  const buf = fs.readFileSync(wavPath);
  let off = 12;
  let dataStart = 44;
  let dataLen = buf.length - 44;
  while (off + 8 <= buf.length) {
    const id = buf.subarray(off, off + 4).toString('ascii');
    const size = buf.readUInt32LE(off + 4);
    if (id === 'data') {
      dataStart = off + 8;
      dataLen = size;
      break;
    }
    off += 8 + size;
  }
  const stereoFrames = Math.floor(dataLen / 4);
  const monoLen = Math.floor(stereoFrames / 3);
  const mono = new Float32Array(monoLen);
  const left = new Float32Array(monoLen);
  const right = new Float32Array(monoLen);
  for (let i = 0; i < monoLen; i++) {
    let lSum = 0;
    let rSum = 0;
    const base = dataStart + i * 3 * 4;
    for (let k = 0; k < 3; k++) {
      lSum += buf.readInt16LE(base + k * 4) / 32768;
      rSum += buf.readInt16LE(base + k * 4 + 2) / 32768;
    }
    const l = lSum / 3;
    const r = rSum / 3;
    left[i] = l;
    right[i] = r;
    mono[i] = (l + r) * 0.5;
  }
  const chunks: { pcm: Float32Array; stereoCorr: number; clockSec: number }[] = [];
  for (let i = 0; i + FRAME_SAMPLES <= monoLen; i += FRAME_SAMPLES) {
    let l2 = 0;
    let r2 = 0;
    let lr = 0;
    for (let j = i; j < i + FRAME_SAMPLES; j++) {
      l2 += left[j] * left[j];
      r2 += right[j] * right[j];
      lr += left[j] * right[j];
    }
    const stereoCorr = lr / (Math.sqrt(l2 * r2) + 1e-12);
    chunks.push({
      pcm: mono.subarray(i, i + FRAME_SAMPLES),
      stereoCorr,
      clockSec: i / SAMPLE_RATE,
    });
  }
  return chunks;
}

const localModels = findLocalModels();
const hasRealAudio = fs.existsSync(VER_ENGINE_WAV) && fs.existsSync(HAM_ONBOARD_WAV) && localModels !== null;

describe.skipIf(!hasRealAudio)('RadioPipeline real 2026 Las Vegas GP F1 audio integration', () => {
  it('produces 0 false positives on 25s real VER #3 pure engine racing audio', () => {
    const models = localModels!;
    const events: RadioWorkerEvent[] = [];
    const pipeline = new RadioPipeline(createSherpaFactories(models), (e) => events.push(e));
    pipeline.startStream({ key: 'ver:3', driver: 3 });

    const chunks = readStereo48kWavTo16kChunks(VER_ENGINE_WAV);
    for (const c of chunks) {
      pipeline.pushAudio({ key: 'ver:3', pcm: c.pcm, stereoCorr: c.stereoCorr, clockSec: c.clockSec, playheadMs: null, lap: null });
    }
    pipeline.dispose();

    expect(events.filter((e) => e.type === 'speechStart')).toHaveLength(0);
    expect(events.filter((e) => e.type === 'speechAudio')).toHaveLength(0);
  }, 30_000);

  it('detects HAM #44 real onboard radio at ~25s with 0 pre-radio FPs and emits denoised speech audio', () => {
    const models = localModels!;
    const events: RadioWorkerEvent[] = [];
    const pipeline = new RadioPipeline(createSherpaFactories(models), (e) => events.push(e));

    pipeline.startStream({ key: 'ham:44', driver: 44 });

    const chunks = readStereo48kWavTo16kChunks(HAM_ONBOARD_WAV);
    for (const c of chunks) {
      pipeline.pushAudio({ key: 'ham:44', pcm: c.pcm, stereoCorr: c.stereoCorr, clockSec: c.clockSec, playheadMs: Math.round(c.clockSec * 1000), lap: 30 });
    }
    // Feed 1.5s of trailing silence so the final utterance closes cleanly via hangover
    for (let k = 0; k < 50; k++) {
      pipeline.pushAudio({
        key: 'ham:44',
        pcm: new Float32Array(FRAME_SAMPLES),
        stereoCorr: 0,
        clockSec: 35.02 + (k * FRAME_SAMPLES) / SAMPLE_RATE,
        playheadMs: null,
        lap: 30,
      });
    }

    pipeline.dispose();

    const starts = events.filter((e) => e.type === 'speechStart');
    expect(starts.length).toBeGreaterThanOrEqual(1);
    for (const s of starts) {
      if (s.type === 'speechStart') {
        expect(s.clockSec).toBeGreaterThan(23.5);
        expect(s.clockSec).toBeLessThan(26.5);
      }
    }
    expect(events.filter((e) => e.type === 'speechAudio').length).toBeGreaterThan(10);
    expect(events.filter((e) => e.type === 'speechEnd').length).toBeGreaterThanOrEqual(1);
  }, 30_000);
});
