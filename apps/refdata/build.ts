/**
 * Builds static v1 circuit reference data from Formula 1's own `livetiming.formula1.com` archives
 * plus optional curated JSON overlays in `refdata/curated/circuits/{circuitKey}.json`.
 *
 * Local dry-run output: writes `refdata/dist/v1/circuits/{circuitKey}.json` without touching R2.
 *
 * Usage:
 *   npm run refdata:build -- [--years 2023,2024,2025,2026] [--circuit 9] [--out refdata/dist] [--curated refdata/curated/circuits]
 */
import fs from 'node:fs';
import path from 'node:path';
import { circuitRefdataKey } from '@omfv/contracts/refdata';
import { FIRST_SUPPORTED_YEAR } from '@omfv/contracts/session';
import { resolveAuthToken } from './lib/auth';
import { buildCircuitFromArchives, loadCuratedOverlay } from './lib/build-circuits';
import { resolveEnv } from './lib/config';
import { fetchPositionFeed, fetchSeasonSessions, fetchTimingFeeds, type ArchiveSessionRef } from './lib/f1-archive';

interface BuildArgs {
  years: number[];
  circuit: number | null;
  outDir: string;
  curatedDir: string;
  configDir?: string;
  f1tvToken?: string;
  help: boolean;
}

function defaultYears(): number[] {
  const current = new Date().getUTCFullYear();
  const years: number[] = [];
  for (let y = FIRST_SUPPORTED_YEAR; y <= current; y++) years.push(y);
  return years;
}

function parseArgs(argv: string[]): BuildArgs {
  const args: BuildArgs = {
    years: defaultYears(),
    circuit: null,
    outDir: path.resolve(__dirname, '..', 'out'),
    curatedDir: path.resolve(__dirname, '..', 'curated', 'circuits'),
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--help' || flag === '-h') args.help = true;
    else if (flag === '--years' && argv[i + 1]) {
      args.years = argv[++i]
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n >= FIRST_SUPPORTED_YEAR);
    } else if (flag === '--circuit' && argv[i + 1]) {
      const key = Number(argv[++i]);
      if (!Number.isInteger(key) || key <= 0) throw new Error(`Invalid --circuit: ${argv[i]}`);
      args.circuit = key;
    } else if (flag === '--out' && argv[i + 1]) {
      args.outDir = path.resolve(argv[++i]);
    } else if (flag === '--curated' && argv[i + 1]) {
      args.curatedDir = path.resolve(argv[++i]);
    } else if (flag === '--config-dir' && argv[i + 1]) {
      args.configDir = argv[++i];
    } else if (flag === '--f1tv-token' && argv[i + 1]) {
      args.f1tvToken = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${flag}`);
    }
  }
  return args;
}

function printHelp(): void {
  console.log(`Usage: npm run refdata:build -- [options]

Generates static v1 circuit JSON files from F1's livetiming.formula1.com archives
and optional curated overlays (never MultiViewer). Writes locally only.

Config file:
  Defaults are auto-loaded from ~/.config/omfv-refdata/config.env (chmod 600).
  Precedence: CLI flags > process.env > config.env.

Options:
  --years <y1,y2,...>   Seasons to scan (default: ${FIRST_SUPPORTED_YEAR}..current year)
  --circuit <key>       Build a single circuitKey (e.g. 9 for Austin)
  --out <dir>           Output directory (default: refdata/dist)
  --curated <dir>       Curated overlay directory (default: refdata/curated/circuits)
  --config-dir <dir>    Override config dir (env: OMFV_REFDATA_CONFIG_DIR)
  --f1tv-token <tok>    F1 TV JWT or login-session cookie (env: OMFV_F1TV_TOKEN)
  -h, --help            Show this message`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const env = resolveEnv(args.configDir);
  const auth = resolveAuthToken({ cliToken: args.f1tvToken, envToken: env.OMFV_F1TV_TOKEN, configDir: args.configDir });
  if (auth.token && auth.expired) {
    throw new Error(`F1 TV token (${auth.source}) is expired. Run: npm run refdata:login`);
  }
  const fetchOpts = { token: auth.token };

  console.log(`[refdata:build] scanning F1 season indexes: ${args.years.join(', ')}`);
  const allSessions = (await Promise.all(args.years.map((y) => fetchSeasonSessions(y, fetchOpts)))).flat();
  const byCircuit = new Map<number, ArchiveSessionRef[]>();
  for (const s of allSessions) {
    if (args.circuit !== null && s.circuitKey !== args.circuit) continue;
    let list = byCircuit.get(s.circuitKey);
    if (!list) {
      list = [];
      byCircuit.set(s.circuitKey, list);
    }
    list.push(s);
  }

  const keys = [...byCircuit.keys()].sort((a, b) => a - b);
  if (!keys.length) {
    console.warn('[refdata:build] no matching circuits found in F1 season indexes.');
    return;
  }

  let built = 0;
  let failed = 0;
  for (const circuitKey of keys) {
    const sessions = byCircuit.get(circuitKey)!;
    try {
      const curated = loadCuratedOverlay(args.curatedDir, circuitKey);
      const doc = await buildCircuitFromArchives(circuitKey, sessions, curated, {
        fetchTiming: (p) => fetchTimingFeeds(p, fetchOpts),
        fetchPosition: (p) => fetchPositionFeed(p, fetchOpts),
      });
      const outPath = path.join(args.outDir, circuitRefdataKey(circuitKey));
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
      built++;
      const pts = doc.outline?.x.length ?? 0;
      const loss = doc.pitLoss;
      console.log(
        `  circuit ${String(circuitKey).padStart(3)}  ${(doc.name ?? '').padEnd(20)}  outline=${pts} pts  pitLoss=[${loss?.normal ?? '-'}, ${loss?.safetyCar ?? '-'}, ${loss?.virtualSafetyCar ?? '-'}]  sectors=${doc.marshalSectors ?? '-'}${curated ? '  +curated' : ''}`,
      );
    } catch (e) {
      failed++;
      console.error(`  circuit ${circuitKey} FAILED: ${(e as Error).message}`);
    }
  }

  console.log(`[refdata:build] wrote ${built} circuit file(s) to ${args.outDir}${failed ? ` (${failed} failed)` : ''}`);
  if (failed) process.exitCode = 1;
}

void main().catch((e: Error) => {
  console.error('[refdata:build]', e.message);
  process.exit(1);
});
