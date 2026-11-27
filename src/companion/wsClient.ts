/**
 * WebSocket client, token auth helper, and Zustand state store for the LAN Phone Companion.
 *
 * Connects to Desktop OMFV's `/ws` endpoint, maintains the mirrored `CompanionSnapshot` via
 * `hello`/`snapshot`/`patch` messages, auto-reconnects on transient network drops, and fails
 * cleanly into `unauthorized` mode when the token is missing, invalid, or rotated (`4001`).
 */
import { useSyncExternalStore } from 'react';
import { create } from 'zustand';
import {
  COMPANION_WS_CLOSE_SHUTDOWN,
  COMPANION_WS_CLOSE_UNAUTHORIZED,
  type CompanionClientMessage,
  type CompanionRpcMap,
  type CompanionRpcMethod,
  type CompanionServerMessage,
  type CompanionSnapshot,
  type CompanionSnapshotPatch,
} from '../../shared/companion';

export type ConnectionStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'unauthorized' | 'disconnected';

const TOKEN_STORAGE_KEY = 'omfv_companion_token';
const PING_INTERVAL_MS = 20_000;
const RPC_TIMEOUT_MS = 20_000;
const RECONNECT_BASE_MS = 600;
const RECONNECT_MAX_MS = 5_000;

export const EMPTY_SNAPSHOT: CompanionSnapshot = {
  session: null,
  feeds: [],
  streams: {},
  audio: null,
  volume: 1,
  clock: {
    timeSec: 0,
    playing: false,
    buffering: false,
    live: false,
    start: 0,
    end: 0,
    atLiveEdge: false,
    wallClockMs: null,
  },
  layout: {
    tiles: [],
    manual: false,
    cell: { w: 0, h: 0 },
    main: null,
  },
  pointed: null,
  headers: {},
  countdown: null,
  suggestions: { items: [], highlight: null, drop: null },
  schedule: { state: 'loading', reason: null, meetings: [], sessions: [], refreshedAt: null },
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
  window: { fullscreen: false, displayId: null, displays: [], platform: '', awakeHeld: false },
  palette: { busy: false, entries: [] },
  lookAhead: { asking: false, sessionAllowed: false },
  commands: [],
  account: { f1tvSignedIn: false, agentReady: false, agentModel: null },
  desktopHandoff: null,
};

/** Pure merge of a server `CompanionSnapshotPatch` onto the current snapshot. */
export function applySnapshotPatch(current: CompanionSnapshot, patch: CompanionSnapshotPatch): CompanionSnapshot {
  return { ...current, ...patch };
}

/** Extracts `?token=...` from a URL search string, or null if absent/empty. */
export function extractTokenFromSearch(search: string): string | null {
  try {
    const token = new URLSearchParams(search).get('token')?.trim();
    return token ? token : null;
  } catch {
    return null;
  }
}

/** Builds the `/ws` URL for the current browser location and optional secret token. */
export function wsUrlForLocation(loc: Pick<Location, 'protocol' | 'host'>, token: string | null): string {
  const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  const query = token ? `?token=${encodeURIComponent(token)}` : '';
  return `${proto}//${loc.host}/ws${query}`;
}

function readStoredToken(): string | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(TOKEN_STORAGE_KEY) : null;
  } catch {
    return null;
  }
}

function writeStoredToken(token: string | null): void {
  try {
    if (typeof sessionStorage === 'undefined') return;
    if (token) sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
    else sessionStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // Ignore private-browsing storage errors.
  }
}

export interface CompanionStoreState {
  status: ConnectionStatus;
  authError: string | null;
  token: string | null;
  seq: number;
  hasSnapshot: boolean;
  snapshot: CompanionSnapshot;
  /** Locally approved `looksAhead` scopes (merged with desktop's `tileLookAheadApproved`). */
  localApprovedScopes: Record<string, true>;
}

export const useCompanionStore = create<CompanionStoreState>(() => ({
  status: 'idle',
  authError: null,
  token: null,
  seq: 0,
  hasSnapshot: false,
  snapshot: EMPTY_SNAPSHOT,
  localApprovedScopes: {},
}));

/** Selector hook backed by `useCompanionStore` that also reads live state during static/SSR rendering. */
export function useCompanionSlice<T>(select: (state: CompanionStoreState) => T): T {
  const get = () => select(useCompanionStore.getState());
  return useSyncExternalStore(useCompanionStore.subscribe, get, get);
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

let socket: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let pingTimer: ReturnType<typeof setInterval> | null = null;
let reconnectAttempt = 0;
let manualClose = false;
let nextRpcId = 1;
const pendingRpcs = new Map<string, PendingRpc>();

function clearTimers(): void {
  if (reconnectTimer != null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (pingTimer != null) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
}

function rejectAllPending(reason: string): void {
  for (const [id, pending] of pendingRpcs) {
    clearTimeout(pending.timer);
    pending.reject(new Error(reason));
    pendingRpcs.delete(id);
  }
}

function sendRaw(msg: CompanionClientMessage): boolean {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  try {
    socket.send(JSON.stringify(msg));
    return true;
  } catch {
    return false;
  }
}

/** Handles a decoded server message. Exported for unit testing. */
export function handleServerMessage(msg: CompanionServerMessage): void {
  switch (msg.type) {
    case 'hello': {
      useCompanionStore.setState((s) => ({
        status: 'connected',
        authError: null,
        seq: msg.seq,
        hasSnapshot: msg.snapshot != null ? true : s.hasSnapshot,
        snapshot: msg.snapshot ?? s.snapshot,
      }));
      if (msg.snapshot == null) sendRaw({ type: 'request_snapshot' });
      break;
    }
    case 'snapshot': {
      useCompanionStore.setState({
        status: 'connected',
        authError: null,
        seq: msg.seq,
        hasSnapshot: true,
        snapshot: msg.snapshot,
      });
      break;
    }
    case 'patch': {
      const prev = useCompanionStore.getState();
      if (prev.hasSnapshot && msg.seq > prev.seq + 1) {
        // Missed a sequence number; request a fresh full snapshot to stay strictly consistent.
        sendRaw({ type: 'request_snapshot' });
      }
      useCompanionStore.setState((s) => ({
        seq: msg.seq,
        snapshot: applySnapshotPatch(s.snapshot, msg.patch),
      }));
      break;
    }
    case 'rpc_result': {
      const pending = pendingRpcs.get(msg.id);
      if (!pending) return;
      pendingRpcs.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.ok) pending.resolve(msg.result);
      else pending.reject(new Error(msg.error || 'RPC failed'));
      break;
    }
    case 'pong':
      break;
  }
}

function scheduleReconnect(): void {
  if (manualClose || reconnectTimer != null) return;
  const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * Math.pow(1.7, reconnectAttempt));
  reconnectAttempt += 1;
  useCompanionStore.setState({ status: 'reconnecting' });
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    openSocket(useCompanionStore.getState().token);
  }, delay);
}

function openSocket(token: string | null): void {
  clearTimers();
  if (socket) {
    try {
      socket.onclose = null;
      socket.onerror = null;
      socket.onmessage = null;
      socket.onopen = null;
      socket.close();
    } catch {
      // Ignore close error on stale socket.
    }
    socket = null;
  }

  manualClose = false;
  useCompanionStore.setState((s) => ({
    status: s.hasSnapshot ? 'reconnecting' : 'connecting',
    token,
  }));

  const url = wsUrlForLocation(window.location, token);
  const ws = new WebSocket(url);
  socket = ws;

  ws.onopen = () => {
    if (socket !== ws) return;
    reconnectAttempt = 0;
    useCompanionStore.setState({ status: 'connected', authError: null });
    pingTimer = setInterval(() => {
      sendRaw({ type: 'ping', ts: Date.now() });
    }, PING_INTERVAL_MS);
  };

  ws.onmessage = (event) => {
    if (socket !== ws) return;
    try {
      const parsed = JSON.parse(String(event.data)) as CompanionServerMessage;
      if (parsed && typeof parsed.type === 'string') handleServerMessage(parsed);
    } catch {
      // Ignore malformed frames.
    }
  };

  ws.onerror = () => {
    // Error is always followed by close; handled in onclose.
  };

  ws.onclose = (event) => {
    if (socket !== ws) return;
    socket = null;
    clearTimers();
    rejectAllPending('Connection closed');

    if (event.code === COMPANION_WS_CLOSE_UNAUTHORIZED) {
      writeStoredToken(null);
      useCompanionStore.setState({
        status: 'unauthorized',
        token: null,
        authError: event.reason || 'Pairing token is invalid or has been rotated. Scan the QR code on desktop or enter the new token.',
      });
      return;
    }

    if (event.code === COMPANION_WS_CLOSE_SHUTDOWN) {
      useCompanionStore.setState({ status: 'reconnecting' });
      scheduleReconnect();
      return;
    }

    if (manualClose) {
      useCompanionStore.setState({ status: 'disconnected' });
      return;
    }

    // Probe /api/auth to distinguish auth rejection/token rotation (HTTP 401 -> WS 1006) from transient network drops.
    void verifyAuthBeforeReconnect();
  };
}

async function verifyAuthBeforeReconnect(): Promise<void> {
  try {
    const token = useCompanionStore.getState().token;
    const url = token ? `/api/auth?token=${encodeURIComponent(token)}` : '/api/auth';
    const res = await fetch(url, { credentials: 'same-origin' });
    if (res.status === 401 || res.status === 403) {
      writeStoredToken(null);
      useCompanionStore.setState({
        status: 'unauthorized',
        token: null,
        authError: 'Pairing token required. Scan the QR code from /tv on desktop or paste the token below.',
      });
      return;
    }
  } catch {
    // Network unreachable — fall through to normal reconnect backoff.
  }
  scheduleReconnect();
}

/**
 * Starts the companion client: extracts `?token=...` if present (or restores sessionStorage),
 * ensures the HttpOnly auth cookie is set if a token was provided, and opens the WebSocket.
 */
export async function startCompanionClient(): Promise<void> {
  const urlToken = extractTokenFromSearch(window.location.search);
  const token = urlToken ?? readStoredToken();

  if (urlToken) {
    writeStoredToken(urlToken);
    // Clean the token from the visible URL bar while keeping it in sessionStorage & HttpOnly cookie.
    try {
      const cleaned = new URL(window.location.href);
      cleaned.searchParams.delete('token');
      window.history.replaceState(null, '', cleaned.pathname + cleaned.search + cleaned.hash);
    } catch {
      // Ignore history errors.
    }
  }

  // Exchange/verify token via /api/auth so HttpOnly cookie is present for ES module imports (/mods/...).
  if (token) {
    try {
      const res = await fetch('/api/auth', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      if (res.status === 401 || res.status === 403) {
        writeStoredToken(null);
        useCompanionStore.setState({
          status: 'unauthorized',
          token: null,
          authError: 'Invalid or expired pairing token. Scan the QR code on desktop or enter the current token.',
        });
        return;
      }
    } catch {
      // Fall through and let WS connect attempt handle transient errors.
    }
  }

  openSocket(token);
}

/** Authenticates with a manually entered pairing token (from the Auth/Pairing screen). */
export async function submitPairingToken(rawToken: string): Promise<{ ok: boolean; error?: string }> {
  const token = rawToken.trim();
  if (!token) return { ok: false, error: 'Enter the pairing token from desktop OMFV (/tv).' };
  try {
    const res = await fetch('/api/auth', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    if (!res.ok) {
      return { ok: false, error: res.status === 401 || res.status === 403 ? 'Token rejected by desktop OMFV.' : `Server returned ${res.status}.` };
    }
    writeStoredToken(token);
    reconnectAttempt = 0;
    useCompanionStore.setState({ authError: null, token });
    openSocket(token);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Could not reach desktop OMFV.' };
  }
}

export function disconnectCompanion(): void {
  manualClose = true;
  clearTimers();
  if (socket) {
    socket.close();
    socket = null;
  }
  rejectAllPending('Disconnected');
  useCompanionStore.setState({ status: 'disconnected' });
}

/** Calls a typed RPC method on desktop OMFV over the active WebSocket. */
export function callRpc<M extends CompanionRpcMethod>(
  method: M,
  args?: CompanionRpcMap[M]['args'],
): Promise<CompanionRpcMap[M]['result']> {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    return Promise.reject(new Error('Not connected to desktop OMFV'));
  }
  const id = `c-${nextRpcId++}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRpcs.delete(id);
      reject(new Error(`RPC timed out: ${method}`));
    }, RPC_TIMEOUT_MS);
    pendingRpcs.set(id, {
      resolve: resolve as (v: unknown) => void,
      reject,
      timer,
    });
    const sent = sendRaw({
      type: 'rpc',
      id,
      method,
      ...(args && Object.keys(args).length > 0 ? { args: args as Record<string, unknown> } : {}),
    });
    if (!sent) {
      clearTimeout(timer);
      pendingRpcs.delete(id);
      reject(new Error('Failed to send RPC'));
    }
  });
}

/** Locally marks a look-ahead scope as approved and syncs approval to desktop. */
export function approveLookAheadScope(scope: string): void {
  useCompanionStore.setState((s) => ({
    localApprovedScopes: { ...s.localApprovedScopes, [scope]: true },
  }));
  void callRpc('tileLookAhead.approve', { scope }).catch(() => {});
}
