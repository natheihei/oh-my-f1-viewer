/**
 * The renderer's only bridge to Electron Main's LAN companion server (`window.omfv.companion`).
 * Respects layer boundaries: only `src/data` may reference `window.omfv`.
 */
import type {
  CompanionRpcRequest,
  CompanionRpcResponse,
  CompanionServerInfo,
  CompanionSnapshot,
  CompanionSnapshotPatch,
  CompanionWindowState,
} from '../../shared/companion';

export const OFFLINE_COMPANION_SERVER: CompanionServerInfo = {
  running: false,
  port: null,
  url: null,
  urls: [],
  qrSvg: null,
  connectedCount: 0,
  error: null,
};

export const DEFAULT_WINDOW_STATE: CompanionWindowState = {
  fullscreen: false,
  displayId: null,
  displays: [],
  platform: '',
  awakeHeld: false,
};

const api = () => (globalThis as { window?: Window }).window?.omfv?.companion;

export const companionLink = {
  available: (): boolean => api() != null,
  status: async (): Promise<CompanionServerInfo> => {
    const link = api();
    if (!link) return OFFLINE_COMPANION_SERVER;
    return link.status();
  },
  onStatus: (cb: (info: CompanionServerInfo) => void): (() => void) => {
    const link = api();
    if (!link) return () => {};
    return link.onStatus(cb);
  },
  regenerateToken: async (): Promise<CompanionServerInfo> => {
    const link = api();
    if (!link) return OFFLINE_COMPANION_SERVER;
    return link.regenerateToken();
  },
  pushState: (snapshot: CompanionSnapshot): void => {
    api()?.pushState(snapshot);
  },
  pushPatch: (patch: CompanionSnapshotPatch): void => {
    api()?.pushPatch(patch);
  },
  onRpc: (cb: (req: CompanionRpcRequest) => void): (() => void) => {
    const link = api();
    if (!link) return () => {};
    return link.onRpc(cb);
  },
  rpcResult: (res: CompanionRpcResponse): void => {
    api()?.rpcResult(res);
  },
  windowState: async (): Promise<CompanionWindowState> => {
    const link = api();
    if (!link) return DEFAULT_WINDOW_STATE;
    return link.windowState();
  },
  onWindowState: (cb: (state: CompanionWindowState) => void): (() => void) => {
    const link = api();
    if (!link) return () => {};
    return link.onWindowState(cb);
  },
  moveToDisplay: async (opts: {
    displayId: number;
    fullscreen?: boolean;
  }): Promise<{ ok: boolean; window: CompanionWindowState }> => {
    const link = api();
    if (!link) return { ok: false, window: DEFAULT_WINDOW_STATE };
    return link.moveToDisplay(opts);
  },
  setFullscreen: async (fullscreen: boolean): Promise<{ ok: boolean; window: CompanionWindowState }> => {
    const link = api();
    if (!link) return { ok: false, window: DEFAULT_WINDOW_STATE };
    return link.setFullscreen(fullscreen);
  },
  setKeepAwake: async (active: boolean): Promise<{ awakeHeld: boolean }> => {
    const link = api();
    if (!link) return { awakeHeld: false };
    return link.setKeepAwake(active);
  },
  openDisplaySettings: async (): Promise<{ ok: boolean }> => {
    const link = api();
    if (!link) return { ok: false };
    return link.openDisplaySettings();
  },
};
