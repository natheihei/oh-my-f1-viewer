import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearAuthDataInDir,
  isTokenExpired,
  loadConfigEnvFile,
  loadSavedTokenFromDir,
  loginWithPasteInDir,
  mergeConfigEnv,
  parseEnvFile,
  parseJwtExpiry,
  resolveAuthTokenInDir,
  resolveConfigDir,
  saveTokenToDir,
  tokenFromLoginSessionCookie,
} from './index.js';

function fakeJwt(expSec: number): string {
  const hdr = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const pay = Buffer.from(JSON.stringify({ sub: 'tester', exp: expSec, pad: '0123456789abcdef0123456789abcdef' })).toString('base64url');
  return `${hdr}.${pay}.sig1234567890abcdef`;
}

const dirs: string[] = [];
const tmpDir = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'omfv-cli-auth-'));
  dirs.push(d);
  return d;
};

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('@omfv/cli-auth config', () => {
  it('parses KEY=VALUE dotenv files with quotes, exports, and comments', () => {
    const parsed = parseEnvFile(`
      # comment
      export FOO="bar\\nbaz"
      SINGLE='hello # not comment'
      PLAIN=123 # trailing comment
      BAD-KEY=nope
    `);
    expect(parsed).toEqual({ FOO: 'bar\nbaz', SINGLE: 'hello # not comment', PLAIN: '123' });
  });

  it('merges config.env with shell env precedence', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'config.env'), 'A=from-file\nB=from-file\n');
    expect(loadConfigEnvFile(dir).exists).toBe(true);
    const merged = mergeConfigEnv(dir, { B: 'from-env' });
    expect(merged.A).toBe('from-file');
    expect(merged.B).toBe('from-env');
  });

  it('resolves isolated config dir per tool spec', () => {
    const dir = resolveConfigDir({ defaultDirName: 'omfv-test', envVarName: 'OMFV_TEST_DIR' }, undefined, {
      XDG_CONFIG_HOME: '/tmp/xdg',
    });
    expect(dir).toBe('/tmp/xdg/omfv-test');
    const override = resolveConfigDir({ defaultDirName: 'omfv-test', envVarName: 'OMFV_TEST_DIR' }, undefined, {
      OMFV_TEST_DIR: '/tmp/custom',
    });
    expect(override).toBe(path.resolve('/tmp/custom'));
  });
});

describe('@omfv/cli-auth F1 TV token auth', () => {
  it('extracts subscriptionToken from URL-encoded login-session cookie or raw JWT', () => {
    const jwt = fakeJwt(Math.floor(Date.now() / 1000) + 3600);
    const encoded = encodeURIComponent(JSON.stringify({ data: { subscriptionToken: jwt } }));
    expect(tokenFromLoginSessionCookie(`login-session=${encoded}; Path=/`)).toBe(jwt);
    expect(tokenFromLoginSessionCookie(`Bearer ${jwt}`)).toBe(jwt);
    expect(parseJwtExpiry(jwt)).toBeGreaterThan(Date.now());
    expect(isTokenExpired(jwt)).toBe(false);
  });

  it('saves, resolves, pastes, and clears token files', async () => {
    const dir = tmpDir();
    const now = 1_700_000_000_000;
    const valid = fakeJwt(Math.floor(now / 1000) + 3600);

    await loginWithPasteInDir({
      configDir: dir,
      input: Readable.from([`${valid}\n`]),
      isTTY: false,
      nowMs: now,
    });
    expect(loadSavedTokenFromDir(dir)?.token).toBe(valid);
    expect(resolveAuthTokenInDir({ configDir: dir, nowMs: now })).toMatchObject({
      token: valid,
      source: 'saved',
      expired: false,
    });

    const other = fakeJwt(Math.floor(now / 1000) + 7200);
    saveTokenToDir(other, dir, now);
    expect(resolveAuthTokenInDir({ configDir: dir, envToken: valid, nowMs: now }).source).toBe('env');
    expect(resolveAuthTokenInDir({ configDir: dir, cliToken: valid, envToken: other, nowMs: now }).source).toBe('flag');

    const cleared = clearAuthDataInDir(dir);
    expect(cleared.removedToken).toBe(true);
    expect(loadSavedTokenFromDir(dir)).toBeNull();
  });
});
