/**
 * Zero-dependency AWS Signature Version 4 signing (`AWS4-HMAC-SHA256`) and S3/R2 path helpers.
 */
import crypto from 'node:crypto';

export function sha256Hex(data: Buffer | Uint8Array | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function hmacSha256(key: crypto.BinaryLike, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

export function encodeS3PathSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function encodeS3Key(key: string): string {
  return key
    .replace(/^\/+/, '')
    .split('/')
    .map(encodeS3PathSegment)
    .join('/');
}

/**
 * Normalizes S3/R2 ETag headers for strong `If-Match` conditional PUTs.
 * Cloudflare R2 may return a weak ETag (`W/"..."`) on GET when edge compression applies,
 * which always fails RFC 9110 strong comparison on `If-Match` with HTTP 412.
 */
export function normalizeStrongEtag(etag: string | null): string | null {
  if (!etag) return null;
  const trimmed = etag.trim();
  if (!trimmed) return null;
  return trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

/** Signs an S3 / Cloudflare R2 HTTP request using AWS Signature Version 4 (`AWS4-HMAC-SHA256`). */
export function signS3Request(params: {
  method: string;
  url: URL;
  headers?: Record<string, string>;
  payloadHash: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  now?: Date;
}): Record<string, string> {
  const region = params.region ?? 'auto';
  const { amzDate, dateStamp } = formatAmzDate(params.now ?? new Date());
  const normalized: Record<string, string> = {};
  for (const [k, v] of Object.entries(params.headers ?? {})) {
    normalized[k.toLowerCase()] = v.trim();
  }
  normalized.host = params.url.host;
  normalized['x-amz-date'] = amzDate;
  normalized['x-amz-content-sha256'] = params.payloadHash;

  const sortedKeys = Object.keys(normalized).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${normalized[k]}\n`).join('');
  const signedHeaders = sortedKeys.join(';');

  const queryPairs = [...params.url.searchParams.entries()]
    .map(([k, v]) => [encodeS3PathSegment(k), encodeS3PathSegment(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join('&');

  const canonicalRequest = [
    params.method,
    params.url.pathname,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    params.payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = hmacSha256(kSigning, stringToSign).toString('hex');

  return {
    ...(params.headers ?? {}),
    'x-amz-date': amzDate,
    'x-amz-content-sha256': params.payloadHash,
    Authorization: `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

/** Convenience wrapper that signs a host + path + query + body R2 request. */
export function signR2Request(params: {
  method: string;
  host: string;
  path: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  now?: Date;
}): { url: string; headers: Record<string, string> } {
  const url = new URL(`https://${params.host}${params.path}`);
  for (const [k, v] of Object.entries(params.query ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    url.searchParams.set(k, v);
  }
  const signed = signS3Request({
    method: params.method,
    url,
    headers: params.headers,
    payloadHash: sha256Hex(params.body ?? ''),
    accessKeyId: params.accessKeyId,
    secretAccessKey: params.secretAccessKey,
    region: params.region ?? 'auto',
    now: params.now,
  });
  const outHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(signed)) {
    const lower = k.toLowerCase();
    if (lower !== 'host') outHeaders[lower] = v;
  }
  return { url: url.toString(), headers: outHeaders };
}
