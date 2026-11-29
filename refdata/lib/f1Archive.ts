/**
 * Minimal, dependency-free F1 timing archive client for `refdata/build`.
 * Reads strictly from Formula 1's own `livetiming.formula1.com` static archive (no sign-in, no MultiViewer).
 */
import { localToUtc } from '../../shared/feedTime';
import type { FeedFiles } from '../../electron/timingdb/ingest';
import { TIMING_FEEDS } from '../../electron/timingdb/processors';

export const LIVETIMING_STATIC = 'https://livetiming.formula1.com/static';

export interface ArchiveSessionRef {
  year: number;
  meetingKey: number;
  sessionKey: number;
  circuitKey: number;
  circuitName: string;
  sessionType: string;
  sessionName: string;
  path: string;
  startMs: number | null;
  endMs: number | null;
}

const TELEMETRY_FEEDS_FOR_OUTLINE = ['Position.z'] as const;

const stripBom = (text: string): string => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

export interface ArchiveFetchOptions {
  /** F1 TV subscription JWT (`Authorization: Bearer <token>`), required by F1's static archive since Nov 2026. */
  token?: string | null;
  /** True for optional per-session feed files where F1's CDN returns HTTP 403/404 when absent. */
  allowMissing?: boolean;
}

export async function fetchText(url: string, opts: ArchiveFetchOptions = {}): Promise<string | null> {
  const headers: Record<string, string> = { 'User-Agent': 'BestHTTP' };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (res.status === 404 || (opts.allowMissing && res.status === 403)) return null;
  if (res.status === 401 || res.status === 403) {
    throw new Error(
      opts.token
        ? `F1 timing archive refused the F1 TV token (HTTP ${res.status}). Sign in again with: npm run refdata:login`
        : `F1 timing archive requires an F1 TV sign-in (HTTP ${res.status}). Run: npm run refdata:login`,
    );
  }
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  return stripBom(await res.text());
}

/** Lists every session with a published archive path in F1's season index for `year`. */
export async function fetchSeasonSessions(year: number, opts: ArchiveFetchOptions = {}): Promise<ArchiveSessionRef[]> {
  const txt = await fetchText(`${LIVETIMING_STATIC}/${year}/Index.json`, opts);
  if (!txt) return [];
  const raw = JSON.parse(txt) as { Meetings?: Array<Record<string, unknown>> };
  const meetings = Array.isArray(raw?.Meetings) ? raw.Meetings : [];
  const out: ArchiveSessionRef[] = [];

  for (const m of meetings) {
    const meetingKey = Number(m.Key);
    const circuit = (m.Circuit ?? {}) as { Key?: unknown; ShortName?: unknown };
    const circuitKey = Number(circuit.Key);
    const circuitName = String(circuit.ShortName ?? m.Location ?? m.Name ?? `Circuit ${circuitKey}`).trim();
    if (!Number.isFinite(meetingKey) || !Number.isFinite(circuitKey) || circuitKey <= 0) continue;

    const sessions = Array.isArray(m.Sessions) ? (m.Sessions as Array<Record<string, unknown>>) : [];
    for (const s of sessions) {
      const sessionKey = Number(s.Key);
      const path = typeof s.Path === 'string' ? s.Path.replace(/^\/+|\/+$/g, '') : '';
      if (!Number.isFinite(sessionKey) || !path) continue;
      out.push({
        year,
        meetingKey,
        sessionKey,
        circuitKey,
        circuitName,
        sessionType: String(s.Type ?? '').trim(),
        sessionName: String(s.Name ?? '').trim(),
        path,
        startMs: localToUtc(s.StartDate, s.GmtOffset),
        endMs: localToUtc(s.EndDate, s.GmtOffset),
      });
    }
  }
  return out;
}

/** Downloads timing feeds needed for pit loss, lap summary, and marshal sectors. */
export async function fetchTimingFeeds(sessionPath: string, opts: ArchiveFetchOptions = {}): Promise<FeedFiles> {
  const files: Record<string, string> = {};
  const failed: string[] = [];
  await Promise.all(
    TIMING_FEEDS.map(async (feed) => {
      try {
        const text = await fetchText(`${LIVETIMING_STATIC}/${sessionPath}/${feed}.jsonStream`, { ...opts, allowMissing: true });
        if (text) files[feed] = text;
      } catch (e) {
        console.warn(`[refdata] ${sessionPath}/${feed}.jsonStream: ${(e as Error).message}`);
        failed.push(feed);
      }
    }),
  );
  return { files, failed };
}

/** Downloads `Position.z` telemetry feed needed for outline derivation. */
export async function fetchPositionFeed(sessionPath: string, opts: ArchiveFetchOptions = {}): Promise<FeedFiles> {
  const files: Record<string, string> = {};
  const failed: string[] = [];
  await Promise.all(
    TELEMETRY_FEEDS_FOR_OUTLINE.map(async (feed) => {
      try {
        const text = await fetchText(`${LIVETIMING_STATIC}/${sessionPath}/${feed}.jsonStream`, { ...opts, allowMissing: true });
        if (text) files[feed] = text;
      } catch (e) {
        console.warn(`[refdata] ${sessionPath}/${feed}.jsonStream: ${(e as Error).message}`);
        failed.push(feed);
      }
    }),
  );
  return { files, failed };
}
