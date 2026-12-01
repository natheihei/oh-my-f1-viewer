/**
 * The start OMFV publishes for a video, from our `omfv-refdata` R2 bucket (`v1/starts/{contentId}.json`, written by
 * startfinder). It lines a replay up when the viewer hasn't marked the start, and the viewer's mark overrides it.
 *
 * Cached in SQLite with its ETag, and revalidated each time the video opens. A start that shouldn't be used is
 * published again as `withdrawn`, never deleted, so a 404 or a failed fetch keeps what's cached: being offline, or
 * pointing `OMFV_REFDATA_URL` at a local copy without it, never loses a start.
 */
import { parseStartRefdata, startRefdataUrl, type StartRefdata } from '@omfv/contracts/refdata';
import type { PublishedStart } from '@omfv/contracts/session';
import { refdataBaseUrl, type CircuitFetchResult } from './circuit';

/** How often an open video with no start, published or marked, looks for a published one again. */
export const START_RETRY_MS = 10 * 60_000;

export const startUrl = (contentId: number, baseUrl = refdataBaseUrl()): string => startRefdataUrl(contentId, baseUrl);

export type StartFetchResult = CircuitFetchResult;

export interface CachedStart {
  record: StartRefdata;
  etag: string | null;
}

/**
 * Asks for the video's start again, with the cached copy's ETag. Returns what to keep: a newer version, withdrawn
 * or not, replaces the cached one. Anything else (304, 404, an error, something unreadable, or a version older than
 * the cached one) keeps it.
 */
export async function refreshStart(
  contentId: number,
  cached: CachedStart | null,
  fetchStart: (etag: string | null) => Promise<StartFetchResult>,
): Promise<{ next: CachedStart | null; changed: boolean }> {
  const keep = { next: cached, changed: false };
  let res: StartFetchResult;
  try {
    res = await fetchStart(cached?.etag ?? null);
  } catch (e) {
    console.warn(`[timingdb] start of ${contentId}:`, (e as Error).message);
    return keep;
  }
  if (res.status !== 'ok') return keep;
  const record = parseStartRefdata(res.data, contentId);
  if (!record) {
    console.warn(`[timingdb] start of ${contentId} from omfv-refdata wasn't in the expected shape.`);
    return keep;
  }
  if (cached && record.publishedAtMs < cached.record.publishedAtMs) return keep;
  const next = { record, etag: res.etag };
  return { next, changed: JSON.stringify(next) !== JSON.stringify(cached) };
}

/** The start to use for a session: a found one, published for that session or for no session in particular. */
export function usableStart(record: StartRefdata | null | undefined, sessionKey: number): PublishedStart | null {
  if (!record || record.status !== 'found' || !record.start) return null;
  if (record.sessionKey !== null && record.sessionKey !== sessionKey) return null;
  return record.start;
}
