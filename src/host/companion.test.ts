import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompanionServerInfo } from '../../shared/companion';

vi.mock('shaka-player/dist/shaka-player.compiled-es2021', () => ({ default: {} }));
vi.mock('gridstack', () => ({ GridStack: {} }));

const { applyServerInfo, applyWindowState, companionOps, resetCompanionState, TV_SCALE, tvStateOf, useCompanion } = await import('./companion');
const { companionLink } = await import('../data/companion');
const { findCaptureTarget } = await import('./picture');
const { layout, useLayout } = await import('../layout/store');
const { suggestionOps, useSuggestions } = await import('./suggestions');
const { componentOps } = await import('./components');
const { read } = await import('./live');
const Type = (await import('typebox')).default;

const serverInfo = (overrides: Partial<CompanionServerInfo> = {}): CompanionServerInfo => ({
  running: true,
  port: 18780,
  url: 'http://192.168.1.50:18780/?token=abc',
  urls: ['http://192.168.1.50:18780/?token=abc', 'http://127.0.0.1:18780/?token=abc'],
  qrSvg: '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
  connectedCount: 0,
  error: null,
  ...overrides,
});

describe('companion host state & TV mode', () => {
  beforeEach(() => {
    resetCompanionState();
    layout.clear();
    useSuggestions.setState({ items: [], highlight: null, drop: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetCompanionState();
    layout.clear();
  });

  it('scales layout and updates tvScale when TV Mode is toggled', () => {
    expect(read().tvScale).toBe(1);
    expect(useLayout.getState().scale).toBe(1);

    const on = companionOps.setMode({ tvMode: true });
    expect(on.tvMode).toBe(true);
    expect(read().tvScale).toBe(TV_SCALE);
    expect(useLayout.getState().scale).toBe(TV_SCALE);

    const off = companionOps.setMode({ tvMode: false });
    expect(off.tvMode).toBe(false);
    expect(read().tvScale).toBe(1);
    expect(useLayout.getState().scale).toBe(1);
  });

  it('auto-enters TV Mode on first phone connection when autoTvMode is enabled', () => {
    applyServerInfo(serverInfo({ connectedCount: 0 }));
    expect(useCompanion.getState().tvMode).toBe(false);

    // First phone connects -> auto-enters TV Mode.
    applyServerInfo(serverInfo({ connectedCount: 1 }));
    expect(useCompanion.getState().tvMode).toBe(true);
    expect(tvStateOf().connectedCount).toBe(1);

    // User explicitly exits TV Mode while phone remains connected -> stays off on further updates.
    companionOps.setMode({ tvMode: false });
    applyServerInfo(serverInfo({ connectedCount: 2 }));
    expect(useCompanion.getState().tvMode).toBe(false);
  });

  it('does not auto-enter TV Mode when autoTvMode is disabled', () => {
    companionOps.setMode({ autoTvMode: false });
    applyServerInfo(serverInfo({ connectedCount: 0 }));
    applyServerInfo(serverInfo({ connectedCount: 1 }));
    expect(useCompanion.getState().tvMode).toBe(false);
  });

  it('toggles showStripOnTv independently of tvMode', () => {
    const state = companionOps.setMode({ showStripOnTv: true });
    expect(state.showStripOnTv).toBe(true);
    expect(state.tvMode).toBe(false);
  });

  it('places suggestions onto a target tile via swap and replace', () => {
    componentOps.register({
      components: [
        {
          name: 'test_tile',
          title: 'Test',
          description: 'Test tile',
          args: Type.Object({ id: Type.String() }),
          spec: (props) => ({ key: `test:${String(props.id)}`, label: `Test ${String(props.id)}` }),
          View: () => null,
        },
      ],
    });
    const t1 = layout.add({ type: 'test_tile', key: 'test:1', label: 'Test 1', props: { id: '1' } });
    const t2 = layout.add({ type: 'test_tile', key: 'test:2', label: 'Test 2', props: { id: '2' } });

    suggestionOps.offer({ items: [{ type: 'test_tile', props: { id: '3' } }] });
    expect(suggestionOps.place({ key: 'test:3', targetTileId: t1, mode: 'replace' })).toBe(true);
    expect(layout.tiles().find((t) => t.id === t1)?.component.key).toBe('test:3');
    expect(useSuggestions.getState().items).toHaveLength(0);

    suggestionOps.offer({ items: [{ type: 'test_tile', props: { id: '4' } }] });
    expect(suggestionOps.place({ key: 'test:4', targetTileId: t2, mode: 'swap' })).toBe(true);
    const t4 = layout.tiles().find((t) => t.component.key === 'test:4')!;
    const t2After = layout.tiles().find((t) => t.id === t2)!;
    // t4 took t2's column (middle, x=8) and t2 moved to the newly added right column (x=16).
    expect(t4.x).toBeLessThan(t2After.x);
    expect(layout.snapshot().manual).toBe(true);
  });

  it('findCaptureTarget finds a non-zero staged draft element for look_at in TV mode', () => {
    const stagedEl = { getBoundingClientRect: () => ({ width: 420, height: 260 }) } as unknown as Element;
    const prevDoc = (globalThis as { document?: unknown }).document;
    const prevCss = (globalThis as { CSS?: unknown }).CSS;
    (globalThis as { CSS?: unknown }).CSS = { escape: (s: string) => s };
    (globalThis as { document?: unknown }).document = {
      querySelectorAll: (sel: string) => (sel === '[data-draft-type="my_mod"]' ? [stagedEl] : []),
    };
    try {
      expect(findCaptureTarget('my_mod')).toBe(stagedEl);
      expect(findCaptureTarget('missing_mod')).toBeNull();
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
      (globalThis as { CSS?: unknown }).CSS = prevCss;
    }
  });

  it('automatically acquires and releases Mac keep-awake when tvMode transitions', async () => {
    const keepAwakeSpy = vi
      .spyOn(companionLink, 'setKeepAwake')
      .mockImplementation(async (active) => ({ awakeHeld: active }));

    companionOps.setMode({ tvMode: true });
    expect(keepAwakeSpy).toHaveBeenCalledWith(true);
    await Promise.resolve();
    expect(read().companion.window.awakeHeld).toBe(true);

    // Repeating tvMode: true does not re-invoke setKeepAwake.
    companionOps.setMode({ tvMode: true });
    expect(keepAwakeSpy).toHaveBeenCalledTimes(1);

    companionOps.setMode({ tvMode: false });
    expect(keepAwakeSpy).toHaveBeenLastCalledWith(false);
    await Promise.resolve();
    expect(read().companion.window.awakeHeld).toBe(false);

    // Auto-entering TV Mode on first phone connect also engages keep-awake.
    applyServerInfo(serverInfo({ connectedCount: 0 }));
    applyServerInfo(serverInfo({ connectedCount: 1 }));
    expect(keepAwakeSpy).toHaveBeenLastCalledWith(true);
    await Promise.resolve();
    expect(read().companion.window.awakeHeld).toBe(true);
  });

  it('stores windowState updates and delegates display routing & fullscreen ops to companionLink', async () => {
    const sampleWindow = {
      fullscreen: true,
      displayId: 2,
      displays: [
        { id: 1, label: 'Built-in Retina', width: 1512, height: 982, primary: true, internal: true, current: false },
        { id: 2, label: 'Apple TV', width: 1920, height: 1080, primary: false, internal: false, current: true },
      ],
      platform: 'darwin',
      awakeHeld: true,
    };

    applyWindowState(sampleWindow);
    expect(read().companion.window).toEqual(sampleWindow);

    const moveSpy = vi.spyOn(companionLink, 'moveToDisplay').mockResolvedValue({
      ok: true,
      window: { ...sampleWindow, fullscreen: false },
    });
    const fsSpy = vi.spyOn(companionLink, 'setFullscreen').mockResolvedValue({
      ok: true,
      window: { ...sampleWindow, fullscreen: true },
    });
    const settingsSpy = vi.spyOn(companionLink, 'openDisplaySettings').mockResolvedValue({ ok: true });

    const moved = await companionOps.moveToDisplay({ displayId: 2, fullscreen: false });
    expect(moveSpy).toHaveBeenCalledWith({ displayId: 2, fullscreen: false });
    expect(moved.ok).toBe(true);
    expect(read().companion.window.fullscreen).toBe(false);

    const fs = await companionOps.setFullscreen(true);
    expect(fsSpy).toHaveBeenCalledWith(true);
    expect(fs.window.fullscreen).toBe(true);
    expect(read().companion.window.fullscreen).toBe(true);

    expect(await companionOps.openDisplaySettings()).toEqual({ ok: true });
    expect(settingsSpy).toHaveBeenCalledTimes(1);
  });
});
