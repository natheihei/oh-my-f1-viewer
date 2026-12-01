/**
 * Lists or restores the backup snapshots of `omfv-refdata/v1/starts/`. Each restore takes a safety backup of what's
 * live first, and never touches refdata's `v1/circuits/` beside the starts.
 */
import { createR2Client } from '@omfv/r2';
import { configDir, resolveEnv } from './lib/config';
import { listStartSnapshots, rollbackStarts, startsR2Config } from './lib/publish';

const USAGE = `Usage:
  npm run rollback -- --list [--config-dir <dir>]
  npm run rollback -- --snapshot <snapshotId> [--config-dir <dir>] [--dry-run]

Lists the backup snapshots in omfv-refdata-backups holding starts, or copies one's v1/starts/ back over
omfv-refdata (taking a pre-rollback safety backup first). A start published after the snapshot stays: to take one
back, withdraw it with npm run publish -- --withdraw <contentId>.`;

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let list = false;
  let snapshot: string | null = null;
  let dryRun = false;
  let dirOverride: string | undefined;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--help' || flag === '-h') help = true;
    else if (flag === '--list') list = true;
    else if (flag === '--dry-run') dryRun = true;
    else if (flag === '--snapshot' && argv[i + 1]) snapshot = argv[++i];
    else if (flag === '--config-dir' && argv[i + 1]) dirOverride = argv[++i];
    else throw new Error(`Unknown argument: ${flag}`);
  }
  if (help || (!list && !snapshot)) {
    console.log(USAGE);
    return;
  }
  const dir = configDir(dirOverride);
  const config = startsR2Config(resolveEnv(dir), dir);
  const client = createR2Client(config);
  if (list) {
    const snapshots = await listStartSnapshots(client, config);
    if (!snapshots.length) console.log(`No snapshots of v1/starts/ found in ${config.backupBucket}.`);
    for (const s of snapshots) console.log(`  ${s.snapshot}  (${s.objects} objects)`);
    return;
  }
  const res = await rollbackStarts(client, snapshot!, config, dryRun);
  const prefix = dryRun ? '[startfinder:rollback] DRY RUN —' : '[startfinder:rollback]';
  console.log(`${prefix} safety-backed up ${res.safetyBackup.length} live start(s)`);
  console.log(`${prefix} restored ${res.restored.length} start(s) from ${snapshot} to ${config.liveBucket}`);
}

void main().catch((e: Error) => {
  console.error('[startfinder:rollback]', e.message);
  process.exit(1);
});
