/**
 * Isolated F1 TV authentication for `@omfv/refdata`, backed by `@omfv/cli-auth` under
 * `~/.config/omfv-refdata/`.
 */
import type { Readable, Writable } from 'node:stream';
import {
  DEFAULT_EXPIRY_SKEW_MS,
  DEFAULT_LOGIN_TIMEOUT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  F1_LOGIN_URL,
  FORMULA1_COOKIE_URLS,
  browserProfilePath,
  buildLoginUserAgent,
  clearAuthDataInDir,
  findSystemBrowserExecutable,
  isFormula1CookieDomain,
  isTokenExpired,
  loadSavedTokenFromDir,
  loginWithBrowserInDir,
  loginWithPasteInDir,
  parseJwtExpiry,
  parseJwtPayload,
  resolveAuthTokenInDir,
  saveTokenToDir,
  tokenFilePath,
  tokenFromLoginSessionCookie,
  type AuthTokenSource,
  type LoginResult,
  type ResolvedAuthToken,
  type StoredTokenRecord,
} from '@omfv/cli-auth';
import { getConfigDir } from './config.js';

export {
  DEFAULT_EXPIRY_SKEW_MS,
  DEFAULT_LOGIN_TIMEOUT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  F1_LOGIN_URL,
  FORMULA1_COOKIE_URLS,
  buildLoginUserAgent,
  findSystemBrowserExecutable,
  isFormula1CookieDomain,
  isTokenExpired,
  parseJwtExpiry,
  parseJwtPayload,
  tokenFromLoginSessionCookie,
  type AuthTokenSource,
  type LoginResult,
  type ResolvedAuthToken,
  type StoredTokenRecord,
};

export function getTokenFilePath(configDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  return tokenFilePath(getConfigDir(configDir, env));
}

export function getBrowserProfileDir(configDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  return browserProfilePath(getConfigDir(configDir, env));
}

export function saveToken(token: string, configDir?: string, nowMs = Date.now()): StoredTokenRecord {
  return saveTokenToDir(token, getConfigDir(configDir), nowMs);
}

export function loadSavedToken(configDir?: string): StoredTokenRecord | null {
  return loadSavedTokenFromDir(getConfigDir(configDir));
}

export function clearAuthData(configDir?: string): {
  removedToken: boolean;
  removedProfile: boolean;
  tokenPath: string;
  profileDir: string;
} {
  return clearAuthDataInDir(getConfigDir(configDir));
}

export function resolveAuthToken(opts: {
  cliToken?: string;
  envToken?: string;
  configDir?: string;
  nowMs?: number;
  skewMs?: number;
} = {}): ResolvedAuthToken {
  return resolveAuthTokenInDir({
    configDir: getConfigDir(opts.configDir),
    cliToken: opts.cliToken,
    envToken: opts.envToken,
    nowMs: opts.nowMs,
    skewMs: opts.skewMs,
  });
}

export interface BrowserLoginOptions {
  configDir?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  executablePath?: string;
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
}

export async function loginWithBrowser(options: BrowserLoginOptions = {}): Promise<LoginResult> {
  return loginWithBrowserInDir({
    configDir: getConfigDir(options.configDir),
    logPrefix: '[refdata:login]',
    timeoutMs: options.timeoutMs,
    pollIntervalMs: options.pollIntervalMs,
    executablePath: options.executablePath,
    logger: options.logger,
  });
}

export interface PasteLoginOptions {
  configDir?: string;
  input?: Readable;
  output?: Writable;
  isTTY?: boolean;
  nowMs?: number;
}

export async function loginWithPaste(options: PasteLoginOptions = {}): Promise<LoginResult> {
  return loginWithPasteInDir({
    configDir: getConfigDir(options.configDir),
    input: options.input,
    output: options.output,
    isTTY: options.isTTY,
    nowMs: options.nowMs,
  });
}
