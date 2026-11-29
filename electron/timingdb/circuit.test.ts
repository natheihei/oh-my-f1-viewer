import { describe, expect, it, vi } from 'vitest';
import type { CircuitRefdataV1 } from '../../shared/circuitRefdata';
import type { Circuit, CircuitView } from '../../shared/sessionData';
import { circuitUrl, refreshCircuit, type CircuitFetchResult, type CircuitRefresh } from './circuit';

const AUSTIN: CircuitRefdataV1 = {
  schemaVersion: 1,
  circuitKey: 9,
  name: 'Austin',
  generatedAt: '2026-11-28T00:00:00Z',
  outline: { x: [1, 2, 3, 4], y: [5, 6, 7, 8] },
  rotation: 0,
  corners: [
    { number: 1, x: 3743.5, y: -4013.4, angle: -44.65, distance: 6420.3 },
    { number: 2, x: 100, y: 200, angle: 120, distance: 900 },
  ],
  pitLoss: { normal: 20.8, safetyCar: 13.5, virtualSafetyCar: 14.3 },
  marshalSectors: 16,
};

describe('circuitUrl', () => {
  it('points at omfv-refdata v1 circuit key', () => {
    expect(circuitUrl(9, 'https://refdata.oh-my-f1-viewer.yueyao.run')).toBe('https://refdata.oh-my-f1-viewer.yueyao.run/v1/circuits/9.json');
  });
});

describe('refreshCircuit', () => {
  const cached: Circuit = {
    circuitKey: 9,
    name: 'Austin (cached)',
    refreshedAt: 5,
    outline: { x: [1, 2], y: [3, 4] },
    outlineSource: 'hosted',
    corners: [],
    rotation: 0,
    pitLoss: { normal: 20.8, safetyCar: null, virtualSafetyCar: null },
    marshalSectors: null,
  };

  function deps(over: Partial<CircuitRefresh> = {}) {
    const published: CircuitView[] = [];
    const d: CircuitRefresh = {
      load: vi.fn(async () => null as Circuit | null),
      save: vi.fn(async () => {}),
      loadEtag: vi.fn(async () => null as string | null),
      saveEtag: vi.fn(async () => {}),
      fetch: vi.fn(async () => ({ status: 'ok', data: AUSTIN, etag: '"abc"' }) as CircuitFetchResult),
      publish: (view: CircuitView) => void published.push(view),
      stale: () => false,
      now: () => 100,
      ...over,
    };
    return { d, published };
  }

  it('publishes the cached copy at once, then refreshes with If-None-Match and saves ETag', async () => {
    const { d, published } = deps({
      load: vi.fn(async () => cached),
      loadEtag: vi.fn(async () => '"old"'),
    });
    const result = await refreshCircuit(9, 2026, d);
    expect(d.fetch).toHaveBeenCalledWith(9, '"old"');
    expect(published.map((v) => v.state === 'ready' && [v.name, v.refreshedAt, v.reason])).toEqual([
      ['Austin (cached)', 5, null],
      ['Austin', 100, null],
    ]);
    expect(d.save).toHaveBeenCalledWith(expect.objectContaining({ circuitKey: 9, name: 'Austin', refreshedAt: 100, outlineSource: 'hosted' }));
    expect(d.saveEtag).toHaveBeenCalledWith(9, '"abc"');
    expect(result?.name).toBe('Austin');
  });

  it('keeps the cached copy cleanly on 304 Not Modified without rewriting', async () => {
    const { d, published } = deps({
      load: vi.fn(async () => cached),
      loadEtag: vi.fn(async () => '"same"'),
      fetch: vi.fn(async () => ({ status: 'not-modified' }) as CircuitFetchResult),
    });
    const result = await refreshCircuit(9, 2026, d);
    expect(result).toEqual(cached);
    expect(d.save).not.toHaveBeenCalled();
    expect(published[published.length - 1]).toMatchObject({ state: 'ready', name: 'Austin (cached)', reason: null });
  });

  it('publishes an empty-outline ready circuit on 404 so non-outline charts degrade gracefully and fallback can derive outline', async () => {
    const { d, published } = deps({
      fetch: vi.fn(async () => ({ status: 'not-found' }) as CircuitFetchResult),
    });
    const result = await refreshCircuit(99, 2026, d);
    expect(result).toMatchObject({
      circuitKey: 99,
      outline: { x: [], y: [] },
      corners: [],
      rotation: 0,
      pitLoss: { normal: null, safetyCar: null, virtualSafetyCar: null },
      marshalSectors: null,
    });
    expect(published).toEqual([{ state: 'ready', reason: null, ...result! }]);
  });

  it('preserves a locally derived outline when hosted refdata has metadata without an outline', async () => {
    const derived: Circuit = { ...cached, outlineSource: 'derived' };
    const { d } = deps({
      load: vi.fn(async () => derived),
      fetch: vi.fn(async () => ({ status: 'ok', data: { schemaVersion: 1, circuitKey: 9, name: 'Austin', pitLoss: { normal: 21.1 } }, etag: '"e1"' })),
    });
    const result = await refreshCircuit(9, 2026, d);
    expect(result?.outline).toEqual(derived.outline);
    expect(result?.outlineSource).toBe('derived');
    expect(result?.pitLoss.normal).toBe(21.1);
  });

  it('keeps the cached copy with a reason when the fetch fails, and falls back gracefully without one', async () => {
    const withCache = deps({
      load: vi.fn(async () => cached),
      fetch: vi.fn(async () => Promise.reject(new Error('HTTP 503'))),
    });
    await refreshCircuit(9, 2026, withCache.d);
    expect(withCache.published[1]).toMatchObject({ state: 'ready', name: 'Austin (cached)', reason: expect.stringContaining('HTTP 503') });
    expect(withCache.d.save).not.toHaveBeenCalled();

    const noCache = deps({ fetch: vi.fn(async () => Promise.reject(new Error('timeout'))) });
    const res = await refreshCircuit(9, 2026, noCache.d);
    expect(res?.outline).toEqual({ x: [], y: [] });
    expect(noCache.published[0]).toMatchObject({ state: 'ready', outline: { x: [], y: [] }, reason: expect.stringContaining('timeout') });
  });

  it('publishes nothing once the session has closed', async () => {
    let open = true;
    const { d, published } = deps({
      load: vi.fn(async () => cached),
      fetch: vi.fn(async () => {
        open = false;
        return { status: 'ok', data: AUSTIN, etag: '"e2"' };
      }),
      stale: () => !open,
    });
    await refreshCircuit(9, 2026, d);
    expect(published).toHaveLength(1);
    expect(d.save).toHaveBeenCalled();
  });
});
