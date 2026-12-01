/** The command line. Electron and Chromium read the same argv, so anything not named here is left to them. */

export type SessionChoice = 'race' | 'sprint' | 'qualifying' | 'sprint-qualifying' | 'practice1' | 'practice2' | 'practice3';
/** Session filter accepted in batch mode: any specific session choice, or `practice` for all practice sessions. */
export type SessionFilter = SessionChoice | 'practice';

export interface Args {
  /** Batch mode: enumerate F1 TV replays matching filters and run them with reconciliation & concurrency. */
  batch: boolean;
  year: number | null;
  /** Seasons to include (batch mode defaults to 2023..current when null). */
  years: number[] | null;
  event: string | null;
  /** Substring filters for event names (batch mode includes all non-test events when null). */
  events: string[] | null;
  session: SessionChoice;
  /** Session filters (batch mode includes all supported session types when null). */
  sessions: SessionFilter[] | null;
  contentId: number | null;
  /** Max concurrent browser windows / replay scans in batch mode (default: 1). */
  concurrency: number;
  /** Batch mode: re-run sessions whose out/starts/{contentId}.json has found: false. */
  retryNotFound: boolean;
  /** Batch mode: re-run matching sessions even if out/starts/{contentId}.json already exists. */
  force: boolean;
  /** Batch mode: reconcile catalog against out/starts/ and print plan without running streams or Jev. */
  dryRun: boolean;
  /** Batch mode: stop after running at most this many pending sessions. */
  limit: number | null;
  /** Where the result and the run's frames go. */
  out: string | null;
  configDir: string | null;
  /** Debug: capture these video seconds, write them as JPEGs and quit. Jev is asked nothing. */
  frames: number[] | null;
  /** Leave the window open when the run ends. */
  keepOpen: boolean;
  /** Publish the starts this run found to `omfv-refdata/v1/starts/` when it ends. */
  publish: boolean;
  help: boolean;
}

const SESSIONS: Record<string, SessionFilter> = {
  race: 'race',
  r: 'race',
  sprint: 'sprint',
  s: 'sprint',
  qualifying: 'qualifying',
  quali: 'qualifying',
  q: 'qualifying',
  'sprint-qualifying': 'sprint-qualifying',
  sq: 'sprint-qualifying',
  practice1: 'practice1',
  fp1: 'practice1',
  practice2: 'practice2',
  fp2: 'practice2',
  practice3: 'practice3',
  fp3: 'practice3',
  practice: 'practice',
  fp: 'practice',
};

export const USAGE = `startfinder: finds the start of an F1 TV replay by looking at it: lights out of a race or a sprint, the green light of qualifying, sprint qualifying or practice.

Single replay:
  npm start -- --year 2026 --event "las vegas" --session race
  npm start -- --content-id 1000010442

Batch mode (reconciles out/starts/*.json on startup so interrupted runs resume cleanly):
  npm run batch                                          # all supported sessions from 2023 on
  npm run batch -- --year 2023-2026 --session race,sprint
  npm run batch -- --year 2025 --event "monaco,silverstone" --concurrency 2
  npm run batch -- --year 2024 --dry-run

  --batch                Run in batch mode (implied by "npm run batch").
  --year <yyyy,...>      Season(s): single (2026), comma list (2023,2024), or range (2023-2026). Alias: --years.
                         Default: this year (single) or 2023..current (batch).
  --event <text,...>     Part of event name(s), e.g. "las vegas" or "monaco,silverstone". Alias: --events.
  --session <which,...>  race, sprint, qualifying, sprint-qualifying, practice1, practice2, practice3, or practice (batch).
                         Aliases: r, s, q, quali, sq, fp1, fp2, fp3, fp. Alias flag: --sessions.
                         Default: race (single) or all supported types (batch).
  --content-id <id>      The replay's F1 TV content id, instead of the three above (single mode only).
  --concurrency <n>      Max concurrent windows in batch mode (default: 1, reuses one window). Alias: -j.
  --retry-not-found      Batch mode: re-run sessions recorded as found: false in out/starts/.
  --force                Batch mode: re-run matching sessions even if already in out/starts/. Alias: --override.
  --dry-run              Batch mode: list matched/skipped/pending sessions and exit.
  --limit <n>            Batch mode: run at most <n> pending sessions.
  --out <dir>            Where results go. Default: ~/.cache/omfv-startfinder (or XDG_CACHE_HOME).
  --keep-open            Leave the window open at the end.
  --publish              When the run ends, publish the starts it found to omfv-refdata/v1/starts/ (as
                         npm run publish does). Needs OMFV_R2_* credentials in the config dir's config.env.
  --config-dir <dir>     Instead of ~/.config/omfv-startfinder.
  --frames <s,s,...>     Debug: write these video seconds as JPEGs and quit, asking Jev nothing.
`;

function parseYearList(text: string, flag: string): number[] {
  const out: number[] = [];
  for (const raw of text.split(',')) {
    const part = raw.trim();
    if (!part) throw new Error(`${flag} takes a year, comma list, or range (e.g. 2023-2026).`);
    const range = part.match(/^(\d{4})-(\d{4})$/);
    if (range) {
      const from = Number(range[1]);
      const to = Number(range[2]);
      if (from > to) throw new Error(`${flag} range ${part} is backwards.`);
      for (let y = from; y <= to; y += 1) out.push(y);
      continue;
    }
    const n = Number(part);
    if (!Number.isInteger(n) || n < 1950 || n > 2100) throw new Error(`${flag} takes a year.`);
    out.push(n);
  }
  return out;
}

function parsePositiveInt(text: string, flag: string): number {
  const n = Number(text.trim());
  if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} takes a positive integer.`);
  return n;
}

export function parseArgs(argv: string[]): Args {
  const args: Args = {
    batch: false,
    year: null,
    years: null,
    event: null,
    events: null,
    session: 'race',
    sessions: null,
    contentId: null,
    concurrency: 1,
    retryNotFound: false,
    force: false,
    dryRun: false,
    limit: null,
    out: null,
    configDir: null,
    frames: null,
    keepOpen: false,
    publish: false,
    help: false,
  };
  const years: number[] = [];
  const events: string[] = [];
  const sessions: SessionFilter[] = [];

  const value = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined) throw new Error(`${flag} needs a value.`);
    return v;
  };
  const numbers = (text: string, flag: string): number[] => {
    const list = text.split(',').map((s) => Number(s.trim()));
    if (!list.length || list.some((n) => !Number.isFinite(n))) throw new Error(`${flag} takes numbers separated by commas.`);
    return list;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    switch (flag) {
      case '--batch':
        args.batch = true;
        break;
      case '--year':
      case '--years':
        years.push(...parseYearList(value(i++, flag), flag));
        break;
      case '--event':
      case '--events': {
        const parts = value(i++, flag)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (!parts.length) throw new Error(`${flag} needs a non-empty value.`);
        events.push(...parts);
        break;
      }
      case '--session':
      case '--sessions': {
        const parts = value(i++, flag)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (!parts.length) throw new Error(`--session is one of: ${[...new Set(Object.values(SESSIONS))].join(', ')}.`);
        for (const p of parts) {
          const which = SESSIONS[p.toLowerCase()];
          if (!which) throw new Error(`--session is one of: ${[...new Set(Object.values(SESSIONS))].join(', ')}.`);
          sessions.push(which);
        }
        break;
      }
      case '--content-id':
        args.contentId = Number(value(i++, flag));
        break;
      case '--concurrency':
      case '-j':
        args.concurrency = parsePositiveInt(value(i++, flag), flag);
        break;
      case '--retry-not-found':
        args.retryNotFound = true;
        break;
      case '--force':
      case '--override':
        args.force = true;
        break;
      case '--dry-run':
        args.dryRun = true;
        break;
      case '--limit':
        args.limit = parsePositiveInt(value(i++, flag), flag);
        break;
      case '--out':
        args.out = value(i++, flag);
        break;
      case '--config-dir':
        args.configDir = value(i++, flag);
        break;
      case '--frames':
        args.frames = numbers(value(i++, flag), flag);
        break;
      case '--keep-open':
        args.keepOpen = true;
        break;
      case '--publish':
        args.publish = true;
        break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        break;
    }
  }

  if (years.length) {
    args.years = [...new Set(years)].sort((a, b) => a - b);
    if (args.years.length === 1) args.year = args.years[0];
  }
  if (events.length) {
    args.events = [...new Set(events)];
    if (args.events.length === 1) args.event = args.events[0];
  }
  if (sessions.length) {
    args.sessions = [...new Set(sessions)];
    if (args.sessions.length === 1 && args.sessions[0] !== 'practice') args.session = args.sessions[0];
  }

  if (args.contentId !== null && !Number.isInteger(args.contentId)) throw new Error('--content-id takes a number.');

  if (args.publish && args.frames !== null) throw new Error('--publish cannot be used with --frames: nothing is found.');
  if (args.publish && args.dryRun) throw new Error('--publish cannot be used with --dry-run: use npm run publish -- --dry-run.');

  if (args.batch) {
    if (args.contentId !== null) throw new Error('--content-id cannot be used with --batch.');
    if (args.frames !== null) throw new Error('--frames cannot be used with --batch.');
  } else {
    if (args.years && args.years.length > 1) throw new Error('Multiple years require --batch.');
    if (args.events && args.events.length > 1) throw new Error('Multiple events require --batch.');
    if (args.sessions && (args.sessions.length > 1 || args.sessions[0] === 'practice')) {
      throw new Error('Multiple sessions or "practice" require --batch.');
    }
  }

  return args;
}
