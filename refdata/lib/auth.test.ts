import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  clearAuthData,
  loadSavedToken,
  loginWithPaste,
  parseJwtExpiry,
  resolveAuthToken,
  saveToken,
  tokenFromLoginSessionCookie,
} from './auth';

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.${'s'.repeat(43)}`;
}

describe('refdata isolated F1 TV auth', () => {
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const pastExp = Math.floor(Date.now() / 1000) - 3600;
  const validJwt = makeJwt({ sub: 'user-1', exp: futureExp });
  const expiredJwt = makeJwt({ sub: 'user-1', exp: pastExp });

  it('extracts subscription JWT from raw JWT, Bearer prefix, or login-session cookie', () => {
    expect(tokenFromLoginSessionCookie(validJwt)).toBe(validJwt);
    expect(tokenFromLoginSessionCookie(`Bearer ${validJwt}`)).toBe(validJwt);
    const cookie = `login-session=${encodeURIComponent(JSON.stringify({ data: { subscriptionToken: validJwt } }))}; Path=/`;
    expect(tokenFromLoginSessionCookie(cookie)).toBe(validJwt);
    expect(parseJwtExpiry(validJwt)).toBe(futureExp * 1000);
  });

  it('saves, resolves with strict precedence, and clears isolated under its own configDir', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omfv-refdata-auth-'));
    try {
      expect(resolveAuthToken({ configDir: dir })).toMatchObject({ token: null, source: 'none' });

      const saved = saveToken(validJwt, dir);
      expect(saved.expires_at).toBe(futureExp * 1000);
      expect(loadSavedToken(dir)?.token).toBe(validJwt);
      expect(resolveAuthToken({ configDir: dir })).toMatchObject({ token: validJwt, source: 'saved', expired: false });

      const envJwt = makeJwt({ sub: 'env', exp: futureExp });
      const flagJwt = makeJwt({ sub: 'flag', exp: futureExp });
      expect(resolveAuthToken({ configDir: dir, envToken: envJwt })).toMatchObject({ token: envJwt, source: 'env' });
      expect(resolveAuthToken({ configDir: dir, envToken: envJwt, cliToken: flagJwt })).toMatchObject({ token: flagJwt, source: 'flag' });

      const cleared = clearAuthData(dir);
      expect(cleared.removedToken).toBe(true);
      expect(loadSavedToken(dir)).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports headless --paste login and rejects expired tokens', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omfv-refdata-paste-'));
    try {
      const res = await loginWithPaste({
        configDir: dir,
        input: Readable.from([`${validJwt}\n`]),
        isTTY: false,
      });
      expect(res.token).toBe(validJwt);
      expect(loadSavedToken(dir)?.token).toBe(validJwt);

      await expect(
        loginWithPaste({
          configDir: dir,
          input: Readable.from([`${expiredJwt}\n`]),
          isTTY: false,
        }),
      ).rejects.toThrow(/expired/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
