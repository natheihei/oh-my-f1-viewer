/**
 * Minimal Cloudflare R2 client using the S3-compatible HTTP API with AWS SigV4 signing
 * (Node built-in `node:crypto` + `fetch`, zero extra dependencies).
 *
 * Supports:
 * - Listing keys (`ListObjectsV2`)
 * - Uploading JSON with `Cache-Control` (`PutObject`)
 * - Server-side bucket-to-bucket copy (`CopyObject`) for instant backups (`omfv-refdata` -> `omfv-refdata-backups`)
 *   and instant rollbacks (`omfv-refdata-backups/<snapshot>/...` -> `omfv-refdata/...`)
 */
import crypto from 'node:crypto';

export const LIVE_BUCKET = 'omfv-refdata';
export const BACKUP_BUCKET = 'omfv-refdata-backups';
export const REFDATA_CACHE_CONTROL = 'public, max-age=3600, stale-while-revalidate=86400';

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  liveBucket?: string;
  backupBucket?: string;
}

export function r2ConfigFromEnv(env: NodeJS.ProcessEnv = process.env): R2Config {
  const accountId = env.OMFV_R2_ACCOUNT_ID?.trim() || env.R2_ACCOUNT_ID?.trim() || env.CLOUDFLARE_ACCOUNT_ID?.trim() || '';
  const accessKeyId = env.OMFV_R2_ACCESS_KEY_ID?.trim() || env.R2_ACCESS_KEY_ID?.trim() || '';
  const secretAccessKey = env.OMFV_R2_SECRET_ACCESS_KEY?.trim() || env.R2_SECRET_ACCESS_KEY?.trim() || '';
  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new Error(
      'Missing R2 credentials. Set OMFV_R2_ACCOUNT_ID, OMFV_R2_ACCESS_KEY_ID, and OMFV_R2_SECRET_ACCESS_KEY in ~/.config/omfv-refdata/config.env or the shell environment.',
    );
  }
  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    liveBucket: env.OMFV_R2_BUCKET?.trim() || env.R2_LIVE_BUCKET?.trim() || LIVE_BUCKET,
    backupBucket: env.OMFV_R2_BACKUP_BUCKET?.trim() || env.R2_BACKUP_BUCKET?.trim() || BACKUP_BUCKET,
  };
}

const sha256Hex = (data: string | Uint8Array): string => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key: crypto.BinaryLike, data: string): Buffer => crypto.createHmac('sha256', key).update(data).digest();

function encodePathSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeObjectPath(key: string): string {
  return key.split('/').map(encodePathSegment).join('/');
}

/** Signs an S3-compatible R2 request with AWS Signature Version 4. */
export function signR2Request(params: {
  method: string;
  host: string;
  path: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  accessKeyId: string;
  secretAccessKey: string;
  now?: Date;
}): { url: string; headers: Record<string, string> } {
  const now = params.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const region = 'auto';
  const service = 's3';
  const payloadHash = sha256Hex(params.body ?? '');

  const queryPairs = Object.entries(params.query ?? {})
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${encodePathSegment(k)}=${encodePathSegment(v)}`);
  const canonicalQuery = queryPairs.join('&');

  const headerMap = new Map<string, string>();
  headerMap.set('host', params.host);
  headerMap.set('x-amz-content-sha256', payloadHash);
  headerMap.set('x-amz-date', amzDate);
  for (const [k, v] of Object.entries(params.headers ?? {})) {
    headerMap.set(k.toLowerCase(), v.trim());
  }

  const sortedHeaders = [...headerMap.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const canonicalHeaders = sortedHeaders.map(([k, v]) => `${k}:${v}\n`).join('');
  const signedHeaders = sortedHeaders.map(([k]) => k).join(';');

  const canonicalRequest = [params.method, params.path, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');

  const kDate = hmac(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  const outHeaders: Record<string, string> = {};
  for (const [k, v] of sortedHeaders) {
    if (k !== 'host') outHeaders[k] = v;
  }
  outHeaders.authorization = `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const url = `https://${params.host}${params.path}${canonicalQuery ? `?${canonicalQuery}` : ''}`;
  return { url, headers: outHeaders };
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

export interface R2Client {
  listKeys(bucket: string, prefix: string): Promise<string[]>;
  putObject(bucket: string, key: string, body: string, opts?: { contentType?: string; cacheControl?: string }): Promise<void>;
  copyObject(sourceBucket: string, sourceKey: string, destBucket: string, destKey: string, opts?: { cacheControl?: string }): Promise<void>;
}

export function createR2Client(config: R2Config): R2Client {
  const host = `${config.accountId}.r2.cloudflarestorage.com`;

  const request = async (
    method: string,
    bucket: string,
    key: string,
    opts: { query?: Record<string, string>; headers?: Record<string, string>; body?: string } = {},
  ): Promise<string> => {
    const objectPath = key ? `/${encodePathSegment(bucket)}/${encodeObjectPath(key)}` : `/${encodePathSegment(bucket)}`;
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
    const res = await fetch(signed.url, {
      method,
      headers: signed.headers,
      body: opts.body,
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`R2 ${method} ${bucket}/${key} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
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

    async putObject(bucket, key, body, opts = {}) {
      const headers: Record<string, string> = {
        'content-type': opts.contentType ?? 'application/json; charset=utf-8',
      };
      if (opts.cacheControl) headers['cache-control'] = opts.cacheControl;
      await request('PUT', bucket, key, { headers, body });
    },

    async copyObject(sourceBucket, sourceKey, destBucket, destKey, opts = {}) {
      const headers: Record<string, string> = {
        'x-amz-copy-source': `/${encodePathSegment(sourceBucket)}/${encodeObjectPath(sourceKey)}`,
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

/** Formats a UTC snapshot id such as `20261128-214500Z`. */
export const snapshotId = (now = new Date()): string => now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z').replace('T', '-');

/**
 * Backs up every existing key under `prefix` from `liveBucket` into `backupBucket/<snapshot>/`,
 * then uploads `files` into `liveBucket`.
 */
export async function publishWithBackup(
  client: R2Client,
  files: ReadonlyArray<{ key: string; body: string }>,
  opts: { liveBucket?: string; backupBucket?: string; prefix?: string; snapshot?: string; dryRun?: boolean },
): Promise<{ snapshot: string; backedUp: string[]; uploaded: string[] }> {
  const liveBucket = opts.liveBucket ?? LIVE_BUCKET;
  const backupBucket = opts.backupBucket ?? BACKUP_BUCKET;
  const prefix = opts.prefix ?? 'v1/';
  const snapshot = opts.snapshot ?? snapshotId();

  const existing = opts.dryRun ? [] : await client.listKeys(liveBucket, prefix);
  const backedUp: string[] = [];
  for (const key of existing) {
    const destKey = `${snapshot}/${key}`;
    if (!opts.dryRun) await client.copyObject(liveBucket, key, backupBucket, destKey);
    backedUp.push(destKey);
  }

  const uploaded: string[] = [];
  for (const file of files) {
    if (!opts.dryRun) {
      await client.putObject(liveBucket, file.key, file.body, {
        contentType: 'application/json; charset=utf-8',
        cacheControl: REFDATA_CACHE_CONTROL,
      });
    }
    uploaded.push(file.key);
  }

  return { snapshot, backedUp, uploaded };
}

/**
 * Restores a backup snapshot from `backupBucket/<snapshot>/v1/...` back into `liveBucket/v1/...`,
 * first taking a safety backup of what is currently live.
 */
export async function rollbackToSnapshot(
  client: R2Client,
  snapshot: string,
  opts: { liveBucket?: string; backupBucket?: string; safetySnapshot?: string; dryRun?: boolean } = {},
): Promise<{ restored: string[]; safetyBackup: string[] }> {
  const liveBucket = opts.liveBucket ?? LIVE_BUCKET;
  const backupBucket = opts.backupBucket ?? BACKUP_BUCKET;
  const prefix = `${snapshot.replace(/\/+$/, '')}/`;
  const sourceKeys = await client.listKeys(backupBucket, prefix);
  if (!sourceKeys.length) throw new Error(`No backup objects found under ${backupBucket}/${prefix}`);

  const safetyId = opts.safetySnapshot ?? `pre-rollback-${snapshotId()}`;
  const liveKeys = await client.listKeys(liveBucket, 'v1/');
  const safetyBackup: string[] = [];
  for (const key of liveKeys) {
    const destKey = `${safetyId}/${key}`;
    if (!opts.dryRun) await client.copyObject(liveBucket, key, backupBucket, destKey);
    safetyBackup.push(destKey);
  }

  const restored: string[] = [];
  for (const srcKey of sourceKeys) {
    const destKey = srcKey.slice(prefix.length);
    if (!destKey.startsWith('v1/')) continue;
    if (!opts.dryRun) {
      await client.copyObject(backupBucket, srcKey, liveBucket, destKey, { cacheControl: REFDATA_CACHE_CONTROL });
    }
    restored.push(destKey);
  }

  return { restored, safetyBackup };
}
