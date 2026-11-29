import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionInfo } from '../../shared/api';

vi.mock('shaka-player/dist/shaka-player.compiled-es2021', () => ({ default: {} }));
vi.mock('gridstack', () => ({ GridStack: {} }));

const {
  buildCompanionSnapshot,
  diffCompanionSnapshot,
  executeCompanionRpc,
  resetCompanionBridgeState,
  serializeCommands,
  serializePaletteEntry,
  startCompanionBridge,
} = await import('./companionBridge');
const { CompanionPanelView } = await import('./CompanionPanel');
const { companionLink } = await import('../data/companion');
const { host } = await import('../host');
const { agentFix, eventsFix, f1tvFix } = await import('./fixes');
const { palette, usePalette } = await import('./palette');
const { useLookAhead } = await import('./lookAhead');
const { useSession } = await import('../data/session');
const { useBuild } = await import('../host/build');
const { useMods } = await import('../host/mods');
const { useTileLookAhead } = await import('../host/lookAhead');
const { applyServerInfo, applyWindowState, resetCompanionState, useCompanion } = await import('../host/companion');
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
    resetCompanionBridgeState();
    layout.clear();
    useSession.setState({ session: SESSION, channels: [], streams: {}, audioVideoId: null, volume: 0.8 });
    usePalette.setState({ open: true, busy: false, entries: [], panel: null, unread: false, summoned: 0 });
    useLookAhead.setState({ asking: false, sessionAllowed: null });
    useBuild.setState({ active: false, changes: [], enteredAtSec: null, offer: null });
    useMods.setState({ list: [] });
    useTileLookAhead.setState({ approved: {} });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetCompanionState();
    resetCompanionBridgeState();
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

  it('includes window state in snapshots/patches and routes display & fullscreen RPCs', async () => {
    const initial = buildCompanionSnapshot();
    expect(initial.window).toEqual({
      fullscreen: false,
      displayId: null,
      displays: [],
      platform: '',
      awakeHeld: false,
    });

    const nextWindow = {
      fullscreen: true,
      displayId: 2,
      displays: [
        { id: 1, label: 'MacBook Pro', width: 1512, height: 982, primary: true, internal: true, current: false },
        { id: 2, label: 'Living Room Apple TV', width: 1920, height: 1080, primary: false, internal: false, current: true },
      ],
      platform: 'darwin',
      awakeHeld: true,
    };
    applyWindowState(nextWindow);
    const updated = buildCompanionSnapshot();
    const patch = diffCompanionSnapshot(initial, updated);
    expect(patch).not.toBeNull();
    expect(Object.keys(patch!)).toEqual(['window']);
    expect(patch!.window).toEqual(nextWindow);

    const moveSpy = vi.spyOn(companionLink, 'moveToDisplay').mockResolvedValue({ ok: true, window: nextWindow });
    const fsSpy = vi.spyOn(companionLink, 'setFullscreen').mockResolvedValue({ ok: true, window: { ...nextWindow, fullscreen: false } });
    const settingsSpy = vi.spyOn(companionLink, 'openDisplaySettings').mockResolvedValue({ ok: true });

    const moveRes = await executeCompanionRpc({
      id: 'w-1',
      method: 'window.moveToDisplay',
      args: { displayId: 2, fullscreen: true },
    });
    expect(moveSpy).toHaveBeenCalledWith({ displayId: 2, fullscreen: true });
    expect(moveRes).toEqual({ ok: true, window: nextWindow });

    const fsRes = await executeCompanionRpc({
      id: 'w-2',
      method: 'window.setFullscreen',
      args: { fullscreen: false },
    });
    expect(fsSpy).toHaveBeenCalledWith(false);
    expect(fsRes).toEqual({ ok: true, window: { ...nextWindow, fullscreen: false } });

    const settingsRes = await executeCompanionRpc({
      id: 'w-3',
      method: 'window.openDisplaySettings',
      args: {},
    });
    expect(settingsSpy).toHaveBeenCalledTimes(1);
    expect(settingsRes).toEqual({ ok: true });
  });

  it('renders TV Display controls, keep-awake status, and Display Settings button in CompanionPanel', () => {
    applyWindowState({
      fullscreen: true,
      displayId: 2,
      displays: [
        { id: 1, label: 'MacBook Pro', width: 1512, height: 982, primary: true, internal: true, current: false },
        { id: 2, label: 'Living Room Apple TV', width: 1920, height: 1080, primary: false, internal: false, current: true },
      ],
      platform: 'darwin',
      awakeHeld: true,
    });

    const html = renderToStaticMarkup(
      createElement(CompanionPanelView, { companion: useCompanion.getState(), onClose: () => undefined }),
    );
    expect(html).toContain('data-testid="tv-fullscreen-toggle"');
    expect(html).toContain('data-testid="tv-awake-status"');
    expect(html).toContain('data-testid="tv-display-settings"');
    expect(html).toContain('Living Room Apple TV');
    expect(html).toContain('1920×1080');
    expect(html).toContain('Screen Mirroring');
  });

  it('filters mirrored phone commands and annotates serialized fixes with surface and handoffReason', () => {
    const cmds = serializeCommands();
    const names = cmds.map((c) => c.name);
    expect(names).toEqual(['/build', '/auto-layout', '/close-session', '/tv', '/companion', '/reload-events', '/version']);
    expect(cmds.every((c) => c.surface === 'mirrored')).toBe(true);
    expect(names).not.toContain('/login-f1tv');
    expect(names).not.toContain('/settings-agent');
    expect(names).not.toContain('/settings-background');
    expect(names).not.toContain('/settings-usage');
    expect(names).not.toContain('/logout-f1tv');
    expect(names).not.toContain('/reset-onboarding');
    expect(names).not.toContain('/whats-new');
    expect(names).not.toContain('/about');
    expect(names).not.toContain('/help');

    const agentId = palette.pushFix('OpenAI token expired.', agentFix('connect'));
    const f1Id = palette.pushFix('F1 TV sign-in expired.', f1tvFix('expired'));
    const eventsId = palette.pushFix("Couldn't load events.", eventsFix());

    const byId = (id: number) => serializePaletteEntry(usePalette.getState().entries.find((e) => e.id === id)!);
    expect(byId(agentId).fix?.surface).toBe('desktop-handoff');
    expect(byId(agentId).fix?.handoffReason).toContain('PC');
    expect(byId(f1Id).fix?.surface).toBe('desktop-handoff');
    expect(byId(f1Id).fix?.handoffReason).toContain('PC');
    expect(byId(eventsId).fix?.surface).toBe('mirrored');
    expect(byId(eventsId).fix?.handoffReason).toBeUndefined();
  });

  it('hands off desktop-handoff fixes from TV Mode, transitions to done when panel closes, and clears on Resume TV Mode', async () => {
    vi.spyOn(host.agent, 'status').mockResolvedValue({
      ready: true,
      modelName: 'gpt-5',
      model: 'gpt-5',
      provider: 'openai',
      thinking: 'medium',
      providers: [],
    } as never);

    host.companion.setMode({ tvMode: true });
    expect(useCompanion.getState().tvMode).toBe(true);

    const fixId = palette.pushFix('OpenAI token expired.', agentFix('connect'));
    await executeCompanionRpc({ id: 'fix-agent', method: 'palette.runFix', args: { id: fixId } });

    // Desktop immediately exits TV Mode, opens agent settings visibly, and broadcasts active handoff.
    expect(useCompanion.getState().tvMode).toBe(false);
    expect(usePalette.getState().panel).toBe('agent');
    const activeSnap = buildCompanionSnapshot();
    expect(activeSnap.desktopHandoff).toMatchObject({
      state: 'active',
      command: '/settings-agent',
      label: 'Connect again',
      detail: 'Agent settings are open on your PC. Finish signing in or choosing a model on your PC to continue.',
      wasTvMode: true,
    });

    // Closing the desktop panel finishes the fix and transitions phone banner to 'done'.
    palette.closePanel();
    await vi.waitFor(() => {
      expect(buildCompanionSnapshot().desktopHandoff?.state).toBe('done');
    });
    expect(buildCompanionSnapshot().desktopHandoff?.wasTvMode).toBe(true);

    // Resuming TV Mode from the phone clears the handoff banner automatically.
    await executeCompanionRpc({ id: 'resume-tv', method: 'tv.setMode', args: { tvMode: true } });
    expect(useCompanion.getState().tvMode).toBe(true);
    expect(buildCompanionSnapshot().desktopHandoff).toBeNull();
  });

  it('dismisses an idle fix cleanly on phone and pushes a palette patch immediately', async () => {
    const pushPatchSpy = vi.spyOn(host.companion, 'pushPatch');
    const stop = startCompanionBridge();
    try {
      const fixId = palette.pushFix('OpenAI token expired.', agentFix('connect'));
      pushPatchSpy.mockClear();

      await executeCompanionRpc({ id: 'dismiss-idle', method: 'palette.dismissFix', args: { id: fixId } });

      const entry = usePalette.getState().entries.find((e) => e.id === fixId);
      expect(entry).toEqual({ id: fixId, role: 'error', text: 'OpenAI token expired. /settings-agent fixes it.' });
      expect(pushPatchSpy).toHaveBeenCalled();
      const lastPatch = pushPatchSpy.mock.calls.at(-1)?.[0];
      expect(lastPatch?.palette?.entries.find((e) => e.id === fixId)?.fix).toBeUndefined();
    } finally {
      stop();
    }
  });

  it('cancelling an active desktop-handoff fix via palette.dismissFix closes panel, clears handoff, and prevents stale error or done banner', async () => {
    vi.spyOn(host.agent, 'status').mockResolvedValue({
      ready: false,
      modelName: null,
      model: null,
      provider: null,
      thinking: 'medium',
      providers: [],
    } as never);

    host.companion.setMode({ tvMode: true });
    const fixId = palette.pushFix('OpenAI token expired.', agentFix('connect'));
    await executeCompanionRpc({ id: 'fix-agent', method: 'palette.runFix', args: { id: fixId } });

    expect(usePalette.getState().panel).toBe('agent');
    expect(usePalette.getState().entries.find((e) => e.id === fixId)?.fix?.running).toBe(true);
    expect(buildCompanionSnapshot().desktopHandoff?.state).toBe('active');

    // Phone taps Cancel on the running fix card.
    await executeCompanionRpc({ id: 'cancel-fix', method: 'palette.dismissFix', args: { id: fixId } });

    // Panel closed immediately, handoff cleared, fix dismissed.
    expect(usePalette.getState().panel).toBeNull();
    expect(buildCompanionSnapshot().desktopHandoff).toBeNull();
    expect(usePalette.getState().entries.find((e) => e.id === fixId)).toEqual({
      id: fixId,
      role: 'error',
      text: 'OpenAI token expired. /settings-agent fixes it.',
    });

    // Let agentFix's post-panelClosed rejection settle and confirm neither an error fix nor a stale 'done' banner resurfaces.
    await new Promise((r) => setTimeout(r, 10));
    expect(buildCompanionSnapshot().desktopHandoff).toBeNull();
    expect(usePalette.getState().entries.find((e) => e.id === fixId)).toEqual({
      id: fixId,
      role: 'error',
      text: 'OpenAI token expired. /settings-agent fixes it.',
    });
  });

  it('cancelling an active desktop-handoff fix via palette.dismissHandoff closes panel, clears handoff, and dismisses the running fix', async () => {
    vi.spyOn(host.agent, 'status').mockResolvedValue({
      ready: false,
      modelName: null,
      model: null,
      provider: null,
      thinking: 'medium',
      providers: [],
    } as never);

    host.companion.setMode({ tvMode: true });
    const fixId = palette.pushFix('OpenAI token expired.', agentFix('connect'));
    await executeCompanionRpc({ id: 'fix-agent', method: 'palette.runFix', args: { id: fixId } });

    expect(usePalette.getState().panel).toBe('agent');
    expect(buildCompanionSnapshot().desktopHandoff?.state).toBe('active');

    // Phone taps "Cancel & Close on PC" on the active handoff banner.
    await executeCompanionRpc({ id: 'cancel-handoff', method: 'palette.dismissHandoff', args: {} });

    expect(usePalette.getState().panel).toBeNull();
    expect(buildCompanionSnapshot().desktopHandoff).toBeNull();
    expect(usePalette.getState().entries.find((e) => e.id === fixId)).toEqual({
      id: fixId,
      role: 'error',
      text: 'OpenAI token expired. /settings-agent fixes it.',
    });

    // Wait for runFix's catch path to settle — must not resurface error or stale 'done' banner.
    await new Promise((r) => setTimeout(r, 10));
    expect(buildCompanionSnapshot().desktopHandoff).toBeNull();
    expect(usePalette.getState().entries.find((e) => e.id === fixId)).toEqual({
      id: fixId,
      role: 'error',
      text: 'OpenAI token expired. /settings-agent fixes it.',
    });
  });

  it('runs mirrored fixes without exiting TV Mode and supports dismissing handoff banners', async () => {
    vi.spyOn(host.catalog, 'loadIndex').mockResolvedValue({ state: 'ready', error: null, seasons: [] } as never);
    host.companion.setMode({ tvMode: true });

    const eventsId = palette.pushFix("Couldn't load F1 TV's events.", eventsFix());
    await executeCompanionRpc({ id: 'fix-events', method: 'palette.runFix', args: { id: eventsId } });
    expect(useCompanion.getState().tvMode).toBe(true);
    expect(buildCompanionSnapshot().desktopHandoff).toBeNull();

    // Manual desktop-handoff slash command (`/settings-agent`) exits TV Mode and tracks panel close.
    await executeCompanionRpc({ id: 'cmd-agent', method: 'agent.send', args: { text: '/settings-agent' } });
    expect(useCompanion.getState().tvMode).toBe(false);
    expect(usePalette.getState().panel).toBe('agent');
    expect(buildCompanionSnapshot().desktopHandoff?.state).toBe('active');

    // Dismissing an active handoff clears the banner and closes the open desktop panel.
    await executeCompanionRpc({ id: 'dismiss-h', method: 'palette.dismissHandoff', args: {} });
    expect(buildCompanionSnapshot().desktopHandoff).toBeNull();
    expect(usePalette.getState().panel).toBeNull();
  });

  it('handles manually typed desktop-only slash commands on the phone without running them', async () => {
    const logoutSpy = vi.spyOn(host.account, 'logout').mockResolvedValue(undefined);
    host.companion.setMode({ tvMode: true });

    await executeCompanionRpc({ id: 'cmd-logout', method: 'agent.send', args: { text: '/logout-f1tv' } });
    expect(logoutSpy).not.toHaveBeenCalled();
    expect(useCompanion.getState().tvMode).toBe(true);
    const last = usePalette.getState().entries.at(-1);
    expect(last?.role).toBe('system');
    expect(last?.text).toContain('/logout-f1tv runs on your PC');

    // Aliases of desktop-only commands (e.g. `/wtf` -> `/help`) also report the desktop-only note instead of unknown command.
    await executeCompanionRpc({ id: 'cmd-wtf', method: 'agent.send', args: { text: '/wtf' } });
    const wtfEntry = usePalette.getState().entries.at(-1);
    expect(wtfEntry?.role).toBe('system');
    expect(wtfEntry?.text).toContain('/wtf runs on your PC');
    expect(wtfEntry?.text).toContain('Help and feedback links open in the browser on your PC.');
  });
});
