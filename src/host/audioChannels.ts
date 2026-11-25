/**
 * Host primitives and writes for named audio output channels (FIFO exclusive leasing,
 * per-channel volume/mute, and stream ducking). Exported from `src/host/index.ts` (`omfv`)
 * for both installed components and user/agent-built mods.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import Type from 'typebox';
import {
  audioChannelControl,
  findLease,
  STREAM_CHANNEL,
  STREAM_DUCK_FACTOR,
  TEAM_RADIO_CHANNEL,
  type AudioChannelLease,
  type AudioChannelView,
} from '../data/audioChannels';
import type { DriverRadioState } from '../data/radioMonitor';
import { useLive } from './live';
import { write } from './op';
import { useIsPreview, useTilePlace, type TileHeader } from './tile';

export { STREAM_CHANNEL, STREAM_DUCK_FACTOR, TEAM_RADIO_CHANNEL, type AudioChannelLease, type AudioChannelView };

export interface AudioLeaseOptions {
  /** Whether this consumer wants to hold the channel right now. Releasing occurs automatically when false or on unmount. */
  want: boolean;
  /** Short human label shown in channel queue views (e.g. driver code "HAM"). */
  label?: string;
  /** Stable owner identifier (defaults to the current tile id or hook instance id). */
  owner?: string;
}

export interface AudioLeaseHandle {
  channel: string;
  state: 'idle' | 'queued' | 'active';
  /** 0 when active, 1..N when queued, null when idle. */
  queuePosition: number | null;
  /** Whoever currently holds the active lease on this channel, or null if idle. */
  channelActive: AudioChannelLease | null;
  /** Number of waiting leases queued behind the active holder. */
  channelQueueLength: number;
  leaseId: string | null;
  /** True when master volume is 0 or this channel is muted / volume 0. */
  muted: boolean;
}

export const audioChannelOps = {
  acquireChannel: write(
    {
      description:
        "Request an exclusive FIFO lease on a named audio output channel (such as 'team_radio'). Returns an active lease immediately if free, or a queued lease that promotes in order.",
      args: Type.Object({
        channel: Type.String({ description: "Channel name (not 'stream')" }),
        owner: Type.String({ description: 'Stable owner identifier, such as a tile id' }),
        label: Type.Optional(Type.String({ description: 'Optional human label, such as a driver code' })),
      }),
    },
    ({ channel, owner, label }): AudioChannelLease => audioChannelControl.acquireChannel({ channel, owner, label }),
  ),
  releaseChannel: write(
    {
      description: 'Release an active or queued audio channel lease by id, promoting the next queued consumer if it was active.',
      args: Type.Object({ leaseId: Type.String() }),
    },
    ({ leaseId }): boolean => audioChannelControl.releaseChannel(leaseId),
  ),
  setChannelVolume: write(
    {
      description: 'Set the relative volume (0 to 1) of a named audio output channel, multiplied by master volume.',
      args: Type.Object({
        channel: Type.String(),
        volume: Type.Number({ minimum: 0, maximum: 1 }),
      }),
    },
    ({ channel, volume }) => audioChannelControl.setChannelVolume(channel, volume),
  ),
  setChannelMuted: write(
    {
      description: 'Mute or unmute a named audio output channel.',
      args: Type.Object({
        channel: Type.String(),
        muted: Type.Boolean(),
      }),
    },
    ({ channel, muted }) => audioChannelControl.setChannelMuted(channel, muted),
  ),
};

/**
 * Holds a FIFO lease on a named audio output channel while `want` is true, and releases it
 * automatically when `want` becomes false or the component unmounts.
 * Inside a `<PreviewScope>` (e.g. the suggestion strip), stays `idle` and never acquires a lease.
 */
export function useAudioLease(channel: string, options: AudioLeaseOptions): AudioLeaseHandle {
  const { want, label } = options;
  const isPreview = useIsPreview();
  const place = useTilePlace();
  const reactId = useId();
  const owner = options.owner ?? place?.scope ?? `lease-owner-${reactId}`;
  const labelRef = useRef(label);
  labelRef.current = label;

  const [leaseId, setLeaseId] = useState<string | null>(null);

  useEffect(() => {
    if (isPreview || !want || !channel || channel === STREAM_CHANNEL) {
      setLeaseId(null);
      return;
    }
    const lease = audioChannelControl.acquireChannel({ channel, owner, label: labelRef.current });
    setLeaseId(lease.id);
    return () => {
      audioChannelControl.releaseChannel(lease.id);
      setLeaseId((cur) => (cur === lease.id ? null : cur));
    };
  }, [channel, want, owner, isPreview]);

  const channelView = useLive((s) => s.audioChannels[channel]);
  const masterVolume = useLive((s) => s.volume);

  return useMemo<AudioLeaseHandle>(() => {
    const channelsMap = channelView ? { [channel]: channelView } : {};
    const lease = leaseId ? findLease(leaseId, channelsMap) : null;
    const state: AudioLeaseHandle['state'] = lease ? lease.state : 'idle';
    const muted = masterVolume <= 0 || (channelView ? channelView.muted || channelView.volume <= 0 : false);
    return {
      channel,
      state,
      queuePosition: lease ? lease.position : null,
      channelActive: channelView?.active ?? null,
      channelQueueLength: channelView?.queue.length ?? 0,
      leaseId: lease ? lease.id : null,
      muted,
    };
  }, [channel, channelView, leaseId, masterVolume]);
}

function isDriverRadioState(value: AudioLeaseHandle | DriverRadioState): value is DriverRadioState {
  return 'transcripts' in value;
}

/**
 * Turns a `DriverRadioState` or `AudioLeaseHandle` into tile title-bar slots (`status` and `audio`).
 * Spread the result into `useTileHeader(...)`, just like `streamSlots(...)`.
 */
export function audioChannelSlots(source: AudioLeaseHandle | DriverRadioState | null | undefined): Pick<TileHeader, 'status' | 'audio'> {
  if (!source) return {};
  const out: Pick<TileHeader, 'status' | 'audio'> = {};
  if (isDriverRadioState(source)) {
    if (source.status === 'error') out.status = 'error';
    else if (source.status === 'downloading' || source.status === 'connecting') out.status = 'load';

    if (source.playing) out.audio = source.muted ? 'muted' : 'on';
    else if (source.queued) out.audio = source.muted ? 'muted' : 'queued';
    return out;
  }

  if (source.state === 'active') out.audio = source.muted ? 'muted' : 'on';
  else if (source.state === 'queued') out.audio = source.muted ? 'muted' : 'queued';
  return out;
}
