# Companion & Remote TV Mode

OMFV can drive a living-room TV from a phone on the same Wi-Fi network. Desktop OMFV switches to **Remote TV Mode** — an unobstructed 10-foot canvas with scaled typography and charts — while the **Phone Companion** web app mirrors the session, layout mini-map, agent chat, suggestions, spoiler checks, and playback/display controls.

```
┌ Phone Browser (src/companion, built to dist-companion/) ──────┐
│ TopBar · DisplaySheet · MiniMap · Hybrid Strip · AgentPanel   │
│ hostShim.tsx (same src/components + src/kit, <Video>->FeedCard)│
└──────────────────────────┬────────────────────────────────────┘
                           │ HTTP (/api/auth, /mods/*) + WS (/ws)
                           │ 256-bit token (query / Bearer / HttpOnly cookie)
┌ Electron Main (electron/companion/) ──────────────────────────┐
│ server.ts (LAN HTTP+WS) · auth.ts · qr.ts · displays.ts       │
└──────────────────────────┬────────────────────────────────────┘
                           │ typed IPC (window.omfv.companion)
┌ Desktop Renderer ────────┴────────────────────────────────────┐
│ src/shell/companionBridge.ts  snapshots, patches, RPC, handoff│
│ src/host/companion.ts         TV Mode flags, TV_SCALE, awake  │
│ src/shell/TvOverlays.tsx      TvDraftStage, TvSuggestionStrip │
│ src/shell/CompanionPanel.tsx  `/tv` & `/companion` QR panel   │
└───────────────────────────────────────────────────────────────┘
```

## Pairing, auth and LAN server

`electron/companion/server.ts` starts an HTTP + WebSocket server on `0.0.0.0`, binding the first free port in `18780–18799` (or `OMFV_COMPANION_PORT` when set). `/tv` and `/companion` open `CompanionPanel.tsx` with a locally rendered inline SVG QR code (`electron/companion/qr.ts`, zero external network calls) and the LAN pairing URLs (`discoverCompanionHosts` in `electron/companion/auth.ts` prefers physical private LAN IPv4 addresses over virtual bridges and falls back to `127.0.0.1`).

- **256-bit secret token:** Generated once and persisted in `omfv-settings.json` under `companion.token`. Every gated HTTP and WebSocket request verifies it with `crypto.timingSafeEqual`.
- **Cookie exchange:** Scanning the QR code opens `http://<lan-ip>:<port>/?token=<secret>`. The SPA strips `?token=` from the URL bar and exchanges it via `POST /api/auth` for an `HttpOnly; SameSite=Lax` cookie (`omfv_companion`) so dynamic ES module imports (`/mods/<name>/main.js`) authenticate without embedding tokens in module URLs.
- **Public shell vs. gated routes:** `/assets/*` and the PWA manifest/icons (`/manifest.webmanifest`, `/apple-touch-icon.png`, `/icon-192.png`, `/icon-512.png`, `/icon.svg`) are served without auth so an unauthenticated visit renders `<AuthScreen />` cleanly and iOS Home Screen bookmarks load icons. Unauthenticated `GET /` returns HTTP `401` with the shell HTML; `/api/auth`, `/mods/*`, and `/ws` strictly return `401`.
- **Token rotation:** Clicking **Regenerate token** in `/tv` writes a fresh 256-bit secret, immediately closes all active WebSockets with close code `4001`, clears old cookies, and drops connected phones back to `<AuthScreen />`.

## Companion Surface Policy (`shared/companionSurface.ts`)

`shared/companionSurface.ts` is the single source of truth for what crosses between Desktop OMFV and the Phone Companion. Every slash command, desktop palette panel, and mirrored snapshot key is declared there and enforced by `src/shell/companionSurface.test.ts` (and compile-time TypeScript checks).

Each desktop capability belongs to one of three surfaces:

| Surface | Behavior from the phone |
| --- | --- |
| `mirrored` | Offered in the phone `/` command picker and runs directly without leaving TV Mode. |
| `desktop-handoff` | Requires desktop UI, an in-app browser, or local credentials on the PC. Excluded from the phone `/` picker. Triggering a fix (or typing it manually) exits TV Mode on the PC, tracks progress in `desktopHandoff`, and offers one-tap **Resume TV Mode** when finished. |
| `desktop-only` | Stays strictly on the PC. Excluded from the phone `/` picker; typing it manually on the phone prints a clear system note instead of opening an invisible panel or browser tab. |

### Slash commands (`COMMAND_SURFACE`)

| Command | Surface | Reason / behavior |
| --- | --- | --- |
| `/build` | `mirrored` | Enters build mode; drafts compile on desktop and stream to the phone over `/mods/<name>/main.js` |
| `/auto-layout` | `mirrored` | Re-tiles the TV grid |
| `/close-session` | `mirrored` | Closes the session or countdown and returns to the session picker |
| `/tv` | `mirrored` | Toggles TV Mode (`/tv on`, `/tv off`, `/tv toggle`) or opens the desktop `/tv` panel |
| `/companion` | `mirrored` | Opens the desktop pairing & display panel |
| `/reload-events` | `mirrored` | Reloads the F1 TV event index (and runs `eventsFix` directly without leaving TV Mode) |
| `/version` | `mirrored` | Reports the running OMFV release in chat history |
| `/login-f1tv` | `desktop-handoff` | F1 TV sign-in runs in an in-app browser window on your PC |
| `/settings-agent` | `desktop-handoff` | Agent sign-in, OAuth callbacks, and API keys stay on your PC |
| `/settings-background` | `desktop-handoff` | Background settings open on your PC |
| `/settings-usage` | `desktop-handoff` | Usage settings open on your PC |
| `/logout-f1tv` | `desktop-only` | Signing out of F1 TV runs on your PC |
| `/reset-onboarding` | `desktop-only` | Onboarding runs on your PC |
| `/whats-new` | `desktop-only` | Release notes open in the browser on your PC |
| `/about` | `desktop-only` | The OMFV site opens in the browser on your PC |
| `/help` (`/report`, `/bug`, `/feedback`, `/wtf`) | `desktop-only` | Help and feedback links open in the browser on your PC |

### Desktop panels (`PANEL_SURFACE`)

All desktop palette panels (`companion`, `agent`, `background`, `usage`) are `desktop-only`. `CommandPalette.tsx` suppresses the palette in TV Mode only when no panel is open (`if (tvMode && !panel) return null`) — an open desktop panel is **never** hidden behind TV Mode. The phone gets a single-row `TopBar` (`TV ON ▾` / `TV OFF ▾`) opening a unified `DisplaySheet` bottom sheet for TV Mode, Strip on TV, Fullscreen, `AWAKE` status, and display routing, plus a `visualViewport`-aware `<textarea>` composer that suppresses iOS Safari's AutoFill accessory bar and collapses the mini-map & playback bar while typing.

### Snapshot allowlist (`COMPANION_SNAPSHOT_KEYS`)

`COMPANION_SNAPSHOT_KEYS` in `shared/companionSurface.ts` is the compile-time-exhaustive allowlist of top-level keys serialized in `CompanionSnapshot` and diffed by `diffCompanionSnapshot`:

- Included: session metadata, feeds, stream statuses, audio/volume, clock, layout, headers, countdown, suggestions, schedule/events, sessionData/circuit, components/spec/mods, build state, health/attached, `agentBusy`, `tileLookAheadApproved`, `tv`, `window`, `palette` (functions stripped, fixes annotated with `surface` and `handoffReason`), `lookAhead` (booleans only), `commands` (filtered to `mirrored`), `account` (readiness booleans + model name only), and `desktopHandoff`.
- Excluded by design: `companion.server` (pairing URLs, `?token=...`, QR SVG), F1 TV cookies/entitlement tokens, AI provider OAuth tokens/API keys, and spoiler-check SQL queries or target timestamps.

### Extending the boundary

- **Adding a slash command:** Add it to `SLASH_COMMANDS` in `src/shell/commands.ts` and declare its policy in `COMMAND_SURFACE` in `shared/companionSurface.ts`. Non-mirrored commands must include a short `reason`. `src/shell/companionSurface.test.ts` fails if any command is missing.
- **Adding a desktop panel:** Add it to `PalettePanel` in `src/shell/palette.ts` and declare it in `PANEL_SURFACE` in `shared/companionSurface.ts`. `CommandPalette.tsx` automatically keeps it visible even if TV Mode is active.
- **Adding a snapshot field:** Add it to `CompanionSnapshot` in `shared/companion.ts`, `SNAPSHOT_KEY_ALLOWLIST` in `shared/companionSurface.ts`, `buildCompanionSnapshot` in `src/shell/companionBridge.ts`, and `EMPTY_SNAPSHOT` in `src/companion/wsClient.ts`. Never add credentials, tokens, or future-race data.

## PC Handoff flow

Some recovery actions — such as reconnecting an expired OpenAI/Anthropic OAuth session (`/settings-agent`) or signing back into F1 TV (`/login-f1tv`) — require a desktop panel or in-app browser on the PC.

1. **Fix serialization:** `serializePaletteEntry` annotates each fix with `surface` (`fixSurface(fix.command)`) and `handoffReason` (`fixHandoffReason(fix.command)`). On the phone, `desktop-handoff` fixes render with a `PC` badge, the reason, and a button labelled **Exit TV Mode & \<label\>** (when TV Mode is on) or **\<label\> on PC** (when TV Mode is already off). While open on the PC, the primary button shows the policy's `busyLabel` (`fixBusyLabel`, e.g. **Open on PC — finish there…**) and the secondary button stays enabled as **Cancel**.
2. **Handoff start:** Tapping the button (or typing a `desktop-handoff` command on the phone) triggers `startDesktopHandoff` in `src/shell/companionBridge.ts`:
   - Records `wasTvMode = read().companion.tvMode`.
   - If `wasTvMode`, immediately calls `host.companion.setMode({ tvMode: false })` so the PC exits TV Mode and reveals the settings panel or F1 TV sign-in window.
   - Sets `desktopHandoff = { state: 'active', command, label, detail: fixActiveMessage(command), wasTvMode }` and flushes a snapshot patch so the phone immediately shows the **Finish on your PC** banner (`data-testid="companion-handoff-banner"`) with clear PC instructions and a **Cancel & Close on PC** button.
   - Starts the fix or command without blocking the WebSocket RPC on a multi-minute OAuth flow.
3. **Cancel & completion:** Tapping **Cancel** on an active `desktop-handoff` fix card (`palette.dismissFix`) or **Cancel & Close on PC** on the active banner (`palette.dismissHandoff`) clears `desktopHandoff`, closes any open desktop panel (`palette.closePanel()`), and dismisses the running fix cleanly without resurfacing a failure error or stale `done` banner. When completed normally on the PC, if `wasTvMode` was true and TV Mode is still off, `desktopHandoff` transitions to `state: 'done'` showing **Done on PC** with **Resume TV Mode** and **Dismiss**.
4. **Mirrored fixes:** Fixes whose command is `mirrored` (like `/reload-events`) run directly without exiting TV Mode or showing a handoff banner.

## Security and spoiler invariants

See [SPOILER_PREVENTION.md](SPOILER_PREVENTION.md) for the full desktop rules. The companion preserves every invariant across the network boundary:

- **Zero credential leakage:** F1 TV cookies/tokens, AI provider OAuth tokens/API keys, and companion pairing URLs never enter `CompanionSnapshot` or WebSocket payloads. `account` carries only `{ f1tvSignedIn, agentReady, agentModel }`.
- **Boolean-only spoiler check:** `snapshot.lookAhead` exposes only `{ asking, sessionAllowed }` — never the pending SQL query, target timestamp, or look-ahead delta. Answering `once`, `session`, or `no` from the phone resolves the desktop gate directly via `lookAhead.answer`.
- **Playhead-locked SQL:** `data.sql` RPC defaults strictly to `asOf: 'playhead'` in both `electron/companion/server.ts` and `src/shell/companionBridge.ts`. Requests with `asOf: 'session'` are rejected unless build mode is active, session look-ahead was approved, or a `looksAhead` tile/preview scope was approved.
- **Per-tile `looksAhead` gating:** `src/companion/hostShim.tsx` gates `looksAhead: true` components behind the same warning/approval flow as desktop, synced via `tileLookAhead.approve`.
- **Zero video streams on the phone:** The phone's `<Video />` shim renders `<FeedCard />` (`src/companion/FeedCard.tsx`) using live telemetry at `asOf: 'playhead'` (position, tyre compound/age, speed, audio badge) without ever opening an F1 TV video or Widevine DRM stream on the phone.

## 10-foot scaling, display routing and `/build` `look_at` staging

- **10-foot scaling (`TV_SCALE = 1.35`):** Entering TV Mode sets `document.documentElement.dataset.tvMode = 'true'` and `layout.setScale(1.35)` (`src/host/companion.ts`). CSS boosts `--text-m` (`18px`) and `--row` (`30px`) on desktop, and `ChartCanvas` scales Canvas 2D charts by `1.35x` for 1080p60 4:2:0 living-room legibility. The phone SPA never sets `data-tv-mode="true"`, so native charts in the phone's Hybrid Suggestion Strip stay crisp at `1x`.
- **`/build` `look_at` staging (`TvDraftStage`):** While TV Mode hides the desktop command palette (and the optional `TvSuggestionStrip` is off), `TvDraftStage` in `src/shell/TvOverlays.tsx` keeps newly built draft components mounted in-viewport behind the opaque `.surface` (`z-index: 0`, `opacity: 1`, `isolation: isolate`). That lets the build agent's `look_at` (`takePicture` via Chromium Element Capture) capture real PNGs and report live health without showing build chrome on the TV. Draft mods are simultaneously served to the phone over authenticated HTTP (`/mods/<name>/main.js?v=<version>`).
- **Display routing & keep-awake:** `electron/companion/displays.ts` enumerates connected displays (`screen.getAllDisplays()`), moves the window cleanly across displays (handling macOS fullscreen-exit → move → fullscreen-enter), toggles fullscreen, opens macOS Display Settings, and holds Electron's `powerSaveBlocker` (`prevent-display-sleep`) while TV Mode is active (releasing it automatically on exit).

## Living-room setup and firewall note

- **macOS + Apple TV (AirPlay):** Open Control Center → Screen Mirroring → select your TV → **Use as Separate Display**. Open the phone's **Display** sheet (or `/tv` on desktop) and tap **Move & Fullscreen** for the external display.
- **HDMI / USB-C:** Connect the TV as an extended display and use the **Display** sheet on the phone to move OMFV onto it in fullscreen.
- **Moonlight / Sunshine (gaming PC → TV):** Stream the PC display to your TV via Moonlight, enable Remote TV Mode in OMFV, and control everything from your phone on the same Wi-Fi.
- **Local firewall:** The companion server listens on TCP ports `18780–18799` on your local network (`0.0.0.0`). If your phone cannot reach the pairing URL on the same Wi-Fi, allow inbound local-network connections to OMFV (macOS: *System Settings → Privacy & Security → Local Network* / Firewall; Windows Defender Firewall: allow on *Private* networks; Linux `ufw`/`firewalld`: allow TCP `18780:18799` from your LAN subnet).

## Checks

Unit tests (`npm run check`):
- `src/shell/companionSurface.test.ts` — enforces exhaustive command/panel surface declarations, snapshot key allowlist hygiene, and TV Mode panel visibility.
- `src/shell/companionBridge.test.ts` — snapshot serialization, patches, spoiler SQL guard, display RPCs, and PC handoff lifecycle.
- `src/companion/companion.test.ts` — WebSocket client state, mentions, slash filtering, `hostShim`, `FeedCard`, `DisplaySheet`, and `AgentPanel` PC handoff UI.
- `electron/companion/auth.test.ts`, `qr.test.ts`, `server.test.ts`, `displays.test.ts` — auth, QR generation, HTTP/WS server, and display routing.

Real-app end-to-end verification (launches an isolated OMFV desktop instance + mobile Playwright Chromium viewport):

```bash
npm run build && node scripts/companion-check.mjs
```
