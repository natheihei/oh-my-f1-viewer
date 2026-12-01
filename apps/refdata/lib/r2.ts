/**
 * Refdata-specific R2 configuration and publish/rollback wrappers over `@omfv/r2`.
 */
import {
  createR2Client,
  listSnapshots as genericListSnapshots,
  parseListXml,
  publishWithBackup as genericPublishWithBackup,
  r2ConfigFromEnv as genericR2ConfigFromEnv,
  rollbackToSnapshot as genericRollbackToSnapshot,
  signR2Request,
  snapshotId,
  type R2Client,
  type R2Config,
} from '@omfv/r2';

export { createR2Client, parseListXml, signR2Request, snapshotId, type R2Client, type R2Config };

export const LIVE_BUCKET = 'omfv-refdata';
export const BACKUP_BUCKET = 'omfv-refdata-backups';
export const REFDATA_CACHE_CONTROL = 'public, max-age=3600, stale-while-revalidate=86400';
/**
 * What refdata owns in the bucket. Startfinder publishes `v1/starts/` beside it, so a publish or rollback here backs
 * up and restores the circuits alone, never the starts.
 */
export const CIRCUITS_PREFIX = 'v1/circuits/';

export function r2ConfigFromEnv(env: NodeJS.ProcessEnv = process.env): R2Config {
  return genericR2ConfigFromEnv(env, { liveBucket: LIVE_BUCKET, backupBucket: BACKUP_BUCKET, where: '~/.config/omfv-refdata/config.env' });
}

/** The backup snapshots holding circuits, newest first. */
export function listSnapshots(client: R2Client, backupBucket = BACKUP_BUCKET): Promise<Array<{ snapshot: string; objects: number }>> {
  return genericListSnapshots(client, backupBucket, CIRCUITS_PREFIX);
}

export function publishWithBackup(
  client: R2Client,
  files: ReadonlyArray<{ key: string; body: string }>,
  opts: { liveBucket?: string; backupBucket?: string; prefix?: string; snapshot?: string; dryRun?: boolean } = {},
): Promise<{ snapshot: string; backedUp: string[]; uploaded: string[] }> {
  return genericPublishWithBackup(client, files, {
    liveBucket: opts.liveBucket ?? LIVE_BUCKET,
    backupBucket: opts.backupBucket ?? BACKUP_BUCKET,
    prefix: opts.prefix ?? CIRCUITS_PREFIX,
    cacheControl: REFDATA_CACHE_CONTROL,
    snapshot: opts.snapshot,
    dryRun: opts.dryRun,
  });
}

export function rollbackToSnapshot(
  client: R2Client,
  snapshot: string,
  opts: { liveBucket?: string; backupBucket?: string; safetySnapshot?: string; dryRun?: boolean } = {},
): Promise<{ restored: string[]; safetyBackup: string[] }> {
  return genericRollbackToSnapshot(client, snapshot, {
    liveBucket: opts.liveBucket ?? LIVE_BUCKET,
    backupBucket: opts.backupBucket ?? BACKUP_BUCKET,
    prefix: CIRCUITS_PREFIX,
    cacheControl: REFDATA_CACHE_CONTROL,
    safetySnapshot: opts.safetySnapshot,
    dryRun: opts.dryRun,
  });
}
