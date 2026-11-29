/**
 * Companion Surface Policy — single source of truth for what crosses between Desktop OMFV
 * and the LAN Phone Companion.
 *
 * Every slash command, desktop palette panel, and snapshot field has an explicit policy here.
 * `src/shell/companionSurface.test.ts` fails CI if any slash command in `SLASH_COMMANDS` or
 * desktop panel in `PalettePanel` is added without declaring its companion surface.
 *
 * Security & spoiler invariants:
 * - Credentials, F1 TV cookies/tokens, AI provider OAuth tokens/API keys, and pairing secrets
 *   NEVER belong in `COMPANION_SNAPSHOT_KEYS`.
 * - Commands that perform browser sign-in, OAuth callbacks, or API key entry stay on the PC
 *   (`desktop-handoff` or `desktop-only`).
 */
import type { CompanionSnapshot } from './companion';

/**
 * Where a desktop capability lives relative to the LAN Phone Companion:
 * - `mirrored`: runs cleanly from the phone without leaving Remote TV Mode (offered in the phone `/` picker).
 * - `desktop-handoff`: must be completed on the PC (e.g. OAuth login, API keys, F1 TV sign-in window, desktop
 *   settings). Triggering it from the phone exits TV Mode so the PC window/panel is immediately visible, tracks
 *   progress via `desktopHandoff`, and offers one-tap "Resume TV Mode" once finished.
 * - `desktop-only`: only runs on the PC (never offered in the phone `/` picker; typing it manually on the phone
 *   returns a clear system note instead of opening an invisible panel or browser tab).
 */
export type CompanionSurface = 'mirrored' | 'desktop-handoff' | 'desktop-only';

/** Surface classification for an error-recovery fix button (`Fix.command`). */
export type CompanionFixSurface = 'mirrored' | 'desktop-handoff';

export interface CompanionSurfacePolicy {
  surface: CompanionSurface;
  /** Short, user-facing explanation shown on the phone for `desktop-handoff` and `desktop-only` commands. */
  reason?: string;
  /** Short phone button label while a `desktop-handoff` fix is open on the PC. */
  busyLabel?: string;
  /** Clear phone banner message explaining that the `desktop-handoff` action is open on the PC. */
  activeMessage?: string;
}

/**
 * Policy for every `/` slash command defined in `src/shell/commands.ts`.
 * Enforced exhaustively by `src/shell/companionSurface.test.ts`.
 */
export const COMMAND_SURFACE: Readonly<Record<string, CompanionSurfacePolicy>> = {
  // Mirrored: safe & useful to run directly from the phone without leaving TV Mode.
  '/build': { surface: 'mirrored' },
  '/auto-layout': { surface: 'mirrored' },
  '/close-session': { surface: 'mirrored' },
  '/tv': { surface: 'mirrored' },
  '/companion': { surface: 'mirrored' },
  '/reload-events': { surface: 'mirrored' },
  '/version': { surface: 'mirrored' },

  // Desktop handoff: requires desktop UI / in-app browser / local credentials on the PC.
  '/login-f1tv': {
    surface: 'desktop-handoff',
    reason: 'F1 TV sign-in runs in an in-app browser window on your PC.',
    busyLabel: 'Open on PC — sign in there…',
    activeMessage: 'F1 TV sign-in opened on your PC. Finish signing in on your PC to continue.',
  },
  '/settings-agent': {
    surface: 'desktop-handoff',
    reason: 'Agent sign-in, OAuth callbacks, and API keys stay on your PC.',
    busyLabel: 'Open on PC — finish there…',
    activeMessage: 'Agent settings are open on your PC. Finish signing in or choosing a model on your PC to continue.',
  },
  '/settings-background': {
    surface: 'desktop-handoff',
    reason: 'Background settings open on your PC.',
    busyLabel: 'Open on PC…',
    activeMessage: 'Background settings are open on your PC. Close them on your PC when done.',
  },
  '/settings-usage': {
    surface: 'desktop-handoff',
    reason: 'Usage settings open on your PC.',
    busyLabel: 'Open on PC…',
    activeMessage: 'Usage settings are open on your PC. Close them on your PC when done.',
  },

  // Desktop-only: destructive/onboarding/external-browser actions that stay on the PC.
  '/logout-f1tv': {
    surface: 'desktop-only',
    reason: 'Signing out of F1 TV runs on your PC.',
  },
  '/reset-onboarding': {
    surface: 'desktop-only',
    reason: 'Onboarding runs on your PC.',
  },
  '/whats-new': {
    surface: 'desktop-only',
    reason: 'Release notes open in the browser on your PC.',
  },
  '/about': {
    surface: 'desktop-only',
    reason: 'The OMFV site opens in the browser on your PC.',
  },
  '/help': {
    surface: 'desktop-only',
    reason: 'Help and feedback links open in the browser on your PC.',
  },
};

/**
 * Policy for desktop palette panels (`PalettePanel` in `src/shell/palette.ts`, plus `usage`).
 *
 * Every desktop panel stays `desktop-only` on the PC — `CommandPalette.tsx` NEVER hides an open
 * desktop panel behind TV Mode (`if (tvMode && !panel) return null`), so opening any panel on PC
 * (via `/tv`, a PC handoff fix, or a manual command) always renders visibly instead of hanging
 * invisibly behind TV Mode. The `companion` panel's remote controls are mirrored separately via
 * the phone's own `TopBar` and `DisplaySheet` (never its QR/token secret).
 */
export const PANEL_SURFACE: Readonly<Record<'companion' | 'agent' | 'background' | 'usage', 'desktop-only'>> = {
  companion: 'desktop-only',
  agent: 'desktop-only',
  background: 'desktop-only',
  usage: 'desktop-only',
};

const FALLBACK_DESKTOP_ONLY: CompanionSurfacePolicy = {
  surface: 'desktop-only',
  reason: 'This command runs on your PC.',
};

/** Returns the declared companion surface policy for a `/` command name. */
export function commandPolicy(name: string): CompanionSurfacePolicy {
  const key = name.trim().toLowerCase();
  return COMMAND_SURFACE[key] ?? FALLBACK_DESKTOP_ONLY;
}

/** Returns the `CompanionSurface` for a `/` command name (defaults to `desktop-only`). */
export function commandSurface(name: string): CompanionSurface {
  return commandPolicy(name).surface;
}

/** Whether a `/` command is offered in the phone companion's `/` picker and runs directly in TV Mode. */
export function isPhoneCommand(name: string): boolean {
  return commandSurface(name) === 'mirrored';
}

/**
 * Whether a palette error-recovery fix (`Fix.command`) runs directly from the phone (`mirrored`)
 * or hands off to the PC (`desktop-handoff`). Any non-mirrored fix requires a PC handoff.
 */
export function fixSurface(command: string): CompanionFixSurface {
  return commandSurface(command) === 'mirrored' ? 'mirrored' : 'desktop-handoff';
}

/** User-facing explanation for why a `desktop-handoff` fix must be completed on the PC. */
export function fixHandoffReason(command: string): string | undefined {
  if (fixSurface(command) !== 'desktop-handoff') return undefined;
  return commandPolicy(command).reason ?? 'Complete this action on your PC.';
}

/** Short phone button label while a `desktop-handoff` fix is open on the PC. */
export function fixBusyLabel(command: string): string {
  return commandPolicy(command).busyLabel ?? 'Open on PC…';
}

/** Clear phone-facing message while a `desktop-handoff` action is open on the PC. */
export function fixActiveMessage(command: string): string {
  return (
    commandPolicy(command).activeMessage ??
    commandPolicy(command).reason ??
    'This action is open on your PC. Finish it on your PC to continue.'
  );
}

/**
 * Explicit compile-time-exhaustive allowlist of top-level keys mirrored from Desktop OMFV
 * to connected phone companions in `CompanionSnapshot`.
 *
 * Excluded by design:
 * - `companion.server` (pairing URLs with `?token=...` and QR SVG stay on desktop IPC only)
 * - F1 TV cookies/entitlement tokens and AI provider OAuth tokens/API keys
 * - Pending spoiler-check SQL queries or target timestamps (`lookAhead` is boolean-only)
 */
const SNAPSHOT_KEY_ALLOWLIST: Record<keyof CompanionSnapshot, true> = {
  session: true,
  feeds: true,
  streams: true,
  audio: true,
  volume: true,
  clock: true,
  layout: true,
  pointed: true,
  headers: true,
  countdown: true,
  suggestions: true,
  schedule: true,
  events: true,
  sessionData: true,
  circuit: true,
  components: true,
  spec: true,
  mods: true,
  build: true,
  health: true,
  attached: true,
  agentBusy: true,
  tileLookAheadApproved: true,
  tv: true,
  window: true,
  palette: true,
  lookAhead: true,
  commands: true,
  account: true,
  desktopHandoff: true,
};

export const COMPANION_SNAPSHOT_KEYS: ReadonlyArray<keyof CompanionSnapshot> = Object.keys(
  SNAPSHOT_KEY_ALLOWLIST,
) as Array<keyof CompanionSnapshot>;
