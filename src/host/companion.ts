/**
 * Remote TV Mode and LAN Phone Companion host state & operations.
 *
 * Owns the TV Mode flags (`tvMode`, `autoTvMode`, `showStripOnTv`), keeps the DOM `[data-tv-mode]`
 * attribute and layout scale (`layout.setScale`) in sync, auto-enters TV Mode when a phone connects
 * (when `autoTvMode` is enabled), and wraps `companionLink` for the shell bridge and `/tv` panel.
 */
import { create } from 'zustand';
import type {
  CompanionRpcRequest,
  CompanionRpcResponse,
  CompanionServerInfo,
  CompanionSnapshot,
  CompanionSnapshotPatch,
  CompanionTvState,
} from '../../shared/companion';
import { companionLink, OFFLINE_COMPANION_SERVER } from '../data/companion';
import { savedState } from '../data/savedState';
import { layout } from '../layout/store';

/**
 * 10-foot TV UI scale factor. Keeps tile headers, Canvas 2D charts, timing-tower rows, and auto-layout
 * `size.min` legible at 1080p60 4:2:0 (AirPlay Extended Display / HDMI / Moonlight).
 */
export const TV_SCALE = 1.35;

const AUTO_TV_KEY = 'companion.autoTvMode';
const SHOW_STRIP_KEY = 'companion.showStripOnTv';

export interface CompanionView {
  server: CompanionServerInfo;
  tvMode: boolean;
  autoTvMode: boolean;
  showStripOnTv: boolean;
}

const INITIAL: CompanionView = {
  server: OFFLINE_COMPANION_SERVER,
  tvMode: false,
  autoTvMode: true,
  showStripOnTv: false,
};

export const useCompanion = create<CompanionView>(() => ({ ...INITIAL }));

/** Projects the host companion state into the protocol's `CompanionTvState`. */
export function tvStateOf(state: CompanionView = useCompanion.getState()): CompanionTvState {
  return {
    tvMode: state.tvMode,
    autoTvMode: state.autoTvMode,
    showStripOnTv: state.showStripOnTv,
    connectedCount: state.server.connectedCount,
  };
}

/** Syncs the document's `data-tv-mode` attribute and layout scale with the current `tvMode`. */
export function applyTvModeEffects(tvMode: boolean = useCompanion.getState().tvMode): void {
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.dataset.tvMode = tvMode ? 'true' : 'false';
  }
  layout.setScale(tvMode ? TV_SCALE : 1);
}

/** Applies a fresh `CompanionServerInfo` from Main, auto-entering TV Mode on first phone connect if enabled. */
export function applyServerInfo(info: CompanionServerInfo): void {
  const prev = useCompanion.getState();
  const justConnected = prev.server.connectedCount === 0 && info.connectedCount > 0;
  const nextTvMode = justConnected && prev.autoTvMode ? true : prev.tvMode;
  useCompanion.setState({ server: info, tvMode: nextTvMode });
  if (nextTvMode !== prev.tvMode) applyTvModeEffects(nextTvMode);
}

/** Restores persisted companion preferences (`autoTvMode`, `showStripOnTv`) from `savedState`. */
export function restoreCompanionPrefs(): void {
  const autoTvMode = savedState.get(AUTO_TV_KEY);
  const showStripOnTv = savedState.get(SHOW_STRIP_KEY);
  useCompanion.setState((s) => ({
    autoTvMode: typeof autoTvMode === 'boolean' ? autoTvMode : s.autoTvMode,
    showStripOnTv: typeof showStripOnTv === 'boolean' ? showStripOnTv : s.showStripOnTv,
  }));
}

export const companionOps = {
  /** Updates TV Mode and companion display preferences, returning the resulting `CompanionTvState`. */
  setMode(opts: { tvMode?: boolean; autoTvMode?: boolean; showStripOnTv?: boolean }): CompanionTvState {
    const prev = useCompanion.getState();
    const nextTvMode = typeof opts.tvMode === 'boolean' ? opts.tvMode : prev.tvMode;
    const nextAutoTv = typeof opts.autoTvMode === 'boolean' ? opts.autoTvMode : prev.autoTvMode;
    const nextShowStrip = typeof opts.showStripOnTv === 'boolean' ? opts.showStripOnTv : prev.showStripOnTv;

    if (nextAutoTv !== prev.autoTvMode) savedState.set(AUTO_TV_KEY, nextAutoTv);
    if (nextShowStrip !== prev.showStripOnTv) savedState.set(SHOW_STRIP_KEY, nextShowStrip);

    useCompanion.setState({
      tvMode: nextTvMode,
      autoTvMode: nextAutoTv,
      showStripOnTv: nextShowStrip,
    });
    if (nextTvMode !== prev.tvMode) applyTvModeEffects(nextTvMode);
    return tvStateOf();
  },
  /** Rotates the companion secret token in Main (immediately disconnecting old phone sessions). */
  async regenerateToken(): Promise<CompanionServerInfo> {
    const info = await companionLink.regenerateToken();
    applyServerInfo(info);
    return info;
  },
  /** Fetches the latest pairing URL, QR SVG, and connected count from Main. */
  async refreshStatus(): Promise<CompanionServerInfo> {
    const info = await companionLink.status();
    applyServerInfo(info);
    return info;
  },
  /** Starts following Main's companion server status and applies persisted preferences. */
  start(): () => void {
    restoreCompanionPrefs();
    applyTvModeEffects(useCompanion.getState().tvMode);
    const offStatus = companionLink.onStatus(applyServerInfo);
    void companionOps.refreshStatus().catch((e) => console.warn('[companion] status failed', e));
    return () => {
      offStatus();
    };
  },
  pushState: (snapshot: CompanionSnapshot): void => companionLink.pushState(snapshot),
  pushPatch: (patch: CompanionSnapshotPatch): void => companionLink.pushPatch(patch),
  onRpc: (cb: (req: CompanionRpcRequest) => void): (() => void) => companionLink.onRpc(cb),
  rpcResult: (res: CompanionRpcResponse): void => companionLink.rpcResult(res),
};

/** Resets companion store state (intended for unit tests). */
export function resetCompanionState(): void {
  useCompanion.setState({ ...INITIAL });
  applyTvModeEffects(false);
}
