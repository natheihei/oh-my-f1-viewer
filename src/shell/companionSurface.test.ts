import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMMAND_SURFACE,
  COMPANION_SNAPSHOT_KEYS,
  PANEL_SURFACE,
  commandPolicy,
  commandSurface,
  fixActiveMessage,
  fixBusyLabel,
  fixHandoffReason,
  fixSurface,
  isPhoneCommand,
} from '../../shared/companionSurface';
import type { PalettePanel } from './palette';

vi.mock('shaka-player/dist/shaka-player.compiled-es2021', () => ({ default: {} }));
vi.mock('gridstack', () => ({ GridStack: {} }));

const { SLASH_COMMANDS } = await import('./commands');
const { buildCompanionSnapshot, resetCompanionBridgeState } = await import('./companionBridge');
const { shouldHidePaletteInTvMode } = await import('./CommandPalette');
const { usePalette } = await import('./palette');
const { resetCompanionState } = await import('../host/companion');

describe('shared/companionSurface policy', () => {
  beforeEach(() => {
    resetCompanionState();
    resetCompanionBridgeState();
    usePalette.setState({ open: true, busy: false, entries: [], panel: null, unread: false, summoned: 0 });
  });

  afterEach(() => {
    resetCompanionState();
    resetCompanionBridgeState();
    usePalette.setState({ open: true, busy: false, entries: [], panel: null, unread: false, summoned: 0 });
  });

  it('declares an explicit companion surface for every slash command in SLASH_COMMANDS (and no stale entries)', () => {
    const commandNames = SLASH_COMMANDS.map((c) => c.name).sort();
    const declaredNames = Object.keys(COMMAND_SURFACE).sort();
    expect(declaredNames).toEqual(commandNames);

    for (const name of commandNames) {
      const policy = COMMAND_SURFACE[name];
      expect(['mirrored', 'desktop-handoff', 'desktop-only']).toContain(policy.surface);
      if (policy.surface !== 'mirrored') {
        expect(policy.reason?.trim().length ?? 0).toBeGreaterThan(0);
      }
      if (policy.surface === 'desktop-handoff') {
        expect(policy.busyLabel?.trim().length ?? 0).toBeGreaterThan(0);
        expect(policy.activeMessage?.trim().length ?? 0).toBeGreaterThan(0);
      }
    }
  });

  it('declares every desktop PalettePanel as desktop-only in PANEL_SURFACE', () => {
    // Compile-time check: adding a new member to PalettePanel requires updating PANEL_SURFACE.
    const panels: Record<PalettePanel, 'desktop-only'> = {
      agent: PANEL_SURFACE.agent,
      background: PANEL_SURFACE.background,
      companion: PANEL_SURFACE.companion,
    };
    expect(panels).toEqual({
      agent: 'desktop-only',
      background: 'desktop-only',
      companion: 'desktop-only',
    });
    expect(PANEL_SURFACE.usage).toBe('desktop-only');
  });

  it('classifies commands and fixes cleanly via helper functions', () => {
    expect(isPhoneCommand('/build')).toBe(true);
    expect(isPhoneCommand('/auto-layout')).toBe(true);
    expect(isPhoneCommand('/close-session')).toBe(true);
    expect(isPhoneCommand('/tv')).toBe(true);
    expect(isPhoneCommand('/companion')).toBe(true);
    expect(isPhoneCommand('/reload-events')).toBe(true);
    expect(isPhoneCommand('/version')).toBe(true);

    expect(commandSurface('/login-f1tv')).toBe('desktop-handoff');
    expect(commandSurface('/settings-agent')).toBe('desktop-handoff');
    expect(commandSurface('/settings-background')).toBe('desktop-handoff');
    expect(commandSurface('/settings-usage')).toBe('desktop-handoff');
    expect(isPhoneCommand('/login-f1tv')).toBe(false);
    expect(isPhoneCommand('/settings-agent')).toBe(false);

    expect(commandSurface('/logout-f1tv')).toBe('desktop-only');
    expect(commandSurface('/reset-onboarding')).toBe('desktop-only');
    expect(commandSurface('/whats-new')).toBe('desktop-only');
    expect(commandSurface('/about')).toBe('desktop-only');
    expect(commandSurface('/help')).toBe('desktop-only');

    // Case-insensitive and safe fallback for unknown commands
    expect(commandSurface(' /SETTINGS-AGENT ')).toBe('desktop-handoff');
    expect(commandPolicy('/nonexistent-command').surface).toBe('desktop-only');

    // Fix surface, reasons, busy labels & active messages
    expect(fixSurface('/reload-events')).toBe('mirrored');
    expect(fixHandoffReason('/reload-events')).toBeUndefined();
    expect(fixSurface('/settings-agent')).toBe('desktop-handoff');
    expect(fixHandoffReason('/settings-agent')).toContain('PC');
    expect(fixBusyLabel('/settings-agent')).toBe('Open on PC — finish there…');
    expect(fixActiveMessage('/settings-agent')).toBe(
      'Agent settings are open on your PC. Finish signing in or choosing a model on your PC to continue.',
    );
    expect(fixSurface('/login-f1tv')).toBe('desktop-handoff');
    expect(fixHandoffReason('/login-f1tv')).toContain('PC');
    expect(fixBusyLabel('/login-f1tv')).toBe('Open on PC — sign in there…');
    expect(fixActiveMessage('/login-f1tv')).toBe(
      'F1 TV sign-in opened on your PC. Finish signing in on your PC to continue.',
    );
    expect(fixBusyLabel('/settings-background')).toBe('Open on PC…');
    expect(fixActiveMessage('/settings-background')).toContain('Background settings are open on your PC');
    expect(fixBusyLabel('/settings-usage')).toBe('Open on PC…');
    expect(fixActiveMessage('/settings-usage')).toContain('Usage settings are open on your PC');
  });

  it('keeps COMPANION_SNAPSHOT_KEYS aligned with buildCompanionSnapshot and free of credentials', () => {
    const snap = buildCompanionSnapshot();
    const actualKeys = Object.keys(snap).sort();
    const allowlistKeys = [...COMPANION_SNAPSHOT_KEYS].sort();
    expect(actualKeys).toEqual(allowlistKeys);

    const forbidden = /token|cookie|password|secret|apikey|credential|server|pairing|url/i;
    for (const key of COMPANION_SNAPSHOT_KEYS) {
      expect(forbidden.test(key)).toBe(false);
    }
  });

  it('never hides any open desktop panel behind Remote TV Mode in CommandPalette', () => {
    // Without a panel, TV Mode suppresses the desktop command palette completely.
    expect(shouldHidePaletteInTvMode(true, null)).toBe(true);
    expect(shouldHidePaletteInTvMode(false, null)).toBe(false);

    // With ANY desktop panel open, CommandPalette must remain visible even if tvMode is true.
    for (const panel of ['companion', 'agent', 'background'] as const) {
      expect(shouldHidePaletteInTvMode(true, panel)).toBe(false);
      expect(shouldHidePaletteInTvMode(false, panel)).toBe(false);
    }
  });
});
