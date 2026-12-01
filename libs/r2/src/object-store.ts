/**
 * Pluggable static object storage sinks:
 * - Cloudflare R2 / S3-compatible HTTP API with AWS SigV4 signing and conditional PUT (`If-Match` / `If-None-Match`).
 * - Local filesystem directory (`fs`) with atomic temp-file rename and SHA-256 ETag checks.
 */
import fs from 'node:fs';
import path from 'node:path';
import { encodeS3Key, encodeS3PathSegment, normalizeStrongEtag, sha256Hex, signS3Request } from './sigv4.js';

export interface StoredObject {
  body: Buffer;
  etag: string | null;
}

export interface PutObjectOptions {
  contentType: string;
  contentEncoding?: string;
  cacheControl?: string;
  /** Require existing object's ETag to match (HTTP `If-Match`). */
  ifMatch?: string;
  /** Require object to not exist yet (HTTP `If-None-Match: *`). */
  ifNoneMatch?: '*';
}

export interface ObjectStore {
  readonly description: string;
  get(key: string): Promise<StoredObject | null>;
  put(key: string, body: Buffer | Uint8Array | string, options: PutObjectOptions): Promise<string | null>;
}

export class PreconditionFailedError extends Error {
  constructor(message = 'Object precondition failed (HTTP 412)') {
    super(message);
    this.name = 'PreconditionFailedError';
  }
}

export class FatalStorageError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'FatalStorageError';
  }
}

export interface S3ObjectStoreOptions {
  /** S3 endpoint origin, e.g. `https://<accountId>.r2.cloudflarestorage.com`. */
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Signing region (`auto` for Cloudflare R2). */
  region?: string;
  requestTimeoutMs?: number;
  fetchFn?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 20_000;

function trimSlashes(value: string, leading = true, trailing = true): string {
  let start = 0;
  let end = value.length;
  if (leading) while (start < end && value.charCodeAt(start) === 47) start++;
  if (trailing) while (end > start && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(start, end);
}

/** Creates a zero-dependency Cloudflare R2 / S3-compatible `ObjectStore`. */
export function createS3ObjectStore(options: S3ObjectStoreOptions): ObjectStore {
  const endpoint = trimSlashes(options.endpoint.trim(), false, true);
  const bucket = trimSlashes(options.bucket.trim(), true, true);
  const region = options.region?.trim() || 'auto';
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? globalThis.fetch;

  const objectUrl = (key: string): URL =>
    new URL(`${endpoint}/${encodeS3PathSegment(bucket)}/${encodeS3Key(key)}`);

  return {
    description: `r2/s3 (${endpoint}/${bucket})`,

    async get(key: string): Promise<StoredObject | null> {
      const url = objectUrl(key);
      const headers = signS3Request({
        method: 'GET',
        url,
        headers: { 'accept-encoding': 'identity' },
        payloadHash: sha256Hex(''),
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
        region,
      });
      const res = await fetchFn(url.toString(), {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 404) return null;
      if (res.status === 401 || res.status === 403) {
        const text = await res.text().catch(() => '');
        throw new FatalStorageError(
          res.status,
          `R2/S3 GET ${key} denied (HTTP ${res.status}): ${text.trim().slice(0, 200)}`,
        );
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`R2/S3 GET ${key} failed (HTTP ${res.status}): ${text.trim().slice(0, 200)}`);
      }
      const body = Buffer.from(await res.arrayBuffer());
      return { body, etag: normalizeStrongEtag(res.headers.get('etag')) };
    },

    async put(
      key: string,
      rawBody: Buffer | Uint8Array | string,
      putOpts: PutObjectOptions,
    ): Promise<string | null> {
      const url = objectUrl(key);
      const body =
        typeof rawBody === 'string'
          ? Buffer.from(rawBody, 'utf8')
          : Buffer.isBuffer(rawBody)
            ? rawBody
            : Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
      const reqHeaders: Record<string, string> = {
        'content-type': putOpts.contentType,
      };
      if (putOpts.contentEncoding) reqHeaders['content-encoding'] = putOpts.contentEncoding;
      if (putOpts.cacheControl) reqHeaders['cache-control'] = putOpts.cacheControl;
      const strongIfMatch = normalizeStrongEtag(putOpts.ifMatch ?? null);
      if (strongIfMatch) reqHeaders['if-match'] = strongIfMatch;
      if (putOpts.ifNoneMatch) reqHeaders['if-none-match'] = putOpts.ifNoneMatch;

      const signed = signS3Request({
        method: 'PUT',
        url,
        headers: reqHeaders,
        payloadHash: sha256Hex(body),
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
        region,
      });

      const res = await fetchFn(url.toString(), {
        method: 'PUT',
        headers: signed,
        body: new Uint8Array(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 412) {
        throw new PreconditionFailedError(`R2/S3 conditional PUT failed for ${key} (HTTP 412)`);
      }
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        const text = await res.text().catch(() => '');
        throw new FatalStorageError(
          res.status,
          `R2/S3 PUT ${key} failed (HTTP ${res.status}): ${text.trim().slice(0, 200)}`,
        );
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`R2/S3 PUT ${key} failed (HTTP ${res.status}): ${text.trim().slice(0, 200)}`);
      }
      return normalizeStrongEtag(res.headers.get('etag'));
    },
  };
}

/**
 * Creates a local filesystem `ObjectStore` with atomic temp-file writes and SHA-256 ETag checks.
 */
export function createFsObjectStore(rootDir: string): ObjectStore {
  const resolvedRoot = path.resolve(rootDir);

  const resolveKey = (key: string): string => {
    const clean = key.replace(/^\/+/, '');
    const target = path.resolve(resolvedRoot, clean);
    if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
      throw new Error(`Invalid storage key outside root: ${key}`);
    }
    return target;
  };

  const etagOf = (buf: Buffer): string => `"${sha256Hex(buf)}"`;

  return {
    description: `local directory (${resolvedRoot})`,

    async get(key: string): Promise<StoredObject | null> {
      const target = resolveKey(key);
      try {
        const body = fs.readFileSync(target);
        return { body, etag: etagOf(body) };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
    },

    async put(
      key: string,
      rawBody: Buffer | Uint8Array | string,
      putOpts: PutObjectOptions,
    ): Promise<string | null> {
      const target = resolveKey(key);
      const body =
        typeof rawBody === 'string'
          ? Buffer.from(rawBody, 'utf8')
          : Buffer.isBuffer(rawBody)
            ? rawBody
            : Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);

      let existingEtag: string | null = null;
      try {
        existingEtag = etagOf(fs.readFileSync(target));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }

      if (putOpts.ifNoneMatch === '*' && existingEtag !== null) {
        throw new PreconditionFailedError(`Object already exists: ${key}`);
      }
      if (putOpts.ifMatch && existingEtag !== putOpts.ifMatch) {
        throw new PreconditionFailedError(`ETag mismatch for ${key}: expected ${putOpts.ifMatch}, got ${existingEtag}`);
      }

      fs.mkdirSync(path.dirname(target), { recursive: true });
      const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
      fs.writeFileSync(tmp, body);
      fs.renameSync(tmp, target);
      return etagOf(body);
    },
  };
}
