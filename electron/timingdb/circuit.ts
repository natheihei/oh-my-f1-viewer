/**
 * A session's circuit, loaded from our `omfv-refdata` R2 bucket (`v1/circuits/{circuitKey}.json`).
 * Cached in SQLite with its ETag so reopening is instant and offline sessions keep their last copy.
 * If no hosted copy exists (or it omits `outline`), the client still publishes a `ready` circuit
 * with empty optional fields so charts degrade gracefully and `TimingDb` can derive the outline on
 * the fly from `location` telemetry.
 */
import {
  circuitRefdataUrl,
  DEFAULT_REFDATA_BASE_URL,
  hasOutline,
  parseCircuitRefdata,
} from '../../shared/circuitRefdata';
import type { Circuit, CircuitView } from '../../shared/sessionData';

export const refdataBaseUrl = (): string => process.env.OMFV_REFDATA_URL?.trim() || DEFAULT_REFDATA_BASE_URL;

/** Only the circuit key goes in the request; schema versioning lives in the `v1/` prefix. */
export const circuitUrl = (circuitKey: number, baseUrl = refdataBaseUrl()): string => circuitRefdataUrl(circuitKey, baseUrl);

export type CircuitFetchResult =
  | { status: 'ok'; data: unknown; etag: string | null }
  | { status: 'not-modified' }
  | { status: 'not-found' };

export function emptyCircuit(circuitKey: number, now: number, name?: string): Circuit {
  return {
    circuitKey,
    name: name?.trim() || `Circuit ${circuitKey}`,
    refreshedAt: now,
    outline: { x: [], y: [] },
    corners: [],
    rotation: 0,
    pitLoss: { normal: null, safetyCar: null, virtualSafetyCar: null },
    marshalSectors: null,
  };
}

export interface CircuitRefresh {
  load(circuitKey: number): Promise<Circuit | null>;
  save(circuit: Circuit): Promise<void>;
  loadEtag?(circuitKey: number): Promise<string | null>;
  saveEtag?(circuitKey: number, etag: string | null): Promise<void>;
  /** Fetches `v1/circuits/{circuitKey}.json` from `omfv-refdata`. Throws on network or 5xx errors. */
  fetch(circuitKey: number, etag: string | null): Promise<CircuitFetchResult>;
  publish(view: CircuitView): void;
  /** True once the session this is for has closed: nothing more is published. */
  stale(): boolean;
  now(): number;
}

/**
 * Publishes the cached copy at once if there is one, then refreshes from `omfv-refdata`.
 * Returns the latest `Circuit` (which may have an empty `outline` if none is hosted yet so the
 * caller can trigger on-the-fly derivation from `location`), or null if the session closed first.
 */
export async function refreshCircuit(circuitKey: number, year: number, deps: CircuitRefresh): Promise<Circuit | null> {
  const cached = await deps.load(circuitKey).catch(() => null);
  const etag = cached?.outlineSource === 'hosted' ? await deps.loadEtag?.(circuitKey).catch(() => null) ?? null : null;
  if (deps.stale()) return null;
  if (cached) deps.publish({ state: 'ready', reason: null, ...cached });

  let reason: string | null = null;
  try {
    const res = await deps.fetch(circuitKey, etag);
    if (res.status === 'not-modified' && cached) {
      if (!deps.stale()) deps.publish({ state: 'ready', reason: null, ...cached });
      return cached;
    }
    if (res.status === 'not-found') {
      const fallback = cached ?? emptyCircuit(circuitKey, deps.now());
      if (!deps.stale()) deps.publish({ state: 'ready', reason: null, ...fallback });
      return fallback;
    }
    if (res.status === 'ok') {
      const parsed = parseCircuitRefdata(res.data, circuitKey, year, deps.now());
      if (parsed) {
        // Keep a previously derived outline if the hosted record has metadata without an outline yet.
        const fresh: Circuit =
          !hasOutline(parsed) && cached && hasOutline(cached) && cached.outlineSource === 'derived'
            ? { ...parsed, outline: cached.outline, outlineSource: 'derived' }
            : parsed;
        await deps.save(fresh).catch((e: Error) => console.warn('[timingdb] circuit not saved:', e.message));
        await deps.saveEtag?.(circuitKey, res.etag).catch(() => {});
        if (!deps.stale()) deps.publish({ state: 'ready', reason: null, ...fresh });
        return fresh;
      }
      reason = "The circuit data from omfv-refdata wasn't in the expected shape.";
    } else {
      reason = 'Unexpected circuit response.';
    }
  } catch (e) {
    reason = `The circuit couldn't be fetched from omfv-refdata: ${(e as Error).message}`;
  }

  if (deps.stale()) return null;
  const fallback = cached ?? emptyCircuit(circuitKey, deps.now());
  deps.publish({ state: 'ready', ...fallback, reason });
  return fallback;
}
