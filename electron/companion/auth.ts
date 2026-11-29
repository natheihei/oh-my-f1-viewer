/**
 * Companion server authentication (256-bit secret token persisted in omfv-settings.json, timing-safe
 * comparison, HttpOnly SameSite cookie) and non-loopback LAN IPv4 discovery.
 */
import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import { COMPANION_COOKIE_NAME } from '../../shared/companion';
import { companionSettings, setCompanionSettings, type Settings } from '../settings';

const TOKEN_BYTES = 32; // 256-bit random secret -> 64 hex chars
const TOKEN_PATTERN = /^[a-f0-9]{64}$/i;

/** Generates a fresh 256-bit random hex secret token. */
export function generateCompanionToken(): string {
  return crypto.randomBytes(TOKEN_BYTES).toString('hex');
}

/** Loads the persisted companion token, creating and saving a fresh 256-bit token if missing or invalid. */
export function loadOrCreateCompanionToken(settings: Settings): string {
  const existing = companionSettings(settings).token;
  if (typeof existing === 'string' && TOKEN_PATTERN.test(existing)) return existing;
  const fresh = generateCompanionToken();
  setCompanionSettings('token', fresh, settings);
  return fresh;
}

/** Replaces the persisted companion token with a fresh 256-bit secret and returns it. */
export function rotateCompanionToken(settings: Settings): string {
  const fresh = generateCompanionToken();
  setCompanionSettings('token', fresh, settings);
  return fresh;
}

/** Constant-time token comparison using `crypto.timingSafeEqual`. */
export function tokenMatches(candidate: string | null | undefined, expected: string): boolean {
  if (!candidate || !expected) return false;
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** Parses a `Cookie` header into a key -> decoded value map. */
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const raw = part.slice(eq + 1).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(raw);
    } catch {
      out[name] = raw;
    }
  }
  return out;
}

export interface AuthResult {
  authenticated: boolean;
  /** Where the valid token came from, when authenticated. */
  source: 'query' | 'bearer' | 'cookie' | null;
  /** Whether the request carried a companion cookie (even if stale/invalid, so the server can clear it). */
  hadCookie: boolean;
}

/** Checks query `?token=`, `Authorization: Bearer`, and `omfv_companion` cookie against `expectedToken`. */
export function authenticateRequest(req: IncomingMessage, url: URL, expectedToken: string): AuthResult {
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[COMPANION_COOKIE_NAME];
  const hadCookie = typeof cookieToken === 'string' && cookieToken.length > 0;

  const queryToken = url.searchParams.get('token');
  if (queryToken && tokenMatches(queryToken, expectedToken)) {
    return { authenticated: true, source: 'query', hadCookie };
  }

  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (tokenMatches(bearer, expectedToken)) {
      return { authenticated: true, source: 'bearer', hadCookie };
    }
  }

  if (hadCookie && tokenMatches(cookieToken, expectedToken)) {
    return { authenticated: true, source: 'cookie', hadCookie };
  }

  return { authenticated: false, source: null, hadCookie };
}

/** Formats the `Set-Cookie` header for an authenticated session cookie. */
export function sessionCookieHeader(token: string): string {
  return `${COMPANION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/`;
}

/** Formats the `Set-Cookie` header that clears an invalid or rotated session cookie. */
export function clearSessionCookieHeader(): string {
  return `${COMPANION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

// ---------------------------------------------------------------------------
// LAN IPv4 discovery
// ---------------------------------------------------------------------------

const VIRTUAL_IFACE = /^(docker|br-|veth|virbr|cni|flannel|kube|podman|tun|tap|lo|utun|awdl|llw)/i;

function isPrivateLanIpv4(ip: string): boolean {
  if (ip.startsWith('192.168.') || ip.startsWith('10.')) return true;
  const m = /^172\.(\d+)\./.exec(ip);
  if (!m) return false;
  const second = Number(m[1]);
  return second >= 16 && second <= 31;
}

function isLinkLocalIpv4(ip: string): boolean {
  return ip.startsWith('169.254.');
}

/**
 * Discovers reachable IPv4 hosts for the LAN companion server: non-loopback LAN addresses first
 * (prioritizing physical Wi-Fi/Ethernet private LAN ranges over virtual bridges), followed by
 * `127.0.0.1` fallback.
 */
export function discoverCompanionHosts(
  getInterfaces: () => NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces,
): string[] {
  const ifaces = getInterfaces();
  const candidates: Array<{ ip: string; rank: number }> = [];
  const seen = new Set<string>();

  for (const [name, list] of Object.entries(ifaces)) {
    if (!list) continue;
    const virtual = VIRTUAL_IFACE.test(name);
    for (const info of list) {
      const family = String(info.family);
      if (family !== 'IPv4' && family !== '4') continue;
      if (info.internal || !info.address || isLinkLocalIpv4(info.address)) continue;
      if (seen.has(info.address)) continue;
      seen.add(info.address);
      const priv = isPrivateLanIpv4(info.address);
      // Rank: 0 = physical private LAN, 1 = physical other IPv4, 2 = virtual private LAN, 3 = virtual other
      const rank = (virtual ? 2 : 0) + (priv ? 0 : 1);
      candidates.push({ ip: info.address, rank });
    }
  }

  candidates.sort((a, b) => a.rank - b.rank || a.ip.localeCompare(b.ip));
  const hosts = candidates.map((c) => c.ip);
  if (!hosts.includes('127.0.0.1')) hosts.push('127.0.0.1');
  return hosts;
}

/** Builds pairing URLs with embedded `?token=...` for each discovered host. */
export function buildPairingUrls(port: number, token: string, hosts: readonly string[]): string[] {
  const encoded = encodeURIComponent(token);
  return hosts.map((host) => `http://${host}:${port}/?token=${encoded}`);
}
