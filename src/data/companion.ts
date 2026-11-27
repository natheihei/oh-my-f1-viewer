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
};
