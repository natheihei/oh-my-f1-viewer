import { describe, expect, it, vi } from 'vitest';
import {
  listSnapshots,
  normalizeStrongEtag,
  parseListXml,
  publishWithBackup,
  r2ConfigFromEnv,
  rollbackToSnapshot,
  signR2Request,
  snapshotId,
  type R2Client,
} from './index.js';

describe('R2 SigV4 & XML helpers', () => {
  it('signs requests with deterministic AWS4-HMAC-SHA256 headers', () => {
    const signed = signR2Request({
      method: 'PUT',
      host: 'acct123.r2.cloudflarestorage.com',
      path: '/omfv-refdata/v1/circuits/9.json',
      headers: { 'content-type': 'application/json' },
      body: '{"ok":true}',
      accessKeyId: 'AKID',
      secretAccessKey: 'SECRET',
      now: new Date('2026-11-28T21:45:00.000Z'),
    });
    expect(signed.url).toBe('https://acct123.r2.cloudflarestorage.com/omfv-refdata/v1/circuits/9.json');
    expect(signed.headers['x-amz-date']).toBe('20261128T214500Z');
    expect(signed.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKID\/20261128\/auto\/s3\/aws4_request, SignedHeaders=/,
    );
  });

  it('normalizes weak ETags to strong ETags', () => {
    expect(normalizeStrongEtag('W/"abc"')).toBe('"abc"');
    expect(normalizeStrongEtag('"abc"')).toBe('"abc"');
    expect(normalizeStrongEtag(null)).toBeNull();
  });

  it('parses ListObjectsV2 XML keys and continuation tokens without double-unescaping entities', () => {
    const xml = `<ListBucketResult><Contents><Key>v1/circuits/9.json</Key></Contents><Contents><Key>v1/a&amp;lt;b.json</Key></Contents><NextContinuationToken>tok&amp;123</NextContinuationToken></ListBucketResult>`;
    expect(parseListXml(xml)).toEqual({ keys: ['v1/circuits/9.json', 'v1/a&lt;b.json'], nextToken: 'tok&123' });
  });

  it('formats UTC snapshot ids cleanly', () => {
    expect(snapshotId(new Date('2026-11-28T21:45:07.123Z'))).toBe('20261128-214507Z');
  });
});

describe('publishWithBackup & rollbackToSnapshot', () => {
  function fakeClient(initial: Record<string, string[]> = {}) {
    const buckets = new Map<string, string[]>(Object.entries(initial));
    const ops: string[] = [];
    const client: R2Client = {
      listKeys: vi.fn(async (bucket, prefix) => (buckets.get(bucket) ?? []).filter((k) => k.startsWith(prefix))),
      getObject: vi.fn(async () => null),
      putObject: vi.fn(async (bucket, key, _body, opts) => {
        ops.push(`PUT ${bucket}/${key} cc=${opts?.cacheControl ?? ''}`);
      }),
      copyObject: vi.fn(async (srcB, srcK, dstB, dstK) => {
        ops.push(`COPY ${srcB}/${srcK} -> ${dstB}/${dstK}`);
      }),
    };
    return { client, ops };
  }

  it('backs up existing live keys before uploading new files', async () => {
    const { client, ops } = fakeClient({ live: ['v1/circuits/9.json', 'v1/circuits/14.json'] });
    const res = await publishWithBackup(
      client,
      [{ key: 'v1/circuits/9.json', body: '{}' }],
      { liveBucket: 'live', backupBucket: 'bak', cacheControl: 'public, max-age=3600', snapshot: '20261128-220000Z' },
    );
    expect(res.backedUp).toEqual(['20261128-220000Z/v1/circuits/9.json', '20261128-220000Z/v1/circuits/14.json']);
    expect(res.uploaded).toEqual(['v1/circuits/9.json']);
    expect(ops).toEqual([
      'COPY live/v1/circuits/9.json -> bak/20261128-220000Z/v1/circuits/9.json',
      'COPY live/v1/circuits/14.json -> bak/20261128-220000Z/v1/circuits/14.json',
      'PUT live/v1/circuits/9.json cc=public, max-age=3600',
    ]);
  });

  it('restores a backup snapshot after taking a pre-rollback safety backup', async () => {
    const { client, ops } = fakeClient({
      live: ['v1/circuits/9.json'],
      bak: ['20261128-220000Z/v1/circuits/9.json'],
    });
    const res = await rollbackToSnapshot(client, '20261128-220000Z', {
      liveBucket: 'live',
      backupBucket: 'bak',
      safetySnapshot: 'pre-rollback-1',
    });
    expect(res.safetyBackup).toEqual(['pre-rollback-1/v1/circuits/9.json']);
    expect(res.restored).toEqual(['v1/circuits/9.json']);
    expect(ops).toEqual([
      'COPY live/v1/circuits/9.json -> bak/pre-rollback-1/v1/circuits/9.json',
      'COPY bak/20261128-220000Z/v1/circuits/9.json -> live/v1/circuits/9.json',
    ]);
  });
});

describe('shared publishing helpers', () => {
  it('reads OMFV_R2_* credentials with the CLI default buckets, and names its config.env when one is missing', () => {
    const defaults = { liveBucket: 'omfv-refdata', backupBucket: 'omfv-refdata-backups', where: '~/.config/omfv-startfinder/config.env' };
    expect(r2ConfigFromEnv({ OMFV_R2_ACCOUNT_ID: 'a', OMFV_R2_ACCESS_KEY_ID: 'k', OMFV_R2_SECRET_ACCESS_KEY: 's' }, defaults)).toEqual({
      accountId: 'a',
      accessKeyId: 'k',
      secretAccessKey: 's',
      liveBucket: 'omfv-refdata',
      backupBucket: 'omfv-refdata-backups',
    });
    expect(() => r2ConfigFromEnv({ OMFV_R2_ACCOUNT_ID: 'a' }, defaults)).toThrow('~/.config/omfv-startfinder/config.env');
  });

  it('lists only the snapshots holding objects under a prefix, newest first', async () => {
    const keys = [
      '20261128-220000Z/v1/circuits/9.json',
      '20261128-220000Z/v1/circuits/14.json',
      '20261201-100000Z/v1/starts/1.json',
      '20261202-100000Z/v1/circuits/9.json',
      '20261202-100000Z/v1/starts/1.json',
    ];
    const client = { listKeys: vi.fn(async () => keys) } as unknown as R2Client;
    expect(await listSnapshots(client, 'bak', 'v1/circuits/')).toEqual([
      { snapshot: '20261202-100000Z', objects: 1 },
      { snapshot: '20261128-220000Z', objects: 2 },
    ]);
    expect(await listSnapshots(client, 'bak', 'v1/starts/')).toEqual([
      { snapshot: '20261202-100000Z', objects: 1 },
      { snapshot: '20261201-100000Z', objects: 1 },
    ]);
  });
});
