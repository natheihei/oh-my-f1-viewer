/**
 * Isolated F1 TV sign-in CLI for `refdata/` (stores token in `~/.config/omfv-refdata/f1tv-token.json`).
 *
 * Usage:
 *   npm run refdata:login                   # Interactive browser sign-in
 *   npm run refdata:login -- --paste        # Headless paste mode (hidden TTY or stdin)
 *   npm run refdata:login -- --status       # Show token status & expiry (never prints token)
 *   npm run refdata:login -- --logout       # Remove saved token and browser profile
 */
import { clearAuthData, loginWithBrowser, loginWithPaste, resolveAuthToken } from './lib/auth';
import { resolveEnv } from './lib/config';

interface LoginArgs {
  paste: boolean;
  status: boolean;
  logout: boolean;
  configDir?: string;
  help: boolean;
}

function parseArgs(argv: string[]): LoginArgs {
  const args: LoginArgs = { paste: false, status: false, logout: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--help' || flag === '-h') args.help = true;
    else if (flag === '--paste') args.paste = true;
    else if (flag === '--status') args.status = true;
    else if (flag === '--logout') args.logout = true;
    else if (flag === '--config-dir' && argv[i + 1]) args.configDir = argv[++i];
    else throw new Error(`Unknown argument: ${flag}`);
  }
  return args;
}

function printHelp(): void {
  console.log(`Usage: npm run refdata:login -- [options]

Sign in to F1 TV for refdata:build (needed to fetch F1's livetiming.formula1.com archives).
Stores credentials isolated under ~/.config/omfv-refdata/ (separate from ingest/ and the app).

Options:
  --paste              Paste a login-session cookie or JWT via hidden TTY / stdin
  --status             Show current F1 TV sign-in status and expiry (never prints token)
  --logout             Delete saved token and browser profile
  --config-dir <dir>   Override config dir (env: OMFV_REFDATA_CONFIG_DIR)
  -h, --help           Show this message`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  if (args.logout) {
    const cleared = clearAuthData(args.configDir);
    console.log(
      `[refdata:login] cleared token=${cleared.removedToken ? cleared.tokenPath : 'none'} profile=${cleared.removedProfile ? cleared.profileDir : 'none'}`,
    );
    return;
  }

  if (args.status) {
    const env = resolveEnv(args.configDir);
    const resolved = resolveAuthToken({ envToken: env.OMFV_F1TV_TOKEN, configDir: args.configDir });
    if (!resolved.token) {
      console.log(`[refdata:login] not signed in (expected at ${resolved.tokenPath}). Run: npm run refdata:login`);
      return;
    }
    const exp = resolved.expiresAt ? new Date(resolved.expiresAt).toISOString() : 'unknown';
    console.log(
      `[refdata:login] signed in via ${resolved.source} | status=${resolved.expired ? 'EXPIRED' : 'valid'} | expires=${exp}`,
    );
    return;
  }

  if (args.paste) {
    const res = await loginWithPaste({ configDir: args.configDir });
    const exp = res.expiresAt ? new Date(res.expiresAt).toISOString() : 'unknown';
    console.log(`[refdata:login] Token saved to ${res.tokenPath} (expires ${exp}).`);
    return;
  }

  await loginWithBrowser({ configDir: args.configDir });
}

void main().catch((e: Error) => {
  console.error('[refdata:login]', e.message);
  process.exit(1);
});
