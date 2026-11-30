/**
 * F1 TV authentication for `@omfv/ingest`, backed by `@omfv/cli-auth` with an isolated
 * `~/.config/omfv-live-ingest/` directory.
 */
import path from 'node:path';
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
  resolveConfigDir,
  saveTokenToDir,
  tokenFilePath,
  tokenFromLoginSessionCookie,
  type AuthTokenSource,
  type LoginResult,
  type ResolvedAuthToken,
  type StoredTokenRecord,
} from '@omfv/cli-auth';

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

const CONFIG_SPEC = {
  defaultDirName: 'omfv-live-ingest',
  envVarName: 'OMFV_INGEST_CONFIG_DIR',
  respectXdg: false,
} as const;

export function getConfigDir(overrideDir?: string): string {
  return resolveConfigDir(CONFIG_SPEC, overrideDir);
}

export function getTokenFilePath(configDir?: string): string {
  return tokenFilePath(getConfigDir(configDir));
}

export function getEnvFilePath(configDir?: string): string {
  return path.join(getConfigDir(configDir), 'config.env');
}

export function getBrowserProfileDir(configDir?: string): string {
  return browserProfilePath(getConfigDir(configDir));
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
    logPrefix: '[omfv-live-ingest]',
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
