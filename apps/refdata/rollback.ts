/**
 * Lists or restores backup snapshots from `omfv-refdata-backups` back to `omfv-refdata`.
 *
 * Usage:
 *   npm run refdata:rollback -- --list
 *   npm run refdata:rollback -- --snapshot 20261128-214500Z [--dry-run]
 */
import { resolveEnv } from './lib/config';
import { BACKUP_BUCKET, CIRCUITS_PREFIX, createR2Client, listSnapshots, LIVE_BUCKET, r2ConfigFromEnv, rollbackToSnapshot } from './lib/r2';

function parseArgs(argv: string[]): { list: boolean; snapshot: string | null; configDir?: string; dryRun: boolean; help: boolean } {
  const args: { list: boolean; snapshot: string | null; configDir?: string; dryRun: boolean; help: boolean } = {
    list: false,
    snapshot: null,
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--help' || flag === '-h') args.help = true;
    else if (flag === '--list') args.list = true;
    else if (flag === '--dry-run') args.dryRun = true;
    else if (flag === '--snapshot' && argv[i + 1]) args.snapshot = argv[++i];
    else if (flag === '--config-dir' && argv[i + 1]) args.configDir = argv[++i];
    else throw new Error(`Unknown argument: ${flag}`);
  }
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.list && !args.snapshot)) {
    console.log(`Usage:
  npm run refdata:rollback -- --list [--config-dir <dir>]
  npm run refdata:rollback -- --snapshot <snapshotId> [--config-dir <dir>] [--dry-run]

Lists the backup snapshots in ${BACKUP_BUCKET} holding circuits, or copies one's ${CIRCUITS_PREFIX}
back over ${LIVE_BUCKET} (taking a pre-rollback safety backup first). Other prefixes are left alone.
Loads credentials from ~/.config/omfv-refdata/config.env (shell env overrides).`);
    return;
  }

  const config = r2ConfigFromEnv(resolveEnv(args.configDir));
  const client = createR2Client(config);

  if (args.list) {
    const snapshots = await listSnapshots(client, config.backupBucket);
    if (!snapshots.length) {
      console.log(`No snapshots of ${CIRCUITS_PREFIX} found in ${config.backupBucket}.`);
      return;
    }
    for (const { snapshot, objects } of snapshots) console.log(`  ${snapshot}  (${objects} objects)`);
    return;
  }

  const res = await rollbackToSnapshot(client, args.snapshot!, {
    liveBucket: config.liveBucket,
    backupBucket: config.backupBucket,
    dryRun: args.dryRun,
  });
  const prefix = args.dryRun ? '[refdata:rollback] DRY RUN —' : '[refdata:rollback]';
  console.log(`${prefix} safety-backed up ${res.safetyBackup.length} live object(s)`);
  console.log(`${prefix} restored ${res.restored.length} object(s) from ${args.snapshot} to ${config.liveBucket}`);
}

void main().catch((e: Error) => {
  console.error('[refdata:rollback]', e.message);
  process.exit(1);
});
