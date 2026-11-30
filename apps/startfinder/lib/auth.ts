/**
 * startfinder's own F1 TV sign-in, backed by `@omfv/cli-auth` under `~/.config/omfv-startfinder/`.
 */
import {
  F1_LOGIN_URL,
  browserProfilePath,
  clearAuthDataInDir,
  isTokenExpired,
  loginWithBrowserInDir,
  parseJwtExpiry,
  resolveAuthTokenInDir,
  saveTokenToDir,
  tokenFilePath,
  tokenFromLoginSessionCookie,
  type StoredTokenRecord,
} from '@omfv/cli-auth';

export { F1_LOGIN_URL };

export type SavedToken = StoredTokenRecord;

export interface AuthToken {
  token: string | null;
  /** Where it came from: the environment (`OMFV_F1TV_TOKEN`), the saved file, or nowhere. */
  source: 'env' | 'saved' | 'none';
  expired: boolean;
  expiresAt: number | null;
  tokenPath: string;
}

const BROWSER_PROFILE_NAME = 'login-browser';

export const tokenFile = (configDir: string) => tokenFilePath(configDir);
export const browserProfile = (configDir: string) => browserProfilePath(configDir, BROWSER_PROFILE_NAME);

export function tokenExpiry(token: string): number | null {
  return parseJwtExpiry(token);
}

export function isExpired(token: string, nowMs = Date.now()): boolean {
  return isTokenExpired(token, undefined, nowMs);
}

export function tokenFrom(raw: string): string | null {
  return tokenFromLoginSessionCookie(raw);
}

export function saveToken(token: string, configDir: string, nowMs = Date.now()): SavedToken {
  return saveTokenToDir(token, configDir, nowMs);
}

export function resolveToken(configDir: string, env: NodeJS.ProcessEnv = process.env, nowMs = Date.now()): AuthToken {
  const res = resolveAuthTokenInDir({
    configDir,
    envToken: env.OMFV_F1TV_TOKEN,
    nowMs,
  });
  return {
    token: res.token,
    source: res.source === 'flag' ? 'env' : res.source,
    expired: res.expired,
    expiresAt: res.expiresAt,
    tokenPath: res.tokenPath,
  };
}

export function signOut(configDir: string): { token: boolean; profile: boolean } {
  const res = clearAuthDataInDir(configDir, BROWSER_PROFILE_NAME);
  return { token: res.removedToken, profile: res.removedProfile };
}

export function signInWith(raw: string, configDir: string, nowMs = Date.now()): SavedToken {
  const token = tokenFrom(raw);
  if (!token) throw new Error('That is not an F1 TV token: paste the `login-session` cookie value, or the subscription token itself.');
  if (isExpired(token, nowMs)) throw new Error('That F1 TV token has already expired. Sign in again for a fresh one.');
  return saveToken(token, configDir, nowMs);
}

export async function signInWithBrowser(configDir: string, log: (text: string) => void = console.log): Promise<SavedToken> {
  const res = await loginWithBrowserInDir({
    configDir,
    browserProfileDirName: BROWSER_PROFILE_NAME,
    logPrefix: '[startfinder:login]',
    logger: { log, warn: log, error: log },
  });
  return { token: res.token, saved_at: Date.now(), expires_at: res.expiresAt };
}
