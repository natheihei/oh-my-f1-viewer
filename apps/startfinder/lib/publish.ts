/**
 * Publishing starts to `omfv-refdata/v1/starts/{contentId}.json`, where OMFV reads them to line a replay up when the
 * viewer hasn't marked its start. The bucket is refdata's, and its contract is in docs/REFDATA.md.
 *
 * A published start is never deleted. One that's wrong is published again as `withdrawn`, which a client that
 * downloaded it reads as "stop using it". The bucket is what says a start was withdrawn: a publish reads the live
 * objects first and leaves a withdrawn start withdrawn, unless the local result was found after it was withdrawn,
 * as a rerun with `--force` is.
 */
import fs from 'node:fs';
import path from 'node:path';
import { STARTS_PREFIX, startRefdataKey, type StartRefdataV1 } from '@omfv/contracts/refdata';
import { listSnapshots, publishWithBackup, r2ConfigFromEnv, rollbackToSnapshot, type R2Client, type R2Config } from '@omfv/r2';
import type { StartFile } from './run';

export const LIVE_BUCKET = 'omfv-refdata';
export const BACKUP_BUCKET = 'omfv-refdata-backups';
/** As refdata's circuits: a fix reaches a client the next time it opens the session, or within the hour behind a CDN. */
export const STARTS_CACHE_CONTROL = 'public, max-age=3600, stale-while-revalidate=86400';

export function startsR2Config(env: NodeJS.ProcessEnv, configDir: string): R2Config {
  return r2ConfigFromEnv(env, { liveBucket: LIVE_BUCKET, backupBucket: BACKUP_BUCKET, where: path.join(configDir, 'config.env') });
}

/** The buckets alone, which a dry run needs without credentials. `OMFV_R2_BUCKET` and `OMFV_R2_BACKUP_BUCKET` override them. */
export function startsBuckets(env: NodeJS.ProcessEnv): Pick<R2Config, 'liveBucket' | 'backupBucket'> {
  return {
    liveBucket: env.OMFV_R2_BUCKET?.trim() || env.R2_LIVE_BUCKET?.trim() || LIVE_BUCKET,
    backupBucket: env.OMFV_R2_BACKUP_BUCKET?.trim() || env.R2_BACKUP_BUCKET?.trim() || BACKUP_BUCKET,
  };
}

export interface PublishArgs {
  contentIds: number[] | null;
  withdraw: number | null;
  reason: string | null;
  dryRun: boolean;
  out: string | null;
  configDir: string | null;
  help: boolean;
}

function contentId(text: string, flag: string): number {
  const n = Number(text.trim());
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${flag} takes a content id.`);
  return n;
}

export function parsePublishArgs(argv: string[]): PublishArgs {
  const args: PublishArgs = { contentIds: null, withdraw: null, reason: null, dryRun: false, out: null, configDir: null, help: false };
  const value = (i: number, flag: string) => {
    const v = argv[i + 1];
    if (v === undefined) throw new Error(`${flag} needs a value.`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--help' || flag === '-h') args.help = true;
    else if (flag === '--dry-run') args.dryRun = true;
    else if (flag === '--content-id') args.contentIds = [...(args.contentIds ?? []), ...value(i++, flag).split(',').map((s) => contentId(s, flag))];
    else if (flag === '--withdraw') args.withdraw = contentId(value(i++, flag), flag);
    else if (flag === '--reason') args.reason = value(i++, flag).trim() || null;
    else if (flag === '--out') args.out = value(i++, flag);
    else if (flag === '--config-dir') args.configDir = value(i++, flag);
    else throw new Error(`Unknown argument: ${flag}`);
  }
  if (args.reason && args.withdraw === null) throw new Error('--reason goes with --withdraw.');
  if (args.withdraw !== null && args.contentIds) throw new Error('--withdraw takes one content id of its own: leave out --content-id.');
  return args;
}

/** The `starts/*.json` startfinder wrote under `outRoot`, by content id. Files it can't read are left out and said. */
export function readStartFiles(outRoot: string, log: (...parts: unknown[]) => void = () => {}): Map<number, StartFile> {
  const out = new Map<number, StartFile>();
  const dir = path.join(outRoot, 'starts');
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as StartFile;
      if (typeof raw.contentId !== 'number' || !Number.isInteger(raw.contentId) || typeof raw.found !== 'boolean') {
        log(`warning: ignoring unexpected start file ${file}`);
        continue;
      }
      out.set(raw.contentId, raw);
    } catch (e) {
      log(`warning: could not read ${file}: ${(e as Error).message}`);
    }
  }
  return out;
}

/** What gets published for a found start: the result less the run's own things (its folder, what it cost). Null without a start. */
export function toPublished(file: StartFile, publishedAt: string): StartRefdataV1 | null {
  if (!file.found || !file.start || !Number.isFinite(file.start.ms) || file.start.ms < 0) return null;
  const { name, ms, precisionMs, frame, fps } = file.start;
  return {
    schemaVersion: 1,
    contentId: file.contentId,
    status: 'found',
    publishedAt,
    sessionKey: file.sessionKey,
    meetingKey: file.meetingKey,
    year: file.year,
    title: file.title,
    type: file.type,
    start: { name, ms, precisionMs, frame, fps },
    by: file.by,
    confidence: file.confidence,
    detectedAt: file.metadata.detectedAt,
    model: file.metadata.model,
  };
}

/** A withdrawn version of a start: what's known about the video, with no start and why. */
export function toWithdrawn(
  contentId: number,
  about: Pick<StartRefdataV1, 'sessionKey' | 'meetingKey' | 'year' | 'title' | 'type'> | null,
  reason: string | null,
  publishedAt: string,
): StartRefdataV1 {
  return {
    schemaVersion: 1,
    contentId,
    status: 'withdrawn',
    publishedAt,
    sessionKey: about?.sessionKey ?? null,
    meetingKey: about?.meetingKey ?? null,
    year: about?.year ?? null,
    title: about?.title ?? null,
    type: about?.type ?? null,
    start: null,
    reason,
  };
}

/** Whether two versions say the same, apart from when each was published. */
export function sameContent(a: StartRefdataV1, b: StartRefdataV1): boolean {
  // As JSON reads it back, keys in order at every level: a field left undefined is a field left out.
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : value && typeof value === 'object'
        ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical((value as Record<string, unknown>)[k])]))
        : value;
  const strip = ({ publishedAt: _, ...rest }: StartRefdataV1) => JSON.stringify(canonical(JSON.parse(JSON.stringify(rest))));
  return strip(a) === strip(b);
}

export interface PublishPlan {
  /** What to upload, and why. */
  upload: Array<{ contentId: number; key: string; body: string; why: 'new' | 'changed' | 'found again' }>;
  /** Already live as they are. */
  unchanged: number[];
  /** Withdrawn after this result was found: left withdrawn. */
  withdrawn: number[];
  /** No start was found: nothing to publish. */
  notFound: number[];
}

/**
 * What a publish does with each local result, given what's live. `live` holds the parsed live object for each
 * content id that has one.
 */
export function planPublish(local: Iterable<StartFile>, live: ReadonlyMap<number, StartRefdataV1>, publishedAt: string): PublishPlan {
  const plan: PublishPlan = { upload: [], unchanged: [], withdrawn: [], notFound: [] };
  for (const file of local) {
    const next = toPublished(file, publishedAt);
    if (!next) {
      plan.notFound.push(file.contentId);
      continue;
    }
    const current = live.get(file.contentId) ?? null;
    let why: PublishPlan['upload'][number]['why'] = 'new';
    if (current?.status === 'withdrawn') {
      const detected = Date.parse(file.metadata.detectedAt);
      const withdrawnAt = Date.parse(current.publishedAt);
      if (!(detected > withdrawnAt)) {
        plan.withdrawn.push(file.contentId);
        continue;
      }
      why = 'found again';
    } else if (current) {
      if (sameContent(current, next)) {
        plan.unchanged.push(file.contentId);
        continue;
      }
      why = 'changed';
    }
    plan.upload.push({ contentId: file.contentId, key: startRefdataKey(file.contentId), body: `${JSON.stringify(next, null, 2)}\n`, why });
  }
  return plan;
}

/** The live start of each content id that has one, read a few at a time. An object that isn't a start is left out. */
export async function readLive(client: R2Client, bucket: string, contentIds: readonly number[], concurrency = 8): Promise<Map<number, StartRefdataV1>> {
  const out = new Map<number, StartRefdataV1>();
  let next = 0;
  const worker = async () => {
    while (next < contentIds.length) {
      const contentId = contentIds[next++];
      const body = await client.getObject(bucket, startRefdataKey(contentId));
      if (body === null) continue;
      try {
        const raw = JSON.parse(body) as StartRefdataV1;
        if (raw?.schemaVersion === 1 && raw.contentId === contentId) out.set(contentId, raw);
      } catch {
        // Not a start: publishing over it replaces it.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, contentIds.length) }, worker));
  return out;
}

export interface PublishOptions {
  outRoot: string;
  /** Only these, or every local result when null. */
  contentIds: readonly number[] | null;
  dryRun: boolean;
  /** Null in a dry run without credentials: the plan is then made as if nothing were live. */
  client: R2Client | null;
  config: Pick<R2Config, 'liveBucket' | 'backupBucket'>;
  log: (...parts: unknown[]) => void;
  now?: () => Date;
}

/** Publishes the local results that aren't live as they are, after backing up what's live under `v1/starts/`. */
export async function publishStarts(opts: PublishOptions): Promise<PublishPlan & { snapshot: string | null }> {
  const { outRoot, dryRun, client, config, log } = opts;
  const all = readStartFiles(outRoot, log);
  const wanted = opts.contentIds ? new Set(opts.contentIds) : null;
  const local = [...all.values()].filter((f) => !wanted || wanted.has(f.contentId));
  if (wanted) for (const id of wanted) if (!all.has(id)) log(`warning: no local result for ${id} in ${path.join(outRoot, 'starts')}`);

  const ids = local.map((f) => f.contentId);
  const live = client ? await readLive(client, config.liveBucket, ids) : new Map<number, StartRefdataV1>();
  if (!client) log('no R2 credentials: planning as if nothing were published yet');
  const publishedAt = (opts.now?.() ?? new Date()).toISOString();
  const plan = planPublish(local, live, publishedAt);

  const titles = new Map(local.map((f) => [f.contentId, f.title]));
  const label = (id: number) => `${id} ${titles.get(id) ?? ''}`.trim();
  const say = dryRun ? (text: string) => log(`DRY RUN — ${text}`) : log;
  for (const u of plan.upload) say(`${dryRun ? 'would upload' : 'uploading'} ${u.key} (${u.why}): ${label(u.contentId)}`);
  for (const id of plan.withdrawn) say(`left withdrawn (found before it was withdrawn; rerun with --force to publish it again): ${label(id)}`);
  say(`${plan.upload.length} to upload, ${plan.unchanged.length} unchanged, ${plan.withdrawn.length} withdrawn, ${plan.notFound.length} without a start`);

  if (dryRun || plan.upload.length === 0 || !client) return { ...plan, snapshot: null };
  const res = await publishWithBackup(
    client,
    plan.upload.map(({ key, body }) => ({ key, body })),
    { liveBucket: config.liveBucket, backupBucket: config.backupBucket, prefix: STARTS_PREFIX, cacheControl: STARTS_CACHE_CONTROL },
  );
  log(`backed up ${res.backedUp.length} live start(s) to ${config.backupBucket}/${res.snapshot}/, uploaded ${res.uploaded.length}`);
  return { ...plan, snapshot: res.snapshot };
}

/**
 * Withdraws a start: publishes it again with no start, so clients stop using it. Works for one that was never
 * published too, which keeps the local result from being published later.
 */
export async function withdrawStart(opts: {
  outRoot: string;
  contentId: number;
  reason: string | null;
  dryRun: boolean;
  client: R2Client | null;
  config: Pick<R2Config, 'liveBucket' | 'backupBucket'>;
  log: (...parts: unknown[]) => void;
  now?: () => Date;
}): Promise<{ body: string; snapshot: string | null }> {
  const { outRoot, contentId, reason, dryRun, client, config, log } = opts;
  const live = client ? (await readLive(client, config.liveBucket, [contentId])).get(contentId) ?? null : null;
  const local = readStartFiles(outRoot).get(contentId) ?? null;
  if (live?.status === 'withdrawn') log(`${contentId} is already withdrawn (${live.publishedAt}): publishing it again with this reason`);
  else if (!live) log(`${contentId} isn't published: withdrawing it keeps the local result from being published`);
  const about = live ?? (local ? { sessionKey: local.sessionKey, meetingKey: local.meetingKey, year: local.year, title: local.title, type: local.type } : null);
  const doc = toWithdrawn(contentId, about, reason, (opts.now?.() ?? new Date()).toISOString());
  const body = `${JSON.stringify(doc, null, 2)}\n`;
  if (dryRun || !client) {
    log(`DRY RUN — would upload ${startRefdataKey(contentId)} as withdrawn${reason ? `: ${reason}` : ''}`);
    return { body, snapshot: null };
  }
  const res = await publishWithBackup(client, [{ key: startRefdataKey(contentId), body }], {
    liveBucket: config.liveBucket,
    backupBucket: config.backupBucket,
    prefix: STARTS_PREFIX,
    cacheControl: STARTS_CACHE_CONTROL,
  });
  log(`backed up ${res.backedUp.length} live start(s) to ${config.backupBucket}/${res.snapshot}/, withdrew ${startRefdataKey(contentId)}`);
  return { body, snapshot: res.snapshot };
}

/** The backup snapshots holding starts, newest first. */
export function listStartSnapshots(client: R2Client, config: Pick<R2Config, 'backupBucket'>) {
  return listSnapshots(client, config.backupBucket, STARTS_PREFIX);
}

/** Restores a snapshot's starts, after a safety backup of what's live. Never touches the circuits beside them. */
export function rollbackStarts(client: R2Client, snapshot: string, config: Pick<R2Config, 'liveBucket' | 'backupBucket'>, dryRun: boolean) {
  return rollbackToSnapshot(client, snapshot, {
    liveBucket: config.liveBucket,
    backupBucket: config.backupBucket,
    prefix: STARTS_PREFIX,
    cacheControl: STARTS_CACHE_CONTROL,
    dryRun,
  });
}
