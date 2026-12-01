import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Channel, SessionInfo } from '../../shared/api';
import type { RadioApi, RadioModelStatus, RadioWorkerEvent } from '../../shared/radio';
import type { DriverEntry, SessionDataView } from '@omfv/contracts/session';
import type { RadioPlaybackSink } from './radio-audio-graph';
import type { StreamHandle, StreamOptions, StreamStatus } from './stream';

const createdHandles: FakeStreamHandle[] = [];

class FakeStreamHandle {
  status: StreamStatus = 'resolving';
  error: string | null = null;
  destroyed = false;
  readonly audioOnly: boolean;
  readonly video: {
    muted: boolean;
    volume: number;
    currentTime: number;
    seeking: boolean;
    paused: boolean;
    readyState: number;
    playbackRate: number;
    duration: number;
    seekable: { length: number; start(i: number): number; end(i: number): number };
    play(): Promise<void>;
    pause(): void;
    remove(): void;
  };
  readonly media: HTMLMediaElement;
  private gate: ((branchGain: number) => void) | null = null;
  private gateCleanup: (() => void) | null = null;

  constructor(
    readonly id: string,
    readonly channel: Channel,
    private readonly options: StreamOptions,
  ) {
    this.audioOnly = options.audioOnly === true;
    this.video = {
      muted: true,
      volume: 1,
      currentTime: 0,
      seeking: false,
      paused: false,
      readyState: 4,
      playbackRate: 1,
      duration: 5000,
      seekable: { length: 1, start: () => 0, end: () => 5000 },
      play: async () => {},
      pause() {},
      remove() {},
    };
    this.media = this.video as unknown as HTMLMediaElement;
    createdHandles.push(this);
  }

  wallClockMs(): number | null {
    return null;
  }

  seekRange(): { start: number; end: number } | null {
    return { start: 0, end: 5000 };
  }

  isLive(): boolean {
    return false;
  }

  get hasMedia(): boolean {
    return this.status === 'syncing' || this.status === 'ready';
  }

  setAudioOutputGate(gate: ((branchGain: number) => void) | null, cleanup?: (() => void) | null): void {
    this.gate = gate;
    if (cleanup !== undefined) this.gateCleanup = cleanup;
  }

  setAudioOutput(heard: boolean, effectiveVolume: number, streamBranchGain: number): void {
    if (this.audioOnly) return;
    if (this.gate) {
      this.video.muted = false;
      this.video.volume = 1;
      this.gate(heard ? streamBranchGain : 0);
    } else {
      this.video.muted = !heard;
      this.video.volume = effectiveVolume;
    }
  }

  start(): void {}

  setStatusForTest(status: StreamStatus, error: string | null = null): void {
    this.status = status;
    this.error = error;
    this.options.onChange();
  }

  markSyncing(): void {
    if (this.status === 'ready') this.setStatusForTest('syncing');
  }

  markReady(): void {
    this.setStatusForTest('ready');
  }

  destroy(): void {
    this.destroyed = true;
    this.gate = null;
    const cleanup = this.gateCleanup;
    this.gateCleanup = null;
    cleanup?.();
  }
}

vi.mock('shaka-player/dist/shaka-player.compiled-es2021', () => ({ default: {} }));
vi.mock('./stream', () => ({
  LIVE_EDGE_OFFSET_SEC: 8,
  LIVE_START_MARGIN_SEC: 3,
  StreamHandle: FakeStreamHandle,
}));
vi.mock('./session-data', async (orig) => {
  const actual = await orig<typeof import('./session-data')>();
  return {
    ...actual,
    openSessionData: () => ({ update() {}, destroy() {}, videoTimeOf: () => null }),
  };
});

const { resetAudioChannels, TEAM_RADIO_CHANNEL, useAudioChannels } = await import('./audio-channels');
const { closeSession, openSession, sessionControl, useSession } = await import('./session');
const { useSessionData } = await import('./session-data');
const {
  __resetRadioMonitorForTest,
  __triggerPlayStateForTest,
  __triggerSeekForTest,
  MAX_LISTENED_DRIVERS,
  acquireDriverMonitor,
  replayUtterance,
  skipChannel,
  useRadioConsumerStore,
  useRadioDrivers,
} = await import('./radio-monitor');

const READY_STATUS: RadioModelStatus = {
  state: 'ready',
  vadReady: true,
  downloadingModel: null,
  progress: null,
  detail: null,
  error: null,
};

interface FakeSink extends RadioPlaybackSink {
  pushed: Float32Array[];
  startedCount: number;
  paused: boolean;
  endedCount: number;
  flushedCount: number;
  destroyed: boolean;
  drain(): void;
}

const onboard = (code: string, driverName: string, team: string, number: number): Channel => ({
  id: `100:${number}`,
  contentId: 100,
  channelId: number,
  kind: 'onboard',
  label: code,
  title: code,
  driverName,
  driverCode: code,
  team,
  number,
});

const channels: Channel[] = [
  { id: '100:1', contentId: 100, channelId: 1, kind: 'main', label: 'F1 LIVE', title: 'F1 LIVE' },
  onboard('HAM', 'Lewis Hamilton', 'Ferrari', 44),
  onboard('LEC', 'Charles Leclerc', 'Ferrari', 16),
  onboard('VER', 'Max Verstappen', 'Red Bull Racing', 3),
];

const roster: DriverEntry[] = [
  {
    driver_number: 44,
    name_acronym: 'HAM',
    first_name: 'Lewis',
    last_name: 'Hamilton',
    full_name: 'Lewis HAMILTON',
    broadcast_name: 'L HAMILTON',
    team_name: 'Ferrari',
    team_colour: 'E80020',
    headshot_url: null,
    country_code: 'GBR',
  },
  {
    driver_number: 16,
    name_acronym: 'LEC',
    first_name: 'Charles',
    last_name: 'Leclerc',
    full_name: 'Charles LECLERC',
    broadcast_name: 'C LECLERC',
    team_name: 'Ferrari',
    team_colour: 'E80020',
    headshot_url: null,
    country_code: 'MON',
  },
  {
    driver_number: 3,
    name_acronym: 'VER',
    first_name: 'Max',
    last_name: 'Verstappen',
    full_name: 'Max VERSTAPPEN',
    broadcast_name: 'M VERSTAPPEN',
    team_name: 'Red Bull Racing',
    team_colour: '3671C6',
    headshot_url: null,
    country_code: 'NED',
  },
];

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

let emitWorkerEvent: (event: RadioWorkerEvent) => void;
let radioApi: RadioApi;
let sinks: FakeSink[];
let acquiredFeeds: string[];
let releasedFeeds: string[];
let tapAttachedCount: number;
let tapResetCount: number;
let startStreamCalls: Parameters<RadioApi['startStream']>[0][];
let stopStreamCalls: string[];
let resetStreamCalls: string[];
let ensureModelCallCount: number;
let replayAudio: Float32Array | null;

function snapshot(id: string) {
  return useRadioConsumerStore.getState().snapshots[id];
}

beforeEach(() => {
  resetAudioChannels();
  sinks = [];
  acquiredFeeds = [];
  releasedFeeds = [];
  tapAttachedCount = 0;
  tapResetCount = 0;
  startStreamCalls = [];
  stopStreamCalls = [];
  resetStreamCalls = [];
  ensureModelCallCount = 0;
  replayAudio = null;

  const listeners = new Set<(event: RadioWorkerEvent) => void>();
  emitWorkerEvent = (event) => {
    for (const cb of listeners) cb(event);
  };

  radioApi = {
    status: vi.fn(async () => READY_STATUS),
    ensureModels: vi.fn(async () => {
      ensureModelCallCount += 1;
      return READY_STATUS;
    }),
    startStream: vi.fn(async (args) => {
      startStreamCalls.push(args);
    }),
    stopStream: vi.fn(async (key) => {
      stopStreamCalls.push(key);
    }),
    resetStream: vi.fn(async (key) => {
      resetStreamCalls.push(key);
    }),
    pushAudio: vi.fn(),
    utteranceAudio: vi.fn(async () => replayAudio),
    onEvent: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };

  useSession.setState({
    session: { contentId: 100, title: 'Las Vegas GP', type: 'race', status: 'replay', year: 2026 } as SessionInfo,
    channels,
    streams: {},
    audioVideoId: null,
    volume: 1,
    clock: { timeSec: 500, playing: true, buffering: false, live: false, start: 0, end: 5000, atLiveEdge: false, wallClockMs: null },
  });
  useSessionData.setState({ state: 'ready', drivers: roster, playheadMs: 1_700_000_000_000, lapCount: { current: 18, total: 50 }, tables: [] } as unknown as SessionDataView, true);

  __resetRadioMonitorForTest({
    getRadioApi: () => radioApi,
    acquireAudioMonitor: (feedId) => {
      acquiredFeeds.push(feedId);
      return {
        id: `a-${feedId}`,
        status: 'ready',
        error: null,
        media: {} as HTMLMediaElement,
      } as unknown as StreamHandle;
    },
    releaseAudioMonitor: (feedId) => {
      releasedFeeds.push(feedId);
    },
    attachTap: async () => {
      tapAttachedCount += 1;
      return {
        reset: () => {
          tapResetCount += 1;
        },
        detach: () => {},
      };
    },
    createSink: async (_channel, onDrained) => {
      const sink: FakeSink = {
        pushed: [],
        startedCount: 0,
        paused: false,
        endedCount: 0,
        flushedCount: 0,
        destroyed: false,
        pushChunk(pcm) {
          this.pushed.push(pcm);
        },
        start() {
          this.startedCount += 1;
          this.paused = false;
        },
        pause() {
          this.paused = true;
        },
        resume() {
          this.paused = false;
        },
        endOfUtterance() {
          this.endedCount += 1;
        },
        flush() {
          this.flushedCount += 1;
        },
        setChannel() {},
        setLocalMuted() {},
        destroy() {
          this.destroyed = true;
        },
        drain() {
          onDrained();
        },
      };
      sinks.push(sink);
      return sink;
    },
  });
});

afterEach(() => {
  __resetRadioMonitorForTest();
  resetAudioChannels();
});

describe('radioMonitor', () => {
  it('shares ONE audio-only stream & worker pipeline across multiple consumers for the same driver', async () => {
    const audioTile = acquireDriverMonitor(44, { owner: 'tile-1', label: 'HAM', play: true });
    await flushMicrotasks();

    expect(acquiredFeeds).toEqual(['100:44']);
    expect(tapAttachedCount).toBe(1);
    expect(ensureModelCallCount).toBe(1);
    expect(startStreamCalls).toEqual([{ key: 'driver:100:44', driver: 44 }]);

    // Add a silent detector consumer for the same driver -> reuses stream & worker!
    const detectorTile = acquireDriverMonitor(44, { owner: 'tile-2', label: 'HAM', play: false, channel: null });
    await flushMicrotasks();

    expect(acquiredFeeds).toEqual(['100:44']);
    expect(tapAttachedCount).toBe(1);
    expect(startStreamCalls).toHaveLength(1);

    // Release detector tile -> audio tile keeps stream running
    detectorTile.release();
    await flushMicrotasks();
    expect(releasedFeeds).toEqual([]);
    expect(stopStreamCalls).toEqual([]);

    // Release last consumer -> tears down stream and stops worker
    audioTile.release();
    await flushMicrotasks();
    expect(releasedFeeds).toEqual(['100:44']);
    expect(stopStreamCalls).toEqual(['driver:100:44']);
  });

  it('plays immediately on free channel, buffers a second driver while queued, and catches up seamlessly on handoff', async () => {
    const ham = acquireDriverMonitor(44, { owner: 'tile-ham', label: 'HAM', play: true, channel: TEAM_RADIO_CHANNEL });
    const ver = acquireDriverMonitor(3, { owner: 'tile-ver', label: 'VER', play: true, channel: TEAM_RADIO_CHANNEL });
    await flushMicrotasks();

    // HAM starts talking -> immediately acquires active lease and plays live chunks!
    const hamChunk1 = new Float32Array([0.1, 0.2]);
    const hamChunk2 = new Float32Array([0.3, 0.4]);
    emitWorkerEvent({ type: 'speechStart', key: 'driver:100:44', driver: 44, utteranceId: 'u-ham-1', clockSec: 500, playheadMs: null, lap: 18 });
    await flushMicrotasks();

    expect(snapshot(ham.id)).toMatchObject({ status: 'speaking', playing: true, queued: false, queuePosition: 0 });
    expect(useAudioChannels.getState().channels[TEAM_RADIO_CHANNEL].active?.owner).toBe('tile-ham');

    emitWorkerEvent({ type: 'speechAudio', key: 'driver:100:44', driver: 44, utteranceId: 'u-ham-1', pcm: hamChunk1, rawPcm: hamChunk1 });
    emitWorkerEvent({ type: 'speechAudio', key: 'driver:100:44', driver: 44, utteranceId: 'u-ham-1', pcm: hamChunk2, rawPcm: hamChunk2 });
    expect(sinks[0].startedCount).toBe(1);
    expect(sinks[0].pushed).toHaveLength(2);

    // While HAM is talking, VER also talks and even finishes speaking before HAM ends!
    const verChunk1 = new Float32Array([0.5, 0.6]);
    const verChunk2 = new Float32Array([0.7, 0.8]);
    emitWorkerEvent({ type: 'speechStart', key: 'driver:100:3', driver: 3, utteranceId: 'u-ver-1', clockSec: 501, playheadMs: null, lap: 18 });
    emitWorkerEvent({ type: 'speechAudio', key: 'driver:100:3', driver: 3, utteranceId: 'u-ver-1', pcm: verChunk1, rawPcm: verChunk1 });
    emitWorkerEvent({ type: 'speechAudio', key: 'driver:100:3', driver: 3, utteranceId: 'u-ver-1', pcm: verChunk2, rawPcm: verChunk2 });
    emitWorkerEvent({ type: 'speechEnd', key: 'driver:100:3', driver: 3, utteranceId: 'u-ver-1', clockSec: 503, playheadMs: null });
    await flushMicrotasks();

    // VER must stay queued (not playing yet, no sink started yet)
    expect(snapshot(ver.id)).toMatchObject({ status: 'queued', playing: false, queued: true, queuePosition: 1 });
    expect(sinks).toHaveLength(1); // Only HAM created a playback sink so far

    // HAM finishes speaking -> signals endOfUtterance, keeps lease until audio worklet drains!
    emitWorkerEvent({ type: 'speechEnd', key: 'driver:100:44', driver: 44, utteranceId: 'u-ham-1', clockSec: 504, playheadMs: null });
    expect(sinks[0].endedCount).toBe(1);
    expect(useAudioChannels.getState().channels[TEAM_RADIO_CHANNEL].active?.owner).toBe('tile-ham');

    // HAM sink drains -> releases lease -> VER promotes immediately and plays BOTH buffered chunks from chunk 0!
    sinks[0].drain();
    await flushMicrotasks();

    expect(snapshot(ham.id)).toMatchObject({ status: 'listening', playing: false, queued: false, queuePosition: null });
    expect(snapshot(ver.id)).toMatchObject({ status: 'speaking', playing: true, queued: false, queuePosition: 0 });
    expect(useAudioChannels.getState().channels[TEAM_RADIO_CHANNEL].active?.owner).toBe('tile-ver');
    expect(sinks).toHaveLength(2);
    expect(sinks[1].startedCount).toBe(1);
    expect(sinks[1].pushed).toEqual([verChunk1, verChunk2]);
    expect(sinks[1].endedCount).toBe(1);

    // VER drains -> channel becomes idle
    sinks[1].drain();
    await flushMicrotasks();
    expect(useAudioChannels.getState().channels[TEAM_RADIO_CHANNEL].active).toBeNull();
    expect(snapshot(ver.id)).toMatchObject({ status: 'listening', playing: false, queued: false });

    ham.release();
    ver.release();
  });

  it('pauses/resumes active sink with session playback and flushes sinks + resets worker on seek', async () => {
    const tile = acquireDriverMonitor(44, { owner: 'tile-1', play: true, channel: TEAM_RADIO_CHANNEL });
    await flushMicrotasks();

    emitWorkerEvent({ type: 'speechStart', key: 'driver:100:44', driver: 44, utteranceId: 'u1', clockSec: 100, playheadMs: 1000, lap: 5 });
    emitWorkerEvent({ type: 'speechAudio', key: 'driver:100:44', driver: 44, utteranceId: 'u1', pcm: new Float32Array([0.2, 0.3]), rawPcm: new Float32Array([0.4, 0.5]) });
    await flushMicrotasks();

    // Pause pauses active sink and ends the message in progress there, resume resumes the sink
    __triggerPlayStateForTest(false);
    expect(sinks[0].paused).toBe(true);
    expect(resetStreamCalls).toEqual(['driver:100:44']);
    expect(useAudioChannels.getState().channels[TEAM_RADIO_CHANNEL].active).not.toBeNull();
    __triggerPlayStateForTest(true);
    expect(sinks[0].paused).toBe(false);

    // Seek flushes sink, releases lease, and resets worker denoiser/VAD
    __triggerSeekForTest(150);
    expect(tapResetCount).toBe(2);
    expect(sinks[0].flushedCount).toBeGreaterThanOrEqual(1);
    expect(resetStreamCalls).toEqual(['driver:100:44', 'driver:100:44']);
    expect(useAudioChannels.getState().channels[TEAM_RADIO_CHANNEL].active).toBeNull();

    tile.release();
  });

  it('reports no_onboard when driver has no onboard feed in session', async () => {
    const missing = acquireDriverMonitor(99, { owner: 'tile-99', play: true });
    await flushMicrotasks();
    expect(snapshot(missing.id).status).toBe('no_onboard');
    expect(acquiredFeeds).toEqual([]);
    expect(startStreamCalls).toEqual([]);
    missing.release();
  });

  it('fairly alternates turns when driver A starts a second utterance while driver B is queued, and honors denoise=false', async () => {
    const ham = acquireDriverMonitor(44, { owner: 'tile-ham', label: 'HAM', play: true, denoise: false, channel: TEAM_RADIO_CHANNEL });
    const ver = acquireDriverMonitor(3, { owner: 'tile-ver', label: 'VER', play: true, denoise: true, channel: TEAM_RADIO_CHANNEL });
    await flushMicrotasks();

    const hamRaw1 = new Float32Array([0.9, 0.9]);
    const hamDenoised1 = new Float32Array([0.1, 0.1]);
    const hamRaw2 = new Float32Array([0.8, 0.8]);
    const verDenoised1 = new Float32Array([0.2, 0.2]);

    // HAM utterance 1 active
    emitWorkerEvent({ type: 'speechStart', key: 'driver:100:44', driver: 44, utteranceId: 'u-ham-1', clockSec: 500, playheadMs: null, lap: 18 });
    emitWorkerEvent({ type: 'speechAudio', key: 'driver:100:44', driver: 44, utteranceId: 'u-ham-1', pcm: hamDenoised1, rawPcm: hamRaw1 });
    emitWorkerEvent({ type: 'speechEnd', key: 'driver:100:44', driver: 44, utteranceId: 'u-ham-1', clockSec: 502, playheadMs: null });
    await flushMicrotasks();

    // denoise=false pushed rawPcm, not denoised pcm
    expect(sinks[0].pushed).toEqual([hamRaw1]);

    // VER queues while HAM u1 is still draining
    emitWorkerEvent({ type: 'speechStart', key: 'driver:100:3', driver: 3, utteranceId: 'u-ver-1', clockSec: 501, playheadMs: null, lap: 18 });
    emitWorkerEvent({ type: 'speechAudio', key: 'driver:100:3', driver: 3, utteranceId: 'u-ver-1', pcm: verDenoised1, rawPcm: hamRaw1 });
    emitWorkerEvent({ type: 'speechEnd', key: 'driver:100:3', driver: 3, utteranceId: 'u-ver-1', clockSec: 503, playheadMs: null });

    // HAM also starts utterance 2 before u1 finishes draining!
    emitWorkerEvent({ type: 'speechStart', key: 'driver:100:44', driver: 44, utteranceId: 'u-ham-2', clockSec: 502.5, playheadMs: null, lap: 18 });
    emitWorkerEvent({ type: 'speechAudio', key: 'driver:100:44', driver: 44, utteranceId: 'u-ham-2', pcm: hamDenoised1, rawPcm: hamRaw2 });
    emitWorkerEvent({ type: 'speechEnd', key: 'driver:100:44', driver: 44, utteranceId: 'u-ham-2', clockSec: 504, playheadMs: null });

    // HAM u1 finishes draining -> VER MUST go next (fair turn-taking), HAM u2 queues behind VER!
    sinks[0].drain();
    await flushMicrotasks();

    expect(useAudioChannels.getState().channels[TEAM_RADIO_CHANNEL].active?.owner).toBe('tile-ver');
    expect(useAudioChannels.getState().channels[TEAM_RADIO_CHANNEL].queue.map((q) => q.owner)).toEqual(['tile-ham']);
    expect(sinks[1].pushed).toEqual([verDenoised1]);

    // VER drains -> HAM u2 promotes and plays!
    sinks[1].drain();
    await flushMicrotasks();

    expect(useAudioChannels.getState().channels[TEAM_RADIO_CHANNEL].active?.owner).toBe('tile-ham');
    expect(sinks[0].pushed).toEqual([hamRaw1, hamRaw2]);

    sinks[0].drain();
    await flushMicrotasks();
    expect(useAudioChannels.getState().channels[TEAM_RADIO_CHANNEL].active).toBeNull();

    ham.release();
    ver.release();
  });

  describe('local stream multiplexing & dynamic handoff', () => {
    beforeEach(async () => {
      vi.useFakeTimers();
      createdHandles.length = 0;
      (globalThis as { window?: unknown }).window = { omfv: { f1tv: { channels: async () => channels }, radio: radioApi } };
      await openSession({ contentId: 100, title: 'Las Vegas GP', type: 'race', status: 'replay', year: 2026 } as SessionInfo);
    });

    afterEach(() => {
      __resetRadioMonitorForTest();
      closeSession();
      vi.useRealTimers();
    });

    it('reuses an existing non-quiet onboard video StreamHandle (0 extra F1 TV streams) and gates its stream output cleanly', async () => {
      const tappedHandles: StreamHandle[] = [];
      const detachedHandles: StreamHandle[] = [];
      const gateLevels: number[] = [];

      __resetRadioMonitorForTest({
        getRadioApi: () => radioApi,
        acquireAudioMonitor: (feedId) => sessionControl.acquireAudioMonitor(feedId),
        releaseAudioMonitor: (feedId) => sessionControl.releaseAudioMonitor(feedId),
        attachTap: async (handle) => {
          tappedHandles.push(handle);
          if (!handle.audioOnly) {
            handle.setAudioOutputGate((g) => gateLevels.push(g));
            handle.video.muted = false;
            handle.video.volume = 1;
          }
          return {
            reset: () => {},
            detach: () => detachedHandles.push(handle),
          };
        },
      });

      // Open HAM onboard video tile FIRST
      const videoHandle = sessionControl.acquire('100:44', { tile: 'tile-video-ham' }) as unknown as FakeStreamHandle;
      videoHandle.markReady();
      expect(createdHandles).toHaveLength(1);
      expect(createdHandles[0].audioOnly).toBe(false);

      // Now open HAM radio tile -> MUST reuse existing videoHandle with ZERO extra StreamHandle created!
      const radioTile = acquireDriverMonitor(44, { owner: 'tile-radio-ham', label: 'HAM', play: true });
      await flushMicrotasks();

      expect(createdHandles).toHaveLength(1);
      expect(tappedHandles).toEqual([videoHandle]);

      // Verify stream audio gate keeps DOM video unmuted (for PCM tap) while gating output volume
      sessionControl.setAudio(videoHandle.id);
      expect(videoHandle.video.muted).toBe(false);
      expect(videoHandle.video.volume).toBe(1);
      expect(gateLevels.at(-1)).toBe(1);

      // Mute stream channel (setAudio(null)) -> gate drops to 0, DOM element STILL muted=false so tap keeps getting PCM!
      sessionControl.setAudio(null);
      expect(videoHandle.video.muted).toBe(false);
      expect(gateLevels.at(-1)).toBe(0);

      // Closing radio tile detaches tap without destroying the user's video tile!
      radioTile.release();
      expect(detachedHandles).toEqual([videoHandle]);
      expect(videoHandle.destroyed).toBe(false);
    });

    it('hands off seamlessly from audio-only fallback -> ready video tile -> audio-only fallback when video closes', async () => {
      const tappedHandles: StreamHandle[] = [];
      const detachedHandles: StreamHandle[] = [];

      __resetRadioMonitorForTest({
        getRadioApi: () => radioApi,
        acquireAudioMonitor: (feedId) => sessionControl.acquireAudioMonitor(feedId),
        releaseAudioMonitor: (feedId) => sessionControl.releaseAudioMonitor(feedId),
        attachTap: async (handle) => {
          tappedHandles.push(handle);
          return {
            reset: () => {},
            detach: () => detachedHandles.push(handle),
          };
        },
      });

      // 1. Radio tile opens with NO video tile -> creates 1 audio-only fallback StreamHandle
      const radioTile = acquireDriverMonitor(44, { owner: 'tile-radio-ham', label: 'HAM', play: true });
      await flushMicrotasks();

      expect(createdHandles).toHaveLength(1);
      const fallback1 = createdHandles[0];
      expect(fallback1.audioOnly).toBe(true);
      expect(tappedHandles).toEqual([fallback1]);
      expect(startStreamCalls).toHaveLength(1);

      // 2. User opens HAM video tile (still 'resolving') -> fallback1 stays active (zero gap!)
      const videoHandle = sessionControl.acquire('100:44', { tile: 'tile-video-ham' }) as unknown as FakeStreamHandle;
      expect(videoHandle.audioOnly).toBe(false);
      expect(fallback1.destroyed).toBe(false);
      expect(tappedHandles).toEqual([fallback1]);

      // 3. Video tile becomes 'ready' -> seamless handoff to videoHandle, fallback1 destroyed, worker NOT restarted!
      videoHandle.markReady();
      await flushMicrotasks();

      expect(fallback1.destroyed).toBe(true);
      expect(detachedHandles).toEqual([fallback1]);
      expect(tappedHandles).toEqual([fallback1, videoHandle]);
      expect(stopStreamCalls).toEqual([]);
      expect(startStreamCalls).toHaveLength(1);

      // 4. User closes HAM video tile -> seamless fallback to a new audio-only StreamHandle!
      sessionControl.release(videoHandle as unknown as StreamHandle);
      vi.advanceTimersByTime(1);
      await flushMicrotasks();

      expect(videoHandle.destroyed).toBe(true);
      expect(createdHandles).toHaveLength(3);
      const fallback2 = createdHandles[2];
      expect(fallback2.audioOnly).toBe(true);
      expect(fallback2.destroyed).toBe(false);
      expect(detachedHandles).toEqual([fallback1, videoHandle]);
      expect(tappedHandles).toEqual([fallback1, videoHandle, fallback2]);
      expect(stopStreamCalls).toEqual([]);

      // 5. Radio tile closes -> fallback2 destroyed and worker stopped
      radioTile.release();
      await flushMicrotasks();
      expect(fallback2.destroyed).toBe(true);
      expect(stopStreamCalls).toEqual(['driver:100:44']);
    });

    it('does not spawn a duplicate audio-only fallback during same-tick video release -> re-adopt (letGo race)', async () => {
      __resetRadioMonitorForTest({
        getRadioApi: () => radioApi,
        acquireAudioMonitor: (feedId) => sessionControl.acquireAudioMonitor(feedId),
        releaseAudioMonitor: (feedId) => sessionControl.releaseAudioMonitor(feedId),
        attachTap: async () => ({ reset: () => {}, detach: () => {} }),
      });

      const videoHandle = sessionControl.acquire('100:44', { tile: 'tile-video-ham' }) as unknown as FakeStreamHandle;
      videoHandle.markReady();
      const radioTile = acquireDriverMonitor(44, { owner: 'tile-radio-ham', label: 'HAM', play: true });
      await flushMicrotasks();
      expect(createdHandles).toHaveLength(1);

      // Release video (moves into letGo for 0ms), trigger another stream publish mid-tick, then re-acquire same feed!
      sessionControl.release(videoHandle as unknown as StreamHandle);
      const otherVideo = sessionControl.acquire('100:3', { tile: 'tile-video-ver' }) as unknown as FakeStreamHandle;
      const adopted = sessionControl.acquire('100:44', { tile: 'tile-video-ham' }) as unknown as FakeStreamHandle;
      vi.advanceTimersByTime(1);
      await flushMicrotasks();

      expect(adopted).toBe(videoHandle);
      expect(otherVideo.audioOnly).toBe(false);
      // Zero audio-only fallbacks were ever created!
      expect(createdHandles.filter((h) => h.audioOnly)).toHaveLength(0);

      radioTile.release();
    });

    it('releases channel lease on createSink failure, releases stuck drain via watchdog, clears transient workerError, and blocks pre-seek audio bleed', async () => {
      let capturedOnChunk: ((pcm: Float32Array, stereoCorr: number) => void) | null = null;
      let sinkShouldFail = true;
      let audioCleanupCalled = false;

      __resetRadioMonitorForTest({
        getRadioApi: () => radioApi,
        acquireAudioMonitor: (feedId) => sessionControl.acquireAudioMonitor(feedId),
        releaseAudioMonitor: (feedId) => sessionControl.releaseAudioMonitor(feedId),
        attachTap: async (handle, onChunk) => {
          capturedOnChunk = onChunk;
          if (!handle.audioOnly) {
            handle.setAudioOutputGate(() => {}, () => {
              audioCleanupCalled = true;
            });
          }
          return { reset: () => {}, detach: () => {} };
        },
        createSink: async (_channel, onDrained) => {
          if (sinkShouldFail) throw new Error('AudioContext failed');
          const sink: FakeSink = {
            pushed: [],
            startedCount: 0,
            paused: false,
            endedCount: 0,
            flushedCount: 0,
            destroyed: false,
            pushChunk(pcm) { this.pushed.push(pcm); },
            start() { this.startedCount += 1; },
            pause() { this.paused = true; },
            resume() { this.paused = false; },
            endOfUtterance() { this.endedCount += 1; },
            flush() { this.flushedCount += 1; },
            setChannel() {},
            setLocalMuted() {},
            destroy() { this.destroyed = true; },
            drain() { onDrained(); },
          };
          sinks.push(sink);
          return sink;
        },
      });

      const videoHandle = sessionControl.acquire('100:44', { tile: 'tile-video-ham' }) as unknown as FakeStreamHandle;
      videoHandle.markReady();
      const radioTile = acquireDriverMonitor(44, { owner: 'tile-radio-ham', label: 'HAM', play: true });
      await flushMicrotasks();

      useSession.setState({ clock: { ...useSession.getState().clock, playing: true } });
      // 1. Pre-seek bleed guard: while syncing or video.seeking, onChunk MUST NOT call pushAudio
      videoHandle.markSyncing();
      capturedOnChunk!(new Float32Array([0.5]), 0.9);
      expect(radioApi.pushAudio).not.toHaveBeenCalled();

      videoHandle.markReady();
      videoHandle.video.seeking = true;
      capturedOnChunk!(new Float32Array([0.5]), 0.9);
      expect(radioApi.pushAudio).not.toHaveBeenCalled();

      videoHandle.video.seeking = false;
      capturedOnChunk!(new Float32Array([0.5]), 0.9);
      expect(radioApi.pushAudio).toHaveBeenCalledTimes(1);

      // A paused stream is silence, and the detector isn't fed it.
      useSession.setState({ clock: { ...useSession.getState().clock, playing: false } });
      capturedOnChunk!(new Float32Array([0.5]), 0.9);
      expect(radioApi.pushAudio).toHaveBeenCalledTimes(1);
      useSession.setState({ clock: { ...useSession.getState().clock, playing: true } });

      // 2. createSink failure MUST immediately release the channel lease (no deadlock!)
      emitWorkerEvent({ type: 'speechStart', key: 'driver:100:44', driver: 44, utteranceId: 'u-fail', clockSec: 500, playheadMs: null, lap: 18 });
      await flushMicrotasks();
      expect(useAudioChannels.getState().channels[TEAM_RADIO_CHANNEL].active).toBeNull();
      emitWorkerEvent({ type: 'speechEnd', key: 'driver:100:44', driver: 44, utteranceId: 'u-fail', clockSec: 501, playheadMs: null });

      // 3. Transient workerError clears on speechStart / seek
      emitWorkerEvent({ type: 'error', key: 'driver:100:44', driver: 44, message: 'transient glitch' });
      expect(snapshot(radioTile.id).status).toBe('error');
      sinkShouldFail = false;
      emitWorkerEvent({ type: 'speechStart', key: 'driver:100:44', driver: 44, utteranceId: 'u-stuck', clockSec: 505, playheadMs: null, lap: 18 });
      expect(snapshot(radioTile.id).error).toBeNull();
      expect(snapshot(radioTile.id).status).toBe('speaking');

      // 4. Drain watchdog releases lease if AudioWorklet never posts 'drained'
      emitWorkerEvent({ type: 'speechAudio', key: 'driver:100:44', driver: 44, utteranceId: 'u-stuck', pcm: new Float32Array(1600), rawPcm: new Float32Array(1600) });
      emitWorkerEvent({ type: 'speechEnd', key: 'driver:100:44', driver: 44, utteranceId: 'u-stuck', clockSec: 506, playheadMs: null });
      await flushMicrotasks();
      expect(useAudioChannels.getState().channels[TEAM_RADIO_CHANNEL].active?.owner).toBe('tile-radio-ham');
      // Advance past watchdog timeout (4.1s) without calling sink.drain() -> lease MUST auto-release!
      vi.advanceTimersByTime(5000);
      expect(useAudioChannels.getState().channels[TEAM_RADIO_CHANNEL].active).toBeNull();

      // 5. Destroying tapped video invokes Web Audio cleanup callback (no masterGain leak)
      radioTile.release();
      sessionControl.release(videoHandle as unknown as StreamHandle);
      vi.advanceTimersByTime(1);
      expect(audioCleanupCalled).toBe(true);
    });
  });
});

describe('radioMonitor: policies, rows, the cap and replay', () => {
  const start = (driver: number, id: string, clockSec = 500, rowId: string | null = null) =>
    emitWorkerEvent({ type: 'speechStart', key: `driver:100:${driver}`, driver, utteranceId: id, clockSec, playheadMs: null, lap: 18, rowId });
  const audio = (driver: number, id: string, pcm = new Float32Array([0.1, 0.2])) =>
    emitWorkerEvent({ type: 'speechAudio', key: `driver:100:${driver}`, driver, utteranceId: id, pcm, rawPcm: pcm });
  const end = (driver: number, id: string) =>
    emitWorkerEvent({ type: 'speechEnd', key: `driver:100:${driver}`, driver, utteranceId: id, clockSec: 505, playheadMs: null });
  const channel = () => useAudioChannels.getState().channels[TEAM_RADIO_CHANNEL];

  it('lets a message go under `skip` when the channel is taken', async () => {
    const ham = acquireDriverMonitor(44, { owner: 'tile-ham', label: 'HAM', play: true });
    const ver = acquireDriverMonitor(3, { owner: 'tile-ver', label: 'VER', play: true, policy: 'skip' });
    await flushMicrotasks();

    start(44, 'u-ham');
    audio(44, 'u-ham');
    start(3, 'u-ver');
    audio(3, 'u-ver');
    end(3, 'u-ver');
    await flushMicrotasks();

    expect(channel().queue).toHaveLength(0);
    expect(snapshot(ver.id)).toMatchObject({ playing: false, queued: false });

    end(44, 'u-ham');
    sinks[0].drain();
    await flushMicrotasks();
    expect(channel().active).toBeNull();
    expect(sinks).toHaveLength(1);

    ham.release();
    ver.release();
  });

  it('cuts in under `interrupt`, and the one cut off stops', async () => {
    const ham = acquireDriverMonitor(44, { owner: 'tile-ham', label: 'HAM', play: true });
    const ver = acquireDriverMonitor(3, { owner: 'tile-ver', label: 'VER', play: true, policy: 'interrupt' });
    await flushMicrotasks();

    start(44, 'u-ham');
    audio(44, 'u-ham');
    await flushMicrotasks();
    expect(channel().active?.owner).toBe('tile-ham');

    start(3, 'u-ver', 501, '3-1000');
    audio(3, 'u-ver');
    await flushMicrotasks();

    expect(channel().active).toMatchObject({ owner: 'tile-ver', drivers: [3], utterance: '3-1000' });
    expect(snapshot(ham.id)).toMatchObject({ playing: false, queued: false });
    expect(sinks[0].flushedCount).toBeGreaterThan(0);
    expect(snapshot(ver.id)).toMatchObject({ playing: true, utterance: '3-1000' });

    ham.release();
    ver.release();
  });

  it('drops a queued message that would start further behind the picture than maxDelaySec', async () => {
    const ham = acquireDriverMonitor(44, { owner: 'tile-ham', label: 'HAM', play: true });
    const ver = acquireDriverMonitor(3, { owner: 'tile-ver', label: 'VER', play: true, maxDelaySec: 20 });
    await flushMicrotasks();

    start(44, 'u-ham');
    audio(44, 'u-ham');
    start(3, 'u-ver', 501);
    audio(3, 'u-ver');
    end(3, 'u-ver');
    await flushMicrotasks();
    expect(snapshot(ver.id)).toMatchObject({ queued: true });

    // HAM talks for half a minute: by the time VER's turn comes, its message is 29 s old.
    useSession.setState({ clock: { ...useSession.getState().clock, timeSec: 530 } });
    end(44, 'u-ham');
    sinks[0].drain();
    await flushMicrotasks();

    expect(channel().active).toBeNull();
    expect(snapshot(ver.id)).toMatchObject({ playing: false, queued: false });
    expect(sinks.slice(1).every((sink) => sink.startedCount === 0)).toBe(true);

    ham.release();
    ver.release();
  });

  it('plays the rest of a message when a consumer is turned on in the middle of it', async () => {
    const listen = acquireDriverMonitor(44, { owner: 'tile', channel: null, play: false });
    const ham = acquireDriverMonitor(44, { owner: 'tile', label: 'HAM', play: true, enabled: false, maxDelaySec: 20 });
    await flushMicrotasks();

    start(44, 'u-ham');
    audio(44, 'u-ham');
    audio(44, 'u-ham');
    await flushMicrotasks();
    expect(channel()?.active ?? null).toBeNull();

    // Half a minute in, past maxDelaySec from the message's start: it still plays, from here.
    useSession.setState({ clock: { ...useSession.getState().clock, timeSec: useSession.getState().clock.timeSec + 30 } });
    ham.update({ enabled: true });
    await flushMicrotasks();
    audio(44, 'u-ham');
    await flushMicrotasks();

    expect(snapshot(ham.id)).toMatchObject({ playing: true, delaySec: 0 });
    const sink = sinks.find((s) => s.startedCount > 0);
    expect(sink?.pushed).toHaveLength(1);

    listen.release();
    ham.release();
  });

  it('reports how late a queued message starts', async () => {
    const ham = acquireDriverMonitor(44, { owner: 'tile-ham', label: 'HAM', play: true });
    const ver = acquireDriverMonitor(3, { owner: 'tile-ver', label: 'VER', play: true, maxDelaySec: 20 });
    await flushMicrotasks();
    start(44, 'u-ham');
    audio(44, 'u-ham');
    start(3, 'u-ver', 501);
    audio(3, 'u-ver');
    await flushMicrotasks();

    useSession.setState({ clock: { ...useSession.getState().clock, timeSec: 509 } });
    end(44, 'u-ham');
    sinks[0].drain();
    await flushMicrotasks();
    expect(snapshot(ver.id)).toMatchObject({ playing: true, delaySec: 8 });

    ham.release();
    ver.release();
  });

  it('names every message a driver has yet to play: the one in line and any said since', async () => {
    const ham = acquireDriverMonitor(44, { owner: 'tile-ham', label: 'HAM', play: true });
    const ver = acquireDriverMonitor(3, { owner: 'tile-ver', label: 'VER', play: true });
    await flushMicrotasks();
    start(44, 'u-ham', 500, '44-1');
    audio(44, 'u-ham');
    start(3, 'u-ver-1', 501, '3-1');
    audio(3, 'u-ver-1');
    end(3, 'u-ver-1');
    start(3, 'u-ver-2', 505, '3-2');
    audio(3, 'u-ver-2');
    await flushMicrotasks();
    expect(snapshot(ham.id)).toMatchObject({ playing: true, waiting: [] });
    expect(snapshot(ver.id)).toMatchObject({ queued: true, waiting: ['3-1', '3-2'] });

    end(44, 'u-ham');
    sinks[0].drain();
    await flushMicrotasks();
    expect(snapshot(ver.id)).toMatchObject({ playing: true, waiting: ['3-2'] });

    ham.release();
    ver.release();
  });

  it('publishes each listened driver for live.radio, and takes it away when nobody listens', async () => {
    const ham = acquireDriverMonitor(44, { owner: 'tile-ham', label: 'HAM', play: false, channel: null });
    await flushMicrotasks();
    expect(useRadioDrivers.getState().drivers[44]).toMatchObject({ driver: 44, status: 'listening', speaking: false, utterance: null });

    start(44, 'u-ham', 500, '44-5000');
    expect(useRadioDrivers.getState().drivers[44]).toMatchObject({ speaking: true, utterance: '44-5000' });
    end(44, 'u-ham');
    expect(useRadioDrivers.getState().drivers[44]).toMatchObject({ speaking: false, utterance: null });

    ham.release();
    expect(useRadioDrivers.getState().drivers[44]).toBeUndefined();
  });

  it('has no slot for a driver past the limit, and gives it one when another is let go', async () => {
    const extra = Array.from({ length: MAX_LISTENED_DRIVERS + 1 }, (_, i) => onboard(`D${i}`, `Driver ${i}`, 'Team', 60 + i));
    useSession.setState({ channels: [...channels, ...extra] });
    const handles = extra.map((c) => acquireDriverMonitor(c.number!, { owner: `tile-${c.number}`, play: false, channel: null }));
    await flushMicrotasks();

    const last = handles[handles.length - 1];
    expect(acquiredFeeds).toHaveLength(MAX_LISTENED_DRIVERS);
    expect(snapshot(last.id)).toMatchObject({ status: 'no_resources' });

    handles[0].release();
    await flushMicrotasks();
    expect(acquiredFeeds).toHaveLength(MAX_LISTENED_DRIVERS + 1);
    expect(snapshot(last.id).status).not.toBe('no_resources');

    for (const handle of handles.slice(1)) handle.release();
  });

  it('plays a stored message again, cutting in, and lets the channel go when it has drained', async () => {
    const row = { id: '44-5000', driver: 44, startDateMs: 5000, endDateMs: 7000, lap: 3, durationMs: 2000, partial: false, hasAudio: true };
    replayAudio = new Float32Array(40_000).fill(0.2);

    expect(await replayUtterance({ sessionKey: 9, row, label: 'HAM' })).toBe(true);
    await flushMicrotasks();

    expect(radioApi.utteranceAudio).toHaveBeenCalledWith({ sessionKey: 9, id: '44-5000', denoise: true });
    expect(channel().active).toMatchObject({ drivers: [44], utterance: '44-5000', label: 'HAM' });
    expect(sinks[0].startedCount).toBe(1);
    expect(sinks[0].pushed.reduce((sum, chunk) => sum + chunk.length, 0)).toBe(40_000);
    expect(sinks[0].endedCount).toBe(1);

    sinks[0].drain();
    expect(channel().active).toBeNull();
    expect(sinks[0].destroyed).toBe(true);
  });

  it('says a replay failed when the recording is gone, and takes no lease', async () => {
    const row = { id: '44-5000', driver: 44, startDateMs: 5000, endDateMs: 7000, lap: 3, durationMs: 2000, partial: false, hasAudio: true };
    expect(await replayUtterance({ sessionKey: 9, row })).toBe(false);
    expect(channel()?.active ?? null).toBeNull();
  });

  it('plays a stored message while the session is paused, and through a pause', async () => {
    const row = { id: '44-5000', driver: 44, startDateMs: 5000, endDateMs: 7000, lap: 3, durationMs: 2000, partial: false, hasAudio: true };
    replayAudio = new Float32Array(16_000).fill(0.2);
    useSession.setState({ clock: { ...useSession.getState().clock, playing: false } });
    await replayUtterance({ sessionKey: 9, row });
    await flushMicrotasks();
    expect(channel().active).toMatchObject({ owner: 'replay:44-5000' });
    expect(sinks[0].paused).toBe(false);
    __triggerPlayStateForTest(true);
    __triggerPlayStateForTest(false);
    expect(sinks[0].paused).toBe(false);
    expect(sinks[0].destroyed).toBe(false);
    sinks[0].drain();
    expect(channel().active).toBeNull();
    useSession.setState({ clock: { ...useSession.getState().clock, playing: true } });
  });

  it('ends a replay on a seek, and skipChannel ends what is playing', async () => {
    const row = { id: '44-5000', driver: 44, startDateMs: 5000, endDateMs: 7000, lap: 3, durationMs: 2000, partial: false, hasAudio: true };
    replayAudio = new Float32Array(16_000).fill(0.2);
    await replayUtterance({ sessionKey: 9, row });
    await flushMicrotasks();
    __triggerSeekForTest(100);
    expect(channel().active).toBeNull();
    expect(sinks[0].destroyed).toBe(true);

    await replayUtterance({ sessionKey: 9, row });
    await flushMicrotasks();
    expect(skipChannel()).toBe(true);
    expect(channel().active).toBeNull();
    expect(sinks[1].destroyed).toBe(true);
    expect(skipChannel()).toBe(false);
  });
});
