import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseCircuitRefdata } from '../../shared/circuitRefdata';
import {
  loadCuratedOverlay,
  mergeCircuitRefdata,
  selectSessionsForCircuit,
  type DerivedCircuitData,
} from './buildCircuits';
import type { ArchiveSessionRef } from './f1Archive';

const DERIVED: DerivedCircuitData = {
  circuitKey: 9,
  name: 'Austin',
  outline: { x: [100, 200, 300], y: [400, 500, 600] },
  pitLoss: { normal: 21.4, safetyCar: 13.8, virtualSafetyCar: null },
  marshalSectors: 18,
  sources: { outlineSessionKey: 11396, pitLossSessions: [11396], marshalSectorsSessions: [11396] },
};

describe('mergeCircuitRefdata', () => {
  it('emits valid v1 refdata without a curated overlay', () => {
    const doc = mergeCircuitRefdata(DERIVED, null, '2026-11-28T00:00:00Z');
    expect(doc).toEqual({
      schemaVersion: 1,
      circuitKey: 9,
      name: 'Austin',
      generatedAt: '2026-11-28T00:00:00Z',
      outline: DERIVED.outline,
      rotation: null,
      corners: null,
      pitLoss: DERIVED.pitLoss,
      marshalSectors: 18,
      sources: DERIVED.sources,
    });
    expect(parseCircuitRefdata(doc, 9, 2026, 1)).toMatchObject({
      circuitKey: 9,
      name: 'Austin',
      rotation: 0,
      corners: [],
      pitLoss: DERIVED.pitLoss,
      marshalSectors: 18,
    });
  });

  it('merges curated overlays with field-level precedence over derived values', () => {
    const doc = mergeCircuitRefdata(
      DERIVED,
      {
        rotation: 42,
        corners: [{ number: 1, x: 100, y: 400, angle: 90, distance: 500 }],
        pitLoss: { virtualSafetyCar: 14.2 },
        byYear: { '2024': { pitLoss: { normal: 22.0 } } },
      },
      '2026-11-28T00:00:00Z',
    );
    expect(doc.outline).toEqual(DERIVED.outline);
    expect(doc.rotation).toBe(42);
    expect(doc.corners).toHaveLength(1);
    expect(doc.pitLoss).toEqual({ normal: 21.4, safetyCar: 13.8, virtualSafetyCar: 14.2 });
    expect(doc.marshalSectors).toBe(18);
    expect(doc.sources?.curated).toBe(true);
    expect(parseCircuitRefdata(doc, 9, 2024, 1)?.pitLoss.normal).toBe(22.0);
    expect(parseCircuitRefdata(doc, 9, 2026, 1)?.pitLoss.normal).toBe(21.4);
  });

  it('loads curated JSON overlay from disk when present and returns null when absent', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omfv-refdata-curated-'));
    try {
      expect(loadCuratedOverlay(dir, 9)).toBeNull();
      fs.writeFileSync(path.join(dir, '9.json'), JSON.stringify({ rotation: 15 }), 'utf8');
      expect(loadCuratedOverlay(dir, 9)).toEqual({ rotation: 15 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('selectSessionsForCircuit', () => {
  const mk = (sessionKey: number, year: number, sessionType: string, sessionName: string): ArchiveSessionRef => ({
    year,
    meetingKey: year * 10,
    sessionKey,
    circuitKey: 9,
    circuitName: 'Austin',
    sessionType,
    sessionName,
    path: `${year}/race`,
    startMs: year * 1_000_000 + sessionKey,
    endMs: null,
  });

  it('picks newest full Grands Prix (excluding sprints) for pit loss and prefers races/qualifying for outline', () => {
    const sessions = [
      mk(1, 2023, 'Race', 'Race'),
      mk(2, 2024, 'Race', 'Sprint'),
      mk(3, 2024, 'Race', 'Race'),
      mk(4, 2025, 'Qualifying', 'Qualifying'),
      mk(5, 2025, 'Race', 'Race'),
      mk(6, 2026, 'Practice', 'Practice 1'),
      mk(7, 2026, 'Race', 'Race'),
    ];
    const { races, outlineCandidates } = selectSessionsForCircuit(sessions);
    expect(races.map((s) => s.sessionKey)).toEqual([7, 5, 3]);
    expect(outlineCandidates.map((s) => s.sessionKey)).toEqual([7, 5, 3]);
  });
});
