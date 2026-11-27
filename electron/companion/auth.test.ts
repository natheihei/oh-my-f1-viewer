import type { IncomingMessage } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));

const { SettingsFile } = await import('../settings');
const {
  authenticateRequest,
  buildPairingUrls,
  clearSessionCookieHeader,
  discoverCompanionHosts,
  generateCompanionToken,
  loadOrCreateCompanionToken,
  parseCookies,
  rotateCompanionToken,
  sessionCookieHeader,
  tokenMatches,
} = await import('./auth');

let dir = '';

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'omfv-companion-auth-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('companion token persistence & constant-time auth', () => {
  it('generates and persists a 256-bit hex token in omfv-settings.json', () => {
    const file = path.join(dir, 'omfv-settings.json');
    const settings = new SettingsFile(file);
    const token = loadOrCreateCompanionToken(settings);
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    settings.flush();

    // Reloading from disk returns the same token
    const reloaded = new SettingsFile(file);
    expect(loadOrCreateCompanionToken(reloaded)).toBe(token);
  });

  it('rotates the token to a fresh 256-bit secret', () => {
    const settings = new SettingsFile(path.join(dir, 'omfv-settings.json'));
    const first = loadOrCreateCompanionToken(settings);
    const second = rotateCompanionToken(settings);
    expect(second).toMatch(/^[a-f0-9]{64}$/);
    expect(second).not.toBe(first);
    expect(loadOrCreateCompanionToken(settings)).toBe(second);
  });

  it('compares tokens safely regardless of length or mismatch', () => {
    const secret = generateCompanionToken();
    expect(tokenMatches(secret, secret)).toBe(true);
    expect(tokenMatches(secret.slice(0, -1) + (secret.endsWith('0') ? '1' : '0'), secret)).toBe(false);
    expect(tokenMatches('short', secret)).toBe(false);
    expect(tokenMatches('', secret)).toBe(false);
    expect(tokenMatches(null, secret)).toBe(false);
    expect(tokenMatches(undefined, secret)).toBe(false);
  });

  it('authenticates via query token, Bearer header, or HttpOnly cookie', () => {
    const secret = generateCompanionToken();
    const mkReq = (headers: Record<string, string> = {}) => ({ headers }) as unknown as IncomingMessage;

    expect(authenticateRequest(mkReq(), new URL(`http://localhost/?token=${secret}`), secret)).toEqual({
      authenticated: true,
      source: 'query',
      hadCookie: false,
    });

    expect(authenticateRequest(mkReq({ authorization: `Bearer ${secret}` }), new URL('http://localhost/'), secret)).toEqual({
      authenticated: true,
      source: 'bearer',
      hadCookie: false,
    });

    expect(authenticateRequest(mkReq({ cookie: `other=1; omfv_companion=${secret}` }), new URL('http://localhost/'), secret)).toEqual({
      authenticated: true,
      source: 'cookie',
      hadCookie: true,
    });

    expect(authenticateRequest(mkReq({ cookie: 'omfv_companion=wrong' }), new URL('http://localhost/'), secret)).toEqual({
      authenticated: false,
      source: null,
      hadCookie: true,
    });

    expect(parseCookies('a=1; omfv_companion=abc%20123; bad')).toEqual({ a: '1', omfv_companion: 'abc 123' });
    expect(sessionCookieHeader(secret)).toContain('HttpOnly');
    expect(sessionCookieHeader(secret)).toContain('SameSite=Lax');
    expect(clearSessionCookieHeader()).toContain('Max-Age=0');
  });
});

describe('LAN IPv4 discovery', () => {
  it('prioritizes physical private LAN IPv4 addresses over virtual bridges and appends 127.0.0.1', () => {
    const hosts = discoverCompanionHosts(() => ({
      lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
      docker0: [{ address: '172.17.0.1', netmask: '255.255.0.0', family: 'IPv4', mac: '00:00:00:00:00:01', internal: false, cidr: '172.17.0.1/16' }],
      wlan0: [
        { address: 'fe80::1', netmask: 'ffff::', family: 'IPv6', mac: '00:00:00:00:00:02', internal: false, scopeid: 2, cidr: 'fe80::1/64' },
        { address: '192.168.1.42', netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:02', internal: false, cidr: '192.168.1.42/24' },
      ],
      eth1: [{ address: '169.254.10.2', netmask: '255.255.0.0', family: 'IPv4', mac: '00:00:00:00:00:03', internal: false, cidr: '169.254.10.2/16' }],
    }));

    expect(hosts).toEqual(['192.168.1.42', '172.17.0.1', '127.0.0.1']);
    const urls = buildPairingUrls(18780, 'tok123', hosts);
    expect(urls[0]).toBe('http://192.168.1.42:18780/?token=tok123');
    expect(urls[2]).toBe('http://127.0.0.1:18780/?token=tok123');
  });

  it('falls back to 127.0.0.1 when no non-loopback IPv4 interfaces exist', () => {
    expect(discoverCompanionHosts(() => ({}))).toEqual(['127.0.0.1']);
  });
});
