import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StartRefdataV1 } from '@omfv/contracts/refdata';
import { TimingDb, type TimingDbDeps } from './index';
import { refreshStart, startUrl, usableStart, type CachedStart, type StartFetchResult } from './published-start';

const VEGAS: StartRefdataV1 = {
  schemaVersion: 1,
  contentId: 1000010442,
  status: 'found',
  publishedAt: '2026-12-01T10:00:00.000Z',
  sessionKey: 11420,
  start: { name: 'lights out', ms: 533600, precisionMs: 20 },
  by: 'light',
};
const ok = (data: unknown, etag = '"a"'): StartFetchResult => ({ status: 'ok', data, etag });
const START = { replayMs: 533600, liveLeadMs: null, name: 'lights out', by: 'light', precisionMs: 20 };

async function cachedOf(doc: StartRefdataV1, etag = '"a"'): Promise<CachedStart> {
  return (await refreshStart(doc.contentId, null, async () => ok(doc, etag))).next!;
}

describe('startUrl', () => {
  it('points at omfv-refdata v1 starts by content id', () => {
    expect(startUrl(1000010442, 'https://refdata.oh-my-f1-viewer.yueyao.run')).toBe('https://refdata.oh-my-f1-viewer.yueyao.run/v1/starts/1000010442.json');
  });
});

describe('refreshStart', () => {
  it('takes a published start with its ETag, and asks with that ETag next time', async () => {
    const first = await refreshStart(1000010442, null, async () => ok(VEGAS));
    expect(first).toMatchObject({ changed: true, next: { etag: '"a"', record: { status: 'found', start: START } } });
    const fetchStart = vi.fn(async () => ({ status: 'not-modified' }) as StartFetchResult);
    expect(await refreshStart(1000010442, first.next, fetchStart)).toEqual({ next: first.next, changed: false });
    expect(fetchStart).toHaveBeenCalledWith('"a"');
  });

  it('replaces a cached start with its withdrawal', async () => {
    const cached = await cachedOf(VEGAS);
    const res = await refreshStart(1000010442, cached, async () => ok({ ...VEGAS, status: 'withdrawn', start: null, publishedAt: '2026-12-02T00:00:00.000Z' }, '"b"'));
    expect(res).toMatchObject({ changed: true, next: { etag: '"b"', record: { status: 'withdrawn', start: null } } });
  });

  it('keeps what it has on a 404, an error, something unreadable, or an older version', async () => {
    const cached = await cachedOf(VEGAS);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const fetchStart of [
      async (): Promise<StartFetchResult> => ({ status: 'not-found' }),
      async (): Promise<StartFetchResult> => {
        throw new Error('offline');
      },
      async () => ok({ nope: true }),
      async () => ok({ ...VEGAS, contentId: 1 }),
      async () => ok({ ...VEGAS, publishedAt: '2026-11-01T00:00:00.000Z', start: { name: 'lights out', ms: 1, precisionMs: 20 } }, '"old"'),
    ]) {
      expect(await refreshStart(1000010442, cached, fetchStart)).toEqual({ next: cached, changed: false });
    }
    expect(await refreshStart(1000010442, null, async () => ({ status: 'not-found' }))).toEqual({ next: null, changed: false });
    warn.mockRestore();
  });
});

describe('usableStart', () => {
  it('uses a found start for its own session, or one published for no session in particular', async () => {
    const { record } = await cachedOf(VEGAS);
    expect(usableStart(record, 11420)).toEqual(START);
    expect(usableStart(record, 11421)).toBeNull();
    expect(usableStart({ ...record, sessionKey: null }, 11421)).toEqual(START);
    expect(usableStart({ ...record, status: 'withdrawn', start: null }, 11420)).toBeNull();
    expect(usableStart(null, 11420)).toBeNull();
  });
});

describe('TimingDb and the published start', () => {
  afterEach(() => vi.useRealTimers());

  function harness(cached: CachedStart | null, fetchStart: TimingDbDeps['fetchStart']) {
    const saved: Array<CachedStart | null> = [];
    const invoke = (async (op: string, ...args: unknown[]) => {
      if (op === 'publishedStart') return cached;
      if (op === 'savePublishedStart') saved.push(args[1] as CachedStart | null);
      if (op === 'marks') return [];
      return null;
    }) as unknown as TimingDbDeps['invoke'];
    const db = new TimingDb({
      file: ':memory:',
      invoke,
      fetchFeed: async () => null,
      fetchSeasonIndex: async () => ({}),
      connectLive: () => {},
      disconnectLive: () => {},
      fetchPage: async () => null,
      resolveSession: async () => null,
      listUpcoming: async () => ({ upcoming: [], events: [] }),
      fetchCircuit: async () => ({ status: 'not-found' }),
      fetchStart,
      startRetryMs: 1_000,
      send: () => {},
    });
    return { db, saved };
  }
  const settle = () => vi.advanceTimersByTimeAsync(0);

  it('revalidates the cached start when a video opens, saves what changed, and looks again while it has none', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cached = await cachedOf(VEGAS);
    const fetchStart = vi.fn<TimingDbDeps['fetchStart']>(async () => ok({ ...VEGAS, status: 'withdrawn', start: null, publishedAt: '2026-12-02T00:00:00.000Z' }, '"b"'));
    const { db, saved } = harness(cached, fetchStart);
    db.open({ year: 2026, sessionKey: 11420 } as never, false, 1000010442);
    await settle();
    expect(fetchStart).toHaveBeenCalledWith(1000010442, '"a"');
    expect(saved).toEqual([expect.objectContaining({ etag: '"b"', record: expect.objectContaining({ status: 'withdrawn' }) })]);

    // Withdrawn, so the video has no start: it looks again, with the new ETag.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchStart).toHaveBeenLastCalledWith(1000010442, '"b"');
    expect(fetchStart).toHaveBeenCalledTimes(2);

    // Closing stops looking.
    db.close();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchStart).toHaveBeenCalledTimes(2);
  });

  it('asks nothing for a session opened without a video', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchStart = vi.fn<TimingDbDeps['fetchStart']>(async () => ({ status: 'not-found' }));
    const { db } = harness(null, fetchStart);
    db.open({ year: 2026, sessionKey: 11420 } as never, false, null);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchStart).not.toHaveBeenCalled();
    db.close();
  });
});
