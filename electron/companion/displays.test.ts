import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { CompanionWindowState } from '../../shared/companion';
import {
  DisplayController,
  MAC_DISPLAY_SETTINGS_URL,
  fitBoundsInWorkArea,
  resolveDisplayLabels,
  type DisplayLike,
  type DisplayRect,
  type PowerSaveBlockerLike,
  type ScreenLike,
  type WindowLike,
} from './displays';

class FakeScreen extends EventEmitter implements ScreenLike {
  displays: DisplayLike[];
  primaryId: number;

  constructor(displays: DisplayLike[], primaryId?: number) {
    super();
    this.displays = displays;
    this.primaryId = primaryId ?? displays[0]?.id ?? 1;
  }

  getAllDisplays(): DisplayLike[] {
    return this.displays;
  }

  getPrimaryDisplay(): DisplayLike {
    return this.displays.find((d) => d.id === this.primaryId) ?? this.displays[0];
  }

  getDisplayMatching(rect: DisplayRect): DisplayLike {
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    const match = this.displays.find(
      (d) => cx >= d.bounds.x && cx <= d.bounds.x + d.bounds.width && cy >= d.bounds.y && cy <= d.bounds.y + d.bounds.height,
    );
    return match ?? this.getPrimaryDisplay();
  }
}

class FakeWindow extends EventEmitter implements WindowLike {
  destroyed = false;
  fullscreen = false;
  maximized = false;
  minimized = false;
  bounds: DisplayRect;
  readonly actions: string[] = [];
  /** When > 0, simulates macOS animated fullscreen transition firing `enter-full-screen` / `leave-full-screen` asynchronously. */
  fullscreenDelayMs = 0;
  /** When true, suppresses emitting fullscreen events so timeout fallback is exercised. */
  suppressFullscreenEvents = false;

  constructor(bounds: DisplayRect) {
    super();
    this.bounds = { ...bounds };
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  isFullScreen(): boolean {
    return this.fullscreen;
  }

  setFullScreen(flag: boolean): void {
    this.actions.push(`setFullScreen(${flag})`);
    if (this.suppressFullscreenEvents) {
      this.fullscreen = flag;
      return;
    }
    const event = flag ? 'enter-full-screen' : 'leave-full-screen';
    if (this.fullscreenDelayMs > 0) {
      setTimeout(() => {
        this.fullscreen = flag;
        this.actions.push(`event:${event}`);
        this.emit(event);
      }, this.fullscreenDelayMs);
    } else {
      this.fullscreen = flag;
      this.actions.push(`event:${event}`);
      this.emit(event);
    }
  }

  isMaximized(): boolean {
    return this.maximized;
  }

  unmaximize(): void {
    this.actions.push('unmaximize');
    this.maximized = false;
  }

  isMinimized(): boolean {
    return this.minimized;
  }

  restore(): void {
    this.actions.push('restore');
    this.minimized = false;
  }

  getBounds(): DisplayRect {
    return { ...this.bounds };
  }

  setBounds(bounds: DisplayRect): void {
    this.actions.push(`setBounds(${bounds.x},${bounds.y},${bounds.width}x${bounds.height})`);
    this.bounds = { ...bounds };
  }

  focus(): void {
    this.actions.push('focus');
  }
}

class FakePowerSaveBlocker implements PowerSaveBlockerLike {
  private nextId = 1;
  private active = new Set<number>();
  readonly startCalls: string[] = [];
  readonly stopCalls: number[] = [];

  start(type: 'prevent-app-suspension' | 'prevent-display-sleep'): number {
    const id = this.nextId++;
    this.active.add(id);
    this.startCalls.push(type);
    return id;
  }

  stop(id: number): void {
    this.stopCalls.push(id);
    this.active.delete(id);
  }

  isStarted(id: number): boolean {
    return this.active.has(id);
  }
}

const MACBOOK: DisplayLike = {
  id: 10,
  label: 'Built-in Retina Display',
  internal: true,
  bounds: { x: 0, y: 0, width: 1512, height: 982 },
  workArea: { x: 0, y: 38, width: 1512, height: 944 },
};

const APPLE_TV: DisplayLike = {
  id: 20,
  label: 'Living Room Apple TV',
  internal: false,
  bounds: { x: 1512, y: 0, width: 1920, height: 1080 },
  workArea: { x: 1512, y: 0, width: 1920, height: 1080 },
};

describe('DisplayController helpers', () => {
  it('generates clean fallback display labels when Electron reports empty strings', () => {
    expect(
      resolveDisplayLabels(
        [
          { id: 1, label: '', internal: true, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 0, width: 1440, height: 900 } },
          { id: 2, label: '   ', internal: false, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, workArea: { x: 1440, y: 0, width: 1920, height: 1080 } },
        ],
        1,
      ),
    ).toEqual(['Built-in Display', 'External Display']);

    expect(
      resolveDisplayLabels(
        [
          { id: 1, label: '', internal: false, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
          { id: 2, label: '', internal: false, bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, workArea: { x: 1920, y: 0, width: 1920, height: 1080 } },
          { id: 3, label: '', internal: false, bounds: { x: 3840, y: 0, width: 3840, height: 2160 }, workArea: { x: 3840, y: 0, width: 3840, height: 2160 } },
        ],
        1,
      ),
    ).toEqual(['Display 1', 'External Display 1', 'External Display 2']);
  });

  it('centers and clamps window bounds inside the target workArea', () => {
    expect(fitBoundsInWorkArea({ x: 0, y: 0, width: 1200, height: 800 }, APPLE_TV.workArea)).toEqual({
      x: 1512 + 360,
      y: 140,
      width: 1200,
      height: 800,
    });
    expect(fitBoundsInWorkArea({ x: 0, y: 0, width: 3840, height: 2160 }, MACBOOK.workArea)).toEqual({
      x: 0,
      y: 38,
      width: 1512,
      height: 944,
    });
  });
});

describe('DisplayController', () => {
  it('reports displays, primary/internal/current flags, fullscreen, platform, and awakeHeld in getState()', () => {
    const screen = new FakeScreen([MACBOOK, APPLE_TV], MACBOOK.id);
    const win = new FakeWindow({ x: 100, y: 100, width: 1200, height: 700 });
    const blocker = new FakePowerSaveBlocker();
    const controller = new DisplayController({
      screen,
      powerSaveBlocker: blocker,
      shell: { openExternal: vi.fn(async () => {}) },
      getWindow: () => win,
      platform: 'darwin',
    });

    expect(controller.getState()).toEqual({
      fullscreen: false,
      displayId: MACBOOK.id,
      platform: 'darwin',
      awakeHeld: false,
      displays: [
        { id: 10, label: 'Built-in Retina Display', width: 1512, height: 982, primary: true, internal: true, current: true },
        { id: 20, label: 'Living Room Apple TV', width: 1920, height: 1080, primary: false, internal: false, current: false },
      ],
    });
    controller.dispose();
  });

  it('handles the macOS fullscreen quirk: exits fullscreen, waits for leave-full-screen, moves bounds, then re-enters fullscreen', async () => {
    const screen = new FakeScreen([MACBOOK, APPLE_TV], MACBOOK.id);
    const win = new FakeWindow({ x: 0, y: 0, width: 1512, height: 982 });
    win.fullscreen = true;
    win.fullscreenDelayMs = 20;

    const emitted: CompanionWindowState[] = [];
    const controller = new DisplayController({
      screen,
      powerSaveBlocker: new FakePowerSaveBlocker(),
      shell: { openExternal: vi.fn(async () => {}) },
      getWindow: () => win,
      onStateChange: (state) => emitted.push(state),
      platform: 'darwin',
      fullscreenTransitionTimeoutMs: 500,
    });

    const res = await controller.moveToDisplay({ displayId: APPLE_TV.id, fullscreen: true });

    expect(res.ok).toBe(true);
    expect(res.window.displayId).toBe(APPLE_TV.id);
    expect(res.window.fullscreen).toBe(true);
    expect(res.window.displays.find((d) => d.id === APPLE_TV.id)?.current).toBe(true);

    // Crucial ordering: leave-full-screen MUST complete before setBounds, which MUST happen before re-entering fullscreen
    expect(win.actions).toEqual([
      'setFullScreen(false)',
      'event:leave-full-screen',
      'setBounds(1512,0,1920x1080)',
      'setFullScreen(true)',
      'event:enter-full-screen',
      'focus',
    ]);
    expect(emitted.at(-1)).toMatchObject({ displayId: APPLE_TV.id, fullscreen: true });
    controller.dispose();
  });

  it('falls back cleanly after timeout if leave-full-screen never fires', async () => {
    const screen = new FakeScreen([MACBOOK, APPLE_TV], MACBOOK.id);
    const win = new FakeWindow({ x: 0, y: 0, width: 1512, height: 982 });
    win.fullscreen = true;
    win.suppressFullscreenEvents = true;

    const controller = new DisplayController({
      screen,
      powerSaveBlocker: new FakePowerSaveBlocker(),
      shell: { openExternal: vi.fn(async () => {}) },
      getWindow: () => win,
      platform: 'darwin',
      fullscreenTransitionTimeoutMs: 30,
    });

    const res = await controller.moveToDisplay({ displayId: APPLE_TV.id, fullscreen: false });
    expect(res.ok).toBe(true);
    expect(res.window.displayId).toBe(APPLE_TV.id);
    expect(res.window.fullscreen).toBe(false);
    // Explicitly fullscreen: false -> must NOT re-enter fullscreen after moving
    expect(win.actions).toContain('setFullScreen(false)');
    expect(win.actions).not.toContain('setFullScreen(true)');
    controller.dispose();
  });

  it('moves a non-fullscreen window cleanly into target workArea and optionally enters fullscreen', async () => {
    const screen = new FakeScreen([MACBOOK, APPLE_TV], MACBOOK.id);
    const win = new FakeWindow({ x: 100, y: 100, width: 1200, height: 700 });
    win.maximized = true;

    const controller = new DisplayController({
      screen,
      powerSaveBlocker: new FakePowerSaveBlocker(),
      shell: { openExternal: vi.fn(async () => {}) },
      getWindow: () => win,
      platform: 'darwin',
    });

    // Windowed move to Apple TV
    const windowedRes = await controller.moveToDisplay({ displayId: APPLE_TV.id });
    expect(windowedRes.ok).toBe(true);
    expect(windowedRes.window.displayId).toBe(APPLE_TV.id);
    expect(windowedRes.window.fullscreen).toBe(false);
    expect(win.maximized).toBe(false);
    expect(win.bounds).toEqual({ x: 1512 + 360, y: 190, width: 1200, height: 700 });

    // Already on Apple TV -> requesting fullscreen toggles fullscreen without moving bounds
    win.actions.length = 0;
    const fsRes = await controller.moveToDisplay({ displayId: APPLE_TV.id, fullscreen: true });
    expect(fsRes.ok).toBe(true);
    expect(fsRes.window.fullscreen).toBe(true);
    expect(win.actions).toEqual(['setFullScreen(true)', 'event:enter-full-screen', 'focus']);

    // Unknown display returns ok: false without modifying window
    const missingRes = await controller.moveToDisplay({ displayId: 999 });
    expect(missingRes.ok).toBe(false);
    expect(missingRes.window.displayId).toBe(APPLE_TV.id);
    controller.dispose();
  });

  it('toggles fullscreen via setFullscreen and emits live state updates', async () => {
    const screen = new FakeScreen([MACBOOK], MACBOOK.id);
    const win = new FakeWindow({ x: 100, y: 100, width: 1200, height: 700 });
    const emitted: CompanionWindowState[] = [];
    const controller = new DisplayController({
      screen,
      powerSaveBlocker: new FakePowerSaveBlocker(),
      shell: { openExternal: vi.fn(async () => {}) },
      getWindow: () => win,
      onStateChange: (s) => emitted.push(s),
    });

    const onRes = await controller.setFullscreen(true);
    expect(onRes).toMatchObject({ ok: true, window: { fullscreen: true } });
    expect(emitted.at(-1)?.fullscreen).toBe(true);

    const offRes = await controller.setFullscreen(false);
    expect(offRes).toMatchObject({ ok: true, window: { fullscreen: false } });
    expect(emitted.at(-1)?.fullscreen).toBe(false);
    controller.dispose();
  });

  it('idempotently starts/stops powerSaveBlocker and always releases on dispose()', () => {
    const screen = new FakeScreen([MACBOOK], MACBOOK.id);
    const win = new FakeWindow({ x: 100, y: 100, width: 1200, height: 700 });
    const blocker = new FakePowerSaveBlocker();
    const emitted: CompanionWindowState[] = [];
    const controller = new DisplayController({
      screen,
      powerSaveBlocker: blocker,
      shell: { openExternal: vi.fn(async () => {}) },
      getWindow: () => win,
      onStateChange: (s) => emitted.push(s),
    });

    expect(controller.setKeepAwake(true)).toEqual({ awakeHeld: true });
    expect(controller.setKeepAwake(true)).toEqual({ awakeHeld: true }); // idempotent
    expect(blocker.startCalls).toEqual(['prevent-display-sleep']);
    expect(emitted.at(-1)?.awakeHeld).toBe(true);

    expect(controller.setKeepAwake(false)).toEqual({ awakeHeld: false });
    expect(controller.setKeepAwake(false)).toEqual({ awakeHeld: false }); // idempotent
    expect(blocker.stopCalls).toEqual([1]);
    expect(emitted.at(-1)?.awakeHeld).toBe(false);

    // Re-acquire and verify dispose() stops the blocker
    expect(controller.setKeepAwake(true)).toEqual({ awakeHeld: true });
    expect(blocker.startCalls).toEqual(['prevent-display-sleep', 'prevent-display-sleep']);
    controller.dispose();
    expect(blocker.stopCalls).toEqual([1, 2]);
    expect(blocker.isStarted(2)).toBe(false);
  });

  it('opens macOS Display Settings only on darwin', async () => {
    const openExternal = vi.fn(async () => {});
    const mac = new DisplayController({
      screen: new FakeScreen([MACBOOK], MACBOOK.id),
      powerSaveBlocker: new FakePowerSaveBlocker(),
      shell: { openExternal },
      getWindow: () => null,
      platform: 'darwin',
    });
    expect(await mac.openDisplaySettings()).toEqual({ ok: true });
    expect(openExternal).toHaveBeenCalledWith(MAC_DISPLAY_SETTINGS_URL);
    mac.dispose();

    const linux = new DisplayController({
      screen: new FakeScreen([MACBOOK], MACBOOK.id),
      powerSaveBlocker: new FakePowerSaveBlocker(),
      shell: { openExternal },
      getWindow: () => null,
      platform: 'linux',
    });
    expect(await linux.openDisplaySettings()).toEqual({ ok: false });
    expect(openExternal).toHaveBeenCalledTimes(1);
    linux.dispose();
  });

  it('emits live updates on screen display-added/removed and debounced window moved events', async () => {
    const screen = new FakeScreen([MACBOOK], MACBOOK.id);
    const win = new FakeWindow({ x: 100, y: 100, width: 1200, height: 700 });
    const emitted: CompanionWindowState[] = [];
    const controller = new DisplayController({
      screen,
      powerSaveBlocker: new FakePowerSaveBlocker(),
      shell: { openExternal: vi.fn(async () => {}) },
      getWindow: () => win,
      onStateChange: (s) => emitted.push(s),
      boundsDebounceMs: 25,
    });
    emitted.length = 0;

    // Hot-plug Apple TV
    screen.displays = [MACBOOK, APPLE_TV];
    screen.emit('display-added');
    expect(emitted).toHaveLength(1);
    expect(emitted[0].displays.map((d) => d.id)).toEqual([10, 20]);

    // Drag window onto Apple TV (rapid bursts debounced into 1 emit)
    win.bounds = { x: 1600, y: 100, width: 1200, height: 700 };
    win.emit('moved');
    win.emit('moved');
    win.emit('resized');
    expect(emitted).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 50));
    expect(emitted).toHaveLength(2);
    expect(emitted[1].displayId).toBe(APPLE_TV.id);

    // Unplug Apple TV
    screen.displays = [MACBOOK];
    screen.emit('display-removed');
    expect(emitted).toHaveLength(3);
    expect(emitted[2].displays.map((d) => d.id)).toEqual([10]);

    // Dispose detaches listeners so further events do not emit
    controller.dispose();
    screen.displays = [MACBOOK, APPLE_TV];
    screen.emit('display-added');
    expect(emitted).toHaveLength(3);
  });
});
