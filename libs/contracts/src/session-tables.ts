/**
 * The tables behind the session database: names, keys and columns. Building SQL from them is
 * electron/timingdb/schema.ts's job. What SQL can read, and its columns, reaches the renderer through
 * `sessionData.tables`, as SQLite reports it.
 */
import type { Dataset, SqlTable } from './session-data.js';

/** Names SQL can read that have no stored table: views over the others, built in electron/timingdb/schema.ts. */
export const DERIVED_TABLES = ['lap_summary'] as const satisfies readonly SqlTable[];

export type DerivedTable = (typeof DERIVED_TABLES)[number];

export type RowTable =
  | Exclude<SqlTable, DerivedTable>
  | 'lap_count';

export interface TableDefinition {
  name: RowTable;
  /** Which ingest fills it, and clears it to fill it again. `local` is what this app made itself: no ingest touches it. */
  dataset: Dataset | 'local';
  /** Columns making a row unique within a session. Must never be null. */
  key: string[];
  /** Everything else. A type of '' keeps whatever's stored, for columns that can hold a number or text. */
  columns: Record<string, 'INTEGER' | 'REAL' | 'TEXT' | ''>;
  versioned: boolean;
  /** Stored as JSON text, for lists. */
  json?: string[];
  /** Stored as 0 or 1, and read back as true or false in objects. */
  booleans?: string[];
  /** Columns a consumer doesn't see: internal keys. */
  hidden?: string[];
  /** Row storage keyed directly on the primary key, for tables with very many rows. */
  compact?: boolean;
  /**
   * Shown from its own `date`, when it happened, rather than `visible_from`, when the feed sent it. Only for telemetry: the feed
   * sends it in a batch once a second, and a sample's `date` is never after the frame on screen, so the viewer is watching what it describes.
   */
  shownAtDate?: boolean;
  /** What it's for, when its columns don't say. It reaches SQL's consumers, the agent among them, through `sessionData.tables`. */
  about?: string;
}

const CHAMPIONSHIP_ABOUT =
  'Races and sprints only. points_start and position_start are the standings going into this session. ' +
  'points_current and position_current are F1\'s projection if the session finished in the current order, so they change as it goes on. ' +
  'It can list drivers who are not in this session, such as ones who raced earlier in the season.';

export const TABLES: TableDefinition[] = [
  {
    name: 'car_data',
    dataset: 'telemetry',
    key: ['date', 'driver_number'],
    columns: { rpm: 'INTEGER', speed: 'INTEGER', n_gear: 'INTEGER', throttle: 'INTEGER', brake: 'INTEGER', drs: 'INTEGER' },
    versioned: false,
    compact: true,
    shownAtDate: true,
  },
  {
    name: 'location',
    dataset: 'telemetry',
    key: ['date', 'driver_number'],
    columns: { x: 'INTEGER', y: 'INTEGER', z: 'INTEGER' },
    versioned: false,
    compact: true,
    shownAtDate: true,
  },
  {
    name: 'position',
    dataset: 'timing',
    key: ['date', 'driver_number'],
    columns: { position: 'INTEGER' },
    versioned: false,
    compact: true,
  },
  {
    name: 'intervals',
    dataset: 'timing',
    key: ['date', 'driver_number'],
    columns: { gap_to_leader: '', interval: '' },
    versioned: false,
    compact: true,
  },
  {
    name: 'weather',
    dataset: 'timing',
    key: ['date'],
    columns: {
      air_temperature: 'REAL',
      humidity: 'REAL',
      pressure: 'REAL',
      rainfall: 'INTEGER',
      track_temperature: 'REAL',
      wind_direction: 'INTEGER',
      wind_speed: 'REAL',
    },
    versioned: false,
  },
  {
    // F1's own words for the status: AllClear, Yellow, SCDeployed, VSCDeployed, VSCEnding, Red.
    name: 'track_status',
    dataset: 'timing',
    key: ['date'],
    columns: { status: 'TEXT' },
    versioned: false,
  },
  {
    // One row per session: the lap the leader is on, and the scheduled distance.
    name: 'lap_count',
    dataset: 'timing',
    key: [],
    columns: { current_lap: 'INTEGER', total_laps: 'INTEGER' },
    versioned: true,
  },
  {
    name: 'overtakes',
    dataset: 'timing',
    key: ['date', 'overtaking_driver_number', 'overtaken_driver_number'],
    columns: { position: 'INTEGER' },
    versioned: false,
  },
  {
    name: 'race_control',
    dataset: 'timing',
    key: ['row_key'],
    columns: {
      date: 'INTEGER',
      driver_number: 'INTEGER',
      lap_number: 'INTEGER',
      category: 'TEXT',
      flag: 'TEXT',
      scope: 'TEXT',
      sector: 'INTEGER',
      qualifying_phase: 'INTEGER',
      message: 'TEXT',
    },
    versioned: false,
    hidden: ['row_key'],
  },
  {
    // Written by electron/radio/utterances.ts, not by a processor: what this app heard on a driver's onboard.
    name: 'radio_utterances',
    dataset: 'local',
    key: ['utterance_id'],
    columns: {
      driver_number: 'INTEGER',
      date_start: 'INTEGER',
      date_end: 'INTEGER',
      lap_number: 'INTEGER',
      duration_ms: 'INTEGER',
      partial: 'INTEGER',
      has_audio: 'INTEGER',
    },
    versioned: false,
    booleans: ['partial', 'has_audio'],
    about:
      "Team radio messages this app detected on a driver's onboard audio, one row each, shown once the message has ended. " +
      'It only holds what was heard while a tile was listening to that driver, so it has gaps: an empty result does not mean nobody spoke. ' +
      'partial is 1 when the start or end was cut off by a seek. has_audio is 1 while the recording is still kept. There is no transcript.',
  },
  {
    name: 'pit',
    dataset: 'timing',
    key: ['driver_number', 'lap_number'],
    columns: { date: 'INTEGER', pit_duration: 'REAL', lane_duration: 'REAL', stop_duration: 'REAL' },
    versioned: true,
  },
  {
    name: 'pit_lane',
    dataset: 'timing',
    key: ['date', 'driver_number'],
    columns: { in_pit: 'INTEGER' },
    versioned: false,
    booleans: ['in_pit'],
    about:
      'One row each time a car enters the pit lane (in_pit true) or leaves it (false), shown as the feed said so. A car is in the pit lane now when its latest row is true. ' +
      'Its first row is where it was when the feed first said, such as in the garage. Not every trip is a stop: cars drive through before a race starts, and wait there under a red flag. ' +
      'pit has the stop itself, once the car is out.',
  },
  {
    name: 'stints',
    dataset: 'timing',
    key: ['driver_number', 'stint_number'],
    columns: { lap_start: 'INTEGER', lap_end: 'INTEGER', compound: 'TEXT', tyre_age_at_start: 'INTEGER' },
    versioned: true,
  },
  {
    name: 'laps',
    dataset: 'timing',
    key: ['driver_number', 'lap_number'],
    columns: {
      date_start: 'INTEGER',
      duration_sector_1: 'REAL',
      duration_sector_2: 'REAL',
      duration_sector_3: 'REAL',
      i1_speed: 'INTEGER',
      i2_speed: 'INTEGER',
      st_speed: 'INTEGER',
      is_pit_out_lap: 'INTEGER',
      lap_duration: 'REAL',
      segments_sector_1: 'TEXT',
      segments_sector_2: 'TEXT',
      segments_sector_3: 'TEXT',
      // Ours, not OpenF1's: the car retired during this lap.
      is_out: 'INTEGER',
    },
    versioned: true,
    json: ['segments_sector_1', 'segments_sector_2', 'segments_sector_3'],
    booleans: ['is_pit_out_lap', 'is_out'],
  },
  {
    name: 'drivers',
    dataset: 'timing',
    key: ['driver_number'],
    columns: {
      broadcast_name: 'TEXT',
      full_name: 'TEXT',
      name_acronym: 'TEXT',
      team_name: 'TEXT',
      team_colour: 'TEXT',
      first_name: 'TEXT',
      last_name: 'TEXT',
      headshot_url: 'TEXT',
      country_code: 'TEXT',
    },
    versioned: true,
  },
  {
    name: 'championship_drivers',
    dataset: 'timing',
    key: ['driver_number'],
    columns: { position_start: 'INTEGER', position_current: 'INTEGER', points_start: 'REAL', points_current: 'REAL' },
    versioned: true,
    about: `One row per driver. ${CHAMPIONSHIP_ABOUT}`,
  },
  {
    name: 'championship_teams',
    dataset: 'timing',
    key: ['team_key'],
    columns: { team_name: 'TEXT', position_start: 'INTEGER', position_current: 'INTEGER', points_start: 'REAL', points_current: 'REAL' },
    versioned: true,
    hidden: ['team_key'],
    about: `One row per team. ${CHAMPIONSHIP_ABOUT}`,
  },
  {
    name: 'starting_grid',
    dataset: 'results',
    key: ['driver_number'],
    columns: { position: 'INTEGER', lap_duration: 'REAL' },
    versioned: false,
    about: 'Races and sprints only, from formula1.com, so empty in a live session. Shown from the start of the session. lap_duration is the qualifying time that set the place, in seconds.',
  },
  {
    name: 'session_result',
    dataset: 'results',
    key: ['driver_number'],
    columns: {
      position: 'INTEGER',
      number_of_laps: 'INTEGER',
      points: 'REAL',
      dnf: 'INTEGER',
      dns: 'INTEGER',
      dsq: 'INTEGER',
      duration: '',
      gap_to_leader: '',
    },
    versioned: false,
    json: ['duration', 'gap_to_leader'],
    booleans: ['dnf', 'dns', 'dsq'],
    about:
      'The published result, from formula1.com. Empty until the session has finished at the playhead, and in a live session. ' +
      'duration and gap_to_leader are seconds, gap_to_leader can be text such as +1 LAP, and in qualifying both are JSON lists with one value per part. dnf, dns and dsq are 0 or 1.',
  },
];

export const TABLE_BY_NAME = new Map(TABLES.map((table) => [table.name, table]));

/** The columns a row of this table has, apart from the ones every table has. */
export function rowColumns(table: TableDefinition): string[] {
  return [...table.key, ...Object.keys(table.columns)];
}

export function visibleColumns(table: TableDefinition): string[] {
  return rowColumns(table).filter((column) => !table.hidden?.includes(column));
}

/** What a SQL query sees of a table: the view over it, in this column order. */
export function sqlColumns(table: TableDefinition): string[] {
  return ['session_key', 'meeting_key', ...visibleColumns(table), 'visible_from'];
}
