import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RadioUtterance, RadioWorkerEvent } from '../../shared/radio';
import { reconcile, rowAt, UtteranceRecorder, type UtteranceIndex } from './utterances';

const row = (id: string, startDateMs: number, endDateMs: number, more: Partial<RadioUtterance> = {}): RadioUtterance => ({
  id,
  driver: 44,
  startDateMs,
  endDateMs,
  lap: 5,
  durationMs: endDateMs - startDateMs,
  partial: false,
  hasAudio: true,
  ...more,
});

describe('matching a detection to its row', () => {
  const rows = [row('a', 10_000, 14_000), row('b', 30_000, 33_000, { driver: 3 })];

  it('finds the row a message starts in, with slack before it, for that driver only', () => {
    expect(rowAt(rows, 44, 10_000)?.id).toBe('a');
    expect(rowAt(rows, 44, 9_700)?.id).toBe('a');
    expect(rowAt(rows, 44, 12_000)?.id).toBe('a');
    expect(rowAt(rows, 44, 9_000)).toBeNull();
    expect(rowAt(rows, 44, 31_000)).toBeNull();
    expect(rowAt(rows, 3, 31_000)?.id).toBe('b');
  });

  it('inserts what overlaps nothing', () => {
    expect(reconcile(rows, { driver: 44, startDateMs: 20_000, endDateMs: 22_000, partial: false })).toEqual({ action: 'insert' });
    expect(reconcile(rows, { driver: 16, startDateMs: 10_000, endDateMs: 14_000, partial: false })).toEqual({ action: 'insert' });
  });

  it('keeps the row when the same message is heard again, edges a little apart', () => {
    expect(reconcile(rows, { driver: 44, startDateMs: 10_064, endDateMs: 13_950, partial: false })).toEqual({ action: 'keep', id: 'a' });
  });

  it('keeps a whole row against a partial detection, as a seek into the middle makes', () => {
    expect(reconcile(rows, { driver: 44, startDateMs: 12_000, endDateMs: 14_000, partial: true })).toEqual({ action: 'keep', id: 'a' });
  });

  it('lets a whole detection take over a partial row, keeping its id', () => {
    const partial = [row('tail', 12_000, 14_000, { partial: true })];
    expect(reconcile(partial, { driver: 44, startDateMs: 10_000, endDateMs: 14_000, partial: false })).toEqual({ action: 'replace', id: 'tail', remove: [] });
  });

  it('folds the two halves a seek away and a seek back left into one row', () => {
    const halves = [row('head', 10_000, 11_500, { partial: true }), row('tail', 12_500, 14_000, { partial: true })];
    expect(reconcile(halves, { driver: 44, startDateMs: 10_000, endDateMs: 14_000, partial: false })).toEqual({ action: 'replace', id: 'head', remove: ['tail'] });
  });

  it('prefers the longer of two partials', () => {
    const partial = [row('tail', 13_000, 14_000, { partial: true })];
    expect(reconcile(partial, { driver: 44, startDateMs: 11_000, endDateMs: 14_000, partial: true })).toEqual({ action: 'replace', id: 'tail', remove: [] });
    expect(reconcile(partial, { driver: 44, startDateMs: 13_500, endDateMs: 14_000, partial: true })).toEqual({ action: 'keep', id: 'tail' });
  });

  it('leaves whole rows alone when a detection spans two of them', () => {
    const two = [row('a', 10_000, 12_000), row('b', 12_800, 14_000)];
    expect(reconcile(two, { driver: 44, startDateMs: 10_000, endDateMs: 14_000, partial: false })).toEqual({ action: 'keep', id: 'a' });
  });
});

describe('UtteranceRecorder', () => {
  let dir: string;
  let stored: Map<number, RadioUtterance[]>;
  let index: UtteranceIndex;
  let recorder: UtteranceRecorder;
  let seq = 0;

  beforeEach(() => {
    dir = mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'omfv-radio-'));
    stored = new Map();
    index = {
      list: async (sessionKey) => [...(stored.get(sessionKey) ?? [])],
      put: async (sessionKey, put) => {
        stored.set(sessionKey, [...(stored.get(sessionKey) ?? []).filter((r) => r.id !== put.id), put]);
      },
      remove: async (sessionKey, ids) => {
        stored.set(sessionKey, (stored.get(sessionKey) ?? []).filter((r) => !ids.includes(r.id)));
      },
      dropAudio: async (sessionKey) => {
        stored.set(sessionKey, (stored.get(sessionKey) ?? []).map((r) => ({ ...r, hasAudio: false })));
      },
    };
    recorder = new UtteranceRecorder({ dir, index });
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Detects one message of `seconds`, starting at `startMs`. Returns the id given at its start and the row it became. */
  async function hear(startMs: number, seconds: number, options: { partial?: boolean; cut?: boolean; level?: number; sessionKey?: number | null } = {}) {
    const utteranceId = `run-${(seq += 1)}`;
    const base = { key: 'driver:1:44', driver: 44, utteranceId };
    const sessionKey = options.sessionKey === undefined ? 7 : options.sessionKey;
    const startEvent = { ...base, type: 'speechStart', clockSec: startMs / 1000, playheadMs: startMs, lap: 5, sessionKey, partial: options.partial } as Extract<RadioWorkerEvent, { type: 'speechStart' }>;
    const rowId = recorder.start(startEvent);
    const pcm = new Float32Array(16_000 * seconds).fill(options.level ?? 0.25);
    recorder.audio({ ...base, type: 'speechAudio', pcm, rawPcm: pcm.map((v) => v / 2) });
    const stored = await recorder.end({ ...base, type: 'speechEnd', clockSec: 0, playheadMs: null, cut: options.cut });
    return { rowId, row: stored };
  }

  it('stores a message with both recordings, and reads them back', async () => {
    await recorder.prepare(7);
    const { rowId, row: made } = await hear(10_000, 2);
    expect(rowId).toBe('44-10000');
    expect(made).toEqual({ id: '44-10000', driver: 44, startDateMs: 10_000, endDateMs: 12_000, lap: 5, durationMs: 2000, partial: false, hasAudio: true });
    expect(stored.get(7)).toEqual([made]);

    const clean = await recorder.audioOf(7, '44-10000', true);
    const raw = await recorder.audioOf(7, '44-10000', false);
    expect(clean).toHaveLength(32_000);
    expect(clean![0]).toBeCloseTo(0.25, 3);
    expect(raw![0]).toBeCloseTo(0.125, 3);
    expect(await recorder.audioOf(7, 'nope', true)).toBeNull();
  });

  it('gives a message heard again its first id, at the start, and keeps one row', async () => {
    await recorder.prepare(7);
    await hear(10_000, 2);
    const again = await hear(10_064, 2, { level: 0.5 });
    expect(again.rowId).toBe('44-10000');
    expect(again.row?.id).toBe('44-10000');
    expect(stored.get(7)).toHaveLength(1);
    // The first recording stays.
    expect((await recorder.audioOf(7, '44-10000', true))![0]).toBeCloseTo(0.25, 3);
  });

  it('upgrades the tail a seek left once the whole message is heard, under the same id', async () => {
    await recorder.prepare(7);
    const tail = await hear(11_000, 1, { partial: true });
    expect(tail.row).toMatchObject({ id: '44-11000', partial: true });

    const whole = await hear(10_000, 2, { level: 0.5 });
    expect(whole.row).toMatchObject({ id: '44-11000', startDateMs: 10_000, endDateMs: 12_000, partial: false });
    expect(stored.get(7)).toHaveLength(1);
    const clean = await recorder.audioOf(7, '44-11000', true);
    expect(clean).toHaveLength(32_000);
    expect(clean![0]).toBeCloseTo(0.5, 3);
  });

  it('marks a message cut short by a reset as partial, and replaces both halves when it is heard whole', async () => {
    await recorder.prepare(7);
    await hear(10_000, 1, { cut: true });
    await hear(12_500, 1, { partial: true });
    expect(stored.get(7)!.map((r) => r.partial)).toEqual([true, true]);

    await hear(10_000, 3);
    expect(stored.get(7)).toEqual([expect.objectContaining({ id: '44-10000', durationMs: 3000, partial: false })]);
    expect(readdirSync(path.join(dir, '7')).sort()).toEqual(['44-10000.clean.pcm', '44-10000.raw.pcm']);
  });

  it('adds what is said after a pause to the half the pause cut, as one row with all of it', async () => {
    await recorder.prepare(7);
    const first = await hear(10_000, 2, { cut: true });
    const second = await hear(12_050, 1, { partial: true });
    expect(second.rowId).toBe(first.rowId);
    expect(stored.get(7)).toEqual([expect.objectContaining({ id: '44-10000', startDateMs: 10_000, endDateMs: 13_050, durationMs: 3000, partial: true })]);
    expect((await recorder.audioOf(7, '44-10000', true))?.length).toBe(48_000);
    expect((await recorder.audioOf(7, '44-10000', false))?.length).toBe(48_000);

    // Heard whole later, the whole message takes the row.
    await hear(10_000, 3);
    expect(stored.get(7)).toEqual([expect.objectContaining({ id: '44-10000', durationMs: 3000, partial: false })]);
  });

  it('joins what starts within a second of the cut, and nothing later', async () => {
    await recorder.prepare(7);
    await hear(10_000, 2, { cut: true });
    const soon = await hear(12_900, 1, { partial: true });
    expect(soon.rowId).toBe('44-10000');
    expect(stored.get(7)).toEqual([expect.objectContaining({ id: '44-10000', endDateMs: 13_900, durationMs: 3000, partial: true })]);

    await hear(20_000, 2, { cut: true });
    const late = await hear(23_100, 1, { partial: true });
    expect(late.rowId).not.toBe('44-20000');
    expect(stored.get(7)!.map((r) => r.id)).toEqual(['44-10000', '44-20000', '44-23100']);
  });

  it('stores nothing without a session key or a playhead', async () => {
    const { rowId, row: made } = await hear(10_000, 1, { sessionKey: null });
    expect(rowId).toBeNull();
    expect(made).toBeNull();
    expect(stored.size).toBe(0);
  });

  it('knows a session\'s rows from an earlier run', async () => {
    stored.set(7, [row('44-10000', 10_000, 12_000)]);
    await recorder.prepare(7);
    expect((await hear(10_100, 2)).rowId).toBe('44-10000');
  });

  it('drops the oldest sessions when the cache is over its limit, never the open one', async () => {
    await recorder.prepare(1);
    await hear(10_000, 2, { sessionKey: 1 });
    const small = new UtteranceRecorder({ dir, index, maxBytes: 1000 });
    await small.prepare(2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readdirSync(dir)).toEqual([]);
    expect(stored.get(1)![0].hasAudio).toBe(false);

    // Heard again, the row gets its recording back, and the open session is never the one dropped.
    recorder = new UtteranceRecorder({ dir, index, maxBytes: 1000 });
    await recorder.prepare(1);
    expect((await hear(10_000, 2, { sessionKey: 1 })).row).toMatchObject({ id: '44-10000', hasAudio: true });
    const same = new UtteranceRecorder({ dir, index, maxBytes: 1000 });
    await same.prepare(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readdirSync(dir)).toEqual(['1']);
    expect(stored.get(1)).toHaveLength(1);
  });
});
