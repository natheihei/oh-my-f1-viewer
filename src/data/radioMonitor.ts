/**
 * Shared, reference-counted Driver Team Radio monitor.
 *
 * Multiple consumers for the same driver share ONE audio stream (multiplexed from an open
 * onboard video tile when present, else an audio-only Shaka stream), ONE Web Audio tap,
 * and ONE Electron ML worker stream (DPDFNet2 denoiser + TEN VAD).
 *
 * Playback features:
 * - Immediate live-edge playback when the output channel (default `'team_radio'`) is free.
 * - Full in-memory utterance buffering while queued behind another driver, followed by seamless
 *   catch-up playback from chunk 0 the instant the FIFO lease promotes to `active`.
 * - Fair turn-taking: releases the channel lease after each completed utterance (`speechEnd` +
 *   AudioWorklet `drained`), then re-queues if another utterance arrived.
 * - Seek handling: flushes sinks, drops pending utterances, and resets worker denoiser/VAD.
 */
import { create } from 'zustand';
import type { RadioApi, RadioModelStatus, RadioWorkerEvent } from '../../shared/radio';
import { INITIAL_RADIO_MODEL_STATUS } from '../../shared/radio';
import { acquireChannel, findLease, releaseChannel, TEAM_RADIO_CHANNEL, useAudioChannels } from './audioChannels';
import { attachStreamTap, createPlaybackSink, type AudioTapHandle, type RadioPlaybackSink } from './radioAudioGraph';
import { sessionControl, useSession } from './session';
import { useSessionData } from './sessionData';
import type { StreamHandle, StreamStatus } from './stream';

/** Cap buffered utterance audio at 60 seconds (16 kHz mono). */
const MAX_UTTERANCE_SAMPLES = 16_000 * 60;

export type DriverRadioStatus =
  | 'idle'
  | 'no_onboard'
  | 'downloading'
  | 'connecting'
  | 'listening'
  | 'speaking'
  | 'queued'
  | 'error';

export interface DriverRadioState {
  driver: number | null;
  status: DriverRadioStatus;
  downloadProgress: number | null;
  statusDetail: string | null;
  error: string | null;
  /** True while VAD detects live speech on this driver's radio right now. */
  speaking: boolean;
  /** True while this consumer is actively outputting audio on its channel. */
  playing: boolean;
  /** True while this consumer holds a queued lease waiting for another driver to finish. */
  queued: boolean;
  /** 0 when active, 1..N when queued, null when idle. */
  queuePosition: number | null;
  /** Latest VAD speech probability (0..1). */
  speechProb: number;
  /** Latest denoised voice RMS (0..1) for audio meters. */
  voiceRms: number;
  /** Output channel name, or null if silent / detection-only. */
  channel: string | null;
  /** Whether output is muted (master volume 0, channel muted/0, or no channel). */
  muted: boolean;
}

export interface DriverRadioConsumerOptions {
  /** Stable owner identifier (e.g. tile id or hook instance id). */
  owner: string;
  /** Human label for channel queue inspection (e.g. "HAM"). */
  label?: string;
  /** Output audio channel name (default `'team_radio'`), or `null` for silent detection-only use. */
  channel?: string | null;
  /** Whether to lease the output channel and play audio when this driver talks. Default `false`. */
  play?: boolean;
  /** Whether to play denoised audio (`true`, default) or raw mono onboard audio (`false`). */
  denoise?: boolean;
  /** Whether monitoring is active. Default `true`. */
  enabled?: boolean;
}

export interface DriverRadioConsumerHandle {
  readonly id: string;
  update(options: Partial<DriverRadioConsumerOptions>): void;
  release(): void;
}

export function emptyDriverRadioState(driver: number | null, channel: string | null = TEAM_RADIO_CHANNEL): DriverRadioState {
  return {
    driver,
    status: 'idle',
    downloadProgress: null,
    statusDetail: null,
    error: null,
    speaking: false,
    playing: false,
    queued: false,
    queuePosition: null,
    speechProb: 0,
    voiceRms: 0,
    channel,
    muted: false,
  };
}

/** Injectable runtime dependencies for deterministic unit tests. */
export interface RadioMonitorDeps {
  getRadioApi: () => RadioApi | undefined;
  attachTap: (handle: StreamHandle, onChunk: (pcm: Float32Array, stereoCorr: number) => void) => Promise<AudioTapHandle>;
  createSink: (channel: string, onDrained: () => void) => Promise<RadioPlaybackSink>;
  acquireAudioMonitor: (channelId: string) => StreamHandle | null;
  releaseAudioMonitor: (channelId: string) => void;
}

const DEFAULT_DEPS: RadioMonitorDeps = {
  getRadioApi: () => globalThis.window?.omfv?.radio,
  attachTap: attachStreamTap,
  createSink: createPlaybackSink,
  acquireAudioMonitor: (channelId) => sessionControl.acquireAudioMonitor(channelId),
  releaseAudioMonitor: (channelId) => sessionControl.releaseAudioMonitor(channelId),
};

let deps: RadioMonitorDeps = { ...DEFAULT_DEPS };

interface UtteranceChunk {
  pcm: Float32Array;
  rawPcm: Float32Array;
}

interface UtteranceBuffer {
  id: string;
  chunks: UtteranceChunk[];
  totalSamples: number;
  ended: boolean;
}

interface ConsumerPlayback {
  readonly id: string;
  driver: number;
  owner: string;
  label?: string;
  channel: string | null;
  play: boolean;
  denoise: boolean;
  enabled: boolean;

  sink: RadioPlaybackSink | null;
  sinkPromise: Promise<RadioPlaybackSink | null> | null;
  leaseId: string | null;
  leaseActive: boolean;
  activeUtteranceId: string | null;
  pendingUtterances: string[];
  sentChunkIdx: number;
  endSignaled: boolean;
  startedPlaying: boolean;
  drainTimer: ReturnType<typeof setTimeout> | null;
  drainGraceMs: number;
  disposed: boolean;
}

interface DriverMonitor {
  readonly driver: number;
  readonly sessionId: number;
  readonly key: string;
  feedId: string | null;
  /** Whether this monitor currently holds an `acquireAudioMonitor` ref in `SessionRuntime`. */
  monitorAcquired: boolean;
  streamHandle: StreamHandle | null;
  streamStatus: StreamStatus | null;
  streamError: string | null;
  tap: AudioTapHandle | null;
  tapGeneration: number;
  workerStarted: boolean;
  workerStarting: boolean;
  workerStartGen: number;
  workerError: string | null;
  speaking: boolean;
  speechProb: number;
  voiceRms: number;
  utterances: Map<string, UtteranceBuffer>;
  consumers: Map<string, ConsumerPlayback>;
}

/** Reactive snapshots per consumer id, read by `useDriverRadio`. */
export const useRadioConsumerStore = create<{ snapshots: Record<string, DriverRadioState> }>(() => ({
  snapshots: {},
}));

let modelStatus: RadioModelStatus = { ...INITIAL_RADIO_MODEL_STATUS };
const monitors = new Map<number, DriverMonitor>();
const consumersById = new Map<string, ConsumerPlayback>();
let nextConsumerId = 0;
let wired = false;
let radioEventUnsub: (() => void) | null = null;
let wiredRadioApi: RadioApi | null = null;

function onboardFeedForDriver(driver: number): string | null {
  const { channels } = useSession.getState();
  const match = channels.find((c) => c.kind === 'onboard' && c.number === driver);
  return match?.id ?? null;
}

function isConsumerMuted(c: ConsumerPlayback): boolean {
  if (!c.channel) return true;
  const masterVol = useSession.getState().volume;
  if (masterVol <= 0) return true;
  const ch = useAudioChannels.getState().channels[c.channel];
  if (!ch) return false;
  return ch.muted || ch.volume <= 0;
}

function computeConsumerSnapshot(monitor: DriverMonitor, c: ConsumerPlayback): DriverRadioState {
  if (!c.enabled) {
    return emptyDriverRadioState(c.driver, c.channel);
  }

  const lease = c.leaseId ? findLease(c.leaseId) : null;
  const playing = c.play && c.activeUtteranceId != null && lease?.state === 'active';
  const queued = c.play && lease?.state === 'queued';
  const queuePosition = lease ? lease.position : null;
  const muted = isConsumerMuted(c);

  const error = monitor.streamError ?? monitor.workerError ?? (modelStatus.state === 'failed' ? modelStatus.error : null);
  const needsModelDownload = modelStatus.state === 'downloading' && !modelStatus.vadReady;

  let status: DriverRadioStatus;
  if (!monitor.feedId) {
    status = 'no_onboard';
  } else if (error) {
    status = 'error';
  } else if (needsModelDownload) {
    status = 'downloading';
  } else if (monitor.streamStatus && monitor.streamStatus !== 'ready' && monitor.streamStatus !== 'error') {
    status = 'connecting';
  } else if (playing) {
    status = 'speaking';
  } else if (queued) {
    status = 'queued';
  } else if (monitor.speaking) {
    status = 'speaking';
  } else {
    status = 'listening';
  }

  return {
    driver: monitor.driver,
    status,
    downloadProgress: status === 'downloading' ? modelStatus.progress : null,
    statusDetail: status === 'downloading' ? modelStatus.detail : error,
    error,
    speaking: monitor.speaking,
    playing,
    queued,
    queuePosition,
    speechProb: monitor.speechProb,
    voiceRms: monitor.voiceRms,
    channel: c.channel,
    muted,
  };
}

function publishConsumer(monitor: DriverMonitor, c: ConsumerPlayback): void {
  if (c.disposed) return;
  const next = computeConsumerSnapshot(monitor, c);
  useRadioConsumerStore.setState((state) => {
    const prev = state.snapshots[c.id];
    if (
      prev &&
      prev.driver === next.driver &&
      prev.status === next.status &&
      prev.downloadProgress === next.downloadProgress &&
      prev.statusDetail === next.statusDetail &&
      prev.error === next.error &&
      prev.speaking === next.speaking &&
      prev.playing === next.playing &&
      prev.queued === next.queued &&
      prev.queuePosition === next.queuePosition &&
      prev.speechProb === next.speechProb &&
      prev.voiceRms === next.voiceRms &&
      prev.channel === next.channel &&
      prev.muted === next.muted
    ) {
      return state;
    }
    return { snapshots: { ...state.snapshots, [c.id]: next } };
  });
}

function publishMonitor(monitor: DriverMonitor): void {
  for (const c of monitor.consumers.values()) publishConsumer(monitor, c);
}

function publishAllMonitors(): void {
  for (const monitor of monitors.values()) publishMonitor(monitor);
}

function gcUtterances(monitor: DriverMonitor): void {
  for (const [uid, buf] of monitor.utterances) {
    if (!buf.ended) continue;
    let referenced = false;
    for (const c of monitor.consumers.values()) {
      if (c.activeUtteranceId === uid || c.pendingUtterances.includes(uid)) {
        referenced = true;
        break;
      }
    }
    if (!referenced) monitor.utterances.delete(uid);
  }
}

function clearDrainTimer(c: ConsumerPlayback): void {
  if (c.drainTimer != null) {
    clearTimeout(c.drainTimer);
    c.drainTimer = null;
  }
}

function armDrainWatchdog(monitor: DriverMonitor, c: ConsumerPlayback, delayMs: number): void {
  clearDrainTimer(c);
  c.drainGraceMs = delayMs;
  if (!useSession.getState().clock.playing) return;
  c.drainTimer = setTimeout(() => {
    c.drainTimer = null;
    if (c.disposed || !c.activeUtteranceId || !c.endSignaled) return;
    c.sink?.flush();
    finishActiveUtterance(monitor, c);
  }, delayMs);
}

function ensureSink(monitor: DriverMonitor, c: ConsumerPlayback): void {
  if (c.disposed || !c.channel || c.sink || c.sinkPromise) return;
  const channel = c.channel;
  c.sinkPromise = deps
    .createSink(channel, () => handleConsumerDrained(monitor, c))
    .then((sink) => {
      c.sinkPromise = null;
      if (c.disposed) {
        sink.destroy();
        return null;
      }
      c.sink = sink;
      if (c.channel && c.channel !== channel) sink.setChannel(c.channel);
      if (!useSession.getState().clock.playing) sink.pause();
      // If lease became active while sink was initializing, pump buffered chunks now!
      flushActiveUtteranceToSink(monitor, c);
      return sink;
    })
    .catch((err) => {
      c.sinkPromise = null;
      console.warn('[radioMonitor] failed to create playback sink:', err);
      // Release any held/queued lease so a failed sink never deadlocks the channel or leaves stream ducked.
      resetConsumerPlayback(monitor, c);
      publishConsumer(monitor, c);
      return null;
    });
}

function releaseConsumerLease(c: ConsumerPlayback): void {
  if (c.leaseId) {
    const id = c.leaseId;
    c.leaseId = null;
    c.leaseActive = false;
    releaseChannel(id);
  }
}

function resetConsumerPlayback(monitor: DriverMonitor, c: ConsumerPlayback): void {
  clearDrainTimer(c);
  c.drainGraceMs = 0;
  c.sink?.flush();
  c.activeUtteranceId = null;
  c.pendingUtterances = [];
  c.sentChunkIdx = 0;
  c.endSignaled = false;
  c.startedPlaying = false;
  releaseConsumerLease(c);
  gcUtterances(monitor);
}

function finishActiveUtterance(monitor: DriverMonitor, c: ConsumerPlayback): void {
  clearDrainTimer(c);
  c.drainGraceMs = 0;
  c.activeUtteranceId = null;
  c.sentChunkIdx = 0;
  c.endSignaled = false;
  c.startedPlaying = false;
  // Fair turn-taking: release the lease at the end of every utterance so waiting drivers get their turn.
  releaseConsumerLease(c);
  gcUtterances(monitor);
  // If another utterance arrived while playing, request a fresh lease at the back of the FIFO queue.
  pumpConsumerPlayback(monitor, c);
  publishConsumer(monitor, c);
}

function handleConsumerDrained(monitor: DriverMonitor, c: ConsumerPlayback): void {
  if (c.disposed || !c.activeUtteranceId || !c.endSignaled) return;
  finishActiveUtterance(monitor, c);
}

function flushActiveUtteranceToSink(monitor: DriverMonitor, c: ConsumerPlayback): void {
  if (c.disposed || !c.leaseActive || !c.activeUtteranceId) return;
  const buf = monitor.utterances.get(c.activeUtteranceId);
  if (!buf) {
    finishActiveUtterance(monitor, c);
    return;
  }
  if (!c.sink) {
    ensureSink(monitor, c);
    return;
  }

  if (!c.startedPlaying) {
    c.startedPlaying = true;
    c.sink.start();
    if (!useSession.getState().clock.playing) c.sink.pause();
  }

  while (c.sentChunkIdx < buf.chunks.length) {
    const chunk = buf.chunks[c.sentChunkIdx++];
    const audio = c.denoise ? chunk.pcm : chunk.rawPcm;
    if (audio.length > 0) c.sink.pushChunk(audio);
  }

  if (buf.ended && !c.endSignaled) {
    if (buf.totalSamples === 0) {
      // Nothing was buffered for this utterance; release immediately rather than waiting on drained.
      finishActiveUtterance(monitor, c);
      return;
    }
    c.endSignaled = true;
    c.sink.endOfUtterance();
    const bufferedMs = Math.ceil((buf.totalSamples / 16_000) * 1000);
    const watchdogMs = Math.min(75_000, Math.max(4_000, bufferedMs + 4_000));
    armDrainWatchdog(monitor, c, watchdogMs);
  }
}

function pumpConsumerPlayback(monitor: DriverMonitor, c: ConsumerPlayback): void {
  if (c.disposed || !c.enabled || !c.play || !c.channel) {
    if (c.leaseId || c.activeUtteranceId || c.pendingUtterances.length > 0) {
      resetConsumerPlayback(monitor, c);
    }
    return;
  }

  // Pick next utterance if none is currently active/queued for this consumer.
  if (!c.activeUtteranceId) {
    while (c.pendingUtterances.length > 0) {
      const nextId = c.pendingUtterances.shift()!;
      if (monitor.utterances.has(nextId)) {
        c.activeUtteranceId = nextId;
        c.sentChunkIdx = 0;
        c.endSignaled = false;
        c.startedPlaying = false;
        break;
      }
    }
  }

  if (!c.activeUtteranceId) {
    releaseConsumerLease(c);
    return;
  }

  // Ensure a FIFO channel lease exists.
  if (!c.leaseId) {
    const lease = acquireChannel({
      channel: c.channel,
      owner: c.owner,
      label: c.label,
    });
    c.leaseId = lease.id;
    c.leaseActive = lease.state === 'active';
  }

  if (c.leaseActive) {
    flushActiveUtteranceToSink(monitor, c);
  }
}

function handleChannelStateChanged(): void {
  for (const monitor of monitors.values()) {
    let anyChanged = false;
    for (const c of monitor.consumers.values()) {
      if (c.leaseId) {
        const lease = findLease(c.leaseId);
        if (!lease) {
          c.leaseId = null;
          c.leaseActive = false;
          c.activeUtteranceId = null;
          c.startedPlaying = false;
          c.endSignaled = false;
          c.sink?.flush();
          anyChanged = true;
        } else {
          const nowActive = lease.state === 'active';
          if (nowActive && !c.leaseActive) {
            c.leaseActive = true;
            flushActiveUtteranceToSink(monitor, c);
            anyChanged = true;
          } else if (!nowActive && c.leaseActive) {
            c.leaseActive = false;
            anyChanged = true;
          }
        }
      }
      publishConsumer(monitor, c);
    }
    if (anyChanged) publishMonitor(monitor);
  }
}

function handleWorkerEvent(event: RadioWorkerEvent): void {
  if (event.type === 'status') {
    modelStatus = event.status;
    publishAllMonitors();
    return;
  }

  const monitor = [...monitors.values()].find((m) => m.key === event.key);
  if (!monitor) return;

  switch (event.type) {
    case 'speechStart': {
      monitor.workerError = null;
      monitor.speaking = true;
      if (!monitor.utterances.has(event.utteranceId)) {
        monitor.utterances.set(event.utteranceId, {
          id: event.utteranceId,
          chunks: [],
          totalSamples: 0,
          ended: false,
        });
      }
      for (const c of monitor.consumers.values()) {
        if (c.enabled && c.play && c.channel) {
          if (c.activeUtteranceId !== event.utteranceId && !c.pendingUtterances.includes(event.utteranceId)) {
            c.pendingUtterances.push(event.utteranceId);
          }
          pumpConsumerPlayback(monitor, c);
        }
      }
      publishMonitor(monitor);
      break;
    }
    case 'speechAudio': {
      let buf = monitor.utterances.get(event.utteranceId);
      if (!buf) {
        buf = { id: event.utteranceId, chunks: [], totalSamples: 0, ended: false };
        monitor.utterances.set(event.utteranceId, buf);
      }
      if (buf.totalSamples < MAX_UTTERANCE_SAMPLES && event.pcm.length > 0) {
        buf.chunks.push({ pcm: event.pcm, rawPcm: event.rawPcm });
        buf.totalSamples += event.pcm.length;
      }
      for (const c of monitor.consumers.values()) {
        if (c.activeUtteranceId === event.utteranceId && c.leaseActive) {
          flushActiveUtteranceToSink(monitor, c);
        }
      }
      break;
    }
    case 'speechEnd': {
      monitor.speaking = false;
      const buf = monitor.utterances.get(event.utteranceId);
      if (buf) buf.ended = true;
      for (const c of monitor.consumers.values()) {
        if (c.activeUtteranceId === event.utteranceId && c.leaseActive) {
          flushActiveUtteranceToSink(monitor, c);
        }
      }
      gcUtterances(monitor);
      publishMonitor(monitor);
      break;
    }
    case 'level': {
      monitor.speechProb = event.speechProb;
      monitor.voiceRms = event.voiceRms;
      monitor.speaking = event.speaking;
      publishMonitor(monitor);
      break;
    }
    case 'error': {
      monitor.workerError = event.message;
      publishMonitor(monitor);
      break;
    }
  }
}

function anyEnabledConsumer(monitor: DriverMonitor): boolean {
  for (const c of monitor.consumers.values()) if (c.enabled) return true;
  return false;
}

function attachMonitorToStream(monitor: DriverMonitor, handle: StreamHandle | null): void {
  if (monitor.streamHandle === handle) {
    if (handle) {
      monitor.streamStatus = handle.status;
      monitor.streamError = handle.error;
    }
    return;
  }
  monitor.tapGeneration += 1;
  monitor.tap?.detach();
  monitor.tap = null;

  monitor.streamHandle = handle;
  monitor.streamStatus = handle?.status ?? null;
  monitor.streamError = handle?.error ?? null;
  if (!handle) return;

  const gen = monitor.tapGeneration;
  void deps
    .attachTap(handle, (pcm, stereoCorr) => {
      if (monitor.tapGeneration !== gen || !monitor.workerStarted || monitor.streamHandle !== handle) return;
      // Skip audio while stream is syncing or seeking (prevents pre-seek/future audio bleed during staggered seeks).
      if (handle.status !== 'ready' || handle.video?.seeking) return;
      const api = deps.getRadioApi();
      if (!api) return;
      const { clock } = useSession.getState();
      const sd = useSessionData.getState();
      api.pushAudio({
        key: monitor.key,
        pcm,
        stereoCorr,
        clockSec: clock.timeSec,
        playheadMs: sd.state === 'ready' ? sd.playheadMs : null,
        lap: sd.state === 'ready' ? (sd.lapCount?.current ?? null) : null,
      });
    })
    .then((tap) => {
      if (monitor.tapGeneration !== gen) {
        tap.detach();
        return;
      }
      monitor.tap = tap;
    })
    .catch((err) => {
      if (monitor.tapGeneration !== gen) return;
      monitor.workerError = err instanceof Error ? err.message : String(err);
      publishMonitor(monitor);
    });
}

function syncWorkerAndStream(monitor: DriverMonitor): void {
  const active = anyEnabledConsumer(monitor);
  const radioApi = deps.getRadioApi();

  if (!active || !monitor.feedId) {
    teardownMonitorResources(monitor);
    publishMonitor(monitor);
    return;
  }

  // Acquire shared audio source (reuses an open onboard <video> tile if present, else audio-only Shaka fallback).
  if (!monitor.monitorAcquired) {
    const handle = deps.acquireAudioMonitor(monitor.feedId);
    if (!handle) {
      monitor.streamError = 'Could not start onboard audio monitor.';
      publishMonitor(monitor);
      return;
    }
    monitor.monitorAcquired = true;
    attachMonitorToStream(monitor, handle);
  }

  if (!radioApi) return;

  if (!monitor.workerStarted && !monitor.workerStarting) {
    monitor.workerStarting = true;
    const startGen = ++monitor.workerStartGen;
    const isStale = () =>
      monitors.get(monitor.driver) !== monitor ||
      monitor.workerStartGen !== startGen ||
      !monitor.feedId ||
      !anyEnabledConsumer(monitor);

    void radioApi
      .ensureModels()
      .then((status) => {
        modelStatus = status;
        publishMonitor(monitor);
        if (isStale()) {
          monitor.workerStarting = false;
          return false;
        }
        return radioApi
          .startStream({
            key: monitor.key,
            driver: monitor.driver,
          })
          .then(() => true);
      })
      .then((started) => {
        if (!started) return;
        monitor.workerStarting = false;
        if (isStale()) {
          // Only stop this monitor's key if no newer monitor has reused the exact same key.
          const current = monitors.get(monitor.driver);
          if (!current || current.key !== monitor.key || !current.workerStarted) {
            void radioApi.stopStream(monitor.key).catch(() => {});
          }
          return;
        }
        monitor.workerStarted = true;
        monitor.workerError = null;
        publishMonitor(monitor);
      })
      .catch((err) => {
        monitor.workerStarting = false;
        if (isStale()) return;
        monitor.workerError = err instanceof Error ? err.message : String(err);
        publishMonitor(monitor);
      });
  }
}

function teardownMonitorResources(monitor: DriverMonitor): void {
  monitor.tapGeneration += 1;
  monitor.tap?.detach();
  monitor.tap = null;

  if (monitor.monitorAcquired && monitor.feedId) {
    monitor.monitorAcquired = false;
    deps.releaseAudioMonitor(monitor.feedId);
  }
  monitor.streamHandle = null;
  monitor.streamStatus = null;
  monitor.streamError = null;

  if (monitor.workerStarted) {
    monitor.workerStarted = false;
    void deps.getRadioApi()?.stopStream(monitor.key).catch(() => {});
  }
  monitor.workerStartGen += 1;
  monitor.workerStarting = false;
  monitor.speaking = false;
  monitor.speechProb = 0;
  monitor.voiceRms = 0;
  monitor.utterances.clear();
}

function handleSeek(_newClockSec: number): void {
  const api = deps.getRadioApi();
  for (const monitor of monitors.values()) {
    monitor.tap?.reset();
    monitor.workerError = null;
    monitor.speaking = false;
    monitor.speechProb = 0;
    monitor.voiceRms = 0;
    monitor.utterances.clear();
    for (const c of monitor.consumers.values()) {
      resetConsumerPlayback(monitor, c);
    }
    if (monitor.workerStarted && api) {
      void api.resetStream(monitor.key).catch(() => {});
    }
    publishMonitor(monitor);
  }
}

function handlePlayState(playing: boolean): void {
  for (const monitor of monitors.values()) {
    for (const c of monitor.consumers.values()) {
      if (!c.sink || !c.startedPlaying) continue;
      if (playing) {
        c.sink.resume();
        if (c.endSignaled && c.drainGraceMs > 0) armDrainWatchdog(monitor, c, c.drainGraceMs);
      } else {
        c.sink.pause();
        clearDrainTimer(c);
      }
    }
  }
}

function handleSessionClose(): void {
  for (const monitor of monitors.values()) {
    for (const c of monitor.consumers.values()) {
      resetConsumerPlayback(monitor, c);
    }
    teardownMonitorResources(monitor);
    monitor.feedId = null;
    publishMonitor(monitor);
  }
}

function ensureRadioApiSubscription(): void {
  const api = deps.getRadioApi();
  if (!api || api === wiredRadioApi) return;
  radioEventUnsub?.();
  wiredRadioApi = api;
  radioEventUnsub = api.onEvent(handleWorkerEvent);
  void api
    .status()
    .then((status) => {
      modelStatus = status;
      publishAllMonitors();
    })
    .catch(() => {});
}

function ensureGlobalSubscriptions(): void {
  ensureRadioApiSubscription();
  if (wired) return;
  wired = true;

  useAudioChannels.subscribe(() => handleChannelStateChanged());
  useSession.subscribe((state, prev) => {
    if (state.volume !== prev.volume) publishAllMonitors();
    if (state.clock.playing !== prev.clock.playing) handlePlayState(state.clock.playing);
  });
  sessionControl.onSeek(handleSeek);
  sessionControl.onPlayState(handlePlayState);
  sessionControl.onSessionClose(handleSessionClose);
  sessionControl.onAudioMonitorStatus((channelId, status, error) => {
    for (const monitor of monitors.values()) {
      if (monitor.feedId === channelId) {
        monitor.streamStatus = status;
        monitor.streamError = error;
        publishMonitor(monitor);
      }
    }
  });
  sessionControl.onAudioMonitorSource((channelId, handle) => {
    for (const monitor of monitors.values()) {
      if (monitor.feedId === channelId && monitor.monitorAcquired) {
        attachMonitorToStream(monitor, handle);
        publishMonitor(monitor);
      }
    }
  });
}

function getOrCreateMonitor(driver: number, sessionId: number): DriverMonitor {
  let monitor = monitors.get(driver);
  if (monitor && monitor.sessionId === sessionId) return monitor;
  if (monitor) {
    for (const c of monitor.consumers.values()) resetConsumerPlayback(monitor, c);
    teardownMonitorResources(monitor);
    monitors.delete(driver);
  }
  monitor = {
    driver,
    sessionId,
    key: `driver:${sessionId}:${driver}`,
    feedId: onboardFeedForDriver(driver),
    monitorAcquired: false,
    streamHandle: null,
    streamStatus: null,
    streamError: null,
    tap: null,
    tapGeneration: 0,
    workerStarted: false,
    workerStarting: false,
    workerStartGen: 0,
    workerError: null,
    speaking: false,
    speechProb: 0,
    voiceRms: 0,
    utterances: new Map(),
    consumers: new Map(),
  };
  monitors.set(driver, monitor);
  return monitor;
}

/**
 * Registers a consumer on a driver's shared radio monitor.
 * Call `handle.update(...)` when options change, and `handle.release()` on unmount.
 */
export function acquireDriverMonitor(driver: number, options: DriverRadioConsumerOptions): DriverRadioConsumerHandle {
  ensureGlobalSubscriptions();
  const sessionId = useSession.getState().session?.contentId ?? 0;
  const monitor = getOrCreateMonitor(driver, sessionId);
  const id = `radio-consumer-${(nextConsumerId += 1)}`;
  const channel = options.channel === undefined ? TEAM_RADIO_CHANNEL : options.channel;

  const consumer: ConsumerPlayback = {
    id,
    driver,
    owner: options.owner,
    label: options.label,
    channel,
    play: options.play ?? false,
    denoise: options.denoise ?? true,
    enabled: options.enabled ?? true,
    sink: null,
    sinkPromise: null,
    leaseId: null,
    leaseActive: false,
    activeUtteranceId: null,
    pendingUtterances: [],
    sentChunkIdx: 0,
    endSignaled: false,
    startedPlaying: false,
    drainTimer: null,
    drainGraceMs: 0,
    disposed: false,
  };

  monitor.consumers.set(id, consumer);
  consumersById.set(id, consumer);
  syncWorkerAndStream(monitor);
  publishConsumer(monitor, consumer);

  return {
    id,
    update(next) {
      if (consumer.disposed) return;
      const prevChannel = consumer.channel;
      if (next.owner !== undefined) consumer.owner = next.owner;
      if (next.label !== undefined) consumer.label = next.label;
      if (next.channel !== undefined) consumer.channel = next.channel;
      if (next.play !== undefined) consumer.play = next.play;
      if (next.denoise !== undefined) consumer.denoise = next.denoise;
      if (next.enabled !== undefined) consumer.enabled = next.enabled;

      if (consumer.channel !== prevChannel) {
        if (consumer.channel && consumer.sink) consumer.sink.setChannel(consumer.channel);
        resetConsumerPlayback(monitor, consumer);
      } else if (!consumer.enabled || !consumer.play || !consumer.channel) {
        resetConsumerPlayback(monitor, consumer);
      }

      syncWorkerAndStream(monitor);
      publishConsumer(monitor, consumer);
    },
    release() {
      if (consumer.disposed) return;
      consumer.disposed = true;
      resetConsumerPlayback(monitor, consumer);
      consumer.sink?.destroy();
      consumer.sink = null;
      monitor.consumers.delete(id);
      consumersById.delete(id);
      useRadioConsumerStore.setState((state) => {
        if (!(id in state.snapshots)) return state;
        const snapshots = { ...state.snapshots };
        delete snapshots[id];
        return { snapshots };
      });
      if (monitor.consumers.size === 0) {
        teardownMonitorResources(monitor);
        monitors.delete(monitor.driver);
      } else {
        syncWorkerAndStream(monitor);
      }
    },
  };
}

/** Test-only helper to inject fake radio IPC/WebAudio/stream dependencies and reset module state. */
export function __resetRadioMonitorForTest(overrides?: Partial<RadioMonitorDeps>): void {
  for (const monitor of monitors.values()) {
    for (const c of monitor.consumers.values()) {
      c.disposed = true;
      resetConsumerPlayback(monitor, c);
      c.sink?.destroy();
    }
    teardownMonitorResources(monitor);
  }
  monitors.clear();
  consumersById.clear();
  nextConsumerId = 0;
  modelStatus = { ...INITIAL_RADIO_MODEL_STATUS };
  useRadioConsumerStore.setState({ snapshots: {} });
  radioEventUnsub?.();
  radioEventUnsub = null;
  wiredRadioApi = null;
  deps = { ...DEFAULT_DEPS, ...overrides };
  ensureGlobalSubscriptions();
}

export function __triggerSeekForTest(clockSec: number): void {
  handleSeek(clockSec);
}

export function __triggerPlayStateForTest(playing: boolean): void {
  handlePlayState(playing);
}
