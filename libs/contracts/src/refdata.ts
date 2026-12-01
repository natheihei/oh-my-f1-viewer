/**
 * The v1 static reference-data contract between `refdata/` (the generator/publisher writing to R2)
 * and the OMFV client (reading from `omfv-refdata`).
 *
 * Schema versioning lives in the URL prefix (`v1/...`) and `schemaVersion: 1` inside each file.
 * Additive optional fields stay under `v1/`; breaking format changes bump to `v2/`.
 *
 * Every data field besides `schemaVersion` and `circuitKey` is optional/nullable so partial
 * records (for example, pit loss without an outline, or an outline without corners) remain valid
 * and the client can degrade gracefully or derive the outline on the fly.
 */
import type { Circuit, CircuitCorner, PublishedStart } from './session-data.js';

export const REFDATA_SCHEMA_VERSION = 1 as const;
export const DEFAULT_REFDATA_BASE_URL = 'https://refdata.oh-my-f1-viewer.yueyao.run';

export interface CircuitPitLoss {
  normal: number | null;
  safetyCar: number | null;
  virtualSafetyCar: number | null;
}

export interface CircuitOutline {
  x: number[];
  y: number[];
}

/** Fields that can appear at the top level or inside a `byYear` override. */
export interface CircuitRefdataFields {
  name?: string | null;
  outline?: CircuitOutline | null;
  rotation?: number | null;
  corners?: CircuitCorner[] | null;
  pitLoss?: Partial<CircuitPitLoss> | null;
  marshalSectors?: number | null;
}

/** Provenance recorded by `refdata/build` for auditing. Ignored by the client. */
export interface CircuitRefdataSources {
  outlineSessionKey?: number | null;
  pitLossSessions?: number[];
  marshalSectorsSessions?: number[];
  curated?: boolean;
}

/** One circuit document stored at `v1/circuits/{circuitKey}.json` in the `omfv-refdata` bucket. */
export interface CircuitRefdataV1 extends CircuitRefdataFields {
  schemaVersion: 1;
  circuitKey: number;
  generatedAt?: string | null;
  /** Optional per-season overrides for circuits whose layout or pit loss changed between years. */
  byYear?: Record<string, CircuitRefdataFields> | null;
  sources?: CircuitRefdataSources;
}

/** R2 object key for a circuit document. */
export const circuitRefdataKey = (circuitKey: number): string => `v1/circuits/${circuitKey}.json`;

/** Public HTTPS URL for a circuit document. */
export const circuitRefdataUrl = (circuitKey: number, baseUrl = DEFAULT_REFDATA_BASE_URL): string => {
  let end = baseUrl.length;
  while (end > 0 && baseUrl.charCodeAt(end - 1) === 47) end--;
  return `${baseUrl.slice(0, end)}/${circuitRefdataKey(circuitKey)}`;
};

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function positiveSeconds(value: unknown): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return finite(n) && n > 0 ? n : null;
}

function positiveInt(value: unknown): number | null {
  return finite(value) && Number.isInteger(value) && value > 0 ? value : null;
}

function parseOutline(raw: unknown): CircuitOutline | null {
  if (!raw || typeof raw !== 'object') return null;
  const { x, y } = raw as { x?: unknown; y?: unknown };
  if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length || x.length < 2) return null;
  if (!x.every(finite) || !y.every(finite)) return null;
  return { x: [...x], y: [...y] };
}

function parseCorner(raw: unknown): CircuitCorner | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as { number?: unknown; x?: unknown; y?: unknown; angle?: unknown; distance?: unknown };
  if (!finite(c.number) || !finite(c.x) || !finite(c.y)) return null;
  return {
    number: c.number,
    x: c.x,
    y: c.y,
    angle: finite(c.angle) ? c.angle : 0,
    distance: finite(c.distance) ? c.distance : 0,
  };
}

function parseCorners(raw: unknown): CircuitCorner[] {
  return Array.isArray(raw) ? raw.map(parseCorner).filter((c): c is CircuitCorner => c !== null) : [];
}

function parsePitLoss(raw: unknown): CircuitPitLoss {
  if (!raw || typeof raw !== 'object') return { normal: null, safetyCar: null, virtualSafetyCar: null };
  const p = raw as { normal?: unknown; safetyCar?: unknown; virtualSafetyCar?: unknown };
  return {
    normal: positiveSeconds(p.normal),
    safetyCar: positiveSeconds(p.safetyCar),
    virtualSafetyCar: positiveSeconds(p.virtualSafetyCar),
  };
}

function mergePitLoss(base: unknown, over: unknown): CircuitPitLoss {
  const b = parsePitLoss(base);
  if (!over || typeof over !== 'object') return b;
  const o = over as { normal?: unknown; safetyCar?: unknown; virtualSafetyCar?: unknown };
  return {
    normal: 'normal' in o ? positiveSeconds(o.normal) : b.normal,
    safetyCar: 'safetyCar' in o ? positiveSeconds(o.safetyCar) : b.safetyCar,
    virtualSafetyCar: 'virtualSafetyCar' in o ? positiveSeconds(o.virtualSafetyCar) : b.virtualSafetyCar,
  };
}

/**
 * Parses a v1 circuit document from `omfv-refdata` into the app's `Circuit` shape, applying any
 * `byYear[year]` override. Returns null only if the document is not a valid v1 record for
 * `circuitKey`; missing optional fields (including `outline`) are tolerated cleanly.
 */
export function parseCircuitRefdata(raw: unknown, circuitKey: number, year: number, now: number): Circuit | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.schemaVersion !== REFDATA_SCHEMA_VERSION) return null;
  if (r.circuitKey != null && Number(r.circuitKey) !== circuitKey) return null;

  const byYear = r.byYear && typeof r.byYear === 'object' && !Array.isArray(r.byYear) ? (r.byYear as Record<string, unknown>) : null;
  const yearOver = byYear?.[String(year)];
  const over = yearOver && typeof yearOver === 'object' && !Array.isArray(yearOver) ? (yearOver as Record<string, unknown>) : null;

  const pick = (field: string): unknown => (over && field in over ? over[field] : r[field]);

  const rawName = pick('name');
  const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : `Circuit ${circuitKey}`;
  const outline = parseOutline(pick('outline'));
  const rawRotation = pick('rotation');
  const rotation = finite(rawRotation) ? rawRotation : 0;
  const corners = parseCorners(pick('corners'));
  const pitLoss = over && 'pitLoss' in over ? mergePitLoss(r.pitLoss, over.pitLoss) : parsePitLoss(r.pitLoss);
  const marshalSectors = positiveInt(pick('marshalSectors'));

  return {
    circuitKey,
    name,
    refreshedAt: now,
    outline: outline ?? { x: [], y: [] },
    outlineSource: outline ? 'hosted' : undefined,
    corners,
    rotation,
    pitLoss,
    marshalSectors,
  };
}

/** Whether a circuit carries a drawable closed track outline. */
export function hasOutline(circuit: Pick<Circuit, 'outline'> | null | undefined): boolean {
  return !!circuit && circuit.outline.x.length >= 2 && circuit.outline.x.length === circuit.outline.y.length;
}

// --- Session starts (`v1/starts/{contentId}.json`) ---

/** Where the start of every published video lives, under the same bucket as the circuits. */
export const STARTS_PREFIX = 'v1/starts/';

/**
 * One video's start, as startfinder publishes it at `v1/starts/{contentId}.json`. A start is never deleted: one that
 * shouldn't be used is published again as `withdrawn`, with no start, so a client that downloaded it drops it.
 */
export interface StartRefdataV1 {
  schemaVersion: 1;
  /** The F1 TV content id of the video, the same for every viewer. */
  contentId: number;
  status: 'found' | 'withdrawn';
  /** When this version was published, as an ISO timestamp. A client never goes back to an older version. */
  publishedAt: string;
  sessionKey?: number | null;
  meetingKey?: number | null;
  year?: number | null;
  title?: string | null;
  type?: string | null;
  /** On the replay: the video millisecond of the first frame after the start. Null when withdrawn. */
  start: {
    /** `lights out`, or `green light`. */
    name: string;
    ms: number;
    /** How far off `ms` may be: one frame by a light, about a second by the session clock. */
    precisionMs: number;
    frame?: number;
    fps?: number;
  } | null;
  /** On a live stream: the lead of its frame time over the feed's clock start. Reserved: nothing publishes it yet. */
  live?: { leadMs: number } | null;
  /** What showed the start: `light`, or `session clock`. */
  by?: string | null;
  confidence?: { before: number; after: number } | null;
  /** When startfinder found it, as an ISO timestamp. */
  detectedAt?: string | null;
  model?: string | null;
  /** Why it was withdrawn. */
  reason?: string | null;
}

/** A published start as a client reads it. */
export interface StartRefdata {
  contentId: number;
  status: 'found' | 'withdrawn';
  publishedAtMs: number;
  sessionKey: number | null;
  /** Null when withdrawn, or when a found record carries neither a replay start nor a live lead. */
  start: PublishedStart | null;
}

/** R2 object key for a video's start. */
export const startRefdataKey = (contentId: number): string => `${STARTS_PREFIX}${contentId}.json`;

/** Public HTTPS URL for a video's start. */
export const startRefdataUrl = (contentId: number, baseUrl = DEFAULT_REFDATA_BASE_URL): string => {
  let end = baseUrl.length;
  while (end > 0 && baseUrl.charCodeAt(end - 1) === 47) end--;
  return `${baseUrl.slice(0, end)}/${startRefdataKey(contentId)}`;
};

const nonNegative = (value: unknown): value is number => finite(value) && value >= 0;
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

/**
 * Parses a v1 start document for `contentId`. Returns null when it isn't one: a wrong schema version, another video,
 * an unknown status, or no publish time. A `found` record whose start is unreadable reads as having no start.
 */
export function parseStartRefdata(raw: unknown, contentId: number): StartRefdata | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.schemaVersion !== REFDATA_SCHEMA_VERSION) return null;
  if (Number(r.contentId) !== contentId) return null;
  if (r.status !== 'found' && r.status !== 'withdrawn') return null;
  const publishedAtMs = typeof r.publishedAt === 'string' ? Date.parse(r.publishedAt) : NaN;
  if (!Number.isFinite(publishedAtMs)) return null;
  const sessionKey = positiveInt(r.sessionKey);
  if (r.status === 'withdrawn') return { contentId, status: 'withdrawn', publishedAtMs, sessionKey, start: null };

  const s = r.start && typeof r.start === 'object' && !Array.isArray(r.start) ? (r.start as Record<string, unknown>) : null;
  const replayMs = s && nonNegative(s.ms) ? s.ms : null;
  const live = r.live && typeof r.live === 'object' && !Array.isArray(r.live) ? (r.live as Record<string, unknown>) : null;
  const liveLeadMs = live && finite(live.leadMs) ? live.leadMs : null;
  const start: PublishedStart | null =
    replayMs === null && liveLeadMs === null
      ? null
      : {
          replayMs,
          liveLeadMs,
          name: s ? text(s.name) : null,
          by: text(r.by),
          precisionMs: s && nonNegative(s.precisionMs) ? s.precisionMs : null,
        };
  return { contentId, status: 'found', publishedAtMs, sessionKey, start };
}
