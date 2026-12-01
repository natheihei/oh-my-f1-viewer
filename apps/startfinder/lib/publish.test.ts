import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseStartRefdata, type StartRefdataV1 } from '@omfv/contracts/refdata';
import type { R2Client } from '@omfv/r2';
import { parsePublishArgs, planPublish, publishStarts, sameContent, toPublished, withdrawStart } from './publish';
import type { StartFile } from './run';

const NOW = '2026-12-01T12:00:00.000Z';

function result(contentId: number, over: Partial<StartFile> = {}): StartFile {
  return {
    contentId,
    sessionKey: 11420,
    meetingKey: 1300,
    year: 2026,
    title: '2026 Las Vegas Grand Prix',
    type: 'race',
    found: true,
    start: { name: 'lights out', ms: 533600, frame: 26680, fps: 50, precisionMs: 20 },
    between: null,
    by: 'light',
    confidence: { before: 0.98, after: 0.99 },
    clock: null,
    counter: null,
    reason: null,
    metadata: { detectedAt: '2026-12-01T00:00:00.000Z', tookMs: 40000, model: 'jev-1.14.0', cost: { requests: 12, inputTokens: 1, usd: 0.004 }, run: 'x' },
    ...over,
  };
}

const live = (entries: Array<[number, StartRefdataV1]>) => new Map(entries);

describe('toPublished', () => {
  it('publishes the start and what it is about, without the run folder or its cost, and the client reads it back', () => {
    const doc = toPublished(result(1000010442), NOW)!;
    expect(doc).toMatchObject({ schemaVersion: 1, contentId: 1000010442, status: 'found', publishedAt: NOW, start: { ms: 533600, precisionMs: 20 } });
    expect(JSON.stringify(doc)).not.toContain('"run"');
    expect(JSON.stringify(doc)).not.toContain('usd');
    expect(parseStartRefdata(JSON.parse(JSON.stringify(doc)), 1000010442)?.start?.replayMs).toBe(533600);
  });

  it('publishes nothing without a start', () => {
    expect(toPublished(result(1, { found: false, start: null }), NOW)).toBeNull();
  });
});

describe('planPublish', () => {
  it('uploads what is new or changed, and leaves what is live as it is', () => {
    const same = toPublished(result(2), '2026-11-30T00:00:00.000Z')!;
    const moved = toPublished(result(3, { start: { name: 'lights out', ms: 1000, frame: 50, fps: 50, precisionMs: 20 } }), '2026-11-30T00:00:00.000Z')!;
    const plan = planPublish([result(1), result(2), result(3), result(4, { found: false, start: null })], live([[2, same], [3, moved]]), NOW);
    expect(plan.upload.map((u) => [u.contentId, u.why])).toEqual([
      [1, 'new'],
      [3, 'changed'],
    ]);
    expect(plan.upload[0].key).toBe('v1/starts/1.json');
    expect(plan.unchanged).toEqual([2]);
    expect(plan.notFound).toEqual([4]);
  });

  it('keeps a start withdrawn after it was found, and publishes it again once a rerun finds it later', () => {
    const withdrawn: StartRefdataV1 = { schemaVersion: 1, contentId: 1, status: 'withdrawn', publishedAt: '2026-12-01T06:00:00.000Z', start: null };
    expect(planPublish([result(1)], live([[1, withdrawn]]), NOW).withdrawn).toEqual([1]);
    const rerun = result(1, { metadata: { ...result(1).metadata, detectedAt: '2026-12-01T09:00:00.000Z' } });
    expect(planPublish([rerun], live([[1, withdrawn]]), NOW).upload.map((u) => u.why)).toEqual(['found again']);
  });

  it('compares content at every level, whatever order the keys come in', () => {
    const a = toPublished(result(1), NOW)!;
    const reordered = JSON.parse(JSON.stringify({ ...a, start: { precisionMs: 20, fps: 50, frame: 26680, ms: 533600, name: 'lights out' } }));
    expect(sameContent(a, { ...reordered, publishedAt: 'later' })).toBe(true);
    expect(sameContent(a, { ...a, start: { ...a.start!, ms: 533620 } })).toBe(false);
  });
});

describe('publishing to the bucket', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  function outWith(files: StartFile[]): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-publish-'));
    dirs.push(dir);
    fs.mkdirSync(path.join(dir, 'starts'));
    for (const f of files) fs.writeFileSync(path.join(dir, 'starts', `${f.contentId}.json`), JSON.stringify(f));
    return dir;
  }
  function bucket(objects: Record<string, string> = {}) {
    const ops: string[] = [];
    const store = new Map(Object.entries(objects));
    const client: R2Client = {
      listKeys: vi.fn(async (b, prefix) => (b === 'live' ? [...store.keys()].filter((k) => k.startsWith(prefix)) : [])),
      getObject: vi.fn(async (_b, key) => store.get(key) ?? null),
      putObject: vi.fn(async (b, key, body, opts) => {
        ops.push(`PUT ${b}/${key} cc=${opts?.cacheControl ?? ''}`);
        store.set(key, body);
      }),
      copyObject: vi.fn(async (sb, sk, db, dk) => {
        ops.push(`COPY ${sb}/${sk} -> ${db}/${dk}`);
      }),
    };
    return { client, ops, store };
  }
  const config = { liveBucket: 'live', backupBucket: 'bak' };
  const now = () => new Date(NOW);

  it('backs up the live starts, and nothing else, before uploading only what changed', async () => {
    const outRoot = outWith([result(1), result(2)]);
    const { client, ops } = bucket({
      'v1/starts/2.json': JSON.stringify(toPublished(result(2), '2026-11-30T00:00:00.000Z')),
      'v1/circuits/9.json': '{}',
    });
    const res = await publishStarts({ outRoot, contentIds: null, dryRun: false, client, config, log: () => {}, now });
    expect(res.upload.map((u) => u.contentId)).toEqual([1]);
    expect(ops.filter((o) => o.startsWith('COPY'))).toEqual([expect.stringMatching(/^COPY live\/v1\/starts\/2\.json -> bak\/\d{8}-\d{6}Z\/v1\/starts\/2\.json$/)]);
    expect(ops.filter((o) => o.startsWith('PUT'))).toEqual(['PUT live/v1/starts/1.json cc=public, max-age=3600, stale-while-revalidate=86400']);
  });

  it('touches nothing when everything is live already, or in a dry run', async () => {
    const outRoot = outWith([result(1)]);
    const { client, ops } = bucket({ 'v1/starts/1.json': JSON.stringify(toPublished(result(1), '2026-11-30T00:00:00.000Z')) });
    await publishStarts({ outRoot, contentIds: null, dryRun: false, client, config, log: () => {}, now });
    await publishStarts({ outRoot: outWith([result(5)]), contentIds: null, dryRun: true, client, config, log: () => {}, now });
    expect(ops).toEqual([]);
  });

  it('withdraws a start by publishing it again with no start, which the next publish leaves alone', async () => {
    const outRoot = outWith([result(1)]);
    const { client, store } = bucket({ 'v1/starts/1.json': JSON.stringify(toPublished(result(1), '2026-12-01T01:00:00.000Z')) });
    await withdrawStart({ outRoot, contentId: 1, reason: 'picked the formation lap', dryRun: false, client, config, log: () => {}, now });
    const doc = JSON.parse(store.get('v1/starts/1.json')!);
    expect(doc).toMatchObject({ status: 'withdrawn', start: null, reason: 'picked the formation lap', sessionKey: 11420, publishedAt: NOW });
    expect(parseStartRefdata(doc, 1)).toMatchObject({ status: 'withdrawn', start: null });
    const again = await publishStarts({ outRoot, contentIds: null, dryRun: false, client, config, log: () => {}, now: () => new Date('2026-12-02T00:00:00.000Z') });
    expect(again.withdrawn).toEqual([1]);
    expect(JSON.parse(store.get('v1/starts/1.json')!).status).toBe('withdrawn');
  });
});

describe('parsePublishArgs', () => {
  it('reads content ids, a withdrawal and its reason', () => {
    expect(parsePublishArgs(['--content-id', '1,2', '--dry-run'])).toMatchObject({ contentIds: [1, 2], dryRun: true, withdraw: null });
    expect(parsePublishArgs(['--withdraw', '7', '--reason', 'wrong frame'])).toMatchObject({ withdraw: 7, reason: 'wrong frame' });
  });

  it('refuses a reason without a withdrawal, and a withdrawal with --content-id', () => {
    expect(() => parsePublishArgs(['--reason', 'x'])).toThrow('--withdraw');
    expect(() => parsePublishArgs(['--withdraw', '7', '--content-id', '8'])).toThrow('--content-id');
    expect(() => parsePublishArgs(['--withdraw', 'abc'])).toThrow('content id');
  });
});
