/**
 * Named audio output channels with strict FIFO exclusive leasing, per-channel volume/mute,
 * and automatic ducking of the built-in `'stream'` channel while another channel is audible.
 *
 * The `'stream'` channel reflects `live.audio` (the single heard video) for full backward
 * compatibility. Any consumer — built-in component or mod — can lease any other named channel
 * (such as `'team_radio'` or `'alerts'`) and wait cleanly in FIFO order.
 */
import { create } from 'zustand';
import { normalizeVolume } from './volume';

export const STREAM_CHANNEL = 'stream';
export const TEAM_RADIO_CHANNEL = 'team_radio';
/** How much `'stream'` video audio ducks when another unmuted channel holds an active lease. */
export const STREAM_DUCK_FACTOR = 0.35;

export interface AudioChannelLease {
  id: string;
  channel: string;
  owner: string;
  label?: string;
  /** The drivers whose radio this is, by car number. */
  drivers?: number[];
  /** The team radio message being played or waiting, by its row id, when it has one. */
  utterance?: string;
  /** The session time, in seconds, that what waits was said at: how far behind the picture it is counts from here. */
  sinceClockSec?: number;
  /** How many seconds behind the picture what plays began, once it has: about half a second straight away, more after waiting. */
  delaySec?: number;
  state: 'active' | 'queued';
  /** 0 when active, 1..N when queued. */
  position: number;
  acquiredAtMs: number | null;
  requestedAtMs: number;
}

export interface AudioChannelView {
  name: string;
  volume: number;
  muted: boolean;
  active: AudioChannelLease | null;
  queue: AudioChannelLease[];
}

interface AudioChannelsState {
  channels: Record<string, AudioChannelView>;
}

const DEFAULT_STREAM_CHANNEL: AudioChannelView = {
  name: STREAM_CHANNEL,
  volume: 1,
  muted: false,
  active: null,
  queue: [],
};

function initialChannels(): Record<string, AudioChannelView> {
  return { [STREAM_CHANNEL]: { ...DEFAULT_STREAM_CHANNEL } };
}

export const useAudioChannels = create<AudioChannelsState>(() => ({
  channels: initialChannels(),
}));

let nextLeaseId = 0;

function ensureChannel(channels: Record<string, AudioChannelView>, name: string): AudioChannelView {
  return channels[name] ?? { name, volume: 1, muted: false, active: null, queue: [] };
}

function reindexQueue(queue: AudioChannelLease[]): AudioChannelLease[] {
  return queue.map((lease, i) => (lease.position === i + 1 && lease.state === 'queued' ? lease : { ...lease, state: 'queued', position: i + 1 }));
}

export interface AcquireChannelOptions {
  channel: string;
  owner: string;
  label?: string;
  drivers?: number[];
  utterance?: string;
  sinceClockSec?: number;
  /** Take the channel now: whoever holds it loses its lease, and those waiting stay in line behind this one. */
  preempt?: boolean;
}

/** Says how far behind the picture the lease that holds a channel began to play. Nothing happens unless it holds one. */
export function setLeaseDelay(leaseId: string, delaySec: number): void {
  useAudioChannels.setState((state) => {
    for (const [name, view] of Object.entries(state.channels)) {
      if (view.active?.id === leaseId) return { channels: { ...state.channels, [name]: { ...view, active: { ...view.active, delaySec } } } };
    }
    return state;
  });
}

/**
 * Acquires a FIFO lease on a named audio output channel.
 * If the channel is free, returns an `active` lease (`position: 0`) immediately;
 * otherwise returns a `queued` lease (`position: 1..N`) that promotes automatically when prior leases release.
 */
export function acquireChannel({ channel, owner, label, drivers, utterance, sinceClockSec, preempt }: AcquireChannelOptions): AudioChannelLease {
  const name = channel.trim();
  if (!name) throw new Error('Audio channel name cannot be empty.');
  if (name === STREAM_CHANNEL) {
    throw new Error("The 'stream' channel is controlled by host.audio.set, not acquireChannel.");
  }
  const now = Date.now();
  const id = `lease-${(nextLeaseId += 1)}`;
  let created!: AudioChannelLease;

  useAudioChannels.setState((state) => {
    const existing = ensureChannel(state.channels, name);
    const about = { ...(label != null ? { label } : {}), ...(drivers ? { drivers } : {}), ...(utterance != null ? { utterance } : {}), ...(sinceClockSec != null ? { sinceClockSec } : {}) };
    if (!existing.active || preempt) {
      created = { id, channel: name, owner, ...about, state: 'active', position: 0, acquiredAtMs: now, requestedAtMs: now };
      return {
        channels: {
          ...state.channels,
          [name]: { ...existing, active: created },
        },
      };
    }
    created = {
      id,
      channel: name,
      owner,
      ...about,
      state: 'queued',
      position: existing.queue.length + 1,
      acquiredAtMs: null,
      requestedAtMs: now,
    };
    return {
      channels: {
        ...state.channels,
        [name]: { ...existing, queue: [...existing.queue, created] },
      },
    };
  });

  return created;
}

/**
 * Releases a lease by id. If it was active, immediately promotes the next queued lease to active.
 * If it was queued, removes it and compacts remaining queue positions. Returns whether the lease existed.
 */
export function releaseChannel(leaseId: string): boolean {
  let released = false;
  const now = Date.now();

  useAudioChannels.setState((state) => {
    for (const [name, ch] of Object.entries(state.channels)) {
      if (name === STREAM_CHANNEL) continue;
      if (ch.active?.id === leaseId) {
        released = true;
        const [next, ...rest] = ch.queue;
        const promoted: AudioChannelLease | null = next
          ? { ...next, state: 'active', position: 0, acquiredAtMs: now }
          : null;
        return {
          channels: {
            ...state.channels,
            [name]: { ...ch, active: promoted, queue: reindexQueue(rest) },
          },
        };
      }
      const idx = ch.queue.findIndex((l) => l.id === leaseId);
      if (idx >= 0) {
        released = true;
        const rest = [...ch.queue.slice(0, idx), ...ch.queue.slice(idx + 1)];
        return {
          channels: {
            ...state.channels,
            [name]: { ...ch, queue: reindexQueue(rest) },
          },
        };
      }
    }
    return state;
  });

  return released;
}

/** Sets a named channel's volume (0..1), normalized to whole percents. */
export function setChannelVolume(channel: string, volume: number): void {
  const name = channel.trim();
  if (!name) throw new Error('Audio channel name cannot be empty.');
  const normalized = normalizeVolume(volume);
  useAudioChannels.setState((state) => {
    const existing = ensureChannel(state.channels, name);
    if (existing.volume === normalized && name in state.channels) return state;
    return {
      channels: {
        ...state.channels,
        [name]: { ...existing, volume: normalized },
      },
    };
  });
}

/** Sets a named channel's muted flag. */
export function setChannelMuted(channel: string, muted: boolean): void {
  const name = channel.trim();
  if (!name) throw new Error('Audio channel name cannot be empty.');
  useAudioChannels.setState((state) => {
    const existing = ensureChannel(state.channels, name);
    if (existing.muted === muted && name in state.channels) return state;
    return {
      channels: {
        ...state.channels,
        [name]: { ...existing, muted },
      },
    };
  });
}

/** Keeps the built-in `'stream'` channel in sync with `live.audio` (the single heard video). */
export function syncStreamChannel(videoId: string | null, label?: string): void {
  const now = Date.now();
  useAudioChannels.setState((state) => {
    const existing = ensureChannel(state.channels, STREAM_CHANNEL);
    if (videoId == null) {
      if (existing.active == null) return state;
      return {
        channels: {
          ...state.channels,
          [STREAM_CHANNEL]: { ...existing, active: null, queue: [] },
        },
      };
    }
    if (existing.active?.owner === videoId && existing.active.label === label) return state;
    const lease: AudioChannelLease = {
      id: `stream:${videoId}`,
      channel: STREAM_CHANNEL,
      owner: videoId,
      ...(label != null ? { label } : {}),
      state: 'active',
      position: 0,
      acquiredAtMs: existing.active?.owner === videoId ? existing.active.acquiredAtMs : now,
      requestedAtMs: existing.active?.owner === videoId ? existing.active.requestedAtMs : now,
    };
    return {
      channels: {
        ...state.channels,
        [STREAM_CHANNEL]: { ...existing, active: lease, queue: [] },
      },
    };
  });
}

/** Clears all leases on non-`'stream'` channels (e.g. when closing a session), keeping volume/muted preferences. */
export function clearChannelLeases(): void {
  useAudioChannels.setState((state) => {
    let changed = false;
    const next: Record<string, AudioChannelView> = {};
    for (const [name, ch] of Object.entries(state.channels)) {
      if (name !== STREAM_CHANNEL && (ch.active != null || ch.queue.length > 0)) {
        changed = true;
        next[name] = { ...ch, active: null, queue: [] };
      } else {
        next[name] = ch;
      }
    }
    return changed ? { channels: next } : state;
  });
}

/** Resets all channels and lease counters to initial defaults (for tests). */
export function resetAudioChannels(): void {
  nextLeaseId = 0;
  useAudioChannels.setState({ channels: initialChannels() });
}

/** Whether any non-`'stream'` channel currently has an active, unmuted lease with positive volume. */
export function isStreamDucked(channels: Record<string, AudioChannelView> = useAudioChannels.getState().channels): boolean {
  for (const ch of Object.values(channels)) {
    if (ch.name !== STREAM_CHANNEL && ch.active != null && !ch.muted && ch.volume > 0) return true;
  }
  return false;
}

/** Multiplicative ducking factor for `'stream'` video audio: `0.35` while another channel is active & audible, else `1`. */
export function streamDuckFactor(channels: Record<string, AudioChannelView> = useAudioChannels.getState().channels): number {
  return isStreamDucked(channels) ? STREAM_DUCK_FACTOR : 1;
}

/** Effective linear output gain (0..1) for a channel given master volume. */
export function effectiveChannelGain(
  channel: string,
  masterVolume: number,
  channels: Record<string, AudioChannelView> = useAudioChannels.getState().channels,
): number {
  const ch = channels[channel];
  const chVol = ch ? ch.volume : 1;
  const chMuted = ch ? ch.muted : false;
  if (chMuted || masterVolume <= 0 || chVol <= 0) return 0;
  const duck = channel === STREAM_CHANNEL ? streamDuckFactor(channels) : 1;
  return Math.max(0, Math.min(1, masterVolume * chVol * duck));
}

/** Whether any audio channel (stream or named) is currently active and unmuted. */
export function hasAudibleChannel(channels: Record<string, AudioChannelView> = useAudioChannels.getState().channels): boolean {
  for (const ch of Object.values(channels)) {
    if (ch.active != null && !ch.muted && ch.volume > 0) return true;
  }
  return false;
}

/** Looks up a lease by id across all channels. */
export function findLease(
  leaseId: string | null | undefined,
  channels: Record<string, AudioChannelView> = useAudioChannels.getState().channels,
): AudioChannelLease | null {
  if (!leaseId) return null;
  for (const ch of Object.values(channels)) {
    if (ch.active?.id === leaseId) return ch.active;
    const hit = ch.queue.find((l) => l.id === leaseId);
    if (hit) return hit;
  }
  return null;
}

export const audioChannelControl = {
  acquireChannel,
  releaseChannel,
  setChannelVolume,
  setChannelMuted,
  syncStreamChannel,
  clearChannelLeases,
  isStreamDucked,
  streamDuckFactor,
  effectiveChannelGain,
  hasAudibleChannel,
};
