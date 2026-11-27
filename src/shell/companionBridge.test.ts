import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionInfo } from '../../shared/api';

vi.mock('shaka-player/dist/shaka-player.compiled-es2021', () => ({ default: {} }));
vi.mock('gridstack', () => ({ GridStack: {} }));

const { buildCompanionSnapshot, diffCompanionSnapshot, executeCompanionRpc, serializePaletteEntry, startCompanionBridge } = await import('./companionBridge');
const { palette, usePalette } = await import('./palette');
const { useLookAhead } = await import('./lookAhead');
const { useSession } = await import('../data/session');
const { useBuild } = await import('../host/build');
const { useMods } = await import('../host/mods');
const { useTileLookAhead } = await import('../host/lookAhead');
const { applyServerInfo, resetCompanionState, useCompanion } = await import('../host/companion');
const { layout } = await import('../layout/store');

const SESSION: SessionInfo = {
  contentId: 42,
  title: 'Test Race',
  type: 'race',
  year: 2025,
  startMs: null,
  endMs: null,
  meetingKey: '1',
  sessionKey: '2',
  hasOnboards: true,
  series: 'F1',
  status: 'replay',
};

describe('companionBridge snapshots & security/spoiler invariants', () => {
  beforeEach(() => {
    resetCompanionState();
    layout.clear();
    useSession.setState({ session: SESSION, channels: [], streams: {}, audioVideoId: null, volume: 0.8 });
    usePalette.setState({ open: true, busy: false, entries: [], panel: null, unread: false, summoned: 0 });
    useLookAhead.setState({ asking: false, sessionAllowed: null });
    useBuild.setState({ active: false, changes: [], enteredAtSec: null, offer: null });
    useMods.setState({ list: [] });
    useTileLookAhead.setState({ approved: {} });
  });

  afterEach(() => {
    resetCompanionState();
    useSession.setState({ session: null, channels: [] });
    layout.clear();
  });

  it('strips functions from palette entries and maps mod URLs to authenticated HTTP paths', () => {
    const id = palette.push('system', 'Returned', { label: 'back to 01:00', run: () => undefined });
    const serialized = serializePaletteEntry(usePalette.getState().entries.find((e) => e.id === id)!);
    expect(serialized.actionLabel).toBe('back to 01:00');
    expect('action' in serialized).toBe(false);

    useMods.setState({
      list: [{ name: 'my_mod', state: 'ready', version: 3, url: 'omfv-mod://my_mod/main.js?v=3', error: null }],
    });
    const snap = buildCompanionSnapshot({ f1tvSignedIn: true, agentReady: true, agentModel: 'test-model' });
    expect(snap.mods[0].url).toBe('/mods/my_mod/main.js?v=3');
    // Pairing URL / token never appear in snapshots.
    expect('server' in snap).toBe(false);
    expect('url' in snap.tv).toBe(false);
    expect(snap.lookAhead).toEqual({ asking: false, sessionAllowed: false });
  });

  it('computes minimal snapshot patches only for changed keys', () => {
    const a = buildCompanionSnapshot();
    useCompanion.setState({ showStripOnTv: true });
    const b = buildCompanionSnapshot();
    const patch = diffCompanionSnapshot(a, b);
    expect(patch).not.toBeNull();
    expect(Object.keys(patch!)).toEqual(['tv']);
    expect(patch!.tv?.showStripOnTv).toBe(true);
    expect(diffCompanionSnapshot(b, b)).toBeNull();
  });

  it('enforces spoiler protection on data.sql: rejects unapproved asOf="session"', async () => {
    await expect(
      executeCompanionRpc({ id: 'sql-1', method: 'data.sql', args: { sql: 'SELECT 1', asOf: 'session' } }),
    ).rejects.toThrow(/Spoiler protection/);
  });

  it('routes tv.setMode, tileLookAhead.approve, and /tv slash command RPCs', async () => {
    const tv = (await executeCompanionRpc({
      id: 'tv-1',
      method: 'tv.setMode',
      args: { tvMode: true, showStripOnTv: true },
    })) as { tvMode: boolean; showStripOnTv: boolean };
    expect(tv.tvMode).toBe(true);
    expect(tv.showStripOnTv).toBe(true);

    await executeCompanionRpc({
      id: 'la-1',
      method: 'tileLookAhead.approve',
      args: { scope: 'preview:mod:1' },
    });
    expect(useTileLookAhead.getState().approved['preview:mod:1']).toBe(true);

    await executeCompanionRpc({
      id: 'cmd-1',
      method: 'agent.send',
      args: { text: '/tv off' },
    });
    expect(useCompanion.getState().tvMode).toBe(false);
  });

  it('auto-closes the /tv pairing panel when a phone connects or enables TV Mode via RPC', async () => {
    const stop = startCompanionBridge();
    try {
      // Case (a): user opens /tv, phone pairs (0 -> 1) and auto-enters TV Mode -> panel closes.
      palette.openPanel('companion');
      expect(usePalette.getState().panel).toBe('companion');
      applyServerInfo({
        running: true,
        port: 18780,
        url: 'http://192.168.1.50:18780/?token=abc',
        urls: ['http://192.168.1.50:18780/?token=abc'],
        qrSvg: '<svg/>',
        connectedCount: 1,
        error: null,
      });
      expect(useCompanion.getState().tvMode).toBe(true);
      expect(usePalette.getState().panel).toBeNull();

      // Re-opening /tv manually while already connected stays open.
      palette.openPanel('companion');
      expect(usePalette.getState().panel).toBe('companion');

      // Case (b): phone toggles TV Mode ON via RPC while /tv panel is open -> panel closes.
      await executeCompanionRpc({ id: 'tv-on', method: 'tv.setMode', args: { tvMode: true } });
      expect(usePalette.getState().panel).toBeNull();
    } finally {
      stop();
    }
  });

  it('rejects unknown RPC methods cleanly', async () => {
    await expect(
      executeCompanionRpc({ id: 'bad-1', method: 'unknown.method' as never }),
    ).rejects.toThrow(/Unknown companion RPC method/);
  });
});
