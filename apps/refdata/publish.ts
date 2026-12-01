/**
 * Publishes built files under `out/v1/circuits/` to the `omfv-refdata` R2 bucket, first copying
 * all existing live `v1/circuits/` keys into `omfv-refdata-backups/<UTC-timestamp>/v1/circuits/` for rollback
 * safety. The bucket's other prefixes, such as startfinder's `v1/starts/`, are left alone.
 *
 * Pass `--dry-run` (or omit `--confirm`)? Uses explicit `--dry-run` to preview without touching R2.
 *
 * Usage:
 *   npm run refdata:publish -- [--dir refdata/dist] [--dry-run]
 */
import fs from 'node:fs';
import path from 'node:path';
import { resolveEnv } from './lib/config';
import {
  BACKUP_BUCKET,
  CIRCUITS_PREFIX,
  createR2Client,
  LIVE_BUCKET,
  publishWithBackup,
  r2ConfigFromEnv,
  snapshotId,
} from './lib/r2';

function walkFiles(rootDir: string, relDir = ''): Array<{ key: string; body: string }> {
  const full = path.join(rootDir, relDir);
  if (!fs.existsSync(full)) return [];
  const out: Array<{ key: string; body: string }> = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walkFiles(rootDir, rel));
    else if (entry.isFile() && entry.name.endsWith('.json')) {
      out.push({ key: rel.split(path.sep).join('/'), body: fs.readFileSync(path.join(rootDir, rel), 'utf8') });
    }
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function parseArgs(argv: string[]): { dir: string; configDir?: string; dryRun: boolean; help: boolean } {
  const args: { dir: string; configDir?: string; dryRun: boolean; help: boolean } = {
    dir: path.resolve(__dirname, '..', 'out'),
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--help' || flag === '-h') args.help = true;
    else if (flag === '--dry-run') args.dryRun = true;
    else if (flag === '--dir' && argv[i + 1]) args.dir = path.resolve(argv[++i]);
    else if (flag === '--config-dir' && argv[i + 1]) args.configDir = argv[++i];
    else throw new Error(`Unknown argument: ${flag}`);
  }
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`Usage: npm run refdata:publish -- [--dir refdata/dist] [--config-dir <dir>] [--dry-run]

Backs up live ${CIRCUITS_PREFIX} objects from ${LIVE_BUCKET} into ${BACKUP_BUCKET}/<timestamp>/,
then uploads all JSON files under <dir>/${CIRCUITS_PREFIX} to ${LIVE_BUCKET}.
Loads credentials from ~/.config/omfv-refdata/config.env (shell env overrides).`);
    return;
  }

  const files = walkFiles(args.dir).filter((f) => f.key.startsWith(CIRCUITS_PREFIX));
  if (!files.length) throw new Error(`No ${CIRCUITS_PREFIX}*.json files found under ${args.dir}. Run npm run build:data first.`);

  // Validate every JSON file parses before touching R2.
  for (const f of files) JSON.parse(f.body);

  if (args.dryRun) {
    const snap = snapshotId();
    const totalBytes = files.reduce((n, f) => n + Buffer.byteLength(f.body, 'utf8'), 0);
    console.log(`[refdata:publish] DRY RUN — would back up ${LIVE_BUCKET}/${CIRCUITS_PREFIX}* -> ${BACKUP_BUCKET}/${snap}/${CIRCUITS_PREFIX}*`);
    console.log(`[refdata:publish] DRY RUN — would upload ${files.length} file(s) (${(totalBytes / 1024).toFixed(1)} KB) to ${LIVE_BUCKET}:`);
    for (const f of files) console.log(`  PUT ${f.key} (${Buffer.byteLength(f.body, 'utf8')} bytes)`);
    return;
  }

  const config = r2ConfigFromEnv(resolveEnv(args.configDir));
  const client = createR2Client(config);
  const res = await publishWithBackup(client, files, {
    liveBucket: config.liveBucket,
    backupBucket: config.backupBucket,
  });
  console.log(`[refdata:publish] backed up ${res.backedUp.length} live object(s) to ${config.backupBucket}/${res.snapshot}/`);
  console.log(`[refdata:publish] uploaded ${res.uploaded.length} object(s) to ${config.liveBucket}`);
}

void main().catch((e: Error) => {
  console.error('[refdata:publish]', e.message);
  process.exit(1);
});
