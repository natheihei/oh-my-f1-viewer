/**
 * AudioWorklet processors for Driver Team Radio (served from 'self' to satisfy packaged CSP).
 *
 * 1. `omfv-radio-tap`: downmixes stereo onboard audio via (L+R)*0.5 (free ~+3 dB SNR boost since
 *    onboard engine noise is uncorrelated stereo while radio voice is center-panned mono), computes
 *    L/R Pearson correlation (`stereoCorr`), applies an anti-alias 2nd-order Butterworth lowpass
 *    filter (~7.2 kHz), resamples to 16 kHz, and posts 512-sample (32 ms) Float32 chunks.
 * 2. `omfv-radio-player`: receives 16 kHz Float32 chunks into a bounded FIFO ring buffer, linearly
 *    interpolates to AudioContext sampleRate with 5 ms fade-in/out ramps to avoid clicks, supports
 *    pause/resume/flush, and posts `{ type: 'drained' }` once buffered samples empty after `end`.
 */

const TARGET_SR = 16000;
const DEFAULT_CHUNK_SIZE = 512; // 32 ms @ 16 kHz
const PLAYER_MAX_SECONDS = 65; // >60 s utterance cap

class OmfvRadioTapProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.chunkSize = typeof opts.chunkSize === 'number' && opts.chunkSize >= 128 ? opts.chunkSize : DEFAULT_CHUNK_SIZE;
    this.ratio = sampleRate / TARGET_SR;
    this.needsResample = Math.abs(sampleRate - TARGET_SR) > 1;

    // 2nd-order Butterworth lowpass at 7200 Hz (below 8 kHz Nyquist for 16 kHz output).
    const fc = Math.min(7200, sampleRate * 0.45);
    const k = Math.tan((Math.PI * fc) / sampleRate);
    const k2 = k * k;
    const sqrt2 = Math.SQRT2;
    const norm = 1 / (1 + sqrt2 * k + k2);
    this.b0 = k2 * norm;
    this.b1 = 2 * this.b0;
    this.b2 = this.b0;
    this.a1 = 2 * (k2 - 1) * norm;
    this.a2 = (1 - sqrt2 * k + k2) * norm;

    this.resetState();

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (msg && msg.type === 'reset') this.resetState();
    };
  }

  resetState() {
    this.x1 = 0;
    this.x2 = 0;
    this.y1 = 0;
    this.y2 = 0;
    this.prevFiltered = 0;
    this.hasPrev = false;
    this.phase = 0;
    this.outBuf = new Float32Array(this.chunkSize);
    this.outLen = 0;
    this.resetCorr();
  }

  resetCorr() {
    this.corrN = 0;
    this.sumL = 0;
    this.sumR = 0;
    this.sumL2 = 0;
    this.sumR2 = 0;
    this.sumLR = 0;
    this.stereoSeen = false;
  }

  computeCorr() {
    if (!this.stereoSeen) return 1;
    const n = this.corrN;
    if (n < 2) return 0;
    const num = n * this.sumLR - this.sumL * this.sumR;
    const denL = n * this.sumL2 - this.sumL * this.sumL;
    const denR = n * this.sumR2 - this.sumR * this.sumR;
    const den = Math.sqrt(Math.max(0, denL) * Math.max(0, denR));
    if (den <= 1e-12) return 0;
    const r = num / den;
    return r > 1 ? 1 : r < -1 ? -1 : r;
  }

  pushSample(sample) {
    this.outBuf[this.outLen++] = sample;
    if (this.outLen >= this.chunkSize) {
      const pcm = this.outBuf;
      const stereoCorr = this.computeCorr();
      this.outBuf = new Float32Array(this.chunkSize);
      this.outLen = 0;
      this.resetCorr();
      this.port.postMessage({ pcm, stereoCorr }, [pcm.buffer]);
    }
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    // Always output silence so this tap can never leak audio directly to destination.
    if (output) {
      for (let ch = 0; ch < output.length; ch++) output[ch].fill(0);
    }
    if (!input || input.length === 0) return true;
    const ch0 = input[0];
    if (!ch0 || ch0.length === 0) return true;
    const ch1 = input.length > 1 ? input[1] : null;
    const frames = ch0.length;

    if (ch1) {
      this.stereoSeen = true;
      for (let i = 0; i < frames; i++) {
        const l = ch0[i];
        const r = ch1[i];
        this.sumL += l;
        this.sumR += r;
        this.sumL2 += l * l;
        this.sumR2 += r * r;
        this.sumLR += l * r;
      }
      this.corrN += frames;
    }

    if (!this.needsResample) {
      for (let i = 0; i < frames; i++) {
        const mono = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
        this.pushSample(mono);
      }
      return true;
    }

    const { b0, b1, b2, a1, a2, ratio } = this;
    for (let i = 0; i < frames; i++) {
      const x = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
      const y = b0 * x + b1 * this.x1 + b2 * this.x2 - a1 * this.y1 - a2 * this.y2;
      this.x2 = this.x1;
      this.x1 = x;
      this.y2 = this.y1;
      this.y1 = y;

      if (!this.hasPrev) {
        this.prevFiltered = y;
        this.hasPrev = true;
        continue;
      }

      // Advance output clock across interval [0, 1] between prevFiltered and y.
      while (this.phase <= 1) {
        const interp = this.prevFiltered + (y - this.prevFiltered) * this.phase;
        this.pushSample(interp);
        this.phase += ratio;
      }
      this.phase -= 1;
      this.prevFiltered = y;
    }

    return true;
  }
}

class OmfvRadioPlayerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = TARGET_SR * PLAYER_MAX_SECONDS;
    this.ring = new Float32Array(this.capacity);
    this.readIdx = 0;
    this.writeIdx = 0;
    this.count = 0;
    this.step = TARGET_SR / sampleRate;
    this.frac = 0;
    this.playing = false;
    this.paused = false;
    this.endSignaled = false;
    this.gain = 0;
    this.fadeStep = 1 / Math.max(1, Math.round(sampleRate * 0.005)); // 5 ms ramp
    this.lastSample = 0;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      switch (msg.type) {
        case 'chunk': {
          const pcm = msg.pcm instanceof Float32Array ? msg.pcm : new Float32Array(msg.pcm);
          this.enqueue(pcm);
          break;
        }
        case 'start':
          this.playing = true;
          this.paused = false;
          this.endSignaled = false;
          break;
        case 'pause':
          this.paused = true;
          break;
        case 'resume':
          this.paused = false;
          break;
        case 'end':
          this.endSignaled = true;
          break;
        case 'flush':
          this.flush();
          break;
        default:
          break;
      }
    };
  }

  enqueue(pcm) {
    const cap = this.capacity;
    const len = pcm.length;
    if (len === 0) return;
    // If incoming chunk alone exceeds capacity, keep only its tail.
    let offset = 0;
    let toWrite = len;
    if (toWrite > cap) {
      offset = toWrite - cap;
      toWrite = cap;
    }
    const overflow = this.count + toWrite - cap;
    if (overflow > 0) {
      this.readIdx = (this.readIdx + overflow) % cap;
      this.count -= overflow;
    }
    const first = Math.min(toWrite, cap - this.writeIdx);
    this.ring.set(pcm.subarray(offset, offset + first), this.writeIdx);
    if (first < toWrite) {
      this.ring.set(pcm.subarray(offset + first, offset + toWrite), 0);
    }
    this.writeIdx = (this.writeIdx + toWrite) % cap;
    this.count += toWrite;
  }

  flush() {
    this.readIdx = 0;
    this.writeIdx = 0;
    this.count = 0;
    this.frac = 0;
    this.playing = false;
    this.paused = false;
    this.endSignaled = false;
    this.gain = 0;
    this.lastSample = 0;
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const ch0 = output[0];
    const frames = ch0.length;
    const cap = this.capacity;
    const step = this.step;
    const fadeStep = this.fadeStep;

    const active = this.playing && !this.paused;

    for (let i = 0; i < frames; i++) {
      let sample = 0;
      if (active && this.count > 0) {
        const s0 = this.ring[this.readIdx];
        const s1 = this.count > 1 ? this.ring[(this.readIdx + 1) % cap] : s0;
        sample = s0 + (s1 - s0) * this.frac;
        this.lastSample = sample;

        if (this.gain < 1) {
          this.gain = Math.min(1, this.gain + fadeStep);
        }

        this.frac += step;
        const adv = Math.floor(this.frac);
        if (adv > 0) {
          const drop = Math.min(adv, this.count);
          this.readIdx = (this.readIdx + drop) % cap;
          this.count -= drop;
          this.frac -= adv;
          if (this.count === 0) this.frac = 0;
        }
      } else {
        if (this.gain > 0) {
          this.gain = Math.max(0, this.gain - fadeStep);
          sample = this.lastSample;
        }
      }
      ch0[i] = sample * this.gain;
    }

    // Mirror mono to all output channels.
    for (let ch = 1; ch < output.length; ch++) {
      output[ch].set(ch0);
    }

    if (this.endSignaled && this.count === 0 && this.gain === 0) {
      this.playing = false;
      this.endSignaled = false;
      this.lastSample = 0;
      this.port.postMessage({ type: 'drained' });
    }

    return true;
  }
}

registerProcessor('omfv-radio-tap', OmfvRadioTapProcessor);
registerProcessor('omfv-radio-player', OmfvRadioPlayerProcessor);
