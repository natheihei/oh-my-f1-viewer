/**
 * Bridges desktop `src/host` + `src/shell` state and RPC actions to Electron Main's LAN companion server.
 *
 * Security & spoiler invariants:
 * - Zero F1 TV tokens/cookies or AI credentials ever enter snapshots (only high-level readiness booleans).
 * - `lookAhead` snapshot exposes only `{ asking, sessionAllowed }`, never SQL, target time, or delta.
 * - `data.sql` RPC defaults strictly to `asOf: 'playhead'`; `asOf: 'session'` is rejected unless
 *   build mode is active, session look-ahead was approved, or a `looksAhead` tile/preview was approved.
 * - Pairing URLs/tokens stay on desktop (`live.companion.server`), never broadcast in `CompanionSnapshot`.
 */
import {
  companionModUrl,
  type CompanionAccountState,
  type CompanionCommandInfo,
  type CompanionDesktopHandoff,
  type CompanionLookAheadAnswer,
  type CompanionPaletteEntry,
  type CompanionPromptPart,
  type CompanionRect,
  type CompanionRpcRequest,
  type CompanionSnapshot,
  type CompanionSnapshotPatch,
} from '../../shared/companion';
import {
  COMPANION_SNAPSHOT_KEYS,
  commandPolicy,
  commandSurface,
  fixActiveMessage,
  fixHandoffReason,
  fixSurface,
  isPhoneCommand,
} from '../../shared/companionSurface';
import type { COMMANDS } from '../../shared/telemetry';
import { host, read, subscribeLive, tvStateOf } from '../host';
import { sendToAgent, stopTurn } from './agentFeed';
import { enterBuild, leaveBuild, stayInView, switchToBuild } from './buildMode';
import { availableCommands, findCommand, parseCommand, shownName } from './commands';
import { goHome } from './home';
import { lookAhead, sessionAllowed, useLookAhead } from './lookAhead';
import { palette, usePalette, type PaletteEntry } from './palette';

/** Throttle interval for high-frequency clock / playhead-only patches (ms). */
const CLOCK_THROTTLE_MS = 200;

const CLOCK_ONLY_KEYS = new Set<keyof CompanionSnapshot>(['clock', 'sessionData']);

/** Strips functions from a `PaletteEntry` so it serializes cleanly over IPC/WebSocket. */
export function serializePaletteEntry(entry: PaletteEntry): CompanionPaletteEntry {
  const out: CompanionPaletteEntry = {
    id: entry.id,
    role: entry.role,
    text: entry.text,
  };
  if (entry.parts?.length) out.parts = entry.parts;
  if (entry.attached?.length) out.attached = entry.attached;
  if (entry.action) out.actionLabel = entry.action.label;
  if (entry.fix) {
    const surface = fixSurface(entry.fix.command);
    const handoffReason = fixHandoffReason(entry.fix.command);
    out.fix = {
      detail: entry.fix.detail,
      label: entry.fix.label,
      command: entry.fix.command,
      busy: entry.fix.busy,
      surface,
      ...(handoffReason ? { handoffReason } : {}),
      ...(entry.fix.running !== undefined ? { running: entry.fix.running } : {}),
      ...(entry.fix.failed !== undefined ? { failed: entry.fix.failed } : {}),
    };
  }
  return out;
}

/** Projects the currently available phone-mirrored slash commands into JSON-safe descriptors. */
export function serializeCommands(): CompanionCommandInfo[] {
  return availableCommands()
    .filter((c) => isPhoneCommand(c.name))
    .map((c) => ({
      name: c.name,
      description: c.description,
      surface: commandSurface(c.name),
      ...(c.takesText ? { takesText: true } : {}),
      ...(c.warning ? { warning: c.warning } : {}),
    }));
}

let cachedAccount: CompanionAccountState = { f1tvSignedIn: false, agentReady: false, agentModel: null };
let desktopHandoff: CompanionDesktopHandoff | null = null;
let desktopHandoffSeq = 0;
let desktopHandoffFixId: number | null = null;
let stopPanelWatch: (() => void) | null = null;
let notifyBridge: (() => void) | null = null;

function clearPanelWatch(): void {
  if (stopPanelWatch) {
    stopPanelWatch();
    stopPanelWatch = null;
  }
}

function setDesktopHandoff(next: CompanionDesktopHandoff | null): void {
  desktopHandoff = next;
  notifyBridge?.();
}

function clearDesktopHandoff(): void {
  desktopHandoffSeq += 1;
  desktopHandoffFixId = null;
  clearPanelWatch();
  if (desktopHandoff !== null) setDesktopHandoff(null);
}

/** Resets bridge-scoped handoff state (intended for unit tests). */
export function resetCompanionBridgeState(): void {
  desktopHandoffSeq += 1;
  desktopHandoffFixId = null;
  clearPanelWatch();
  desktopHandoff = null;
}

/**
 * Hands off a desktop-only fix or slash command to the PC: exits TV Mode immediately so the
 * desktop panel/browser window is visible, broadcasts `desktopHandoff` progress to the phone,
 * and transitions to `state: 'done'` (offering "Resume TV Mode") once the desktop action finishes.
 */
function startDesktopHandoff(opts: {
  command: string;
  label: string;
  detail: string;
  fixId?: number;
  run: () => Promise<void> | void;
}): void {
  const wasTvMode = read().companion.tvMode;
  if (wasTvMode) {
    host.companion.setMode({ tvMode: false });
  }

  const seq = ++desktopHandoffSeq;
  desktopHandoffFixId = opts.fixId ?? null;
  clearPanelWatch();
  setDesktopHandoff({
    state: 'active',
    command: opts.command,
    label: opts.label,
    detail: opts.detail,
    wasTvMode,
  });

  const finish = () => {
    if (desktopHandoffSeq !== seq || desktopHandoff === null) return;
    desktopHandoffFixId = null;
    clearPanelWatch();
    if (wasTvMode && !read().companion.tvMode) {
      setDesktopHandoff({
        state: 'done',
        command: opts.command,
        label: 'Finished on PC — ready to resume TV Mode',
        detail: opts.label,
        wasTvMode: true,
      });
    } else {
      setDesktopHandoff(null);
    }
  };

  let task: Promise<void>;
  try {
    task = Promise.resolve(opts.run());
  } catch (err) {
    task = Promise.reject(err);
  }

  void task
    .catch(() => {
      // Fix and slash-command runners report their own errors into palette history.
    })
    .finally(() => {
      if (desktopHandoffSeq !== seq || desktopHandoff === null) return;
      // Commands like `/settings-agent` and `/settings-background` call `palette.openPanel(...)` and
      // resolve immediately while the desktop panel stays open; wait until the panel closes.
      if (usePalette.getState().panel != null) {
        clearPanelWatch();
        stopPanelWatch = usePalette.subscribe((s) => {
          if (s.panel == null) finish();
        });
        return;
      }
      finish();
    });
}

/** Builds a complete JSON-safe `CompanionSnapshot` from the current host and shell stores. */
export function buildCompanionSnapshot(account: CompanionAccountState = cachedAccount): CompanionSnapshot {
  const live = read();
  const pal = usePalette.getState();
  const la = useLookAhead.getState();
  return {
    session: live.session,
    feeds: live.feeds,
    streams: live.streams,
    audio: live.audio,
    volume: live.volume,
    clock: live.clock,
    layout: {
      tiles: live.layout.tiles,
      manual: live.layout.manual,
      cell: live.layout.cell,
      main: live.layout.main,
    },
    pointed: live.pointed,
    headers: live.headers,
    countdown: live.countdown,
    suggestions: live.suggestions,
    schedule: live.schedule,
    events: {
      state: live.events.state === 'error' ? 'failed' : live.events.state,
      error: live.events.error,
      seasons: live.events.seasons,
    },
    sessionData: live.sessionData,
    circuit: live.circuit,
    components: live.components.map((c) => ({
      name: c.name,
      origin: c.origin,
      title: c.title,
      description: c.description,
      args: c.args as Record<string, unknown>,
      sessions: c.sessions,
      needs: c.needs,
      replayOnly: c.replayOnly,
      size: c.size,
      looksAhead: c.looksAhead,
    })),
    spec: live.spec,
    // Map desktop `omfv-mod://` URLs to authenticated relative HTTP URLs for the phone SPA.
    mods: live.mods.map((m) => ({
      ...m,
      url: m.url ? companionModUrl(m.name, m.version) : null,
    })),
    build: live.build,
    health: live.health,
    attached: live.attached,
    agentBusy: live.agentBusy,
    tileLookAheadApproved: live.tileLookAheadApproved,
    tv: tvStateOf(live.companion),
    window: live.companion.window,
    palette: {
      busy: pal.busy,
      entries: pal.entries.map(serializePaletteEntry),
    },
    lookAhead: {
      asking: la.asking,
      sessionAllowed: sessionAllowed(la, live.session?.contentId ?? null),
    },
    commands: serializeCommands(),
    account,
    desktopHandoff,
  };
}

/** Computes a shallow-key diff between two snapshots using JSON equality for derived objects. */
export function diffCompanionSnapshot(prev: CompanionSnapshot, next: CompanionSnapshot): CompanionSnapshotPatch | null {
  const patch: CompanionSnapshotPatch = {};
  let changed = false;
  for (const key of COMPANION_SNAPSHOT_KEYS) {
    if (prev[key] === next[key]) continue;
    if (JSON.stringify(prev[key]) === JSON.stringify(next[key])) continue;
    (patch as Record<string, unknown>)[key] = next[key];
    changed = true;
  }
  return changed ? patch : null;
}

/** Runs a prompt or `/` slash command received from a paired phone companion. */
async function handleCompanionSend(text: string, parts?: CompanionPromptPart[]): Promise<void> {
  const trimmed = text.trim();
  const attached = read().attached;
  if (!trimmed && attached.length === 0) return;

  if (trimmed.startsWith('/')) {
    const { name, rest } = parseCommand(trimmed);
    const command = findCommand(name);
    if (command && (!rest || command.takesText)) {
      const typed = shownName(command, trimmed);
      palette.push('user', rest ? `${typed} ${rest}` : typed);
      if (!availableCommands().includes(command)) {
        palette.push('system', command.needsOpen ? 'No session is open.' : `${command.name} works on a session: open one first, like "last race".`);
      } else {
        const policy = commandPolicy(command.name);
        if (policy.surface === 'desktop-only') {
          palette.push('system', `${typed} runs on your PC.${policy.reason ? ` ${policy.reason}` : ''}`);
          return;
        }
        host.telemetry.track('command_used', { command: typed as (typeof COMMANDS)[number] });
        if (policy.surface === 'desktop-handoff') {
          startDesktopHandoff({
            command: command.name,
            label: command.name,
            detail: fixActiveMessage(command.name),
            run: () => command.run(rest),
          });
          return;
        }
        await command.run(rest);
      }
    } else {
      palette.push('user', trimmed);
      palette.push('error', `Unknown command. Available: ${serializeCommands().map((c) => c.name).join(', ')}`);
    }
    return;
  }

  await sendToAgent(trimmed, { parts: parts?.length ? parts : undefined });
}

/** Whether a companion `data.sql` call is permitted to read `asOf: 'session'` (past the playhead). */
function canQuerySessionAsOf(): boolean {
  const live = read();
  if (live.build.active) return true;
  if (sessionAllowed(useLookAhead.getState(), live.session?.contentId ?? null)) return true;
  if (Object.keys(live.tileLookAheadApproved).length > 0) return true;
  return false;
}

/** Executes one authenticated phone RPC request against `src/host` and `src/shell`. */
export async function executeCompanionRpc(req: CompanionRpcRequest): Promise<unknown> {
  const args = (req.args ?? {}) as Record<string, unknown>;
  switch (req.method) {
    // Playback
    case 'playback.play':
      host.playback.play();
      return undefined;
    case 'playback.pause':
      host.playback.pause();
      return undefined;
    case 'playback.toggle':
      host.playback.toggle();
      return undefined;
    case 'playback.seek':
      host.playback.seek({ time: Number(args.time) });
      return undefined;
    case 'playback.seekBy':
      return host.playback.seekBy({ seconds: Number(args.seconds) });
    case 'playback.seekToDate':
      return host.playback.seekToDate({
        dateMs: Number(args.dateMs),
        ...(args.offsetSec !== undefined ? { offsetSec: Number(args.offsetSec) } : {}),
      });
    case 'playback.seekToStart':
      host.playback.seekToStart();
      return undefined;
    case 'playback.goLive':
      host.playback.goLive();
      return undefined;

    // Audio
    case 'audio.set':
      host.audio.set({ video: args.video == null ? null : String(args.video) });
      return undefined;
    case 'audio.setVolume':
      host.audio.setVolume({ volume: Number(args.volume) });
      return undefined;
    case 'audio.changeVolumeBy':
      host.audio.changeVolumeBy({ amount: Number(args.amount) });
      return undefined;
    case 'audio.toggleMute':
      host.audio.toggleMute();
      return undefined;

    // Session
    case 'session.open':
      return host.session.open({
        contentId: Number(args.contentId),
        ...(args.title !== undefined ? { title: String(args.title) } : {}),
        ...(args.fromStart !== undefined ? { fromStart: Boolean(args.fromStart) } : {}),
      });
    case 'session.close':
      await goHome();
      return undefined;

    // Layout
    case 'layout.add': {
      const raw = (args.items as Array<{ type: string; props?: Record<string, unknown> }>) ?? [];
      return host.layout.add({ items: raw.map((item) => ({ type: item.type, props: item.props ?? {} })) });
    }
    case 'layout.remove':
      return host.layout.remove({ tiles: (args.tiles as string[]) ?? [] });
    case 'layout.setProps':
      return host.layout.setProps({ tile: String(args.tile), props: (args.props as Record<string, unknown>) ?? {} });
    case 'layout.autoLayout':
      host.layout.autoLayout();
      return undefined;
    case 'layout.setMain':
      return host.layout.setMain({ tile: args.tile == null ? null : String(args.tile) });
    case 'layout.move':
      host.layout.move({ tile: String(args.tile), rect: args.rect as CompanionRect });
      return undefined;
    case 'layout.swap':
      host.layout.swap({ a: String(args.a), b: String(args.b) });
      return undefined;
    case 'layout.point':
      return host.layout.point({ tile: args.tile == null ? null : String(args.tile) });

    // Suggestions
    case 'suggestions.add':
      return host.suggestions.add({ key: String(args.key) });
    case 'suggestions.place':
      return host.suggestions.place({
        key: String(args.key),
        targetTileId: String(args.targetTileId),
        mode: args.mode === 'replace' ? 'replace' : 'swap',
      });
    case 'suggestions.dismiss':
      host.suggestions.dismiss();
      return undefined;
    case 'suggestions.highlight':
      host.suggestions.highlight({ key: args.key == null ? null : String(args.key) });
      return undefined;

    // Tile / preview look-ahead approval
    case 'tileLookAhead.approve':
      host.tileLookAhead.approve({ scope: String(args.scope) });
      return undefined;

    // Agent & Palette
    case 'agent.send':
      await handleCompanionSend(String(args.text ?? ''), args.parts as CompanionPromptPart[] | undefined);
      return undefined;
    case 'agent.cancel':
      await stopTurn();
      return undefined;
    case 'palette.act':
      palette.act(Number(args.id));
      return undefined;
    case 'palette.runFix': {
      const id = Number(args.id);
      const entry = usePalette.getState().entries.find((e) => e.id === id);
      if (!entry?.fix || entry.fix.running) return undefined;
      if (fixSurface(entry.fix.command) === 'desktop-handoff') {
        startDesktopHandoff({
          fixId: id,
          command: entry.fix.command,
          label: entry.fix.label,
          detail: fixActiveMessage(entry.fix.command),
          run: () => palette.runFix(id),
        });
        return undefined;
      }
      await palette.runFix(id);
      return undefined;
    }
    case 'palette.dismissFix': {
      const id = Number(args.id);
      const entry = usePalette.getState().entries.find((e) => e.id === id);
      if (!entry?.fix) return undefined;
      if (entry.fix.running) {
        if (fixSurface(entry.fix.command) !== 'desktop-handoff') return undefined;
        // Clear active handoff before closing the desktop panel so no stale 'done' banner appears,
        // and force-dismiss the fix entry so runFix's catch block won't re-attach an error.
        if (desktopHandoff?.state === 'active' || desktopHandoffFixId === id) {
          clearDesktopHandoff();
        }
        palette.dismissFix(id, { force: true });
        if (usePalette.getState().panel != null) palette.closePanel();
        return undefined;
      }
      palette.dismissFix(id);
      return undefined;
    }
    case 'palette.dismissHandoff': {
      const wasActive = desktopHandoff?.state === 'active';
      const activeFixId = desktopHandoffFixId;
      const activeCommand = desktopHandoff?.command ?? null;
      clearDesktopHandoff();
      if (wasActive) {
        if (activeFixId != null) {
          palette.dismissFix(activeFixId, { force: true });
        } else if (activeCommand) {
          const runningMatch = usePalette
            .getState()
            .entries.find((e) => e.fix?.running && e.fix.command === activeCommand);
          if (runningMatch) palette.dismissFix(runningMatch.id, { force: true });
        }
        if (usePalette.getState().panel != null) palette.closePanel();
      }
      return undefined;
    }

    // Spoiler check
    case 'lookAhead.answer': {
      const answer = String(args.answer) as CompanionLookAheadAnswer;
      if (answer !== 'once' && answer !== 'session' && answer !== 'no') {
        throw new Error(`Invalid lookAhead answer: ${answer}`);
      }
      lookAhead.answer(answer);
      return undefined;
    }
    case 'lookAhead.revokeSession':
      lookAhead.revokeSession();
      return undefined;

    // Build mode & health
    case 'build.enter':
      await enterBuild(args.request ? String(args.request) : '');
      return undefined;
    case 'build.acceptOffer': {
      const offer = read().build.offer;
      if (offer) await switchToBuild(offer);
      return undefined;
    }
    case 'build.declineOffer':
      stayInView();
      return undefined;
    case 'build.save':
      await leaveBuild('save');
      return undefined;
    case 'build.undo':
      await leaveBuild('undo');
      return undefined;
    case 'health.attach':
      host.health.attach({ scope: String(args.scope) });
      return undefined;
    case 'health.detach':
      host.health.detach({ scope: String(args.scope) });
      return undefined;
    case 'health.clearAttached':
      host.health.takeAttached();
      return undefined;

    // Session Data SQL (strictly defaults to playhead)
    case 'data.sql': {
      const sql = String(args.sql ?? '');
      const params = Array.isArray(args.params) ? (args.params as Array<string | number | null>) : undefined;
      const asOf: 'playhead' | 'session' = args.asOf === 'session' ? 'session' : 'playhead';
      if (asOf === 'session' && !canQuerySessionAsOf()) {
        throw new Error('Spoiler protection: reading past the playhead is not approved.');
      }
      return host.data.sql({ sql, params, asOf });
    }

    // Catalog
    case 'catalog.seasons':
      return host.catalog.seasons();
    case 'catalog.events':
      return host.catalog.events({ year: Number(args.year) });
    case 'catalog.sessions':
      return host.catalog.sessions({ pageId: Number(args.pageId), year: Number(args.year) });
    case 'catalog.live':
      return host.catalog.live();
    case 'catalog.upcoming':
      return host.catalog.upcoming();

    // TV Mode
    case 'tv.setMode': {
      const next = host.companion.setMode({
        ...(typeof args.tvMode === 'boolean' ? { tvMode: args.tvMode } : {}),
        ...(typeof args.autoTvMode === 'boolean' ? { autoTvMode: args.autoTvMode } : {}),
        ...(typeof args.showStripOnTv === 'boolean' ? { showStripOnTv: args.showStripOnTv } : {}),
      });
      if (next.tvMode) {
        if (usePalette.getState().panel === 'companion') palette.closePanel();
        clearDesktopHandoff();
      }
      return next;
    }

    // Window / Display Routing
    case 'window.moveToDisplay':
      return host.companion.moveToDisplay({
        displayId: Number(args.displayId),
        ...(typeof args.fullscreen === 'boolean' ? { fullscreen: args.fullscreen } : {}),
      });
    case 'window.setFullscreen':
      return host.companion.setFullscreen(Boolean(args.fullscreen));
    case 'window.openDisplaySettings':
      return host.companion.openDisplaySettings();

    default:
      throw new Error(`Unknown companion RPC method: ${String(req.method)}`);
  }
}

/**
 * Starts the desktop renderer's companion bridge: pushes state snapshots/patches to Electron Main
 * and handles incoming authenticated phone RPC requests.
 */
export function startCompanionBridge(): () => void {
  let stopped = false;
  let lastSnapshot: CompanionSnapshot | null = null;
  let throttleTimer: ReturnType<typeof setTimeout> | null = null;
  let prevConnectedCount = read().companion.server.connectedCount;

  const refreshAccount = async () => {
    try {
      const { f1tv, agent } = await host.account.status();
      const next: CompanionAccountState = {
        f1tvSignedIn: Boolean(f1tv.signedIn),
        agentReady: Boolean(agent.ready),
        agentModel: agent.modelName ?? agent.model ?? null,
      };
      if (JSON.stringify(next) !== JSON.stringify(cachedAccount)) {
        cachedAccount = next;
        schedulePush();
      }
    } catch {
      // Account status unavailable (e.g. headless test).
    }
  };

  const flush = () => {
    if (stopped) return;
    if (throttleTimer != null) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
    const next = buildCompanionSnapshot(cachedAccount);
    if (!lastSnapshot) {
      lastSnapshot = next;
      host.companion.pushState(next);
      return;
    }
    const patch = diffCompanionSnapshot(lastSnapshot, next);
    if (!patch) return;
    lastSnapshot = next;
    host.companion.pushPatch(patch);
  };

  const schedulePush = () => {
    if (stopped) return;
    if (!lastSnapshot) {
      flush();
      return;
    }
    const next = buildCompanionSnapshot(cachedAccount);
    const patch = diffCompanionSnapshot(lastSnapshot, next);
    if (!patch) return;
    const keys = Object.keys(patch) as Array<keyof CompanionSnapshot>;
    const clockOnly = keys.every((k) => CLOCK_ONLY_KEYS.has(k));
    if (!clockOnly) {
      if (throttleTimer != null) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
      lastSnapshot = next;
      host.companion.pushPatch(patch);
      return;
    }
    if (throttleTimer == null) {
      throttleTimer = setTimeout(flush, CLOCK_THROTTLE_MS);
    }
  };

  const onLiveChange = () => {
    const { tvMode, server } = read().companion;
    const nextConnected = server.connectedCount;
    // When a phone pairs (0 -> >0) and auto-enters TV Mode, dismiss the `/tv` pairing panel so the TV is unobstructed.
    if (prevConnectedCount === 0 && nextConnected > 0 && tvMode && usePalette.getState().panel === 'companion') {
      palette.closePanel();
    }
    if (tvMode && desktopHandoff !== null) {
      desktopHandoffSeq += 1;
      desktopHandoffFixId = null;
      clearPanelWatch();
      desktopHandoff = null;
    }
    prevConnectedCount = nextConnected;
    schedulePush();
  };

  notifyBridge = flush;
  const offLive = subscribeLive(onLiveChange);
  const offPalette = usePalette.subscribe(schedulePush);
  const offLookAhead = useLookAhead.subscribe(schedulePush);

  const offRpc = host.companion.onRpc((req) => {
    void executeCompanionRpc(req).then(
      (result) => {
        host.companion.rpcResult({ id: req.id, ok: true, result });
        // Push any synchronous state update promptly after an RPC succeeds.
        flush();
      },
      (err: unknown) => {
        const error = err instanceof Error ? err.message : String(err);
        host.companion.rpcResult({ id: req.id, ok: false, error });
      },
    );
  });

  // Push initial full snapshot immediately and refresh account readiness booleans.
  flush();
  void refreshAccount();

  return () => {
    stopped = true;
    if (notifyBridge === flush) notifyBridge = null;
    clearPanelWatch();
    if (throttleTimer != null) clearTimeout(throttleTimer);
    offLive();
    offPalette();
    offLookAhead();
    offRpc();
  };
}
