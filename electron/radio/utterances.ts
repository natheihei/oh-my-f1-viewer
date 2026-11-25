/**
 * Keeps the team radio messages the pipeline detects: one row each in the session database's
 * `radio_utterances` table, and its recording in a cache folder.
 *
 * A row is identified by where it sits in the session, not by the detection that produced it. The viewer
 * seeking back and playing the same stretch again detects the same message again, with edges a frame or
 * two apart, so each detection is matched to the row it overlaps and that row's id is kept.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { RadioUtterance, RadioWorkerEvent } from '../../shared/radio';

const SAMPLE_RATE = 16_000;

/** How far apart two detections of one message can put its edges. */
export const MATCH_SLACK_MS = 500;

/** The cache's size limit. Past it, whole sessions go, the least recently opened first. */
export const DEFAULT_CACHE_BYTES = 512 * 1024 * 1024;

/** Where the rows are kept: the session database, reached through its worker. */
export interface UtteranceIndex {
  list(sessionKey: number): Promise<RadioUtterance[]>;
  put(sessionKey: number, row: RadioUtterance): Promise<void>;
  remove(sessionKey: number, ids: string[]): Promise<void>;
  dropAudio(sessionKey: number): Promise<void>;
}

export interface Detection {
  driver: number;
  startDateMs: number;
  endDateMs: number;
  partial: boolean;
}

/** The row a message starting at `atMs` belongs to, if it has been heard before. */
export function rowAt(rows: readonly RadioUtterance[], driver: number, atMs: number): RadioUtterance | null {
  return rows.find((row) => row.driver === driver && atMs >= row.startDateMs - MATCH_SLACK_MS && atMs <= row.endDateMs) ?? null;
}

export function overlapping(rows: readonly RadioUtterance[], detection: Detection): RadioUtterance[] {
  return rows.filter(
    (row) =>
      row.driver === detection.driver &&
      row.startDateMs <= detection.endDateMs + MATCH_SLACK_MS &&
      row.endDateMs >= detection.startDateMs - MATCH_SLACK_MS,
  );
}

export type Verdict =
  /** Nothing overlaps: a new row. */
  | { action: 'insert' }
  /** A row already holds this message at least as well: the detection is dropped. */
  | { action: 'keep'; id: string }
  /** The detection is better than what's stored: it takes over the row `id`, and the rows in `remove` go. */
  | { action: 'replace'; id: string; remove: string[] };

/**
 * What to do with a finished detection. An existing id always survives, so nothing a consumer holds
 * goes stale. A complete detection replaces partial rows, which are what a seek into or out of a
 * message leaves; a partial never replaces a complete one. Where a detection spans rows that are whole,
 * they stay as they are: splits and merges come from pause timing at the edges. A row whose recording
 * the cache dropped gets it back when the message is heard again.
 */
export function reconcile(rows: readonly RadioUtterance[], detection: Detection): Verdict {
  const hits = overlapping(rows, detection);
  if (hits.length === 0) return { action: 'insert' };
  const [first, ...rest] = hits;
  const whole = hits.find((row) => !row.partial);
  if (whole) {
    // A whole row whose recording the cache has dropped takes this one's, when this one is whole too.
    const restore = !whole.hasAudio && !detection.partial && hits.length === 1;
    return restore ? { action: 'replace', id: whole.id, remove: [] } : { action: 'keep', id: whole.id };
  }
  if (!detection.partial) return { action: 'replace', id: first.id, remove: rest.map((row) => row.id) };
  // Partial against one partial: the longer one holds more of the message.
  const longer = hits.length === 1 && detection.endDateMs - detection.startDateMs > first.durationMs;
  return longer ? { action: 'replace', id: first.id, remove: [] } : { action: 'keep', id: first.id };
}

interface Open {
  sessionKey: number;
  driver: number;
  startDateMs: number;
  lap: number | null;
  partial: boolean;
  rowId: string;
  clean: Float32Array[];
  raw: Float32Array[];
  samples: number;
}

function toInt16(chunks: Float32Array[], samples: number): Buffer {
  const out = Buffer.allocUnsafe(samples * 2);
  let at = 0;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++) {
      const v = Math.max(-1, Math.min(1, chunk[i]));
      out.writeInt16LE(Math.round(v * 32767), at);
      at += 2;
    }
  }
  return out;
}

function fromInt16(file: Buffer): Float32Array {
  const out = new Float32Array(Math.floor(file.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = file.readInt16LE(i * 2) / 32767;
  return out;
}

export class UtteranceRecorder {
  private readonly dir: string;
  private readonly index: UtteranceIndex;
  private readonly maxBytes: number;
  /** Each session's rows, as last read or written. */
  private readonly rows = new Map<number, RadioUtterance[]>();
  private readonly loading = new Map<number, Promise<RadioUtterance[]>>();
  private readonly open = new Map<string, Open>();
  /** Writes run one after another, so two messages ending together can't both claim a row. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: { dir: string; index: UtteranceIndex; maxBytes?: number }) {
    this.dir = options.dir;
    this.index = options.index;
    this.maxBytes = options.maxBytes ?? DEFAULT_CACHE_BYTES;
  }

  /** Reads a session's rows, once, and makes room in the cache for it. Safe to call on every chunk. */
  prepare(sessionKey: number): Promise<RadioUtterance[]> {
    let loading = this.loading.get(sessionKey);
    if (!loading) {
      loading = this.index
        .list(sessionKey)
        .catch((e: Error) => {
          console.warn('[radio] could not read stored messages:', e.message);
          return [] as RadioUtterance[];
        })
        .then((rows) => {
          this.rows.set(sessionKey, rows);
          return rows;
        });
      this.loading.set(sessionKey, loading);
      void this.evict(sessionKey).catch((e: Error) => console.warn('[radio] cache eviction failed:', e.message));
    }
    return loading;
  }

  private file(sessionKey: number, id: string, denoise: boolean): string {
    return path.join(this.dir, String(sessionKey), `${id.replace(/[^\w-]/g, '_')}.${denoise ? 'clean' : 'raw'}.pcm`);
  }

  /** A message has begun. Returns its row id: the row it was heard as before, or a new one. Null when it can't be stored. */
  start(event: Extract<RadioWorkerEvent, { type: 'speechStart' }>): string | null {
    const { sessionKey, playheadMs } = event;
    if (sessionKey == null || playheadMs == null) return null;
    void this.prepare(sessionKey);
    const known = rowAt(this.rows.get(sessionKey) ?? [], event.driver, playheadMs);
    const rowId = known?.id ?? `${event.driver}-${playheadMs}`;
    this.open.set(event.utteranceId, {
      sessionKey,
      driver: event.driver,
      startDateMs: playheadMs,
      lap: event.lap,
      partial: event.partial === true,
      rowId,
      clean: [],
      raw: [],
      samples: 0,
    });
    return rowId;
  }

  audio(event: Extract<RadioWorkerEvent, { type: 'speechAudio' }>): void {
    const open = this.open.get(event.utteranceId);
    if (!open || event.pcm.length === 0) return;
    open.clean.push(event.pcm);
    open.raw.push(event.rawPcm);
    open.samples += event.pcm.length;
  }

  /** A message has ended. Resolves to the row it now is, or null if it wasn't stored. */
  end(event: Extract<RadioWorkerEvent, { type: 'speechEnd' }>): Promise<RadioUtterance | null> {
    const open = this.open.get(event.utteranceId);
    this.open.delete(event.utteranceId);
    if (!open || open.samples === 0) return Promise.resolve(null);
    const run = this.queue.then(() => this.store(open, event.cut === true));
    this.queue = run.catch((e: Error) => console.warn('[radio] could not store a message:', e.message));
    return run.catch(() => null);
  }

  private async store(open: Open, cut: boolean): Promise<RadioUtterance | null> {
    const rows = await this.prepare(open.sessionKey);
    const durationMs = Math.round((open.samples / SAMPLE_RATE) * 1000);
    const detection: Detection = { driver: open.driver, startDateMs: open.startDateMs, endDateMs: open.startDateMs + durationMs, partial: open.partial || cut };
    const verdict = reconcile(rows, detection);
    if (verdict.action === 'keep') return rows.find((row) => row.id === verdict.id) ?? null;

    const id = verdict.action === 'replace' ? verdict.id : rows.some((row) => row.id === open.rowId) ? `${open.rowId}-${Date.now()}` : open.rowId;
    const row: RadioUtterance = { id, ...detection, lap: open.lap, durationMs, hasAudio: true };
    await fs.mkdir(path.join(this.dir, String(open.sessionKey)), { recursive: true });
    await fs.writeFile(this.file(open.sessionKey, id, true), toInt16(open.clean, open.samples));
    await fs.writeFile(this.file(open.sessionKey, id, false), toInt16(open.raw, open.samples));
    const remove = verdict.action === 'replace' ? verdict.remove : [];
    if (remove.length) {
      await this.index.remove(open.sessionKey, remove);
      for (const gone of remove) for (const denoise of [true, false]) await fs.rm(this.file(open.sessionKey, gone, denoise), { force: true });
    }
    await this.index.put(open.sessionKey, row);
    const next = rows.filter((existing) => existing.id !== id && !remove.includes(existing.id));
    next.push(row);
    next.sort((a, b) => a.startDateMs - b.startDateMs);
    this.rows.set(open.sessionKey, next);
    this.loading.set(open.sessionKey, Promise.resolve(next));
    return row;
  }

  /** A stored message's recording, or null when the cache no longer has it. */
  async audioOf(sessionKey: number, id: string, denoise: boolean): Promise<Float32Array | null> {
    try {
      return fromInt16(await fs.readFile(this.file(sessionKey, id, denoise)));
    } catch {
      return null;
    }
  }

  /** Drops whole sessions, the least recently written first, until the cache fits. The open session stays. */
  private async evict(keep: number): Promise<void> {
    let names: string[];
    try {
      names = await fs.readdir(this.dir);
    } catch {
      return;
    }
    const sessions: Array<{ key: number; bytes: number; mtimeMs: number }> = [];
    for (const name of names) {
      const key = Number(name);
      if (!Number.isInteger(key)) continue;
      const folder = path.join(this.dir, name);
      let bytes = 0;
      let mtimeMs = 0;
      for (const file of await fs.readdir(folder).catch(() => [] as string[])) {
        const stat = await fs.stat(path.join(folder, file)).catch(() => null);
        if (!stat) continue;
        bytes += stat.size;
        mtimeMs = Math.max(mtimeMs, stat.mtimeMs);
      }
      sessions.push({ key, bytes, mtimeMs });
    }
    let total = sessions.reduce((sum, session) => sum + session.bytes, 0);
    for (const session of sessions.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
      if (total <= this.maxBytes) break;
      if (session.key === keep) continue;
      await fs.rm(path.join(this.dir, String(session.key)), { recursive: true, force: true });
      await this.index.dropAudio(session.key);
      this.rows.delete(session.key);
      this.loading.delete(session.key);
      total -= session.bytes;
    }
  }
}
