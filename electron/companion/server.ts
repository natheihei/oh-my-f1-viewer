/**
 * LAN HTTP + WebSocket server for the OMFV Phone Companion.
 *
 * Serves:
 * - Static SPA from `dist-companion/` (`/` -> `companion.html`, fallback `index.html`)
 * - Authenticated compiled mods at `/mods/<name>/main.js`
 * - Auth check & cookie-setting endpoint at `/api/auth`
 * - Authenticated WebSocket bridge at `/ws` forwarding desktop state snapshots/patches and phone RPCs
 *
 * Security & spoiler invariants:
 * - Every HTTP/WS data/mod/control endpoint requires the 256-bit secret token (timing-safe).
 * - Rotating the token immediately closes all active WebSocket connections (code 4001) and invalidates old cookies.
 * - `data.sql` RPC defaults strictly to `asOf: 'playhead'`.
 * - F1 TV cookies/tokens and AI credentials are never read or exposed here.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  COMPANION_DEFAULT_PORT,
  COMPANION_MAX_PORT,
  COMPANION_PROTOCOL_VERSION,
  COMPANION_RPC_METHODS,
  COMPANION_WS_CLOSE_SHUTDOWN,
  COMPANION_WS_CLOSE_UNAUTHORIZED,
  type CompanionClientMessage,
  type CompanionRpcMethod,
  type CompanionRpcRequest,
  type CompanionRpcResponse,
  type CompanionServerInfo,
  type CompanionServerMessage,
  type CompanionSnapshot,
  type CompanionSnapshotPatch,
} from '../../shared/companion';
import type { Settings } from '../settings';
import {
  authenticateRequest,
  buildPairingUrls,
  clearSessionCookieHeader,
  discoverCompanionHosts,
  loadOrCreateCompanionToken,
  rotateCompanionToken,
  sessionCookieHeader,
  tokenMatches,
} from './auth';
import { qrSvg } from './qr';

const MOD_PATH = /^\/mods\/([a-z][a-z0-9_-]{0,47})\/main\.js$/;
const PUBLIC_PWA_PATHS: ReadonlySet<string> = new Set([
  '/manifest.webmanifest',
  '/apple-touch-icon.png',
  '/icon-192.png',
  '/icon-512.png',
  '/icon.svg',
]);
const MAX_AUTH_BODY_BYTES = 4096;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const HEARTBEAT_INTERVAL_MS = 25_000;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

export interface CompanionServerOptions {
  settings: Settings;
  /** Directory containing the built companion SPA (`dist-companion/`). */
  staticDir: string;
  /** Returns the latest compiled JS code for a mod name, or null if unavailable. */
  getModCode: (name: string) => string | null;
  /** Dispatches an incoming phone RPC request to the desktop renderer. */
  sendRpcToRenderer: (req: CompanionRpcRequest) => void;
  /** Called whenever server status (running, port, token, connectedCount) changes. */
  onStatusChange?: (info: CompanionServerInfo) => void;
  /** Explicit port override (0 for ephemeral port). Falls back to OMFV_COMPANION_PORT, then 18780..18799. */
  port?: number;
  /** Bind address (default '0.0.0.0' for LAN reachability). */
  host?: string;
  /** Timeout for pending RPCs forwarded to the renderer. */
  rpcTimeoutMs?: number;
  /** Network interface provider override (for unit tests). */
  networkInterfaces?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
}

interface PendingRpc {
  client: WebSocket;
  clientReqId: string;
  timer: ReturnType<typeof setTimeout>;
}

function parsePortEnv(): number | undefined {
  const raw = process.env.OMFV_COMPANION_PORT;
  if (raw == null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) return undefined;
  return n;
}

function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function cookieHeaders(cookie: string | null): Record<string, string> {
  return cookie ? { 'Set-Cookie': cookie } : {};
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  setSecurityHeaders(res);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function sendText(res: ServerResponse, status: number, text: string, extraHeaders: Record<string, string> = {}): void {
  setSecurityHeaders(res);
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(text);
}

/** Resolves `relPath` strictly inside `rootDir`; returns null on any path traversal or missing file. */
function safeStaticFile(rootDir: string, relPath: string): string | null {
  const root = path.resolve(rootDir);
  const cleaned = relPath.replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\0')) return null;
  const candidate = path.resolve(root, cleaned);
  if (candidate !== root && !candidate.startsWith(root + path.sep)) return null;
  try {
    const stat = fs.statSync(candidate);
    return stat.isFile() ? candidate : null;
  } catch {
    return null;
  }
}

export class CompanionServer {
  private readonly settings: Settings;
  private readonly staticDir: string;
  private readonly getModCode: (name: string) => string | null;
  private readonly sendRpcToRenderer: (req: CompanionRpcRequest) => void;
  private readonly onStatusChange: (info: CompanionServerInfo) => void;
  private readonly portOverride: number | undefined;
  private readonly host: string;
  private readonly rpcTimeoutMs: number;
  private readonly networkInterfaces: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;

  private token: string;
  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private port: number | null = null;
  private startError: string | null = null;

  private readonly clients = new Set<WebSocket>();
  private readonly alive = new WeakMap<WebSocket, boolean>();
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  private latestSnapshot: CompanionSnapshot | null = null;
  private seq = 0;

  constructor(options: CompanionServerOptions) {
    this.settings = options.settings;
    this.staticDir = options.staticDir;
    this.getModCode = options.getModCode;
    this.sendRpcToRenderer = options.sendRpcToRenderer;
    this.onStatusChange = options.onStatusChange ?? (() => {});
    this.portOverride = options.port;
    this.host = options.host ?? '0.0.0.0';
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.networkInterfaces = options.networkInterfaces ?? os.networkInterfaces;
    this.token = loadOrCreateCompanionToken(this.settings);
  }

  /** Current server pairing & connection status (for desktop IPC only). */
  status(): CompanionServerInfo {
    const running = this.httpServer !== null && this.port !== null;
    if (!running || this.port === null) {
      return {
        running: false,
        port: null,
        url: null,
        urls: [],
        qrSvg: null,
        connectedCount: 0,
        error: this.startError,
      };
    }
    const hosts = discoverCompanionHosts(this.networkInterfaces);
    const urls = buildPairingUrls(this.port, this.token, hosts);
    const url = urls[0] ?? null;
    return {
      running: true,
      port: this.port,
      url,
      urls,
      qrSvg: url ? qrSvg(url) : null,
      connectedCount: this.clients.size,
      error: null,
    };
  }

  /** Starts the LAN HTTP + WebSocket server, falling back across 18780..18799 on EADDRINUSE. */
  async start(): Promise<CompanionServerInfo> {
    if (this.httpServer) return this.status();
    this.startError = null;

    const explicitPort = this.portOverride ?? parsePortEnv();
    const candidates =
      explicitPort !== undefined
        ? [explicitPort]
        : Array.from({ length: COMPANION_MAX_PORT - COMPANION_DEFAULT_PORT + 1 }, (_, i) => COMPANION_DEFAULT_PORT + i);

    const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
    let lastErr: Error | null = null;

    for (const candidate of candidates) {
      const server = http.createServer((req, res) => this.handleHttp(req, res));
      server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head));
      try {
        const boundPort = await this.listen(server, candidate);
        this.httpServer = server;
        this.wss = wss;
        this.port = boundPort;
        this.startHeartbeat();
        const info = this.status();
        this.onStatusChange(info);
        return info;
      } catch (e) {
        lastErr = e as Error;
        server.close();
        if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE' && explicitPort === undefined) continue;
        break;
      }
    }

    wss.close();
    this.startError = lastErr ? `Could not start companion server: ${lastErr.message}` : 'Could not bind companion server port.';
    const info = this.status();
    this.onStatusChange(info);
    return info;
  }

  /** Stops the HTTP + WebSocket server and disconnects all connected clients cleanly. */
  async stop(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const [id, pending] of this.pendingRpcs) {
      clearTimeout(pending.timer);
      this.pendingRpcs.delete(id);
    }
    for (const ws of [...this.clients]) {
      try {
        ws.close(COMPANION_WS_CLOSE_SHUTDOWN, 'Server shutting down');
      } catch {
        ws.terminate();
      }
    }
    this.clients.clear();

    const wss = this.wss;
    const server = this.httpServer;
    this.wss = null;
    this.httpServer = null;
    this.port = null;

    if (wss) {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  /** Rotates the secret token, persists it, immediately disconnects all active clients, and returns updated info. */
  regenerateToken(): CompanionServerInfo {
    this.token = rotateCompanionToken(this.settings);
    if ('flush' in this.settings && typeof (this.settings as { flush?: unknown }).flush === 'function') {
      (this.settings as { flush: () => void }).flush();
    }
    // Fail any in-flight RPCs and immediately disconnect all active WS clients with 4001.
    for (const [id, pending] of this.pendingRpcs) {
      clearTimeout(pending.timer);
      this.pendingRpcs.delete(id);
    }
    for (const ws of [...this.clients]) {
      this.clients.delete(ws);
      try {
        ws.close(COMPANION_WS_CLOSE_UNAUTHORIZED, 'Token rotated');
      } catch {
        ws.terminate();
      }
    }
    const info = this.status();
    this.onStatusChange(info);
    return info;
  }

  /** Stores a full desktop state snapshot and broadcasts it to all authenticated phone clients. */
  pushState(snapshot: CompanionSnapshot): void {
    this.latestSnapshot = snapshot;
    this.seq += 1;
    this.broadcast({ type: 'snapshot', seq: this.seq, snapshot });
  }

  /** Merges a partial state update into the cached snapshot and broadcasts the delta to all phone clients. */
  pushPatch(patch: CompanionSnapshotPatch): void {
    if (this.latestSnapshot) {
      this.latestSnapshot = { ...this.latestSnapshot, ...patch };
    }
    this.seq += 1;
    this.broadcast({ type: 'patch', seq: this.seq, patch });
  }

  /** Delivers an RPC response from the desktop renderer back to the originating phone WebSocket client. */
  handleRpcResult(res: CompanionRpcResponse): void {
    const pending = this.pendingRpcs.get(res.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingRpcs.delete(res.id);
    this.sendWs(pending.client, {
      type: 'rpc_result',
      id: pending.clientReqId,
      ok: Boolean(res.ok),
      ...(res.ok ? { result: res.result } : { error: res.error ?? 'RPC failed' }),
    });
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private listen(server: http.Server, port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        const addr = server.address() as AddressInfo | null;
        resolve(addr?.port ?? port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, this.host);
    });
  }

  private startHeartbeat(): void {
    this.heartbeatTimer = setInterval(() => {
      for (const ws of [...this.clients]) {
        if (this.alive.get(ws) === false) {
          this.clients.delete(ws);
          ws.terminate();
          this.onStatusChange(this.status());
          continue;
        }
        this.alive.set(ws, false);
        try {
          ws.ping();
        } catch {
          // Will be cleaned up on close/next tick
        }
      }
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref?.();
  }

  private entryHtmlPath(): string | null {
    return safeStaticFile(this.staticDir, 'companion.html') ?? safeStaticFile(this.staticDir, 'index.html');
  }

  private serveFile(
    res: ServerResponse,
    filePath: string,
    status: number,
    extraHeaders: Record<string, string> = {},
    opts: { headOnly?: boolean; immutable?: boolean } = {},
  ): void {
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME[ext] ?? 'application/octet-stream';
    const cacheControl =
      ext === '.html'
        ? 'no-store'
        : ext === '.webmanifest'
          ? 'no-cache'
          : opts.immutable
            ? 'public, max-age=31536000, immutable'
            : 'public, max-age=3600';
    setSecurityHeaders(res);
    res.writeHead(status, {
      'Content-Type': contentType,
      'Cache-Control': cacheControl,
      ...extraHeaders,
    });
    if (opts.headOnly) {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) sendText(res, 500, 'Read error');
      else res.destroy();
    });
    stream.pipe(res);
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const method = (req.method ?? 'GET').toUpperCase();
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      sendText(res, 400, 'Bad request');
      return;
    }

    const pathname = url.pathname;

    // 1. Auth verification & manual token cookie exchange (/api/auth)
    if (pathname === '/api/auth') {
      if (method === 'GET') {
        const auth = authenticateRequest(req, url, this.token);
        if (!auth.authenticated) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' }, cookieHeaders(auth.hadCookie ? clearSessionCookieHeader() : null));
          return;
        }
        sendJson(res, 200, { ok: true }, cookieHeaders(auth.source !== 'cookie' ? sessionCookieHeader(this.token) : null));
        return;
      }
      if (method === 'POST') {
        void this.handleAuthPost(req, res);
        return;
      }
      sendText(res, 405, 'Method not allowed');
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      sendText(res, 405, 'Method not allowed');
      return;
    }

    // 2. Compiled mod bundles (/mods/<name>/main.js) — strictly authenticated
    const modMatch = MOD_PATH.exec(pathname);
    if (modMatch) {
      const auth = authenticateRequest(req, url, this.token);
      if (!auth.authenticated) {
        sendText(res, 401, 'Unauthorized', cookieHeaders(auth.hadCookie ? clearSessionCookieHeader() : null));
        return;
      }
      const code = this.getModCode(modMatch[1]);
      if (!code) {
        sendText(res, 404, 'Not found');
        return;
      }
      setSecurityHeaders(res);
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        ...cookieHeaders(auth.source !== 'cookie' ? sessionCookieHeader(this.token) : null),
      });
      res.end(method === 'HEAD' ? undefined : code);
      return;
    }

    const headOnly = method === 'HEAD';

    // 3. Public SPA static bundle assets (/assets/*) and PWA manifest/icons — zero user data or secrets,
    // so an unauthenticated browser can render the Pairing screen and iOS Home Screen bookmarks fetch icons cleanly.
    if (pathname.startsWith('/assets/')) {
      const asset = safeStaticFile(this.staticDir, pathname);
      if (!asset) {
        sendText(res, 404, 'Not found');
        return;
      }
      this.serveFile(res, asset, 200, {}, { headOnly, immutable: true });
      return;
    }

    if (PUBLIC_PWA_PATHS.has(pathname)) {
      const pwaFile = safeStaticFile(this.staticDir, pathname);
      if (!pwaFile) {
        sendText(res, 404, 'Not found');
        return;
      }
      this.serveFile(res, pwaFile, 200, {}, { headOnly, immutable: false });
      return;
    }

    // 4. Entry HTML (/, /companion.html, /index.html)
    if (pathname === '/' || pathname === '/companion.html' || pathname === '/index.html') {
      const auth = authenticateRequest(req, url, this.token);
      const entry = this.entryHtmlPath();
      if (!auth.authenticated) {
        const headers = cookieHeaders(auth.hadCookie ? clearSessionCookieHeader() : null);
        if (entry) {
          this.serveFile(res, entry, 401, headers, { headOnly });
        } else {
          sendText(res, 401, 'Unauthorized', headers);
        }
        return;
      }
      const headers = cookieHeaders(auth.source !== 'cookie' ? sessionCookieHeader(this.token) : null);
      if (!entry) {
        sendText(res, 503, 'Companion UI not built. Run npm run build:companion.', headers);
        return;
      }
      this.serveFile(res, entry, 200, headers, { headOnly });
      return;
    }

    // 5. All other routes require auth
    const auth = authenticateRequest(req, url, this.token);
    if (!auth.authenticated) {
      sendText(res, 401, 'Unauthorized', cookieHeaders(auth.hadCookie ? clearSessionCookieHeader() : null));
      return;
    }
    const staticFile = safeStaticFile(this.staticDir, pathname);
    if (staticFile) {
      this.serveFile(res, staticFile, 200, {}, { headOnly });
      return;
    }
    sendText(res, 404, 'Not found');
  }

  private async handleAuthPost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > MAX_AUTH_BODY_BYTES) {
          sendJson(res, 413, { ok: false, error: 'Payload too large' });
          return;
        }
        chunks.push(buf);
      }
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { token?: unknown };
      const candidate = typeof parsed?.token === 'string' ? parsed.token.trim() : '';
      if (!tokenMatches(candidate, this.token)) {
        sendJson(res, 401, { ok: false, error: 'Invalid token' }, { 'Set-Cookie': clearSessionCookieHeader() });
        return;
      }
      sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookieHeader(this.token) });
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
    }
  }

  private handleUpgrade(req: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer): void {
    const wss = this.wss;
    if (!wss) {
      socket.destroy();
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (url.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const auth = authenticateRequest(req, url, this.token);
    if (!auth.authenticated) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      this.onClientConnected(ws);
    });
  }

  private onClientConnected(ws: WebSocket): void {
    this.clients.add(ws);
    this.alive.set(ws, true);
    this.onStatusChange(this.status());

    this.sendWs(ws, {
      type: 'hello',
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      seq: this.seq,
      snapshot: this.latestSnapshot,
    });

    ws.on('pong', () => {
      this.alive.set(ws, true);
    });

    ws.on('message', (data) => {
      this.onClientMessage(ws, data);
    });

    ws.on('close', () => {
      const removed = this.clients.delete(ws);
      for (const [id, pending] of this.pendingRpcs) {
        if (pending.client === ws) {
          clearTimeout(pending.timer);
          this.pendingRpcs.delete(id);
        }
      }
      if (removed) this.onStatusChange(this.status());
    });

    ws.on('error', () => {
      // Close event handles cleanup
    });
  }

  private onClientMessage(ws: WebSocket, raw: RawData): void {
    let msg: CompanionClientMessage;
    try {
      const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : Buffer.concat(raw as Buffer[]).toString('utf8');
      msg = JSON.parse(text) as CompanionClientMessage;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'ping') {
      this.sendWs(ws, { type: 'pong', ts: typeof msg.ts === 'number' ? msg.ts : Date.now() });
      return;
    }

    if (msg.type === 'request_snapshot') {
      if (this.latestSnapshot) {
        this.sendWs(ws, { type: 'snapshot', seq: this.seq, snapshot: this.latestSnapshot });
      }
      return;
    }

    if (msg.type === 'rpc') {
      const reqId = typeof msg.id === 'string' && msg.id.length > 0 ? msg.id : null;
      if (!reqId) return;
      const method = typeof msg.method === 'string' ? msg.method : '';
      if (!COMPANION_RPC_METHODS.has(method)) {
        this.sendWs(ws, { type: 'rpc_result', id: reqId, ok: false, error: `Unknown RPC method: ${method}` });
        return;
      }

      const rawArgs = msg.args && typeof msg.args === 'object' && !Array.isArray(msg.args) ? { ...msg.args } : {};

      // Enforce spoiler-safe default: companion SQL queries always default strictly to 'playhead'.
      if (method === 'data.sql') {
        rawArgs.asOf = rawArgs.asOf === 'session' ? 'session' : 'playhead';
      }

      const internalId = randomUUID();
      const timer = setTimeout(() => {
        const expired = this.pendingRpcs.get(internalId);
        if (!expired) return;
        this.pendingRpcs.delete(internalId);
        this.sendWs(expired.client, { type: 'rpc_result', id: expired.clientReqId, ok: false, error: 'Request timed out' });
      }, this.rpcTimeoutMs);
      timer.unref?.();

      this.pendingRpcs.set(internalId, { client: ws, clientReqId: reqId, timer });
      try {
        this.sendRpcToRenderer({ id: internalId, method: method as CompanionRpcMethod, args: rawArgs });
      } catch (e) {
        clearTimeout(timer);
        this.pendingRpcs.delete(internalId);
        this.sendWs(ws, { type: 'rpc_result', id: reqId, ok: false, error: (e as Error).message || 'Dispatch failed' });
      }
    }
  }

  private broadcast(message: CompanionServerMessage): void {
    if (this.clients.size === 0) return;
    const payload = JSON.stringify(message);
    for (const ws of this.clients) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(payload);
        } catch {
          // Closed/errored sockets cleaned up by ws events
        }
      }
    }
  }

  private sendWs(ws: WebSocket, message: CompanionServerMessage): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // Closed/errored sockets cleaned up by ws events
    }
  }
}
