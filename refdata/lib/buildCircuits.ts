/**
 * Pure circuit refdata assembly & curated overlay merging, plus F1-archive ingestion driver.
 * Never reads from MultiViewer — all auto-derived fields come strictly from F1's own archives.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  deriveMarshalSectors,
  derivePitLoss,
  type PitLossLap,
} from '../../shared/circuitDerive';
import {
  parseCircuitRefdata,
  REFDATA_SCHEMA_VERSION,
  type CircuitOutline,
  type CircuitPitLoss,
  type CircuitRefdataFields,
  type CircuitRefdataSources,
  type CircuitRefdataV1,
} from '../../shared/circuitRefdata';
import { ingestTelemetry, ingestTiming, type FeedFiles } from '../../electron/timingdb/ingest';
import { TimingStore } from '../../electron/timingdb/store';
import type { ArchiveSessionRef } from './f1Archive';

/** Shape of an optional curated JSON overlay in `refdata/curated/circuits/{circuitKey}.json`. */
export interface CuratedCircuitOverlay extends CircuitRefdataFields {
  byYear?: Record<string, CircuitRefdataFields> | null;
}

export interface DerivedCircuitData {
  circuitKey: number;
  name: string;
  outline: CircuitOutline | null;
  pitLoss: CircuitPitLoss;
  marshalSectors: number | null;
  sources: CircuitRefdataSources;
}

function mergePitLoss(base: CircuitPitLoss, over: Partial<CircuitPitLoss> | null | undefined): CircuitPitLoss {
  if (!over) return base;
  return {
    normal: 'normal' in over ? (over.normal ?? null) : base.normal,
    safetyCar: 'safetyCar' in over ? (over.safetyCar ?? null) : base.safetyCar,
    virtualSafetyCar: 'virtualSafetyCar' in over ? (over.virtualSafetyCar ?? null) : base.virtualSafetyCar,
  };
}

/**
 * Merges auto-derived circuit data (from F1 archives) with an optional curated JSON overlay.
 * Curated fields take precedence over auto-derived ones while preserving any derived fields the
 * overlay leaves unspecified.
 */
export function mergeCircuitRefdata(
  derived: DerivedCircuitData,
  curated: CuratedCircuitOverlay | null,
  generatedAt: string,
): CircuitRefdataV1 {
  const c = curated ?? {};
  const doc: CircuitRefdataV1 = {
    schemaVersion: REFDATA_SCHEMA_VERSION,
    circuitKey: derived.circuitKey,
    name: 'name' in c ? (c.name ?? derived.name) : derived.name,
    generatedAt,
    outline: 'outline' in c ? (c.outline ?? null) : derived.outline,
    rotation: 'rotation' in c ? (c.rotation ?? null) : null,
    corners: 'corners' in c ? (c.corners ?? null) : null,
    pitLoss: mergePitLoss(derived.pitLoss, c.pitLoss),
    marshalSectors: 'marshalSectors' in c ? (c.marshalSectors ?? null) : derived.marshalSectors,
    ...(c.byYear ? { byYear: c.byYear } : {}),
    sources: {
      ...derived.sources,
      ...(curated ? { curated: true } : {}),
    },
  };
  return doc;
}

/** Loads `refdata/curated/circuits/{circuitKey}.json` if it exists, or returns null. */
export function loadCuratedOverlay(curatedDir: string, circuitKey: number): CuratedCircuitOverlay | null {
  const file = path.join(curatedDir, `${circuitKey}.json`);
  if (!fs.existsSync(file)) return null;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Curated overlay ${file} must be a JSON object.`);
  }
  return raw as CuratedCircuitOverlay;
}

export interface CircuitBuildDeps {
  fetchTiming: (sessionPath: string) => Promise<FeedFiles>;
  fetchPosition: (sessionPath: string) => Promise<FeedFiles>;
  now?: () => Date;
}

const isRaceSession = (s: ArchiveSessionRef): boolean =>
  s.sessionType.toLowerCase() === 'race' && !/sprint/i.test(s.sessionName);

const isQualifyingSession = (s: ArchiveSessionRef): boolean =>
  s.sessionType.toLowerCase() === 'qualifying' && !/sprint/i.test(s.sessionName);

/**
 * Picks which sessions to inspect for one circuit:
 * - Up to 3 newest full Grands Prix for pit loss and marshal sector count.
 * - Newest Qualifying or Race sessions (up to 3 candidates) for outline derivation.
 */
export function selectSessionsForCircuit(sessions: readonly ArchiveSessionRef[]): {
  races: ArchiveSessionRef[];
  outlineCandidates: ArchiveSessionRef[];
} {
  const sorted = [...sessions].sort((a, b) => (b.startMs ?? 0) - (a.startMs ?? 0) || b.sessionKey - a.sessionKey);
  const races = sorted.filter(isRaceSession).slice(0, 3);
  const qualis = sorted.filter(isQualifyingSession).slice(0, 2);
  // Prefer a recent Grand Prix (lots of clean laps + already fetched for pit loss), then qualifying, then any session.
  const seen = new Set<number>();
  const outlineCandidates: ArchiveSessionRef[] = [];
  for (const s of [...races, ...qualis, ...sorted]) {
    if (seen.has(s.sessionKey)) continue;
    seen.add(s.sessionKey);
    outlineCandidates.push(s);
    if (outlineCandidates.length >= 3) break;
  }
  return { races, outlineCandidates };
}

/**
 * Builds one `CircuitRefdataV1` document for `circuitKey` using an in-memory `TimingStore` over
 * F1's own archives plus any curated overlay.
 */
export async function buildCircuitFromArchives(
  circuitKey: number,
  sessions: readonly ArchiveSessionRef[],
  curated: CuratedCircuitOverlay | null,
  deps: CircuitBuildDeps,
): Promise<CircuitRefdataV1> {
  const now = deps.now ? deps.now() : new Date();
  const nowMs = now.getTime();
  const { races, outlineCandidates } = selectSessionsForCircuit(sessions);
  const latest = [...sessions].sort((a, b) => (b.startMs ?? 0) - (a.startMs ?? 0))[0];
  const name = latest?.circuitName || `Circuit ${circuitKey}`;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `omfv-refdata-c${circuitKey}-`));
  const store = new TimingStore(path.join(tmpDir, 'timing.sqlite'));
  const ingestedTiming = new Set<number>();

  const ensureTiming = async (s: ArchiveSessionRef): Promise<void> => {
    if (ingestedTiming.has(s.sessionKey)) return;
    const feeds = await deps.fetchTiming(s.path);
    ingestTiming(
      store,
      { meetingKey: s.meetingKey, sessionKey: s.sessionKey, isRace: s.sessionType.toLowerCase() === 'race' },
      feeds,
      s.endMs,
      nowMs,
    );
    ingestedTiming.add(s.sessionKey);
  };

  try {
    // 1. Pit loss & marshal sectors from recent full Grands Prix.
    const pitLossLaps: PitLossLap[][] = [];
    const pitLossSessions: number[] = [];
    const allSectors: Array<number | null> = [];
    const marshalSectorsSessions: number[] = [];

    for (const race of races) {
      await ensureTiming(race);
      const laps = store.sql(
        race.sessionKey,
        Number.MAX_SAFE_INTEGER,
        'SELECT driver_number, lap_number, lap_duration, is_pit_in_lap, is_pit_out_lap, track_status FROM lap_summary',
      ).rows as unknown as PitLossLap[];
      if (laps.length) {
        pitLossLaps.push(laps);
        pitLossSessions.push(race.sessionKey);
      }
      const rc = store.sql(race.sessionKey, Number.MAX_SAFE_INTEGER, 'SELECT sector FROM race_control WHERE sector IS NOT NULL').rows;
      if (rc.length) {
        marshalSectorsSessions.push(race.sessionKey);
        for (const r of rc) allSectors.push(typeof r.sector === 'number' ? r.sector : null);
      }
    }

    // 2. Outline from the newest candidate session with clean `Position.z` data (unless curated overrides it).
    let outline: CircuitOutline | null = null;
    let outlineSessionKey: number | null = null;
    if (!curated || !('outline' in curated)) {
      for (const cand of outlineCandidates) {
        await ensureTiming(cand);
        const posFeeds = await deps.fetchPosition(cand.path);
        if (!posFeeds.files['Position.z']) continue;
        await ingestTelemetry(
          store,
          { meetingKey: cand.meetingKey, sessionKey: cand.sessionKey, isRace: cand.sessionType.toLowerCase() === 'race' },
          posFeeds,
          cand.endMs,
          nowMs,
          async () => {},
        );
        const derived = store.deriveOutline(cand.sessionKey);
        if (derived) {
          outline = derived;
          outlineSessionKey = cand.sessionKey;
          break;
        }
      }
    }

    const doc = mergeCircuitRefdata(
      {
        circuitKey,
        name,
        outline,
        pitLoss: derivePitLoss(pitLossLaps),
        marshalSectors: deriveMarshalSectors(allSectors),
        sources: {
          outlineSessionKey,
          pitLossSessions,
          marshalSectorsSessions,
        },
      },
      curated,
      now.toISOString(),
    );

    // Self-check against the client parser before publishing.
    const verified = parseCircuitRefdata(doc, circuitKey, now.getUTCFullYear(), nowMs);
    if (!verified) throw new Error(`Generated refdata for circuit ${circuitKey} failed client schema check.`);
    return doc;
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
