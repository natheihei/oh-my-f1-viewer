/**
 * Cloudflare R2 bucket administration client (`ListObjectsV2`, `GetObject`, `PutObject`, `CopyObject`)
 * plus snapshot-based backup & rollback helpers and the `OMFV_R2_*` credentials the publishing CLIs share.
 */
import { encodeS3Key, encodeS3PathSegment, signR2Request } from './sigv4.js';

export interface R2Credentials {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface R2Client {
  listKeys(bucket: string, prefix: string): Promise<string[]>;
  /** The object's body as text, or null when there's no such object. */
  getObject(bucket: string, key: string): Promise<string | null>;
  putObject(bucket: string, key: string, body: string, opts?: { contentType?: string; cacheControl?: string }): Promise<void>;
  copyObject(sourceBucket: string, sourceKey: string, destBucket: string, destKey: string, opts?: { cacheControl?: string }): Promise<void>;
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function unescapeXml(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos);/g, (match, name: string) => XML_ENTITIES[name] ?? match);
}

/** Parses `<Key>...</Key>` and `<NextContinuationToken>...</NextContinuationToken>` from ListObjectsV2 XML. */
export function parseListXml(xml: string): { keys: string[]; nextToken: string | null } {
  const keys: string[] = [];
  for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) {
    keys.push(unescapeXml(m[1]));
  }
  const rawToken = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/)?.[1] ?? null;
  return { keys, nextToken: rawToken ? unescapeXml(rawToken) : null };
}

export function createR2Client(config: R2Credentials, fetchFn: typeof fetch = globalThis.fetch): R2Client {
  const host = `${config.accountId}.r2.cloudflarestorage.com`;

  const send = async (
    method: string,
    bucket: string,
    key: string,
    opts: { query?: Record<string, string>; headers?: Record<string, string>; body?: string } = {},
  ): Promise<{ status: number; text: string }> => {
    const objectPath = key ? `/${encodeS3PathSegment(bucket)}/${encodeS3Key(key)}` : `/${encodeS3PathSegment(bucket)}`;
    const signed = signR2Request({
      method,
      host,
      path: objectPath,
      query: opts.query,
      headers: opts.headers,
      body: opts.body,
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    });
    const res = await fetchFn(signed.url, {
      method,
      headers: signed.headers,
      body: opts.body,
      signal: AbortSignal.timeout(30_000),
    });
    return { status: res.status, text: await res.text() };
  };

  const request = async (...args: Parameters<typeof send>): Promise<string> => {
    const { status, text } = await send(...args);
    if (status < 200 || status >= 300) throw new Error(`R2 ${args[0]} ${args[1]}/${args[2]} -> HTTP ${status}: ${text.slice(0, 300)}`);
    return text;
  };

  return {
    async listKeys(bucket, prefix) {
      const all: string[] = [];
      let token: string | null = null;
      do {
        const query: Record<string, string> = { 'list-type': '2', prefix };
        if (token) query['continuation-token'] = token;
        const xml = await request('GET', bucket, '', { query });
        const page = parseListXml(xml);
        all.push(...page.keys);
        token = page.nextToken;
      } while (token);
      return all;
    },

    async getObject(bucket, key) {
      const { status, text } = await send('GET', bucket, key);
      if (status === 404) return null;
      if (status < 200 || status >= 300) throw new Error(`R2 GET ${bucket}/${key} -> HTTP ${status}: ${text.slice(0, 300)}`);
      return text;
    },

    async putObject(bucket, key, body, opts = {}) {
      const headers: Record<string, string> = {
        'content-type': opts.contentType ?? 'application/json; charset=utf-8',
      };
      if (opts.cacheControl) headers['cache-control'] = opts.cacheControl;
      await request('PUT', bucket, key, { headers, body });
    },

    async copyObject(sourceBucket, sourceKey, destBucket, destKey, opts = {}) {
      const headers: Record<string, string> = {
        'x-amz-copy-source': `/${encodeS3PathSegment(sourceBucket)}/${encodeS3Key(sourceKey)}`,
      };
      if (opts.cacheControl) {
        headers['x-amz-metadata-directive'] = 'REPLACE';
        headers['content-type'] = 'application/json; charset=utf-8';
        headers['cache-control'] = opts.cacheControl;
      }
      await request('PUT', destBucket, destKey, { headers });
    },
  };
}

/** The credentials and buckets a publishing CLI writes with. */
export interface R2Config extends R2Credentials {
  liveBucket: string;
  backupBucket: string;
}

/**
 * Reads `OMFV_R2_ACCOUNT_ID`, `OMFV_R2_ACCESS_KEY_ID` and `OMFV_R2_SECRET_ACCESS_KEY` (or their `R2_*` forms), and the
 * buckets, which default to the CLI's own. `where` names the CLI's `config.env` in the error when one is missing.
 */
export function r2ConfigFromEnv(
  env: NodeJS.ProcessEnv,
  defaults: { liveBucket: string; backupBucket: string; where: string },
): R2Config {
  const accountId = env.OMFV_R2_ACCOUNT_ID?.trim() || env.R2_ACCOUNT_ID?.trim() || env.CLOUDFLARE_ACCOUNT_ID?.trim() || '';
  const accessKeyId = env.OMFV_R2_ACCESS_KEY_ID?.trim() || env.R2_ACCESS_KEY_ID?.trim() || '';
  const secretAccessKey = env.OMFV_R2_SECRET_ACCESS_KEY?.trim() || env.R2_SECRET_ACCESS_KEY?.trim() || '';
  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new Error(
      `Missing R2 credentials. Set OMFV_R2_ACCOUNT_ID, OMFV_R2_ACCESS_KEY_ID, and OMFV_R2_SECRET_ACCESS_KEY in ${defaults.where} or the shell environment.`,
    );
  }
  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    liveBucket: env.OMFV_R2_BUCKET?.trim() || env.R2_LIVE_BUCKET?.trim() || defaults.liveBucket,
    backupBucket: env.OMFV_R2_BACKUP_BUCKET?.trim() || env.R2_BACKUP_BUCKET?.trim() || defaults.backupBucket,
  };
}

/**
 * The backup snapshots holding objects under `prefix`, newest first, with how many each holds. Several CLIs back up
 * into one bucket, each under its own prefix, so each lists only its own.
 */
export async function listSnapshots(client: R2Client, backupBucket: string, prefix: string): Promise<Array<{ snapshot: string; objects: number }>> {
  const counts = new Map<string, number>();
  for (const key of await client.listKeys(backupBucket, '')) {
    const slash = key.indexOf('/');
    if (slash <= 0 || !key.startsWith(prefix, slash + 1)) continue;
    const snapshot = key.slice(0, slash);
    counts.set(snapshot, (counts.get(snapshot) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => (a > b ? -1 : a < b ? 1 : 0))
    .map(([snapshot, objects]) => ({ snapshot, objects }));
}

/** Formats a UTC snapshot id such as `20261128-214500Z`. */
export const snapshotId = (now = new Date()): string =>
  now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z').replace('T', '-');

/**
 * Backs up every existing key under `prefix` from `liveBucket` into `backupBucket/<snapshot>/`,
 * then uploads `files` into `liveBucket`.
 */
export async function publishWithBackup(
  client: R2Client,
  files: ReadonlyArray<{ key: string; body: string }>,
  opts: {
    liveBucket: string;
    backupBucket: string;
    prefix?: string;
    cacheControl?: string;
    contentType?: string;
    snapshot?: string;
    dryRun?: boolean;
  },
): Promise<{ snapshot: string; backedUp: string[]; uploaded: string[] }> {
  const prefix = opts.prefix ?? 'v1/';
  const snapshot = opts.snapshot ?? snapshotId();

  const existing = opts.dryRun ? [] : await client.listKeys(opts.liveBucket, prefix);
  const backedUp: string[] = [];
  for (const key of existing) {
    const destKey = `${snapshot}/${key}`;
    if (!opts.dryRun) await client.copyObject(opts.liveBucket, key, opts.backupBucket, destKey);
    backedUp.push(destKey);
  }

  const uploaded: string[] = [];
  for (const file of files) {
    if (!opts.dryRun) {
      await client.putObject(opts.liveBucket, file.key, file.body, {
        contentType: opts.contentType ?? 'application/json; charset=utf-8',
        cacheControl: opts.cacheControl,
      });
    }
    uploaded.push(file.key);
  }

  return { snapshot, backedUp, uploaded };
}

/**
 * Restores a backup snapshot from `backupBucket/<snapshot>/<prefix>...` back into `liveBucket/<prefix>...`,
 * first taking a safety backup of what is currently live.
 */
export async function rollbackToSnapshot(
  client: R2Client,
  snapshot: string,
  opts: {
    liveBucket: string;
    backupBucket: string;
    prefix?: string;
    cacheControl?: string;
    safetySnapshot?: string;
    dryRun?: boolean;
  },
): Promise<{ restored: string[]; safetyBackup: string[] }> {
  const livePrefix = opts.prefix ?? 'v1/';
  let end = snapshot.length;
  while (end > 0 && snapshot.charCodeAt(end - 1) === 47) end--;
  const prefix = `${snapshot.slice(0, end)}/`;
  const sourceKeys = await client.listKeys(opts.backupBucket, prefix);
  if (!sourceKeys.length) throw new Error(`No backup objects found under ${opts.backupBucket}/${prefix}`);

  const safetyId = opts.safetySnapshot ?? `pre-rollback-${snapshotId()}`;
  const liveKeys = await client.listKeys(opts.liveBucket, livePrefix);
  const safetyBackup: string[] = [];
  for (const key of liveKeys) {
    const destKey = `${safetyId}/${key}`;
    if (!opts.dryRun) await client.copyObject(opts.liveBucket, key, opts.backupBucket, destKey);
    safetyBackup.push(destKey);
  }

  const restored: string[] = [];
  for (const srcKey of sourceKeys) {
    const destKey = srcKey.slice(prefix.length);
    if (!destKey.startsWith(livePrefix)) continue;
    if (!opts.dryRun) {
      await client.copyObject(opts.backupBucket, srcKey, opts.liveBucket, destKey, {
        cacheControl: opts.cacheControl,
      });
    }
    restored.push(destKey);
  }

  return { restored, safetyBackup };
}
