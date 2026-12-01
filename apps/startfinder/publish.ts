/**
 * Publishes found starts to `omfv-refdata/v1/starts/`, or withdraws one. Node alone: it needs neither Electron nor
 * an F1 TV sign-in, only R2 credentials in `~/.config/omfv-startfinder/config.env`. See lib/publish.ts.
 */
import { createR2Client, type R2Client } from '@omfv/r2';
import { configDir, defaultOutDir, resolveEnv } from './lib/config';
import { parsePublishArgs, publishStarts, startsBuckets, startsR2Config, withdrawStart, type PublishArgs } from './lib/publish';

const USAGE = `Usage:
  npm run publish -- [--content-id <id,...>] [--dry-run]
  npm run publish -- --withdraw <contentId> [--reason "<why>"] [--dry-run]

Publishes the found starts under <out>/starts/ to omfv-refdata/v1/starts/{contentId}.json, after backing up the live
v1/starts/ to omfv-refdata-backups/<timestamp>/. Only new or changed starts are uploaded. A start withdrawn after it
was found stays withdrawn until a rerun (--force) finds it again.

--withdraw publishes a start again with no start, so OMFV stops using it. A withdrawn start is never deleted.

  --content-id <id,...>  Only these results.
  --dry-run              Say what would be uploaded, and upload nothing.
  --out <dir>            Where the results are. Default: ~/.cache/omfv-startfinder (or XDG_CACHE_HOME).
  --config-dir <dir>     Instead of ~/.config/omfv-startfinder. R2 credentials (OMFV_R2_ACCOUNT_ID,
                         OMFV_R2_ACCESS_KEY_ID, OMFV_R2_SECRET_ACCESS_KEY) are read from its config.env.`;

async function main(): Promise<void> {
  const args: PublishArgs = parsePublishArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }
  const dir = configDir(args.configDir ?? undefined);
  const env = resolveEnv(dir);
  const outRoot = defaultOutDir(args.out, env);
  const log = (...parts: unknown[]) => console.log('[startfinder:publish]', ...parts);

  const config = startsBuckets(env);
  let client: R2Client | null = null;
  try {
    client = createR2Client(startsR2Config(env, dir));
  } catch (e) {
    // A dry run still says what it would do, as if nothing were published.
    if (!args.dryRun) throw e;
  }

  if (args.withdraw !== null) {
    await withdrawStart({ outRoot, contentId: args.withdraw, reason: args.reason, dryRun: args.dryRun, client, config, log });
    return;
  }
  await publishStarts({ outRoot, contentIds: args.contentIds, dryRun: args.dryRun, client, config, log });
}

void main().catch((e: Error) => {
  console.error('[startfinder:publish]', e.message);
  process.exit(1);
});
