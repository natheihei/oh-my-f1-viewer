/**
 * Web Audio graph for Driver Team Radio:
 * - Lazily creates one shared `AudioContext` and loads `public/radio-worklets.js` from `'self'`.
 * - Attaches silent `omfv-radio-tap` worklets to `<audio>` elements (`source -> tap -> GainNode(0) -> destination`)
 *   so elements stay `muted=false, volume=1` (required for non-zero PCM extraction) while outputting silence.
 * - Creates `RadioPlaybackSink` instances backed by `omfv-radio-player` worklets routed through
 *   `localGain -> channelGain -> masterGain -> destination`, continuously synced to `live.volume`
 *   and per-channel `volume` / `muted` state.
 */
import { effectiveChannelGain, STREAM_CHANNEL, useAudioChannels } from './audio-channels';
import { useSession } from './session';
import type { StreamHandle } from './stream';

export interface AudioTapHandle {
  reset(): void;
  detach(): void;
}

export interface RadioPlaybackSink {
  pushChunk(pcm: Float32Array): void;
  start(): void;
  pause(): void;
  resume(): void;
  endOfUtterance(): void;
  flush(): void;
  setChannel(channel: string): void;
  setLocalMuted(muted: boolean): void;
  destroy(): void;
}

let sharedCtx: AudioContext | null = null;
let workletReady: Promise<void> | null = null;
let masterGain: GainNode | null = null;
const channelGains = new Map<string, GainNode>();
const elementSources = new WeakMap<HTMLMediaElement, MediaElementAudioSourceNode>();
const elementStreamGains = new WeakMap<HTMLMediaElement, GainNode>();
let syncWired = false;

function applyGain(node: GainNode, value: number): void {
  const ctx = sharedCtx;
  const clamped = Math.max(0, Math.min(1, value));
  if (ctx && typeof node.gain.setTargetAtTime === 'function') {
    node.gain.setTargetAtTime(clamped, ctx.currentTime, 0.012);
  } else {
    node.gain.value = clamped;
  }
}

function syncAllGains(): void {
  if (!masterGain) return;
  const masterVol = useSession.getState().volume;
  applyGain(masterGain, masterVol);
  const channels = useAudioChannels.getState().channels;
  for (const [name, gainNode] of channelGains) {
    const ch = channels[name];
    const level = ch ? (ch.muted ? 0 : ch.volume) : 1;
    applyGain(gainNode, level);
  }
}

function wireGainSync(): void {
  if (syncWired) return;
  syncWired = true;
  useSession.subscribe(() => syncAllGains());
  useAudioChannels.subscribe(() => syncAllGains());
}

async function ensureContext(): Promise<AudioContext> {
  if (!sharedCtx) {
    const AudioCtx = globalThis.AudioContext ?? (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) throw new Error('Web Audio API is unavailable in this environment.');
    sharedCtx = new AudioCtx();
    masterGain = sharedCtx.createGain();
    masterGain.gain.value = useSession.getState().volume;
    masterGain.connect(sharedCtx.destination);
    wireGainSync();
  }
  if (!workletReady) {
    const workletUrl = new URL('./radio-worklets.js', window.location.href).href;
    workletReady = sharedCtx.audioWorklet.addModule(workletUrl).catch((err) => {
      workletReady = null;
      throw err;
    });
  }
  await workletReady;
  if (sharedCtx.state === 'suspended') {
    await sharedCtx.resume().catch(() => {});
  }
  return sharedCtx;
}

function getChannelGain(ctx: AudioContext, channel: string): GainNode {
  let node = channelGains.get(channel);
  if (!node) {
    node = ctx.createGain();
    const ch = useAudioChannels.getState().channels[channel];
    node.gain.value = ch ? (ch.muted ? 0 : ch.volume) : 1;
    node.connect(masterGain!);
    channelGains.set(channel, node);
  }
  return node;
}

/**
 * Attaches an `omfv-radio-tap` AudioWorklet to a `StreamHandle` (either an existing onboard `<video>`
 * tile or a dedicated audio-only `<audio>` monitor).
 *
 * - For `<video>` handles (`!handle.audioOnly`), multiplexes `createMediaElementSource` into TWO branches:
 *   1. Stream output branch: `source -> streamGain -> masterGain -> ctx.destination` (controlled via
 *      `handle.setAudioOutputGate` so `host.audio.set`, `live.volume`, `toggleMute`, and stream ducking keep working).
 *   2. Radio tap branch: `source -> omfv-radio-tap -> silentGain(0) -> ctx.destination`.
 *   When the radio tap detaches, ONLY the tap branch disconnects; the stream output branch stays intact!
 * - For `audioOnly` `<audio>` handles, connects ONLY the silent tap branch and re-mutes on detach.
 */
export async function attachStreamTap(
  handle: StreamHandle,
  onChunk: (pcm: Float32Array, stereoCorr: number) => void,
): Promise<AudioTapHandle> {
  const ctx = await ensureContext();
  const element = handle.media ?? handle.video;
  let source = elementSources.get(element);
  if (!source) {
    source = ctx.createMediaElementSource(element);
    elementSources.set(element, source);
  }

  if (!handle.audioOnly) {
    let streamGain = elementStreamGains.get(element);
    if (!streamGain) {
      streamGain = ctx.createGain();
      const heard = useSession.getState().audioVideoId === handle.id;
      streamGain.gain.value = heard ? effectiveChannelGain(STREAM_CHANNEL, 1) : 0;
      source.connect(streamGain);
      streamGain.connect(masterGain!);
      elementStreamGains.set(element, streamGain);
    }
    const sg = streamGain;
    const src = source;
    if (typeof handle.setAudioOutputGate === 'function') {
      handle.setAudioOutputGate(
        (branchGain) => applyGain(sg, branchGain),
        () => {
          try {
            src.disconnect(sg);
          } catch {
            // Already disconnected.
          }
          try {
            sg.disconnect();
          } catch {
            // Already disconnected.
          }
          elementStreamGains.delete(element);
          elementSources.delete(element);
        },
      );
    }
  }

  const tapNode = new AudioWorkletNode(ctx, 'omfv-radio-tap', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
  });
  const silentGain = ctx.createGain();
  silentGain.gain.value = 0;

  tapNode.port.onmessage = (event: MessageEvent<{ pcm?: Float32Array; stereoCorr?: number }>) => {
    const data = event.data;
    if (data?.pcm instanceof Float32Array) {
      onChunk(data.pcm, typeof data.stereoCorr === 'number' ? data.stereoCorr : 0);
    }
  };

  source.connect(tapNode);
  tapNode.connect(silentGain);
  silentGain.connect(ctx.destination);

  // Only unmute AFTER routing into Web Audio (GainNode(0) for audioOnly, streamGain for video) so
  // raw engine noise never leaks to speakers while guaranteeing createMediaElementSource yields non-zero PCM.
  element.volume = 1;
  element.muted = false;

  let detached = false;
  return {
    reset() {
      if (!detached) tapNode.port.postMessage({ type: 'reset' });
    },
    detach() {
      if (detached) return;
      detached = true;
      if (handle.audioOnly) element.muted = true;
      tapNode.port.onmessage = null;
      try {
        source?.disconnect(tapNode);
      } catch {
        // Already disconnected.
      }
      try {
        tapNode.disconnect();
        silentGain.disconnect();
      } catch {
        // Already disconnected.
      }
    },
  };
}

/**
 * Creates a playback sink for streaming 16 kHz radio PCM onto a named audio output channel.
 * Output gain tracks `localMuted * channel.volume * !channel.muted * live.volume`.
 */
export async function createPlaybackSink(channel: string, onDrained: () => void): Promise<RadioPlaybackSink> {
  const ctx = await ensureContext();
  const playerNode = new AudioWorkletNode(ctx, 'omfv-radio-player', {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [2],
  });
  const localGain = ctx.createGain();
  localGain.gain.value = 1;
  let currentChannel = channel;
  let currentChannelGain = getChannelGain(ctx, currentChannel);

  playerNode.connect(localGain);
  localGain.connect(currentChannelGain);

  playerNode.port.onmessage = (event: MessageEvent<{ type?: string }>) => {
    if (event.data?.type === 'drained') onDrained();
  };

  let destroyed = false;
  return {
    pushChunk(pcm: Float32Array) {
      if (destroyed || pcm.length === 0) return;
      const copy = new Float32Array(pcm);
      playerNode.port.postMessage({ type: 'chunk', pcm: copy }, [copy.buffer]);
    },
    start() {
      if (destroyed) return;
      if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
      playerNode.port.postMessage({ type: 'start' });
    },
    pause() {
      if (!destroyed) playerNode.port.postMessage({ type: 'pause' });
    },
    resume() {
      if (destroyed) return;
      if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
      playerNode.port.postMessage({ type: 'resume' });
    },
    endOfUtterance() {
      if (!destroyed) playerNode.port.postMessage({ type: 'end' });
    },
    flush() {
      if (!destroyed) playerNode.port.postMessage({ type: 'flush' });
    },
    setChannel(nextChannel: string) {
      if (destroyed || nextChannel === currentChannel) return;
      try {
        localGain.disconnect(currentChannelGain);
      } catch {
        // Already disconnected.
      }
      currentChannel = nextChannel;
      currentChannelGain = getChannelGain(ctx, currentChannel);
      localGain.connect(currentChannelGain);
    },
    setLocalMuted(muted: boolean) {
      if (destroyed) return;
      applyGain(localGain, muted ? 0 : 1);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      playerNode.port.onmessage = null;
      try {
        playerNode.port.postMessage({ type: 'flush' });
        playerNode.disconnect();
        localGain.disconnect();
      } catch {
        // Already torn down.
      }
    },
  };
}
