/**
 * Refdata-specific R2 configuration and publish/rollback wrappers over `@omfv/r2`.
 */
import {
  createR2Client,
  parseListXml,
  publishWithBackup as genericPublishWithBackup,
  rollbackToSnapshot as genericRollbackToSnapshot,
  signR2Request,
  snapshotId,
  type R2Client,
  type R2Credentials,
} from '@omfv/r2';

export { createR2Client, parseListXml, signR2Request, snapshotId, type R2Client };

export const LIVE_BUCKET = 'omfv-refdata';
export const BACKUP_BUCKET = 'omfv-refdata-backups';
export const REFDATA_CACHE_CONTROL = 'public, max-age=3600, stale-while-revalidate=86400';

export interface R2Config extends R2Credentials {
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

export function publishWithBackup(
  client: R2Client,
  files: ReadonlyArray<{ key: string; body: string }>,
  opts: { liveBucket?: string; backupBucket?: string; prefix?: string; snapshot?: string; dryRun?: boolean } = {},
): Promise<{ snapshot: string; backedUp: string[]; uploaded: string[] }> {
  return genericPublishWithBackup(client, files, {
    liveBucket: opts.liveBucket ?? LIVE_BUCKET,
    backupBucket: opts.backupBucket ?? BACKUP_BUCKET,
    prefix: opts.prefix ?? 'v1/',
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
    prefix: 'v1/',
    cacheControl: REFDATA_CACHE_CONTROL,
    safetySnapshot: opts.safetySnapshot,
    dryRun: opts.dryRun,
  });
}
