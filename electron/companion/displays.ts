/**
 * Living-room Display Routing, Fullscreen control, and Keep-Awake (powerSaveBlocker)
 * for OMFV Remote TV Mode and the Phone Companion.
 *
 * Designed with injectable Electron primitives so every display-routing path
 * (including the macOS fullscreen-exit -> move -> fullscreen-enter sequence)
 * is deterministically unit-testable without a live GUI.
 */
import type { CompanionDisplay, CompanionWindowState } from '../../shared/companion';

export const MAC_DISPLAY_SETTINGS_URL = 'x-apple.systempreferences:com.apple.Displays-Settings.extension';

const DEFAULT_FULLSCREEN_TIMEOUT_MS = 600;
const DEFAULT_BOUNDS_DEBOUNCE_MS = 120;

export interface DisplayRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DisplayLike {
  id: number;
  label?: string;
  internal?: boolean;
  bounds: DisplayRect;
  workArea: DisplayRect;
}

export type ScreenEventName = 'display-added' | 'display-removed' | 'display-metrics-changed';

export interface ScreenLike {
  getAllDisplays(): DisplayLike[];
  getPrimaryDisplay(): DisplayLike;
  getDisplayMatching(rect: DisplayRect): DisplayLike;
  on(event: ScreenEventName, listener: (...args: unknown[]) => void): unknown;
  off?(event: ScreenEventName, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: ScreenEventName, listener: (...args: unknown[]) => void): unknown;
}

export interface WindowLike {
  isDestroyed(): boolean;
  isFullScreen(): boolean;
  setFullScreen(flag: boolean): void;
  isMaximized?(): boolean;
  unmaximize?(): void;
  isMinimized?(): boolean;
  restore?(): void;
  getBounds(): DisplayRect;
  setBounds(bounds: DisplayRect, animate?: boolean): void;
  focus?(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface PowerSaveBlockerLike {
  start(type: 'prevent-app-suspension' | 'prevent-display-sleep'): number;
  stop(id: number): void;
  isStarted(id: number): boolean;
}

export interface ShellLike {
  openExternal(url: string): Promise<void>;
}

export interface DisplayControllerOptions {
  screen: ScreenLike;
  powerSaveBlocker: PowerSaveBlockerLike;
  shell: ShellLike;
  getWindow: () => WindowLike | null;
  onStateChange?: (state: CompanionWindowState) => void;
  platform?: string;
  /** Timeout fallback when waiting for Electron's `enter-full-screen` / `leave-full-screen` events. */
  fullscreenTransitionTimeoutMs?: number;
  /** Debounce delay for window `moved` / `resized` / `move` / `resize` events. */
  boundsDebounceMs?: number;
}

function detachListener<E extends string>(
  emitter: {
    off?: (event: E, listener: (...args: unknown[]) => void) => unknown;
    removeListener?: (event: E, listener: (...args: unknown[]) => void) => unknown;
  },
  event: E,
  listener: (...args: unknown[]) => void,
): void {
  if (typeof emitter.off === 'function') emitter.off(event, listener);
  else if (typeof emitter.removeListener === 'function') emitter.removeListener(event, listener);
}

/** Centers `current` within `workArea`, clamping width/height so the window fits cleanly inside the target display. */
export function fitBoundsInWorkArea(current: DisplayRect, workArea: DisplayRect): DisplayRect {
  const targetW = Math.max(1, Math.round(workArea.width));
  const targetH = Math.max(1, Math.round(workArea.height));
  const width = current.width > 0 ? Math.min(Math.round(current.width), targetW) : targetW;
  const height = current.height > 0 ? Math.min(Math.round(current.height), targetH) : targetH;
  const x = Math.round(workArea.x + (targetW - width) / 2);
  const y = Math.round(workArea.y + (targetH - height) / 2);
  return { x, y, width, height };
}

/** Produces a clean human-readable display label when Electron reports an empty label string. */
export function resolveDisplayLabels(displays: DisplayLike[], primaryId: number | null): string[] {
  const unnamedExternalIds = displays
    .filter((d) => !(d.label && d.label.trim()) && !d.internal && d.id !== primaryId)
    .map((d) => d.id);

  return displays.map((d, index) => {
    const trimmed = d.label?.trim();
    if (trimmed) return trimmed;
    if (d.internal) return 'Built-in Display';
    if (d.id !== primaryId) {
      if (unnamedExternalIds.length <= 1) return 'External Display';
      const extIndex = unnamedExternalIds.indexOf(d.id) + 1;
      return `External Display ${extIndex}`;
    }
    return `Display ${index + 1}`;
  });
}

function sameWindowState(a: CompanionWindowState | null, b: CompanionWindowState): boolean {
  if (!a) return false;
  if (
    a.fullscreen !== b.fullscreen ||
    a.displayId !== b.displayId ||
    a.platform !== b.platform ||
    a.awakeHeld !== b.awakeHeld ||
    a.displays.length !== b.displays.length
  ) {
    return false;
  }
  for (let i = 0; i < a.displays.length; i++) {
    const da = a.displays[i];
    const db = b.displays[i];
    if (
      da.id !== db.id ||
      da.label !== db.label ||
      da.width !== db.width ||
      da.height !== db.height ||
      da.primary !== db.primary ||
      da.internal !== db.internal ||
      da.current !== db.current
    ) {
      return false;
    }
  }
  return true;
}

const SCREEN_EVENTS: readonly ScreenEventName[] = ['display-added', 'display-removed', 'display-metrics-changed'];
const WINDOW_FULLSCREEN_EVENTS = ['enter-full-screen', 'leave-full-screen'] as const;
const WINDOW_BOUNDS_EVENTS = ['moved', 'resized', 'move', 'resize'] as const;

export class DisplayController {
  private readonly screen: ScreenLike;
  private readonly powerSaveBlocker: PowerSaveBlockerLike;
  private readonly shell: ShellLike;
  private readonly getWindow: () => WindowLike | null;
  private readonly onStateChange: (state: CompanionWindowState) => void;
  private readonly platform: string;
  private readonly fullscreenTransitionTimeoutMs: number;
  private readonly boundsDebounceMs: number;

  private blockerId: number | null = null;
  private attachedWin: WindowLike | null = null;
  private boundsTimer: ReturnType<typeof setTimeout> | null = null;
  private lastEmitted: CompanionWindowState | null = null;
  private disposed = false;
  private pendingOp: Promise<unknown> = Promise.resolve();

  private readonly onScreenEvent = () => {
    this.emitIfChanged();
  };

  private readonly onWindowFullscreenEvent = () => {
    this.emitIfChanged();
  };

  private readonly onWindowBoundsEvent = () => {
    if (this.disposed) return;
    if (this.boundsTimer) clearTimeout(this.boundsTimer);
    this.boundsTimer = setTimeout(() => {
      this.boundsTimer = null;
      this.emitIfChanged();
    }, this.boundsDebounceMs);
    this.boundsTimer.unref?.();
  };

  private readonly onWindowClosed = () => {
    this.detachWindow();
    this.emitIfChanged();
  };

  constructor(options: DisplayControllerOptions) {
    this.screen = options.screen;
    this.powerSaveBlocker = options.powerSaveBlocker;
    this.shell = options.shell;
    this.getWindow = options.getWindow;
    this.onStateChange = options.onStateChange ?? (() => {});
    this.platform = options.platform ?? process.platform;
    this.fullscreenTransitionTimeoutMs = options.fullscreenTransitionTimeoutMs ?? DEFAULT_FULLSCREEN_TIMEOUT_MS;
    this.boundsDebounceMs = options.boundsDebounceMs ?? DEFAULT_BOUNDS_DEBOUNCE_MS;

    for (const event of SCREEN_EVENTS) {
      this.screen.on(event, this.onScreenEvent);
    }

    const initialWin = this.activeWindow();
    if (initialWin) {
      this.attachWindow(initialWin);
    }
  }

  /** Attaches fullscreen & move/resize listeners to the active BrowserWindow. */
  attachWindow(win: WindowLike): void {
    if (this.disposed) return;
    if (this.attachedWin === win) return;
    this.detachWindow();
    if (win.isDestroyed()) return;
    this.attachedWin = win;
    for (const event of WINDOW_FULLSCREEN_EVENTS) {
      win.on(event, this.onWindowFullscreenEvent);
    }
    for (const event of WINDOW_BOUNDS_EVENTS) {
      win.on(event, this.onWindowBoundsEvent);
    }
    win.on('closed', this.onWindowClosed);
    this.emitIfChanged();
  }

  /** Current snapshot of all displays, active window display, fullscreen status, platform, and keep-awake status. */
  getState(): CompanionWindowState {
    const win = this.activeWindow();
    const rawDisplays = this.safeAllDisplays();
    const primaryId = this.safePrimaryDisplayId(rawDisplays);
    const currentDisplayId = win ? this.currentDisplayId(win, rawDisplays) : null;
    const labels = resolveDisplayLabels(rawDisplays, primaryId);

    const displays: CompanionDisplay[] = rawDisplays.map((d, i) => ({
      id: d.id,
      label: labels[i],
      width: Math.round(d.bounds?.width ?? d.workArea.width),
      height: Math.round(d.bounds?.height ?? d.workArea.height),
      primary: primaryId !== null && d.id === primaryId,
      internal: Boolean(d.internal),
      current: currentDisplayId !== null && d.id === currentDisplayId,
    }));

    return {
      fullscreen: win ? win.isFullScreen() : false,
      displayId: currentDisplayId,
      displays,
      platform: this.platform,
      awakeHeld: this.isAwakeHeld(),
    };
  }

  /**
   * Moves the app window to `displayId`, optionally toggling fullscreen.
   *
   * On macOS, Electron cannot move a native fullscreen Space window across displays directly.
   * When currently fullscreen on a different display, we exit fullscreen first, wait for
   * `leave-full-screen` (with a short timeout fallback), reposition cleanly into the target
   * display's `workArea`, and then re-enter fullscreen unless `fullscreen === false`.
   */
  moveToDisplay(opts: { displayId: number; fullscreen?: boolean }): Promise<{ ok: boolean; window: CompanionWindowState }> {
    return this.enqueue(async () => {
      const win = this.activeWindow();
      if (!win) return { ok: false, window: this.getState() };

      const displays = this.safeAllDisplays();
      const target = displays.find((d) => d.id === opts.displayId);
      if (!target) return { ok: false, window: this.getState() };

      const currentId = this.currentDisplayId(win, displays);
      const wasFullscreen = win.isFullScreen();

      if (currentId === target.id) {
        if (typeof opts.fullscreen === 'boolean' && opts.fullscreen !== wasFullscreen) {
          await this.applyFullscreen(win, opts.fullscreen);
        }
        win.focus?.();
        const state = this.emitIfChanged();
        return { ok: true, window: state };
      }

      if (wasFullscreen) {
        await this.applyFullscreen(win, false);
      }

      if (win.isDestroyed()) return { ok: false, window: this.getState() };

      if (win.isMinimized?.()) win.restore?.();
      if (win.isMaximized?.()) win.unmaximize?.();

      const shouldEnterFullscreen = wasFullscreen ? opts.fullscreen !== false : opts.fullscreen === true;
      const targetBounds = shouldEnterFullscreen
        ? {
            x: Math.round(target.workArea.x),
            y: Math.round(target.workArea.y),
            width: Math.max(1, Math.round(target.workArea.width)),
            height: Math.max(1, Math.round(target.workArea.height)),
          }
        : fitBoundsInWorkArea(win.getBounds(), target.workArea);

      win.setBounds(targetBounds);

      if (shouldEnterFullscreen) {
        await this.applyFullscreen(win, true);
      }

      if (!win.isDestroyed()) win.focus?.();
      const state = this.emitIfChanged();
      return { ok: true, window: state };
    });
  }

  /** Toggles native fullscreen on the main window and emits updated state. */
  setFullscreen(fullscreen: boolean): Promise<{ ok: boolean; window: CompanionWindowState }> {
    return this.enqueue(async () => {
      const win = this.activeWindow();
      if (!win) return { ok: false, window: this.getState() };
      if (win.isFullScreen() !== fullscreen) {
        await this.applyFullscreen(win, fullscreen);
      }
      const state = this.emitIfChanged();
      return { ok: true, window: state };
    });
  }

  /** Idempotently acquires or releases Electron's `prevent-display-sleep` powerSaveBlocker. */
  setKeepAwake(active: boolean): { awakeHeld: boolean } {
    if (this.disposed && active) {
      return { awakeHeld: false };
    }
    if (active) {
      if (!this.isAwakeHeld()) {
        this.blockerId = this.powerSaveBlocker.start('prevent-display-sleep');
        this.emitIfChanged();
      }
    } else if (this.blockerId !== null) {
      const id = this.blockerId;
      this.blockerId = null;
      try {
        if (this.powerSaveBlocker.isStarted(id)) {
          this.powerSaveBlocker.stop(id);
        }
      } catch {
        // Ignore already-stopped blocker during shutdown
      }
      this.emitIfChanged();
    }
    return { awakeHeld: this.isAwakeHeld() };
  }

  /** Opens macOS System Settings -> Displays so the user can extend to Apple TV / AirPlay. */
  async openDisplaySettings(): Promise<{ ok: boolean }> {
    if (this.platform !== 'darwin') return { ok: false };
    try {
      await this.shell.openExternal(MAC_DISPLAY_SETTINGS_URL);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  /** Releases any active powerSaveBlocker and removes all Electron screen/window listeners. Safe to call repeatedly. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.boundsTimer) {
      clearTimeout(this.boundsTimer);
      this.boundsTimer = null;
    }
    if (this.blockerId !== null) {
      const id = this.blockerId;
      this.blockerId = null;
      try {
        if (this.powerSaveBlocker.isStarted(id)) {
          this.powerSaveBlocker.stop(id);
        }
      } catch {
        // Ignore shutdown errors
      }
    }
    this.detachWindow();
    for (const event of SCREEN_EVENTS) {
      detachListener(this.screen, event, this.onScreenEvent);
    }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.pendingOp.catch(() => undefined).then(fn);
    this.pendingOp = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private activeWindow(): WindowLike | null {
    const win = this.getWindow() ?? this.attachedWin;
    if (!win || win.isDestroyed()) return null;
    return win;
  }

  private isAwakeHeld(): boolean {
    if (this.blockerId === null) return false;
    try {
      return this.powerSaveBlocker.isStarted(this.blockerId);
    } catch {
      return false;
    }
  }

  private safeAllDisplays(): DisplayLike[] {
    try {
      return this.screen.getAllDisplays() ?? [];
    } catch {
      return [];
    }
  }

  private safePrimaryDisplayId(displays: DisplayLike[]): number | null {
    try {
      const primary = this.screen.getPrimaryDisplay();
      if (primary && typeof primary.id === 'number') return primary.id;
    } catch {
      // Fallback below
    }
    return displays[0]?.id ?? null;
  }

  private currentDisplayId(win: WindowLike, displays: DisplayLike[]): number | null {
    if (displays.length === 0) return null;
    try {
      const matched = this.screen.getDisplayMatching(win.getBounds());
      if (matched && typeof matched.id === 'number') return matched.id;
    } catch {
      // Fallback below
    }
    return displays[0]?.id ?? null;
  }

  private detachWindow(): void {
    const win = this.attachedWin;
    if (!win) return;
    this.attachedWin = null;
    for (const event of WINDOW_FULLSCREEN_EVENTS) {
      detachListener(win, event, this.onWindowFullscreenEvent);
    }
    for (const event of WINDOW_BOUNDS_EVENTS) {
      detachListener(win, event, this.onWindowBoundsEvent);
    }
    detachListener(win, 'closed', this.onWindowClosed);
  }

  private applyFullscreen(win: WindowLike, target: boolean): Promise<void> {
    if (win.isDestroyed()) return Promise.resolve();
    const expectedEvent = target ? 'enter-full-screen' : 'leave-full-screen';
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        detachListener(win, expectedEvent, onEvent);
        resolve();
      };
      const onEvent = () => done();
      const timer = setTimeout(done, this.fullscreenTransitionTimeoutMs);
      timer.unref?.();

      win.once(expectedEvent, onEvent);
      win.setFullScreen(target);
    });
  }

  private emitIfChanged(): CompanionWindowState {
    const state = this.getState();
    if (!this.disposed && !sameWindowState(this.lastEmitted, state)) {
      this.lastEmitted = state;
      this.onStateChange(state);
    }
    return state;
  }
}
