/**
 * What the session database hands out. Names follow OpenF1 so its docs and API serve as a reference
 * (https://openf1.org/docs), except that every time is UTC milliseconds rather than an ISO string.
 */

/** The first season with the feeds this data needs, and the first OpenF1 covers. */
export const FIRST_SUPPORTED_YEAR = 2023;

/** Tables reachable through SQL. Each one only shows what the feed had revealed by the playhead. */
export const SQL_TABLES = [
  'car_data',
  'championship_drivers',
  'championship_teams',
  'drivers',
  'intervals',
  'lap_summary',
  'laps',
  'location',
  'overtakes',
  'pit',
  'pit_lane',
  'position',
  'race_control',
  'radio_utterances',
  'session_result',
  'starting_grid',
  'stints',
  'track_status',
  'weather',
] as const;

export type SqlTable = (typeof SQL_TABLES)[number];

/** A table as SQL sees it, with its columns as SQLite reports them. */
export interface SqlTableInfo {
  name: string;
  columns: string[];
  /** What it's for, on a table the agent can't tell from its columns alone. */
  about?: string;
}

export interface Meeting {
  meeting_key: number;
  meeting_name: string;
  meeting_official_name: string | null;
  year: number;
  round: number | null;
  location: string | null;
  country_key: number | null;
  country_code: string | null;
  country_name: string | null;
  circuit_key: number | null;
  circuit_short_name: string | null;
  gmt_offset: string | null;
  date_start: number | null;
  date_end: number | null;
}

export interface ScheduleSession {
  session_key: number;
  meeting_key: number;
  session_name: string;
  session_type: string;
  year: number;
  date_start: number | null;
  date_end: number | null;
  gmt_offset: string | null;
  /** Where its files are in F1's archive. Null until the session has happened. */
  path: string | null;
}

export interface Schedule {
  meetings: Meeting[];
  sessions: ScheduleSession[];
  refreshedAt: number | null;
}

/** Known meetings and sessions are kept when a refresh fails: `reason` then says what went wrong. */
export type ScheduleView = { state: 'loading' | 'ready'; reason: string | null } & Schedule;

/** A numbered corner, at its apex on the outline's coordinates. */
export interface CircuitCorner {
  number: number;
  x: number;
  y: number;
  /** Degrees, for placing its number beside the track. */
  angle: number;
  /** How far along the lap it is, on the outline's scale. */
  distance: number;
}

/**
 * A circuit: its outline, corners, rotation, pit loss and marshal sector count. Loaded from
 * `omfv-refdata` when hosted; if the hosted copy is missing or has no outline, the outline is
 * derived on the fly from `location` telemetry and any missing optional fields stay null/empty.
 * It doesn't depend on the playhead: a circuit can't spoil a race.
 */
export interface Circuit {
  /** F1's own circuit key, as the schedule's `circuit_key`. */
  circuitKey: number;
  name: string;
  /** When it was last fetched or derived, in UTC milliseconds. */
  refreshedAt: number;
  /** The track as one closed line, in the same units as `location`'s x and y. Empty until available. */
  outline: { x: number[]; y: number[] };
  /** Where `outline` came from, so a hosted copy replaces a locally derived fallback. */
  outlineSource?: 'hosted' | 'derived';
  corners: CircuitCorner[];
  /** Degrees to turn the outline by so it reads the usual way up. */
  rotation: number;
  /** Seconds lost to a stop, under green, a safety car and a virtual one. Null where missing or unreadable. */
  pitLoss: { normal: number | null; safetyCar: number | null; virtualSafetyCar: number | null };
  /**
   * How many marshal sectors the track is cut into, numbered from 1 as race control's sector flags are.
   * Null when not known.
   */
  marshalSectors?: number | null;
}

/**
 * The open session's circuit. A stale copy stays `ready` when a refresh fails, with `reason` saying why.
 * `loading` until the circuit's key is known and it has been fetched or found in the cache.
 */
export type CircuitView =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'failed'; reason: string }
  | ({ state: 'ready'; reason: string | null } & Circuit);

export interface DriverEntry {
  driver_number: number;
  broadcast_name: string | null;
  full_name: string | null;
  name_acronym: string | null;
  team_name: string | null;
  team_colour: string | null;
  first_name: string | null;
  last_name: string | null;
  headshot_url: string | null;
  country_code: string | null;
}

export interface StartingGridEntry {
  driver_number: number;
  position: number | null;
  lap_duration: number | null;
}

export interface SessionResultEntry {
  driver_number: number;
  position: number | null;
  number_of_laps: number | null;
  points: number | null;
  dnf: boolean;
  dns: boolean;
  dsq: boolean;
  /** Seconds, or one per qualifying part. */
  duration: number | Array<number | null> | null;
  /** Seconds or text such as "+1 LAP", or one per qualifying part. */
  gap_to_leader: number | string | Array<number | null> | null;
}

/** The roster and lap count as they stood at the playhead. Everything else is in SQL. */
export interface SessionObjects {
  drivers: DriverEntry[];
  /** The leader's lap and the scheduled distance. Null in a session without them, such as practice. */
  lapCount: LapCount | null;
}

export interface LapCount {
  current: number;
  /** The scheduled distance, known from the start. */
  total: number;
}

export type Dataset = 'timing' | 'telemetry' | 'results';

/** How much of a dataset the database holds, and whether that's final. */
export interface DatasetState {
  state: 'absent' | 'loading' | 'partial' | 'complete' | 'failed';
  /** Why it's partial or failed. Never says anything about how the session went. */
  reason: string | null;
}

/** What the main process knows about a session's data. Only `datasets` reaches `sessionData`. */
export interface SessionCoverage {
  source: 'archive' | 'live' | null;
  datasets: Record<Dataset, DatasetState>;
  /** Feeds the archive doesn't have for this session. */
  missingFeeds: string[];
  /** Spans a live capture missed. `from` is null when the capture began after the session did. */
  gaps: Array<{ from: number; to: number | null }>;
  /** When a live capture began. */
  capturedFrom: number | null;
}

/** Status of optional background historical backfill during a live session. */
export interface BackfillStatus {
  /**
   * - `catching-up`: background backfill is fetching or waiting for chunks up to when this viewer joined.
   * - `complete`: historical backfill has covered up to when this viewer joined (or the session finished).
   * - `unavailable`: no backfill capture exists for this session yet (live data from join time only).
   */
  state: 'catching-up' | 'complete' | 'unavailable';
  /** Earliest timestamp covered by the local capture so far (UTC ms), if any. */
  capturedFrom: number | null;
  /** Latest timestamp covered by historical backfill chunks so far (UTC ms), if any. */
  backfilledTo: number | null;
  /** When this viewer's direct live connection began (UTC ms) — backfill catches up to this point. */
  targetUntilMs: number | null;
}

/** Whether there's session data and, if not, why. The data only exists once it's ready. */
export type SessionDataView =
  | { state: 'idle' }
  | { state: 'unsupported'; reason: string }
  | { state: 'loading'; sessionKey: number | null; datasets: Record<Dataset, DatasetState> | null }
  | { state: 'failed'; reason: string }
  /**
   * There's data, but the frame on screen can't be placed on it, or the live video hasn't reached it yet.
   * Nothing at the playhead is visible: `reason` says why in a few words, and `detail` explains it in full.
   * `drivers` is still the roster, as the data last has it: who is entered isn't news, and codes, colours
   * and mentions need it. Empty until the data has one.
   */
  | {
      state: 'waiting';
      sessionKey: number;
      datasets: Record<Dataset, DatasetState>;
      reason: string;
      detail: string;
      /** It should clear by itself within seconds, as a live video that hasn't said what time it shows does. */
      brief: boolean;
      /** The data is there and ahead of the live video: it shows when the video reaches the moment it arrived. */
      ahead: boolean;
      tables: SqlTableInfo[];
      drivers: DriverEntry[];
      /** Present only on live sessions when optional background backfill is configured. */
      backfill?: BackfillStatus | null;
    }
  | ({
      state: 'ready';
      sessionKey: number;
      datasets: Record<Dataset, DatasetState>;
      /** Goes up each time what can be seen may have changed. */
      revision: number;
      /** The frame on screen, on the feed's clock in UTC milliseconds. Null when it isn't known. */
      playheadMs: number | null;
      /** Every table SQL can read, and its columns. The same for every session. */
      tables: SqlTableInfo[];
      /** Present only on live sessions when optional background backfill is configured. */
      backfill?: BackfillStatus | null;
    } & SessionObjects);

import type { FeedClock } from './session.js';

const NO_DRIVERS: readonly DriverEntry[] = Object.freeze([]);

/** The session's roster: at the playhead once the data is `ready`, as the data last has it while `waiting`, else empty. */
export function rosterOf(data: SessionDataView): readonly DriverEntry[] {
  return data.state === 'ready' || data.state === 'waiting' ? data.drivers : NO_DRIVERS;
}

export interface SqlRows {
  columns: string[];
  rows: Array<Record<string, unknown>>;
}

/** Sent to the renderer whenever a session's ingestion moves on. */
export interface DataStatus {
  sessionKey: number | null;
  state: 'unsupported' | 'loading' | 'ready' | 'failed';
  reason: string | null;
  coverage: SessionCoverage | null;
  /** Where the feed's timeline sits, for placing a replay's video frames on it. */
  clock: FeedClock | null;
  /**
   * The viewer's own marks of the start on this video, at most one of each kind: the only way a replay's frames are
   * placed. Kept in the session database, so they outlive the app and a fresh ingest.
   */
  marks: SyncMark[];
  /**
   * OMFV's own start for this video, published to `omfv-refdata` by startfinder: what places it when the viewer
   * hasn't marked the start. Null when none is published for it, or it was withdrawn.
   */
  published?: PublishedStart | null;
  /** The tables SQL can read, as the database reports them. Null when there's no session to read. */
  tables: SqlTableInfo[] | null;
  /** Optional background live backfill status (omitted/null when backfill is not configured or not live). */
  backfill?: BackfillStatus | null;
}

/**
 * Where the viewer marked the start of a session, lights out or green, on one video. Its kind follows how the
 * video is placed. A `replay` mark, for a video with no frame time, is the video millisecond of the start. A `live`
 * mark, for a stream that says what time each frame shows, is the lead of that time over the feed: the frame time
 * at the mark less when the feed's session clock started. Without one, a default lead stands in.
 */
export interface SyncMark {
  kind: 'replay' | 'live';
  ms: number;
}

/**
 * A start OMFV publishes for one video, found by startfinder. It stands in for the viewer's mark of the same kind,
 * which overrides it: `replayMs` like a `replay` mark, `liveLeadMs` like a `live` mark.
 */
export interface PublishedStart {
  /** The video millisecond of the start on the replay. Null when only a live lead is published. */
  replayMs: number | null;
  /** The lead of a live stream's frame time over the feed's clock start. Null until a live start is published. */
  liveLeadMs: number | null;
  /** `lights out`, or `green light`. */
  name: string | null;
  /** What showed the start: `light`, or `session clock`. */
  by: string | null;
  /** How far off the start may be, in milliseconds. */
  precisionMs: number | null;
}
