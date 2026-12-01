/**
 * Batch mode for startfinder: reconciles already-completed results directly from `out/starts/*.json`
 * (both `found: true` and `found: false`) and runs pending replays across a bounded pool of cleanly
 * reused browser windows.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { EventInfo, SeasonInfo, SessionInfo } from '@omfv/contracts/f1tv';
import { FIRST_SUPPORTED_YEAR } from '@omfv/contracts/session';
import type { SessionFilter } from './args';
import { clock } from './frames';
import type { Spent } from './jev';
import type { StartFile } from './run';

export type SupportedSessionType = 'race' | 'sprint' | 'qualifying' | 'sprint-qualifying' | 'practice';

export const SUPPORTED_SESSION_TYPES: readonly SupportedSessionType[] = ['race', 'sprint', 'qualifying', 'sprint-qualifying', 'practice'];

export function isSupportedSessionType(type: SessionInfo['type']): type is SupportedSessionType {
  return (SUPPORTED_SESSION_TYPES as readonly string[]).includes(type);
}

/** A session found in F1 TV's catalog, before its main stream channel is resolved. */
export interface CatalogReplay {
  contentId: number;
  title: string;
  type: SupportedSessionType;
  year: number;
  event: string;
  round: number;
  meetingKey: string | null;
  sessionKey: string | null;
}

export interface ReplayFilter {
  years?: number[] | null;
  events?: string[] | null;
  sessions?: SessionFilter[] | null;
}

export interface CatalogClient {
  getVodSeasons(): Promise<SeasonInfo[]>;
  listEvents(seasonPageId: number): Promise<EventInfo[]>;
  listSessions(eventPageId: number, year: number): Promise<SessionInfo[]>;
}

export function matchesSessionFilter(choice: SessionFilter, s: Pick<SessionInfo, 'type' | 'title'>): boolean {
  if (choice === 'practice') return s.type === 'practice';
  const practice = choice.match(/^practice(\d)$/);
  if (practice) return s.type === 'practice' && new RegExp(`(practice|fp)\\s*${practice[1]}\\b`, 'i').test(s.title);
  return s.type === choice;
}

export function matchesEventFilter(patterns: readonly string[], event: Pick<EventInfo, 'shortName' | 'name'>): boolean {
  const short = event.shortName.toLowerCase();
  const full = event.name.toLowerCase();
  return patterns.some((raw) => {
    const wanted = raw.toLowerCase();
    return short.includes(wanted) || full.includes(wanted);
  });
}

export function formula1Sessions(sessions: SessionInfo[]): SessionInfo[] {
  // Formula 1's own, not a support race's, unless the listing names no series at all.
  return sessions.some((s) => s.series === 'FORMULA 1') ? sessions.filter((s) => s.series === 'FORMULA 1') : sessions;
}

/**
 * Enumerates F1 TV replay sessions matching the given filters (defaults to all supported Formula 1 sessions
 * from FIRST_SUPPORTED_YEAR onward, excluding pre-season tests, shows, live, and upcoming sessions).
 */
export async function enumerateReplays(
  client: CatalogClient,
  filter: ReplayFilter = {},
  log: (...parts: unknown[]) => void = () => {},
): Promise<CatalogReplay[]> {
  const allSeasons = await client.getVodSeasons();
  const wantedYears = filter.years?.length ? new Set(filter.years) : null;
  const seasons = allSeasons
    .filter((s) => (wantedYears ? wantedYears.has(s.year) : s.year >= FIRST_SUPPORTED_YEAR))
    .sort((a, b) => a.year - b.year);
  if (wantedYears) {
    const foundYears = new Set(seasons.map((s) => s.year));
    const missing = [...wantedYears].filter((y) => !foundYears.has(y)).sort((a, b) => a - b);
    if (missing.length) log(`warning: F1 TV lists no season for: ${missing.join(', ')}`);
  }

  const out: CatalogReplay[] = [];
  const seen = new Set<number>();
  const eventPatterns = filter.events?.length ? filter.events : null;
  const sessionFilters = filter.sessions?.length ? filter.sessions : null;

  for (const season of seasons) {
    const events = (await client.listEvents(season.pageId)).filter((e) => !e.isTest);
    const matchedEvents = eventPatterns ? events.filter((e) => matchesEventFilter(eventPatterns, e)) : events;
    log(`catalog ${season.year}: ${matchedEvents.length}/${events.length} event(s)`);
    for (const event of matchedEvents) {
      const sessions = formula1Sessions(await client.listSessions(event.pageId, season.year));
      for (const s of sessions) {
        if (s.status !== 'replay') continue;
        if (!isSupportedSessionType(s.type)) continue;
        if (sessionFilters && !sessionFilters.some((f) => matchesSessionFilter(f, s))) continue;
        if (seen.has(s.contentId)) continue;
        seen.add(s.contentId);
        out.push({
          contentId: s.contentId,
          title: s.title,
          type: s.type,
          year: s.year || season.year,
          event: event.shortName,
          round: event.round,
          meetingKey: s.meetingKey,
          sessionKey: s.sessionKey,
        });
      }
    }
  }
  return out;
}

export interface ExistingStart {
  contentId: number;
  found: boolean;
  startMs: number | null;
  by: string | null;
  reason: string | null;
  file: string;
}

export interface BatchPlan {
  total: number;
  pending: CatalogReplay[];
  skippedFound: CatalogReplay[];
  skippedNotFound: CatalogReplay[];
}

export interface BatchFailure {
  contentId: number;
  year: number;
  event: string;
  title: string;
  error: string;
}

export interface BatchSummary {
  attempted: number;
  found: number;
  notFound: number;
  errors: number;
  aborted: boolean;
  abortReason: string | null;
  cost: Spent;
  tookMs: number;
  failedItems: BatchFailure[];
}

export type BatchRunResult = Pick<StartFile, 'found' | 'start' | 'by' | 'reason' | 'metadata'>;

export interface BatchWorkerHooks<TWin> {
  createWindow: (workerId: number) => Promise<TWin>;
  resetWindow: (win: TWin) => Promise<void>;
  destroyWindow: (win: TWin) => Promise<void>;
  runReplay: (item: CatalogReplay, win: TWin, workerId: number) => Promise<BatchRunResult>;
}

export interface RunBatchOptions<TWin> {
  pending: CatalogReplay[];
  concurrency: number;
  hooks: BatchWorkerHooks<TWin>;
  /** Maximum milliseconds allowed for a single replay before aborting it and recreating the worker window. */
  sessionTimeoutMs?: number;
  /** Leave worker window(s) open after the batch finishes. */
  keepOpen?: boolean;
  /** Return true when the batch should stop claiming new work (e.g. on SIGINT). */
  shouldStop?: () => boolean;
  log?: (...parts: unknown[]) => void;
}

const DEFAULT_SESSION_TIMEOUT_MS = 5 * 60_000;

/**
 * Reads `out/starts/*.json` on startup so batch mode knows which replays are already `found` or `not_found`.
 * Ignores temporary `.tmp` files and warns on unreadable/corrupt files (leaving them pending for a rerun).
 */
export function reconcileStarts(outRoot: string, log: (...parts: unknown[]) => void = () => {}): Map<number, ExistingStart> {
  const map = new Map<number, ExistingStart>();
  const startsDir = path.join(outRoot, 'starts');
  if (!fs.existsSync(startsDir)) return map;

  for (const name of fs.readdirSync(startsDir)) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(startsDir, name);
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<StartFile>;
      if (typeof raw.contentId !== 'number' || !Number.isInteger(raw.contentId) || typeof raw.found !== 'boolean') {
        log(`warning: ignoring unexpected start file ${file}`);
        continue;
      }
      map.set(raw.contentId, {
        contentId: raw.contentId,
        found: raw.found,
        startMs: raw.start?.ms ?? null,
        by: raw.by ?? null,
        reason: raw.reason ?? null,
        file,
      });
    } catch (e) {
      log(`warning: could not read ${file} (${(e as Error).message}); will re-run`);
    }
  }
  return map;
}

/**
 * Splits catalog replays into pending vs. already-completed using `out/starts/*.json`.
 * By default both `found: true` and `found: false` are skipped; pass `retryNotFound` or `force` to re-run them.
 */
export function planBatch(
  items: CatalogReplay[],
  existing: ReadonlyMap<number, ExistingStart>,
  options: { retryNotFound?: boolean; force?: boolean; limit?: number | null } = {},
): BatchPlan {
  const skippedFound: CatalogReplay[] = [];
  const skippedNotFound: CatalogReplay[] = [];
  let pending: CatalogReplay[] = [];

  for (const item of items) {
    if (!options.force) {
      const prev = existing.get(item.contentId);
      if (prev?.found === true) {
        skippedFound.push(item);
        continue;
      }
      if (prev?.found === false && !options.retryNotFound) {
        skippedNotFound.push(item);
        continue;
      }
    }
    pending.push(item);
  }

  if (options.limit != null && pending.length > options.limit) {
    pending = pending.slice(0, options.limit);
  }

  return { total: items.length, pending, skippedFound, skippedNotFound };
}

/**
 * Errors that will fail every remaining replay (expired/invalid credentials or billing), so the batch
 * should stop immediately rather than burning through the rest of the queue.
 */
export function isFatalBatchError(err: unknown): boolean {
  const status = (err as { status?: number; statusCode?: number } | null)?.status ?? (err as { statusCode?: number } | null)?.statusCode;
  if (status === 401 || status === 402) return true;
  const msg = ((err as Error)?.message ?? String(err)).toLowerCase();
  return (
    msg.includes('not signed in to f1 tv') ||
    msg.includes('f1 tv sign-in has expired') ||
    msg.includes('no jev key') ||
    msg.includes('typesafe_api_key') ||
    msg.includes('invalid api key') ||
    msg.includes('unauthorized') ||
    msg.includes('payment required') ||
    msg.includes('insufficient credit') ||
    msg.includes('insufficient balance')
  );
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${Math.round(ms / 1000)}s (${label})`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export function formatReplayLabel(item: CatalogReplay): string {
  return `${item.year} ${item.event} — ${item.title} [${item.contentId}]`;
}

/**
 * Runs pending replays with at most `concurrency` concurrent windows. Each worker creates one window
 * and cleanly reuses it across replays, recreating the window only if a reset or replay fails.
 */
export async function runBatch<TWin>(options: RunBatchOptions<TWin>): Promise<BatchSummary> {
  const { pending, hooks, keepOpen = false, shouldStop = () => false, log = () => {} } = options;
  const sessionTimeoutMs = options.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS;
  const startedAt = Date.now();
  const cost: Spent = { requests: 0, inputTokens: 0, usd: 0 };
  const failedItems: BatchFailure[] = [];

  let nextIndex = 0;
  let attempted = 0;
  let found = 0;
  let notFound = 0;
  let errors = 0;
  let aborted = false;
  let abortReason: string | null = null;

  const total = pending.length;
  if (total === 0) {
    return { attempted, found, notFound, errors, aborted, abortReason, cost, tookMs: 0, failedItems };
  }

  const workerCount = Math.max(1, Math.min(options.concurrency, total));
  log(`batch: running ${total} replay(s) with concurrency ${workerCount}`);

  const worker = async (workerId: number): Promise<void> => {
    let win: TWin | null = null;
    try {
      for (;;) {
        if (aborted || shouldStop()) break;
        const idx = nextIndex++;
        if (idx >= total) break;
        const item = pending[idx];
        const label = formatReplayLabel(item);
        const tag = workerCount > 1 ? `[w${workerId} ${idx + 1}/${total}]` : `[${idx + 1}/${total}]`;
        attempted += 1;

        try {
          if (win === null) {
            win = await hooks.createWindow(workerId);
          } else {
            try {
              await hooks.resetWindow(win);
            } catch (resetErr) {
              log(`${tag} window reset failed (${(resetErr as Error).message}); recreating window`);
              await hooks.destroyWindow(win).catch(() => {});
              win = await hooks.createWindow(workerId);
            }
          }

          log(`${tag} starting ${label}`);
          const result = await withTimeout(hooks.runReplay(item, win, workerId), sessionTimeoutMs, label);
          cost.requests += result.metadata.cost.requests;
          cost.inputTokens += result.metadata.cost.inputTokens;
          cost.usd += result.metadata.cost.usd;

          if (result.found && result.start) {
            found += 1;
            log(`${tag} FOUND ${label} -> ${result.start.name} at ${clock(result.start.ms / 1000)} (${result.by ?? 'unknown'}, Jev $${result.metadata.cost.usd.toFixed(4)})`);
          } else {
            notFound += 1;
            log(`${tag} NOT FOUND ${label} -> ${result.reason ?? 'unknown'} (Jev $${result.metadata.cost.usd.toFixed(4)})`);
          }
        } catch (err) {
          errors += 1;
          const message = (err as Error)?.message ?? String(err);
          failedItems.push({ contentId: item.contentId, year: item.year, event: item.event, title: item.title, error: message });
          log(`${tag} ERROR ${label}: ${message}`);

          // Discard the window after any runtime error so a wedged Shaka player or renderer never poisons the next replay.
          if (win !== null) {
            const broken = win;
            win = null;
            await hooks.destroyWindow(broken).catch(() => {});
          }

          if (isFatalBatchError(err)) {
            aborted = true;
            abortReason = message;
            log(`${tag} fatal error detected; aborting remaining replays`);
            break;
          }
        }
      }
    } finally {
      if (win !== null && !keepOpen) {
        await hooks.destroyWindow(win).catch(() => {});
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, (_, i) => worker(i + 1)));

  const tookMs = Date.now() - startedAt;
  return { attempted, found, notFound, errors, aborted, abortReason, cost, tookMs, failedItems };
}
