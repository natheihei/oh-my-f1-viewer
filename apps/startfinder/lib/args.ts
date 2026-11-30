/** The command line. Electron and Chromium read the same argv, so anything not named here is left to them. */

export type SessionChoice = 'race' | 'sprint' | 'qualifying' | 'sprint-qualifying' | 'practice1' | 'practice2' | 'practice3';

export interface Args {
  year: number | null;
  event: string | null;
  session: SessionChoice;
  contentId: number | null;
  /** Where the result and the run's frames go. */
  out: string | null;
  configDir: string | null;
  /** Debug: capture these video seconds, write them as JPEGs and quit. Jev is asked nothing. */
  frames: number[] | null;
  /** Leave the window open when the run ends. */
  keepOpen: boolean;
  help: boolean;
}

const SESSIONS: Record<string, SessionChoice> = { race: 'race', r: 'race', sprint: 'sprint', s: 'sprint', qualifying: 'qualifying', quali: 'qualifying', q: 'qualifying', 'sprint-qualifying': 'sprint-qualifying', sq: 'sprint-qualifying', practice1: 'practice1', fp1: 'practice1', practice2: 'practice2', fp2: 'practice2', practice3: 'practice3', fp3: 'practice3' };

export const USAGE = `startfinder: finds the start of an F1 TV replay by looking at it: lights out of a race or a sprint, the green light of qualifying, sprint qualifying or practice.

  npm run startfinder -- --year 2026 --event "las vegas" --session race
  npm run startfinder -- --content-id 1000010442

  --year <yyyy>          Season. Default: this year.
  --event <text>         Part of the event's name, such as "las vegas".
  --session <which>      race (default), sprint, qualifying, sprint-qualifying, practice1, practice2 or practice3.
  --content-id <id>      The replay's F1 TV content id, instead of the three above.
  --out <dir>            Where results go. Default: startfinder/dist.
  --keep-open            Leave the window open at the end.
  --config-dir <dir>     Instead of ~/.config/omfv-startfinder.
  --frames <s,s,...>     Debug: write these video seconds as JPEGs and quit, asking Jev nothing.
`;

export function parseArgs(argv: string[]): Args {
  const args: Args = {
    year: null,
    event: null,
    session: 'race',
    contentId: null,
    out: null,
    configDir: null,
    frames: null,
    keepOpen: false,
    help: false,
  };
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
      case '--year':
        args.year = Number(value(i++, flag));
        break;
      case '--event':
        args.event = value(i++, flag);
        break;
      case '--session': {
        const which = SESSIONS[value(i++, flag).toLowerCase()];
        if (!which) throw new Error(`--session is one of: ${[...new Set(Object.values(SESSIONS))].join(', ')}.`);
        args.session = which;
        break;
      }
      case '--content-id':
        args.contentId = Number(value(i++, flag));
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
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        break;
    }
  }
  if (args.year !== null && !Number.isInteger(args.year)) throw new Error('--year takes a year.');
  if (args.contentId !== null && !Number.isInteger(args.contentId)) throw new Error('--content-id takes a number.');
  return args;
}
