/**
 * startfinder's own F1 TV sign-in, apart from the app's, the ingestor's and refdata's: the subscription token is
 * kept in `~/.config/omfv-startfinder/f1tv-token.json` (mode 0600), got by signing in in a browser window or by
 * pasting it. Nothing here needs Electron: `npm run startfinder:login` runs it in plain Node.
 */
import fs from 'node:fs';
import path from 'node:path';

export const F1_LOGIN_URL = 'https://account.formula1.com/';
const COOKIE_URLS = ['https://account.formula1.com', 'https://formula1.com', 'https://f1tv.formula1.com'];
/** A token this close to its expiry is taken for expired. */
const EXPIRY_SKEW_MS = 60_000;
const LOGIN_TIMEOUT_MS = 300_000;

export interface SavedToken {
  token: string;
  saved_at: number;
  expires_at: number | null;
}

export interface AuthToken {
  token: string | null;
  /** Where it came from: the environment (`OMFV_F1TV_TOKEN`), the saved file, or nowhere. */
  source: 'env' | 'saved' | 'none';
  expired: boolean;
  expiresAt: number | null;
  tokenPath: string;
}

export const tokenFile = (configDir: string) => path.join(configDir, 'f1tv-token.json');
export const browserProfile = (configDir: string) => path.join(configDir, 'login-browser');

/** A JWT's payload, unverified, or null for anything that isn't one. */
function jwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.trim().split('.');
  if (parts.length !== 3 || !parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p))) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** When a token expires, as epoch milliseconds, or null when it doesn't say. */
export function tokenExpiry(token: string): number | null {
  const exp = jwtPayload(token)?.exp;
  return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : null;
}

export function isExpired(token: string, nowMs = Date.now()): boolean {
  const exp = tokenExpiry(token);
  return exp !== null && exp - nowMs <= EXPIRY_SKEW_MS;
}

/**
 * The subscription token in what was given: F1's `login-session` cookie (URL-encoded JSON, with or without
 * `login-session=` before it), the same JSON decoded, or the token itself, with or without `Bearer `.
 */
export function tokenFrom(raw: string): string | null {
  let value = raw.trim().replace(/^Bearer\s+/i, '');
  if (/^login-session=/i.test(value)) value = value.slice('login-session='.length).split(';')[0].trim();
  if (/^(".*"|'.*')$/.test(value)) value = value.slice(1, -1).trim();
  if (!value) return null;
  for (const decode of [decodeURIComponent, (v: string) => v]) {
    try {
      const parsed = JSON.parse(decode(value)) as { data?: { subscriptionToken?: unknown }; subscriptionToken?: unknown } | null;
      const token = parsed?.data?.subscriptionToken ?? parsed?.subscriptionToken;
      if (typeof token === 'string' && token.trim().length > 50) return token.trim();
    } catch {
      // Not that form.
    }
  }
  return value.length > 50 && jwtPayload(value) ? value : null;
}

export function saveToken(token: string, configDir: string, nowMs = Date.now()): SavedToken {
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const record: SavedToken = { token, saved_at: nowMs, expires_at: tokenExpiry(token) };
  const file = tokenFile(configDir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
  return record;
}

function loadToken(configDir: string): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(tokenFile(configDir), 'utf8')) as Partial<SavedToken> | null;
    return typeof parsed?.token === 'string' && parsed.token.trim().length > 50 ? parsed.token.trim() : null;
  } catch {
    return null;
  }
}

/** The token to sign in with: `OMFV_F1TV_TOKEN` if set, else the saved one. */
export function resolveToken(configDir: string, env: NodeJS.ProcessEnv = process.env, nowMs = Date.now()): AuthToken {
  const tokenPath = tokenFile(configDir);
  const fromEnv = env.OMFV_F1TV_TOKEN?.trim() ? (tokenFrom(env.OMFV_F1TV_TOKEN) ?? env.OMFV_F1TV_TOKEN.trim()) : null;
  const token = fromEnv ?? loadToken(configDir);
  if (!token) return { token: null, source: 'none', expired: false, expiresAt: null, tokenPath };
  return { token, source: fromEnv ? 'env' : 'saved', expired: isExpired(token, nowMs), expiresAt: tokenExpiry(token), tokenPath };
}

/** Removes the saved token and the sign-in browser's profile. */
export function signOut(configDir: string): { token: boolean; profile: boolean } {
  const had = { token: fs.existsSync(tokenFile(configDir)), profile: fs.existsSync(browserProfile(configDir)) };
  fs.rmSync(tokenFile(configDir), { force: true });
  fs.rmSync(browserProfile(configDir), { recursive: true, force: true });
  return had;
}

/** Takes a pasted `login-session` cookie or token, checks it, and saves it. */
export function signInWith(raw: string, configDir: string, nowMs = Date.now()): SavedToken {
  const token = tokenFrom(raw);
  if (!token) throw new Error('That is not an F1 TV token: paste the `login-session` cookie value, or the subscription token itself.');
  if (isExpired(token, nowMs)) throw new Error('That F1 TV token has already expired. Sign in again for a fresh one.');
  return saveToken(token, configDir, nowMs);
}

/** A Chrome or Chromium already on this machine: F1's sign-in page is happier with one than with a bundled browser. */
function systemBrowser(): string | null {
  const given = process.env.OMFV_BROWSER_EXECUTABLE?.trim();
  if (given && fs.existsSync(given)) return given;
  const candidates =
    process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium']
      : process.platform === 'win32'
        ? ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe']
        : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

/**
 * Opens F1's sign-in page in a browser window with a profile of its own, waits for the viewer to sign in, and
 * saves the token the `login-session` cookie then carries.
 */
export async function signInWithBrowser(configDir: string, log: (text: string) => void = console.log): Promise<SavedToken> {
  const { chromium } = await import('playwright');
  const profile = browserProfile(configDir);
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  const options = { headless: false, viewport: { width: 1024, height: 760 }, args: ['--disable-blink-features=AutomationControlled'] };
  const executablePath = systemBrowser();
  const context = await chromium.launchPersistentContext(profile, executablePath ? { ...options, executablePath } : options);
  let closed = false;
  context.on('close', () => {
    closed = true;
  });
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    log(`Opening ${F1_LOGIN_URL}: sign in to your F1 TV account in the browser window.`);
    await page.goto(F1_LOGIN_URL, { waitUntil: 'domcontentloaded' }).catch(() => {});
    const deadline = Date.now() + LOGIN_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (closed) throw new Error('The browser window was closed before the sign-in finished.');
      const cookies = await context.cookies(COOKIE_URLS).catch(() => []);
      for (const cookie of cookies) {
        if (cookie.name !== 'login-session' || !/(^|\.)formula1\.com$/i.test(cookie.domain)) continue;
        const token = tokenFrom(cookie.value);
        if (token && !isExpired(token)) return saveToken(token, configDir);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`No sign-in within ${LOGIN_TIMEOUT_MS / 1000} s.`);
  } finally {
    if (!closed) await context.close().catch(() => {});
  }
}
