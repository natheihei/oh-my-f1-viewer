/**
 * Signs startfinder in to F1 TV, and keeps the token in `~/.config/omfv-startfinder/f1tv-token.json`.
 *
 *   npm run startfinder:login               # sign in, in a browser window
 *   npm run startfinder:login -- --paste    # paste a login-session cookie or token instead (stdin)
 *   npm run startfinder:login -- --status   # whether it is signed in, and until when
 *   npm run startfinder:login -- --logout   # forget the token and the sign-in browser's profile
 */
import readline from 'node:readline';
import { resolveToken, signInWith, signInWithBrowser, signOut, tokenFile } from './lib/auth';
import { configDir, resolveEnv } from './lib/config';

const say = (text: string) => console.log(`[startfinder:login] ${text}`);
const until = (ms: number | null) => (ms ? new Date(ms).toISOString() : 'an unknown time');

/** One line from stdin, not echoed when it is typed or pasted at a terminal. */
function readSecret(): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY) {
    return new Promise((resolve, reject) => {
      let text = '';
      input.setEncoding('utf8');
      input.on('data', (chunk) => (text += chunk));
      input.on('end', () => resolve(text));
      input.on('error', reject);
    });
  }
  process.stderr.write('Paste your F1 TV `login-session` cookie value or subscription token and press Enter (not shown):\n> ');
  const rl = readline.createInterface({ input, terminal: true });
  // With no output stream given, readline echoes nothing.
  return new Promise((resolve) => {
    rl.once('line', (line) => {
      rl.close();
      process.stderr.write('\n');
      resolve(line);
    });
  });
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const flag = (name: string) => argv.includes(name);
  const at = argv.indexOf('--config-dir');
  const dir = configDir(at >= 0 ? argv[at + 1] : undefined);
  if (flag('--help') || flag('-h')) {
    console.log(`Usage: npm run startfinder:login -- [--paste | --status | --logout] [--config-dir <dir>]

Signs startfinder in to F1 TV. The token is kept in ${tokenFile(dir)}, apart from the app's, the ingestor's and refdata's.`);
    return;
  }
  if (flag('--logout')) {
    const had = signOut(dir);
    say(had.token || had.profile ? 'signed out.' : 'was not signed in.');
    return;
  }
  if (flag('--status')) {
    const auth = resolveToken(dir, resolveEnv(dir));
    if (!auth.token) say(`not signed in (no ${auth.tokenPath}). Run: npm run startfinder:login`);
    else say(`signed in, from ${auth.source === 'env' ? 'OMFV_F1TV_TOKEN' : auth.tokenPath}: ${auth.expired ? 'EXPIRED' : 'valid'} until ${until(auth.expiresAt)}.`);
    return;
  }
  const saved = flag('--paste') ? signInWith(await readSecret(), dir) : await signInWithBrowser(dir, say);
  say(`signed in. Token saved to ${tokenFile(dir)}, valid until ${until(saved.expires_at)}.`);
}

void main().catch((e: Error) => {
  console.error('[startfinder:login]', e.message);
  process.exit(1);
});
