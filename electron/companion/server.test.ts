import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, type RawData } from 'ws';
import {
  COMPANION_PROTOCOL_VERSION,
  COMPANION_WS_CLOSE_UNAUTHORIZED,
  type CompanionRpcRequest,
  type CompanionServerInfo,
  type CompanionServerMessage,
  type CompanionSnapshot,
} from '../../shared/companion';

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));

const { SettingsFile } = await import('../settings');
const { Mods } = await import('../mods');
const { CompanionServer } = await import('./server');

let tmpDir = '';
let staticDir = '';
let server: InstanceType<typeof CompanionServer> | null = null;

function tokenFromUrl(url: string): string {
  return new URL(url).searchParams.get('token') ?? '';
}

function makeSnapshot(overrides: Partial<CompanionSnapshot> = {}): CompanionSnapshot {
  return {
    session: null,
    feeds: [],
    streams: {},
    audio: null,
    volume: 1,
    clock: { timeSec: 0, playing: false, buffering: false, live: false, start: 0, end: 0, atLiveEdge: false, wallClockMs: null },
    layout: { tiles: [], manual: false, cell: { w: 66, h: 37 }, main: null },
    pointed: null,
    headers: {},
    countdown: null,
    suggestions: { items: [], highlight: null, drop: null },
    schedule: { state: 'ready', reason: null, meetings: [], sessions: [], refreshedAt: null },
    events: { state: 'idle', error: null, seasons: [] },
    sessionData: { state: 'idle' },
    circuit: { state: 'idle' },
    components: [],
    spec: { chaseAid: { label: 'DRS', within: 1 } },
    mods: [],
    build: { active: false, changes: [], enteredAtSec: null, offer: null },
    health: [],
    attached: [],
    agentBusy: false,
    tileLookAheadApproved: {},
    tv: { tvMode: false, autoTvMode: true, showStripOnTv: false, connectedCount: 0 },
    window: { fullscreen: false, displayId: null, displays: [], platform: 'linux', awakeHeld: false },
    palette: { busy: false, entries: [] },
    lookAhead: { asking: false, sessionAllowed: false },
    commands: [],
    account: { f1tvSignedIn: false, agentReady: false, agentModel: null },
    ...overrides,
  };
}

function nextMessage(ws: WebSocket): Promise<CompanionServerMessage> {
  return new Promise((resolve, reject) => {
    const onMsg = (data: RawData) => {
      ws.off('error', onErr);
      resolve(JSON.parse(String(data)) as CompanionServerMessage);
    };
    const onErr = (err: Error) => {
      ws.off('message', onMsg);
      reject(err);
    };
    ws.once('message', onMsg);
    ws.once('error', onErr);
  });
}

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'omfv-companion-srv-'));
  staticDir = path.join(tmpDir, 'dist-companion');
  mkdirSync(path.join(staticDir, 'assets'), { recursive: true });
  writeFileSync(path.join(staticDir, 'companion.html'), '<!doctype html><html><body>OMFV Companion</body></html>');
  writeFileSync(path.join(staticDir, 'assets', 'app.js'), 'console.log("companion");');
  writeFileSync(path.join(staticDir, 'manifest.webmanifest'), JSON.stringify({ name: 'OMFV Remote', display: 'standalone' }));
  writeFileSync(path.join(staticDir, 'apple-touch-icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  writeFileSync(path.join(staticDir, 'icon-192.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  writeFileSync(path.join(staticDir, 'icon-512.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  writeFileSync(path.join(staticDir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  writeFileSync(path.join(staticDir, 'private.json'), '{"secret":true}');
});

afterEach(async () => {
  if (server) {
    await server.stop();
    server = null;
  }
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('CompanionServer HTTP auth, static files, and mods', () => {
  it('rejects unauthenticated and bad-token HTTP requests, sets HttpOnly cookie on valid token, and serves mods', async () => {
    const settings = new SettingsFile(path.join(tmpDir, 'omfv-settings.json'));
    const mods = new Map<string, string>([['lap_stepper', 'export default { name: "lap_stepper" };']]);
    server = new CompanionServer({
      settings,
      staticDir,
      getModCode: (name) => mods.get(name) ?? null,
      sendRpcToRenderer: () => {},
      port: 0,
      host: '127.0.0.1',
      networkInterfaces: () => ({}),
    });

    const info = await server.start();
    expect(info.running).toBe(true);
    expect(info.port).toBeGreaterThan(0);
    expect(info.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?token=[a-f0-9]{64}$/);
    expect(info.qrSvg).toContain('<svg ');

    const base = `http://127.0.0.1:${info.port}`;
    const token = tokenFromUrl(info.url!);

    // Unauthenticated probes must be 401
    expect((await fetch(`${base}/`)).status).toBe(401);
    expect((await fetch(`${base}/api/auth`)).status).toBe(401);
    expect((await fetch(`${base}/mods/lap_stepper/main.js?v=1`)).status).toBe(401);
    expect((await fetch(`${base}/unknown-route`)).status).toBe(401);

    // Bad token must be 401
    expect((await fetch(`${base}/?token=wrong`)).status).toBe(401);
    expect((await fetch(`${base}/mods/lap_stepper/main.js`, { headers: { Authorization: 'Bearer wrong' } })).status).toBe(401);
    expect((await fetch(`${base}/api/auth`, { method: 'POST', body: JSON.stringify({ token: 'wrong' }) })).status).toBe(401);

    // Public SPA bundle asset is reachable (for rendering Pairing screen), path traversal blocked
    const assetRes = await fetch(`${base}/assets/app.js`);
    expect(assetRes.status).toBe(200);
    expect(await assetRes.text()).toContain('companion');
    expect((await fetch(`${base}/assets/..%2F..%2Fpackage.json`)).status).toBe(404);

    // Public PWA manifest & icons are reachable without auth for iOS/Android Home Screen install
    const manifestRes = await fetch(`${base}/manifest.webmanifest`);
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get('content-type')).toContain('application/manifest+json');
    expect(await manifestRes.json()).toMatchObject({ name: 'OMFV Remote', display: 'standalone' });

    for (const iconPath of ['/apple-touch-icon.png', '/icon-192.png', '/icon-512.png']) {
      const iconRes = await fetch(`${base}${iconPath}`);
      expect(iconRes.status).toBe(200);
      expect(iconRes.headers.get('content-type')).toContain('image/png');
    }
    const svgRes = await fetch(`${base}/icon.svg`);
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get('content-type')).toContain('image/svg+xml');

    // Non-allowlisted static files stay strictly auth-gated
    expect((await fetch(`${base}/private.json`)).status).toBe(401);

    // Valid token via query serves companion.html and sets HttpOnly SameSite=Lax cookie
    const authRes = await fetch(`${base}/?token=${token}`);
    expect(authRes.status).toBe(200);
    expect(await authRes.text()).toContain('OMFV Companion');
    const setCookie = authRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('omfv_companion=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');

    const cookiePair = setCookie.split(';')[0];

    // Cookie authenticates /api/auth and /mods/<name>/main.js (ES module import)
    expect((await fetch(`${base}/api/auth`, { headers: { Cookie: cookiePair } })).status).toBe(200);
    const modRes = await fetch(`${base}/mods/lap_stepper/main.js?v=1`, { headers: { Cookie: cookiePair } });
    expect(modRes.status).toBe(200);
    expect(modRes.headers.get('content-type')).toContain('text/javascript');
    expect(modRes.headers.get('cache-control')).toBe('no-store');
    expect(await modRes.text()).toBe('export default { name: "lap_stepper" };');

    // Non-existent mod returns 404 when authenticated
    expect((await fetch(`${base}/mods/missing_mod/main.js?v=1`, { headers: { Cookie: cookiePair } })).status).toBe(404);

    // POST /api/auth works for manual token entry
    const postRes = await fetch(`${base}/api/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    expect(postRes.status).toBe(200);
    expect(postRes.headers.get('set-cookie')).toContain('omfv_companion=');
  });

  it('serves real esbuild-compiled mod bundles from Mods.code(name) over authenticated HTTP', async () => {
    const modsDir = path.join(tmpDir, 'mods');
    mkdirSync(path.join(modsDir, 'demo_card'), { recursive: true });
    writeFileSync(
      path.join(modsDir, 'demo_card', 'main.ts'),
      'export const greeting = "hello-companion-mod";\n',
    );
    const mods = new Mods(
      modsDir,
      (list) => {
        for (const m of list) {
          if (m.state === 'loading' && m.version > 0) mods.loaded(m.name, m.version, null);
        }
      },
      null,
      path.join(tmpDir, 'mods-snapshot'),
    );
    await mods.start();
    try {
      const status = await mods.settled('demo_card');
      expect(status?.state).toBe('ready');
      expect(status?.version).toBeGreaterThanOrEqual(1);
      expect(mods.code('demo_card')).toContain('hello-companion-mod');

      const settings = new SettingsFile(path.join(tmpDir, 'omfv-settings.json'));
      server = new CompanionServer({
        settings,
        staticDir,
        getModCode: (name) => mods.code(name),
        sendRpcToRenderer: () => {},
        port: 0,
        host: '127.0.0.1',
        networkInterfaces: () => ({}),
      });
      const info = await server.start();
      const token = tokenFromUrl(info.url!);
      const base = `http://127.0.0.1:${info.port}`;

      expect((await fetch(`${base}/mods/demo_card/main.js?v=1`)).status).toBe(401);
      const res = await fetch(`${base}/mods/demo_card/main.js?v=1`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('hello-companion-mod');
    } finally {
      await mods.stop();
    }
  });
});

describe('CompanionServer WebSocket bridge, RPCs, and token rotation', () => {
  it('enforces WS auth, relays snapshots/patches/RPCs, defaults SQL to playhead, and revokes on rotation', async () => {
    const settings = new SettingsFile(path.join(tmpDir, 'omfv-settings.json'));
    const rpcs: CompanionRpcRequest[] = [];
    const statuses: CompanionServerInfo[] = [];

    server = new CompanionServer({
      settings,
      staticDir,
      getModCode: () => null,
      sendRpcToRenderer: (req) => {
        rpcs.push(req);
        // Simulate desktop renderer handling the RPC
        if (req.method === 'playback.toggle') {
          server!.handleRpcResult({ id: req.id, ok: true, result: undefined });
        } else if (req.method === 'data.sql') {
          server!.handleRpcResult({ id: req.id, ok: true, result: { columns: ['asOf'], rows: [{ asOf: req.args?.asOf }] } });
        } else if (req.method === 'window.setFullscreen') {
          server!.handleRpcResult({
            id: req.id,
            ok: true,
            result: { ok: true, window: { fullscreen: Boolean(req.args?.fullscreen), displayId: 1, displays: [], platform: 'darwin', awakeHeld: true } },
          });
        }
      },
      onStatusChange: (info) => statuses.push(info),
      port: 0,
      host: '127.0.0.1',
      networkInterfaces: () => ({}),
    });

    const initialInfo = await server.start();
    const port = initialInfo.port!;
    const token = tokenFromUrl(initialInfo.url!);

    // Seed initial desktop state snapshot before client connects
    const initialSnap = makeSnapshot({ volume: 0.75 });
    server.pushState(initialSnap);

    // Unauthenticated WS upgrade is rejected with 401
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
        ws.on('open', () => resolve());
        ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
        ws.on('error', (err) => reject(err));
      }),
    ).rejects.toThrow(/401/);

    // Invalid token WS upgrade is rejected with 401
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=invalid`);
        ws.on('open', () => resolve());
        ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
        ws.on('error', (err) => reject(err));
      }),
    ).rejects.toThrow(/401/);

    // Authenticated WS connects and immediately receives hello with cached snapshot
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
    const hello = await nextMessage(ws);
    expect(hello).toMatchObject({
      type: 'hello',
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      snapshot: { volume: 0.75 },
    });
    expect(server.status().connectedCount).toBe(1);

    // Patch broadcast updates clients and merges into server cache
    const patchPromise = nextMessage(ws);
    server.pushPatch({ volume: 0.5 });
    expect(await patchPromise).toMatchObject({ type: 'patch', patch: { volume: 0.5 } });

    // RPC round-trip
    const rpcPromise = nextMessage(ws);
    ws.send(JSON.stringify({ type: 'rpc', id: 'c1', method: 'playback.toggle' }));
    expect(await rpcPromise).toEqual({ type: 'rpc_result', id: 'c1', ok: true, result: undefined });

    // Window RPC round-trip
    const winRpcPromise = nextMessage(ws);
    ws.send(JSON.stringify({ type: 'rpc', id: 'c-win', method: 'window.setFullscreen', args: { fullscreen: true } }));
    expect(await winRpcPromise).toEqual({
      type: 'rpc_result',
      id: 'c-win',
      ok: true,
      result: { ok: true, window: { fullscreen: true, displayId: 1, displays: [], platform: 'darwin', awakeHeld: true } },
    });

    // data.sql strictly defaults asOf to 'playhead' even when omitted or invalid
    const sqlPromise = nextMessage(ws);
    ws.send(JSON.stringify({ type: 'rpc', id: 'c2', method: 'data.sql', args: { sql: 'SELECT 1' } }));
    expect(await sqlPromise).toEqual({
      type: 'rpc_result',
      id: 'c2',
      ok: true,
      result: { columns: ['asOf'], rows: [{ asOf: 'playhead' }] },
    });
    expect(rpcs.at(-1)?.args?.asOf).toBe('playhead');

    // Unknown RPC method rejected locally without forwarding to renderer
    const beforeCount = rpcs.length;
    const unknownPromise = nextMessage(ws);
    ws.send(JSON.stringify({ type: 'rpc', id: 'c3', method: 'f1tv.stealCookies' }));
    const unknownRes = await unknownPromise;
    expect(unknownRes).toMatchObject({ type: 'rpc_result', id: 'c3', ok: false });
    expect(rpcs.length).toBe(beforeCount);

    // Ping/pong
    const pongPromise = nextMessage(ws);
    ws.send(JSON.stringify({ type: 'ping', ts: 12345 }));
    expect(await pongPromise).toEqual({ type: 'pong', ts: 12345 });

    // Token rotation immediately closes existing WS with 4001 and invalidates old token
    const closePromise = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
    const rotated = server.regenerateToken();
    const closeCode = await closePromise;
    expect(closeCode).toBe(COMPANION_WS_CLOSE_UNAUTHORIZED);
    expect(rotated.connectedCount).toBe(0);
    const newToken = tokenFromUrl(rotated.url!);
    expect(newToken).not.toBe(token);

    // Old token now fails HTTP and WS
    expect((await fetch(`http://127.0.0.1:${port}/api/auth?token=${token}`)).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${port}/api/auth?token=${newToken}`)).status).toBe(200);
    expect(statuses.length).toBeGreaterThanOrEqual(2);
  });

  it('times out stalled RPCs cleanly', async () => {
    const settings = new SettingsFile(path.join(tmpDir, 'omfv-settings.json'));
    server = new CompanionServer({
      settings,
      staticDir,
      getModCode: () => null,
      sendRpcToRenderer: () => {
        // Intentionally never respond
      },
      port: 0,
      host: '127.0.0.1',
      rpcTimeoutMs: 50,
      networkInterfaces: () => ({}),
    });
    const info = await server.start();
    const token = tokenFromUrl(info.url!);
    const ws = new WebSocket(`ws://127.0.0.1:${info.port}/ws?token=${token}`);
    await nextMessage(ws); // hello

    const resPromise = nextMessage(ws);
    ws.send(JSON.stringify({ type: 'rpc', id: 'slow-1', method: 'playback.play' }));
    const res = await resPromise;
    expect(res).toMatchObject({ type: 'rpc_result', id: 'slow-1', ok: false, error: 'Request timed out' });
    ws.close();
  });

  it('falls back to the next free port when the default port is already in use', async () => {
    // Occupy port 18780 on 0.0.0.0 if free, otherwise default fallback still picks another free port in 18780..18799
    const blocker = http.createServer();
    let blockedPort: number | null = null;
    try {
      await new Promise<void>((resolve, reject) => {
        blocker.once('error', reject);
        blocker.once('listening', () => resolve());
        blocker.listen(18780, '0.0.0.0');
      });
      blockedPort = 18780;
    } catch {
      // Another local instance already holds 18780 — fallback test still applies!
    }

    const prevEnv = process.env.OMFV_COMPANION_PORT;
    delete process.env.OMFV_COMPANION_PORT;
    try {
      const settings = new SettingsFile(path.join(tmpDir, 'omfv-settings.json'));
      server = new CompanionServer({
        settings,
        staticDir,
        getModCode: () => null,
        sendRpcToRenderer: () => {},
        host: '0.0.0.0',
        networkInterfaces: () => ({}),
      });
      const info = await server.start();
      expect(info.running).toBe(true);
      expect(info.port).toBeGreaterThanOrEqual(18781);
      expect(info.port).toBeLessThanOrEqual(18799);
      if (blockedPort !== null) expect(info.port).not.toBe(blockedPort);
    } finally {
      if (prevEnv !== undefined) process.env.OMFV_COMPANION_PORT = prevEnv;
      if (blockedPort !== null) await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});
