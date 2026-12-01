/**
 * Team radio for components and mods: listening to a driver's onboard for speech, playing it as it
 * happens, reading the messages heard so far, and playing one again. Listening, reading and playing are
 * separate, so a tile takes only what it shows. Exported from `src/host/index.ts` (`omfv`).
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import Type from 'typebox';
import { useShallow } from 'zustand/react/shallow';
import type { RadioUtterance } from '../../shared/radio';
import { TEAM_RADIO_CHANNEL } from '../data/audio-channels';
import {
  acquireDriverMonitor,
  replayUtterance,
  skipChannel,
  useRadioConsumerStore,
  useRadioLevels,
  useRadioStored,
  type DriverRadioConsumerHandle,
  type DriverRadioConsumerOptions,
  type DriverRadioState,
  type RadioDriverView,
  type RadioLevel,
  type RadioQueuePolicy,
} from '../data/radio-monitor';
import { useSession } from '../data/session';
import { sessionSql, useSessionData } from '../data/session-data';
import { useLive } from './live';
import { query, write } from './op';
import type { DriverRadio, RadioPlayback } from './radio-slots';
import { useIsPreview, useTilePlace } from './tile';
import { useSql } from './use-sql';

export { MAX_LISTENED_DRIVERS } from '../data/radio-monitor';
export { audioChannelSlots, type DriverRadio, type RadioPlayback } from './radio-slots';
export type { RadioDriverView, RadioLevel, RadioQueuePolicy, RadioUtterance };

export interface UseDriverRadioOptions {
  /** False stops listening without the component going away. Default true. */
  enabled?: boolean;
}

export interface UseRadioPlaybackOptions {
  /** The audio channel to play on. Default `'team_radio'`. Consumers on one channel take turns. */
  channel?: string;
  /** The denoised voice (the default) or the raw onboard audio. */
  denoise?: boolean;
  /**
   * What to do when the driver speaks while the channel is taken: `queue` (the default) keeps the message
   * and plays it in turn, `skip` lets it go, `interrupt` cuts in on whoever is playing.
   */
  policy?: RadioQueuePolicy;
  /** Drop a queued message once it would start this many seconds behind the picture. Default: never. */
  maxDelaySec?: number | null;
  /** False stops playing, and listening for it. Default true. */
  enabled?: boolean;
}

/** Registers one consumer on a driver's shared monitor for as long as the component is drawn. Returns its id. */
function useRadioConsumer(driver: number | null | undefined, options: Omit<DriverRadioConsumerOptions, 'owner' | 'label'>): string | null {
  const isPreview = useIsPreview();
  const place = useTilePlace();
  const reactId = useId();
  const owner = place?.scope ?? `radio-owner-${reactId}`;
  const sessionId = useLive((s) => s.session?.contentId ?? null);
  const label = useLive((s) => {
    if (driver == null) return undefined;
    const onboard = s.feeds.find((f) => f.kind === 'onboard' && f.number === driver);
    return onboard?.driverCode ?? onboard?.label ?? String(driver);
  });
  const { channel, play, denoise, enabled, policy, maxDelaySec } = options;
  const handleRef = useRef<DriverRadioConsumerHandle | null>(null);
  const [consumerId, setConsumerId] = useState<string | null>(null);
  // The latest options for the first registration, without starting the stream again when one changes.
  const latest = { owner, label, channel, play, denoise, enabled, policy, maxDelaySec };
  const latestRef = useRef(latest);
  latestRef.current = latest;

  useEffect(() => {
    if (isPreview || driver == null || sessionId == null) {
      handleRef.current = null;
      setConsumerId(null);
      return;
    }
    const handle = acquireDriverMonitor(driver, latestRef.current);
    handleRef.current = handle;
    setConsumerId(handle.id);
    return () => {
      handle.release();
      if (handleRef.current === handle) handleRef.current = null;
      setConsumerId((current) => (current === handle.id ? null : current));
    };
  }, [driver, sessionId, isPreview]);

  useEffect(() => {
    handleRef.current?.update({ owner, label, channel, play, denoise, enabled, policy, maxDelaySec });
  }, [owner, label, channel, play, denoise, enabled, policy, maxDelaySec]);

  return consumerId;
}

function listenStatus(status: DriverRadioState['status']): DriverRadio['status'] {
  switch (status) {
    case 'downloading':
    case 'connecting':
      return 'loading';
    case 'speaking':
    case 'queued':
    case 'listening':
      return 'listening';
    default:
      return status;
  }
}

/**
 * Listens to a driver's onboard for team radio, and plays nothing. Everything listening to one driver
 * shares one stream and one detector, and an onboard already on screen is used instead of a second
 * stream. Each driver listened to without one costs a stream from F1 TV, so listen only to the drivers
 * the view is about. In a preview it stays `idle`.
 */
export function useDriverRadio(driver: number | null | undefined, options: UseDriverRadioOptions = {}): DriverRadio {
  const { enabled = true } = options;
  const id = useRadioConsumer(driver, { channel: null, play: false, enabled });
  return useRadioConsumerStore(
    useShallow((s): DriverRadio => {
      const snapshot = id != null ? s.snapshots[id] : undefined;
      const status = listenStatus(snapshot?.status ?? 'idle');
      return {
        driver: driver ?? null,
        status,
        speaking: snapshot?.speaking ?? false,
        utterance: snapshot?.utterance ?? null,
        error: snapshot?.error ?? null,
        loadingDetail: status === 'loading' ? (snapshot?.statusDetail ?? null) : null,
        downloadProgress: snapshot?.downloadProgress ?? null,
      };
    }),
  );
}

const SILENT: RadioLevel = { speechProb: 0, voiceRms: 0 };

/** A listened driver's meter values, which change about eleven times a second. Zero for a driver nobody is listening to. */
export function useRadioLevel(driver: number | null | undefined): RadioLevel {
  return useRadioLevels((s) => (driver != null ? s.levels[driver] : undefined)) ?? SILENT;
}

/**
 * Plays a driver's team radio as it happens, on a channel. It listens too, so it needs no
 * `useDriverRadio` beside it. While the channel plays, the heard video is turned down.
 */
const NO_WAITING: readonly string[] = [];

export function useRadioPlayback(driver: number | null | undefined, options: UseRadioPlaybackOptions = {}): RadioPlayback {
  const { denoise = true, policy = 'queue', maxDelaySec = null, enabled = true } = options;
  const channel = options.channel?.trim() || TEAM_RADIO_CHANNEL;
  const id = useRadioConsumer(driver, { channel, play: true, denoise, enabled, policy, maxDelaySec });
  const snapshot = useRadioConsumerStore(
    useShallow((s) => {
      const now = id != null ? s.snapshots[id] : undefined;
      return {
        state: now?.playing ? ('playing' as const) : now?.queued ? ('queued' as const) : ('idle' as const),
        queuePosition: now?.queued ? (now.queuePosition ?? null) : null,
        delaySec: now?.delaySec ?? null,
        waiting: now?.waiting ?? NO_WAITING,
      };
    }),
  );
  const muted = useLive((s) => s.volume <= 0 || (s.audioChannels[channel]?.muted ?? false) || (s.audioChannels[channel]?.volume ?? 1) <= 0);
  return useMemo(() => ({ channel, ...snapshot, muted }), [channel, snapshot, muted]);
}

const COLUMNS = 'utterance_id, driver_number, date_start, date_end, lap_number, duration_ms, partial, has_audio';

function toUtterance(row: Record<string, unknown>): RadioUtterance {
  return {
    id: String(row.utterance_id),
    driver: Number(row.driver_number),
    startDateMs: Number(row.date_start),
    endDateMs: Number(row.date_end),
    lap: row.lap_number == null ? null : Number(row.lap_number),
    durationMs: Number(row.duration_ms),
    partial: Number(row.partial) === 1,
    hasAudio: Number(row.has_audio) === 1,
  };
}

function utterancesSql(drivers: readonly number[] | undefined, sinceDateMs: number | undefined, limit: number): { sql: string; params: number[] } {
  const where: string[] = [];
  const params: number[] = [];
  if (drivers?.length) {
    where.push(`driver_number IN (${drivers.map(() => '?').join(', ')})`);
    params.push(...drivers);
  }
  if (sinceDateMs != null) {
    where.push('date_start >= ?');
    params.push(sinceDateMs);
  }
  params.push(limit);
  return { sql: `SELECT ${COLUMNS} FROM radio_utterances ${where.length ? `WHERE ${where.join(' AND ')} ` : ''}ORDER BY date_start DESC LIMIT ?`, params };
}

/**
 * The team radio messages heard so far, oldest first, as of the playhead: the newest `limit` of them
 * (default 50), for `drivers` or for everyone. It only holds what was detected while something was
 * listening to that driver, in this viewing or an earlier one. A message appears once it has ended.
 */
export function useRadioUtterances(options: { drivers?: number[]; limit?: number } = {}): RadioUtterance[] {
  const driversKey = (options.drivers ?? []).join(',');
  const { sql, params } = useMemo(
    () => utterancesSql(driversKey ? driversKey.split(',').map(Number) : undefined, undefined, Math.max(1, Math.min(500, options.limit ?? 50))),
    [driversKey, options.limit],
  );
  // A message stored while the session is paused has to show too, and then the playhead isn't moving.
  const stored = useRadioStored((state) => state.count);
  const view = useSql(sql, params, { refresh: stored });
  const kept = useRef<RadioUtterance[]>([]);
  return useMemo(() => {
    // While a read is in flight the last list stays, so a log doesn't blink empty every second.
    if (view.state === 'ready') kept.current = view.rows.map(toUtterance).reverse();
    else if (view.state === 'failed') kept.current = [];
    return kept.current;
  }, [view]);
}

export const radioOps = {
  utterances: query(
    {
      description:
        "The team radio messages detected so far at the frame on screen, oldest first: id, driver, start and end time, lap, duration, and whether the recording is kept. Only drivers some tile has been listening to have any, and there is no transcript.",
      args: Type.Object({
        drivers: Type.Optional(Type.Array(Type.Integer(), { description: 'Car numbers. Everyone when left out' })),
        sinceDateMs: Type.Optional(Type.Number({ description: 'Only messages that started at or after this time, in UTC milliseconds' })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, description: 'The newest this many. Default 50' })),
      }),
    },
    async ({ drivers, sinceDateMs, limit }): Promise<RadioUtterance[]> => {
      const { sql, params } = utterancesSql(drivers, sinceDateMs, limit ?? 50);
      return (await sessionSql(sql, params)).rows.map(toUtterance).reverse();
    },
  ),
  replay: write(
    {
      description:
        "Play a stored team radio message again, by its id from radio_utterances. It cuts in on whatever the channel is playing unless policy is 'queue'. Fails for a message later than the frame on screen, or one whose recording is no longer kept.",
      args: Type.Object({
        utterance: Type.String({ description: 'The message id' }),
        channel: Type.Optional(Type.String({ description: "Audio channel. Default 'team_radio'" })),
        denoise: Type.Optional(Type.Boolean({ description: 'The denoised voice (default) or the raw onboard audio' })),
        policy: Type.Optional(Type.Union([Type.Literal('interrupt'), Type.Literal('queue')])),
      }),
    },
    async ({ utterance, channel, denoise, policy }): Promise<void> => {
      const data = useSessionData.getState();
      if (data.state !== 'ready' || data.sessionKey == null) throw new Error('The session data is not ready.');
      // Read as of the playhead, so a message the viewer hasn't reached can't be played.
      const found = (await sessionSql(`SELECT ${COLUMNS} FROM radio_utterances WHERE utterance_id = ?`, [utterance])).rows[0];
      if (!found) throw new Error(`No team radio message ${utterance} at the frame on screen.`);
      const row = toUtterance(found);
      const onboard = useSession.getState().channels.find((c) => c.kind === 'onboard' && c.number === row.driver);
      const label = onboard?.driverCode ?? onboard?.label ?? String(row.driver);
      const played = row.hasAudio && (await replayUtterance({ sessionKey: data.sessionKey, row, channel, denoise, policy, label }));
      if (!played) throw new Error(`The recording of team radio message ${utterance} is no longer kept.`);
    },
  ),
  skip: write(
    {
      description: "End whatever an audio channel is playing, so the next message waiting starts. Returns whether anything was playing.",
      args: Type.Object({ channel: Type.Optional(Type.String({ description: "Audio channel. Default 'team_radio'" })) }),
    },
    ({ channel }): boolean => skipChannel(channel),
  ),
};
