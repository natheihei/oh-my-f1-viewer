import { describe, expect, it } from 'vitest';
import {
  circuitRefdataKey,
  circuitRefdataUrl,
  DEFAULT_REFDATA_BASE_URL,
  hasOutline,
  parseCircuitRefdata,
  type CircuitRefdataV1,
} from './circuitRefdata';

const AUSTIN: CircuitRefdataV1 = {
  schemaVersion: 1,
  circuitKey: 9,
  name: 'Austin',
  generatedAt: '2026-11-28T00:00:00Z',
  outline: { x: [10, 20, 30], y: [40, 50, 60] },
  rotation: 0,
  corners: [
    { number: 1, x: 3743.5, y: -4013.4, angle: -44.65, distance: 6420.3 },
    { number: 2, x: 100, y: 200, angle: 120, distance: 900 },
  ],
  pitLoss: { normal: 20.8, safetyCar: 13.5, virtualSafetyCar: 14.3 },
  marshalSectors: 18,
};

describe('circuitRefdata', () => {
  it('builds v1 keys and URLs under omfv-refdata', () => {
    expect(circuitRefdataKey(9)).toBe('v1/circuits/9.json');
    expect(circuitRefdataUrl(9)).toBe(`${DEFAULT_REFDATA_BASE_URL}/v1/circuits/9.json`);
    expect(circuitRefdataUrl(9, 'http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787/v1/circuits/9.json');
  });

  it('parses a complete v1 circuit document', () => {
    const parsed = parseCircuitRefdata(AUSTIN, 9, 2026, 77);
    expect(parsed).toEqual({
      circuitKey: 9,
      name: 'Austin',
      refreshedAt: 77,
      outline: { x: [10, 20, 30], y: [40, 50, 60] },
      outlineSource: 'hosted',
      corners: AUSTIN.corners,
      rotation: 0,
      pitLoss: { normal: 20.8, safetyCar: 13.5, virtualSafetyCar: 14.3 },
      marshalSectors: 18,
    });
    expect(hasOutline(parsed)).toBe(true);
  });

  it('applies per-year overrides cleanly, including partial pitLoss overrides', () => {
    const withYear: CircuitRefdataV1 = {
      ...AUSTIN,
      byYear: {
        '2023': {
          pitLoss: { normal: 22.1 },
          outline: { x: [1, 2], y: [3, 4] },
          rotation: 90,
        },
      },
    };
    const y2023 = parseCircuitRefdata(withYear, 9, 2023, 10);
    expect(y2023).toMatchObject({
      outline: { x: [1, 2], y: [3, 4] },
      outlineSource: 'hosted',
      rotation: 90,
      pitLoss: { normal: 22.1, safetyCar: 13.5, virtualSafetyCar: 14.3 },
      marshalSectors: 18,
    });
    const y2026 = parseCircuitRefdata(withYear, 9, 2026, 10);
    expect(y2026?.outline).toEqual({ x: [10, 20, 30], y: [40, 50, 60] });
    expect(y2026?.pitLoss.normal).toBe(20.8);
  });

  it('accepts partial records where outline or metadata are missing', () => {
    const partial = parseCircuitRefdata({ schemaVersion: 1, circuitKey: 9, pitLoss: { normal: 21.5 } }, 9, 2026, 5);
    expect(partial).toEqual({
      circuitKey: 9,
      name: 'Circuit 9',
      refreshedAt: 5,
      outline: { x: [], y: [] },
      outlineSource: undefined,
      corners: [],
      rotation: 0,
      pitLoss: { normal: 21.5, safetyCar: null, virtualSafetyCar: null },
      marshalSectors: null,
    });
    expect(hasOutline(partial)).toBe(false);
  });

  it('rejects wrong schemaVersion, wrong circuitKey, or non-objects', () => {
    for (const bad of [null, 'oops', [], {}, { schemaVersion: 2, circuitKey: 9 }, { schemaVersion: 1, circuitKey: 10 }]) {
      expect(parseCircuitRefdata(bad, 9, 2026, 1)).toBeNull();
    }
  });
});
