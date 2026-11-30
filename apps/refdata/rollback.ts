/**
 * Lists or restores backup snapshots from `omfv-refdata-backups` back to `omfv-refdata`.
 *
 * Usage:
 *   npm run refdata:rollback -- --list
 *   npm run refdata:rollback -- --snapshot 20261128-214500Z [--dry-run]
 */
import { resolveEnv } from './lib/config';
import { BACKUP_BUCKET, createR2Client, LIVE_BUCKET, r2ConfigFromEnv, rollbackToSnapshot } from './lib/r2';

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

Lists backup snapshots in ${BACKUP_BUCKET} or copies one back over ${LIVE_BUCKET}
(taking a pre-rollback safety backup first).
Loads credentials from ~/.config/omfv-refdata/config.env (shell env overrides).`);
    return;
  }

  const config = r2ConfigFromEnv(resolveEnv(args.configDir));
  const client = createR2Client(config);

  if (args.list) {
    const keys = await client.listKeys(config.backupBucket!, '');
    const snapshots = new Map<string, number>();
    for (const k of keys) {
      const snap = k.split('/')[0];
      if (snap) snapshots.set(snap, (snapshots.get(snap) ?? 0) + 1);
    }
    const sorted = [...snapshots.entries()].sort(([a], [b]) => (a > b ? -1 : a < b ? 1 : 0));
    if (!sorted.length) {
      console.log(`No snapshots found in ${config.backupBucket}.`);
      return;
    }
    for (const [snap, count] of sorted) console.log(`  ${snap}  (${count} objects)`);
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
