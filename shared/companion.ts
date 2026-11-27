/**
 * Shared protocol and state contract for OMFV Remote TV Mode and the LAN Phone Companion.
 *
 * Security & spoiler invariants:
 * - F1 TV cookies/tokens and AI provider credentials NEVER appear in any type or payload here.
 * - `CompanionLookAheadState` carries only booleans (`asking`, `sessionAllowed`), never SQL or target time.
 * - `data.sql` RPC defaults strictly to `asOf: 'playhead'`.
 * - Pairing URLs containing the companion secret token exist only in `CompanionServerInfo` (desktop IPC),
 *   never broadcast back in `CompanionSnapshot`.
 */
import type { Channel, EventInfo, LiveItem, SeasonInfo, SessionInfo, SessionType } from './api';
import type { CompanionFixSurface, CompanionSurface } from './companionSurface';
import type { ErrorReport, PlaceHealth } from './health';
import type { BuildChange, ModStatus } from './mods';
import type { CircuitView, Dataset, ScheduleView, SessionDataView, SqlRows } from './sessionData';

export const COMPANION_PROTOCOL_VERSION = 1;

/** Default LAN HTTP + WebSocket port for the companion server. */
export const COMPANION_DEFAULT_PORT = 18780;
/** Inclusive upper bound when falling back from `COMPANION_DEFAULT_PORT` on EADDRINUSE. */
export const COMPANION_MAX_PORT = 18799;

/** HttpOnly cookie name set after token auth so ES module imports (/mods/...) authenticate seamlessly. */
export const COMPANION_COOKIE_NAME = 'omfv_companion';

/** WebSocket close codes sent by the companion server. */
export const COMPANION_WS_CLOSE_UNAUTHORIZED = 4001;
export const COMPANION_WS_CLOSE_SHUTDOWN = 4002;

/** Builds the authenticated relative HTTP URL for a compiled mod bundle on the companion server. */
export function companionModUrl(name: string, version: number): string {
  return `/mods/${encodeURIComponent(name)}/main.js?v=${encodeURIComponent(String(version))}`;
}

// ---------------------------------------------------------------------------
// Server pairing & TV Mode state
// ---------------------------------------------------------------------------

/** Desktop-only pairing & server status returned via IPC (`window.omfv.companion`). */
export interface CompanionServerInfo {
  running: boolean;
  port: number | null;
  /** Primary pairing URL with `?token=...` (LAN IPv4 preferred, localhost fallback). */
  url: string | null;
  /** All reachable pairing URLs (with `?token=...`), primary first. */
  urls: string[];
  /** Clean inline SVG QR code encoding `url` (generated locally, no external network calls). */
  qrSvg: string | null;
  /** Number of currently authenticated connected phone WebSocket clients. */
  connectedCount: number;
  error: string | null;
}

/** Remote TV Mode flags synced between desktop and connected phone(s). */
export interface CompanionTvState {
  /** Whether desktop is currently showing the unobstructed 10-foot TV display. */
  tvMode: boolean;
  /** Whether connecting a phone automatically activates TV Mode (default true). */
  autoTvMode: boolean;
  /** Whether a translucent suggestion strip is also shown along the bottom of the TV while in TV Mode. */
  showStripOnTv: boolean;
  /** Number of currently authenticated connected phone clients. */
  connectedCount: number;
}

/** One connected display reported by Electron's `screen` API. */
export interface CompanionDisplay {
  id: number;
  label: string;
  width: number;
  height: number;
  primary: boolean;
  internal: boolean;
  current: boolean;
}

/** Desktop window display routing, fullscreen, and keep-awake state. */
export interface CompanionWindowState {
  fullscreen: boolean;
  displayId: number | null;
  displays: CompanionDisplay[];
  platform: string;
  awakeHeld: boolean;
}

// ---------------------------------------------------------------------------
// JSON-safe Live State mirrors (structurally compatible with src/host & src/layout)
// ---------------------------------------------------------------------------

export type CompanionStreamStatus = 'resolving' | 'loading' | 'syncing' | 'ready' | 'error';

export interface CompanionStreamView {
  id: string;
  feed: string;
  tile: string | null;
  quiet: boolean;
  status: CompanionStreamStatus;
  error: string | null;
}

export interface CompanionClockState {
  timeSec: number;
  playing: boolean;
  buffering: boolean;
  live: boolean;
  start: number;
  end: number;
  atLiveEdge: boolean;
  wallClockMs: number | null;
}

export interface CompanionSizeHint {
  aspect: number;
  min: { width: number; height: number };
}

export interface CompanionContentFit {
  width?: number;
  height?: number;
  aspect?: number;
}

export type CompanionTitleDriver = number | `P${number}`;

export interface CompanionComponentSpec {
  type: string;
  key: string;
  label: string;
  title?: { name: string; drivers: CompanionTitleDriver[] };
  props: Record<string, unknown>;
  size?: CompanionSizeHint;
  fit?: CompanionContentFit;
}

export interface CompanionRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CompanionTile extends CompanionRect {
  id: string;
  component: CompanionComponentSpec;
  group?: string;
}

export interface CompanionLayoutState {
  tiles: CompanionTile[];
  manual: boolean;
  cell: { w: number; h: number };
  main: string | null;
}

export interface CompanionTileHeader {
  label?: string;
  drivers?: number[];
  status?: 'load' | 'sync' | 'error';
  audio?: 'on' | 'muted';
}

export interface CompanionCountdown {
  title: string;
  startMs: number;
  session: SessionInfo;
}

export interface CompanionSuggestionsView {
  items: CompanionComponentSpec[];
  highlight: string | null;
  drop: CompanionRect | null;
}

export interface CompanionEventIndex {
  state: 'idle' | 'loading' | 'ready' | 'failed';
  error: string | null;
  seasons: Array<{ year: number; events: EventInfo[] }>;
}

export interface CompanionComponentInfo {
  name: string;
  origin: 'installed' | 'local';
  title: string;
  description: string;
  args: Record<string, unknown>;
  sessions: SessionType[] | null;
  needs: Dataset[];
  replayOnly: boolean;
  size: CompanionSizeHint | null;
  looksAhead: boolean;
}

export interface CompanionSpec {
  chaseAid: { label: string; within: number };
}

export interface CompanionBuildOffer {
  reason: string;
  note: string;
  tiles: string[];
}

export interface CompanionBuildView {
  active: boolean;
  changes: BuildChange[];
  enteredAtSec: number | null;
  offer: CompanionBuildOffer | null;
}

export interface CompanionAttachment {
  scope: string;
  report: ErrorReport;
}

// ---------------------------------------------------------------------------
// Shell / Palette / Spoiler Check / Account readiness state
// ---------------------------------------------------------------------------

export type CompanionEntryRole = 'user' | 'agent' | 'system' | 'error';

export interface CompanionMention {
  kind: string;
  id: string;
}

export type CompanionPromptPart = string | CompanionMention;

export interface CompanionAttachedTag {
  scope: string;
  label: string;
}

export interface CompanionEntryFix {
  detail: string;
  label: string;
  command: string;
  busy: string;
  /** Whether this fix runs directly from the phone (`mirrored`) or hands off to the PC (`desktop-handoff`). */
  surface?: CompanionFixSurface;
  /** Why a `desktop-handoff` fix must be completed on the PC. */
  handoffReason?: string;
  running?: boolean;
  failed?: string;
}

export type CompanionPaletteFix = CompanionEntryFix;

export interface CompanionDesktopHandoff {
  state: 'active' | 'done';
  command: string;
  label: string;
  detail: string;
  wasTvMode: boolean;
}

export interface CompanionPaletteEntry {
  id: number;
  role: CompanionEntryRole;
  text: string;
  parts?: CompanionPromptPart[];
  attached?: CompanionAttachedTag[];
  /** Label of a one-shot action button (e.g. "back to 14:20"), invoked via `palette.act`. */
  actionLabel?: string;
  fix?: CompanionEntryFix;
}

export interface CompanionPaletteState {
  busy: boolean;
  entries: CompanionPaletteEntry[];
}

/** Strictly boolean spoiler-check state: never carries SQL, target time, or look-ahead delta. */
export interface CompanionLookAheadState {
  asking: boolean;
  sessionAllowed: boolean;
}

export interface CompanionCommandInfo {
  name: string;
  description: string;
  surface?: CompanionSurface;
  takesText?: boolean;
  warning?: string;
}

/** High-level sign-in readiness booleans only (never tokens, cookies, or keys). */
export interface CompanionAccountState {
  f1tvSignedIn: boolean;
  agentReady: boolean;
  agentModel: string | null;
}

/** Complete JSON-safe state mirrored from desktop to connected phone companions. */
export interface CompanionSnapshot {
  session: SessionInfo | null;
  feeds: Channel[];
  streams: Record<string, CompanionStreamView>;
  audio: string | null;
  volume: number;
  clock: CompanionClockState;
  layout: CompanionLayoutState;
  pointed: string | null;
  headers: Record<string, CompanionTileHeader>;
  countdown: CompanionCountdown | null;
  suggestions: CompanionSuggestionsView;
  schedule: ScheduleView;
  events: CompanionEventIndex;
  sessionData: SessionDataView;
  circuit: CircuitView;
  components: CompanionComponentInfo[];
  spec: CompanionSpec;
  mods: ModStatus[];
  build: CompanionBuildView;
  health: PlaceHealth[];
  attached: CompanionAttachment[];
  agentBusy: boolean;
  /** Tile and preview scopes approved to draw `looksAhead: true` components. */
  tileLookAheadApproved: Record<string, true>;
  tv: CompanionTvState;
  window: CompanionWindowState;
  palette: CompanionPaletteState;
  lookAhead: CompanionLookAheadState;
  commands: CompanionCommandInfo[];
  account: CompanionAccountState;
  /** Active or recently completed PC handoff triggered from the phone (null when idle). */
  desktopHandoff: CompanionDesktopHandoff | null;
}

export type CompanionSnapshotPatch = Partial<CompanionSnapshot>;

// ---------------------------------------------------------------------------
// RPC Contract (Phone -> Main -> Desktop Renderer)
// ---------------------------------------------------------------------------

export type CompanionLookAheadAnswer = 'once' | 'session' | 'no';

export interface CompanionRpcMap {
  // Playback
  'playback.play': { args: Record<string, never>; result: void };
  'playback.pause': { args: Record<string, never>; result: void };
  'playback.toggle': { args: Record<string, never>; result: void };
  'playback.seek': { args: { time: number }; result: void };
  'playback.seekBy': { args: { seconds: number }; result: { timeSec: number; clamped: boolean } | null };
  'playback.seekToDate': { args: { dateMs: number; offsetSec?: number }; result: { timeSec: number; clamped: boolean } };
  'playback.seekToStart': { args: Record<string, never>; result: void };
  'playback.goLive': { args: Record<string, never>; result: void };

  // Audio
  'audio.set': { args: { video: string | null }; result: void };
  'audio.setVolume': { args: { volume: number }; result: void };
  'audio.changeVolumeBy': { args: { amount: number }; result: void };
  'audio.toggleMute': { args: Record<string, never>; result: void };

  // Session
  'session.open': { args: { contentId: number; title?: string; fromStart?: boolean }; result: { session: SessionInfo; feeds: Channel[] | null } };
  'session.close': { args: Record<string, never>; result: void };

  // Layout
  'layout.add': { args: { items: Array<{ type: string; props?: Record<string, unknown> }> }; result: string[] };
  'layout.remove': { args: { tiles: string[] }; result: string[] };
  'layout.setProps': { args: { tile: string; props: Record<string, unknown> }; result: { label: string } | null };
  'layout.autoLayout': { args: Record<string, never>; result: void };
  'layout.setMain': { args: { tile: string | null }; result: boolean };
  'layout.move': { args: { tile: string; rect: CompanionRect }; result: void };
  'layout.swap': { args: { a: string; b: string }; result: void };
  'layout.point': { args: { tile: string | null }; result: boolean };

  // Suggestions
  'suggestions.add': { args: { key: string }; result: boolean };
  'suggestions.place': { args: { key: string; targetTileId: string; mode: 'swap' | 'replace' }; result: boolean };
  'suggestions.dismiss': { args: Record<string, never>; result: void };
  'suggestions.highlight': { args: { key: string | null }; result: void };

  // Tile / Preview Look-Ahead Approval
  'tileLookAhead.approve': { args: { scope: string }; result: void };

  // Agent & Palette
  'agent.send': { args: { text: string; parts?: CompanionPromptPart[] }; result: void };
  'agent.cancel': { args: Record<string, never>; result: void };
  'palette.act': { args: { id: number }; result: void };
  'palette.runFix': { args: { id: number }; result: void };
  'palette.dismissFix': { args: { id: number }; result: void };
  'palette.dismissHandoff': { args: Record<string, never>; result: void };

  // Spoiler Check
  'lookAhead.answer': { args: { answer: CompanionLookAheadAnswer }; result: void };
  'lookAhead.revokeSession': { args: Record<string, never>; result: void };

  // Build Mode & Health
  'build.enter': { args: { request?: string }; result: void };
  'build.acceptOffer': { args: Record<string, never>; result: void };
  'build.declineOffer': { args: Record<string, never>; result: void };
  'build.save': { args: Record<string, never>; result: void };
  'build.undo': { args: Record<string, never>; result: void };
  'health.attach': { args: { scope: string }; result: void };
  'health.detach': { args: { scope: string }; result: void };
  'health.clearAttached': { args: Record<string, never>; result: void };

  // Session Data SQL (defaults strictly to asOf: 'playhead')
  'data.sql': { args: { sql: string; params?: Array<string | number | null>; asOf?: 'playhead' | 'session' }; result: SqlRows };

  // Catalog
  'catalog.seasons': { args: Record<string, never>; result: SeasonInfo[] };
  'catalog.events': { args: { year: number }; result: EventInfo[] };
  'catalog.sessions': { args: { pageId: number; year: number }; result: SessionInfo[] };
  'catalog.live': { args: Record<string, never>; result: LiveItem[] };
  'catalog.upcoming': { args: Record<string, never>; result: SessionInfo[] };

  // TV Mode
  'tv.setMode': { args: { tvMode?: boolean; autoTvMode?: boolean; showStripOnTv?: boolean }; result: CompanionTvState };

  // Window / Display Routing
  'window.moveToDisplay': { args: { displayId: number; fullscreen?: boolean }; result: { ok: boolean; window: CompanionWindowState } };
  'window.setFullscreen': { args: { fullscreen: boolean }; result: { ok: boolean; window: CompanionWindowState } };
  'window.openDisplaySettings': { args: Record<string, never>; result: { ok: boolean } };
}

export type CompanionRpcMethod = keyof CompanionRpcMap;

export const COMPANION_RPC_METHODS: ReadonlySet<string> = new Set<CompanionRpcMethod>([
  'playback.play',
  'playback.pause',
  'playback.toggle',
  'playback.seek',
  'playback.seekBy',
  'playback.seekToDate',
  'playback.seekToStart',
  'playback.goLive',
  'audio.set',
  'audio.setVolume',
  'audio.changeVolumeBy',
  'audio.toggleMute',
  'session.open',
  'session.close',
  'layout.add',
  'layout.remove',
  'layout.setProps',
  'layout.autoLayout',
  'layout.setMain',
  'layout.move',
  'layout.swap',
  'layout.point',
  'suggestions.add',
  'suggestions.place',
  'suggestions.dismiss',
  'suggestions.highlight',
  'tileLookAhead.approve',
  'agent.send',
  'agent.cancel',
  'palette.act',
  'palette.runFix',
  'palette.dismissFix',
  'palette.dismissHandoff',
  'lookAhead.answer',
  'lookAhead.revokeSession',
  'build.enter',
  'build.acceptOffer',
  'build.declineOffer',
  'build.save',
  'build.undo',
  'health.attach',
  'health.detach',
  'health.clearAttached',
  'data.sql',
  'catalog.seasons',
  'catalog.events',
  'catalog.sessions',
  'catalog.live',
  'catalog.upcoming',
  'tv.setMode',
  'window.moveToDisplay',
  'window.setFullscreen',
  'window.openDisplaySettings',
]);

export interface CompanionRpcRequest<M extends CompanionRpcMethod = CompanionRpcMethod> {
  id: string;
  method: M;
  args?: Record<string, unknown>;
}

export interface CompanionRpcResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

// ---------------------------------------------------------------------------
// WebSocket Wire Messages
// ---------------------------------------------------------------------------

export type CompanionServerMessage =
  | { type: 'hello'; protocolVersion: number; seq: number; snapshot: CompanionSnapshot | null }
  | { type: 'snapshot'; seq: number; snapshot: CompanionSnapshot }
  | { type: 'patch'; seq: number; patch: CompanionSnapshotPatch }
  | { type: 'rpc_result'; id: string; ok: boolean; result?: unknown; error?: string }
  | { type: 'pong'; ts: number };

export type CompanionClientMessage =
  | { type: 'rpc'; id: string; method: CompanionRpcMethod; args?: Record<string, unknown> }
  | { type: 'request_snapshot' }
  | { type: 'ping'; ts: number };
