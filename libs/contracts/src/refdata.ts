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
import type { Circuit, CircuitCorner } from './session-data.js';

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
