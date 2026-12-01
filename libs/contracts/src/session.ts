/**
 * Core session database types, table schemas, feed clock, and stored radio utterance row shape.
 */
export { FIRST_SUPPORTED_YEAR, SQL_TABLES, rosterOf } from './session-data.js';
export type * from './session-data.js';
export { DERIVED_TABLES, TABLES, TABLE_BY_NAME, rowColumns, sqlColumns, visibleColumns } from './session-tables.js';
export type * from './session-tables.js';

/** What it takes to place a video frame on a feed's timeline. Read once, when a session is ingested. */
export interface FeedClock {
  /** Wall-clock UTC of feed offset 0. */
  feedBaseUtc: number | null;
  /** Feed offset of lights out or green. */
  clockStartOffsetMs: number | null;
  /** Feed offset of the scheduled start, which is a formation lap early. */
  scheduledStartOffsetMs: number | null;
  /** Feed offset of the last message. */
  durationMs: number;
}

/** One team radio message, as the `radio_utterances` table holds it. Its id stays the same however often it's detected again. */
export interface RadioUtterance {
  id: string;
  driver: number;
  /** When it started and ended, in UTC milliseconds on the playhead's clock. */
  startDateMs: number;
  endDateMs: number;
  lap: number | null;
  durationMs: number;
  /** Its start or end was cut off by a seek, so some of it is missing. */
  partial: boolean;
  /** Whether its recording is still in the cache, to play again. */
  hasAudio: boolean;
}
