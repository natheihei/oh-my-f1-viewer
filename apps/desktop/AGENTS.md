# OMFV Desktop (`apps/desktop/`)

> **Monorepo root:** See [../../AGENTS.md](../../AGENTS.md) for repo-wide workspace layout, shared `libs/*`, and boundary rules.

The Electron + React desktop app (`oh-my-f1-viewer`). Its package name stays `oh-my-f1-viewer` so Electron keeps `~/.config/oh-my-f1-viewer` and the existing OS keystore entry.

## Commands (run from `apps/desktop/`)

- `npm run check` — typecheck (`tsconfig.json` + `tsconfig.electron.json`) and Vitest unit tests (including `tests/layers.test.ts`).
- `npm run build` — compiles `dist-electron/`, `dist-types/`, and Vite production renderer (`dist/`).
- `npm run dev` — Vite dev server + Electron main watch + app.
- `npm run dist` — builds and packages installers via `electron-builder.yml`.
- Real-app checks live in `scripts/` (always run via `scripts/isolated.mjs` / `scripts/packaged-check.mjs`).

## Layout

| Path | Role |
| --- | --- |
| `electron/` | Electron main process: IPC, pi-durable agent, mods compiler/watcher, team radio VAD/denoise worker, timingdb worker/backfill/circuit orchestrator, updates, telemetry |
| `src/data/` & `src/layout/` | Renderer core (video sync, stores, grid solver). Neither imports the other; enforced by `tests/layers.test.ts` |
| `src/host/` | Single read/write boundary (`omfv`) between core and all consumers (components, kit, agent, shell). No gates |
| `src/kit/` | Shared chart drawing & helpers (`omfv/kit`) built strictly over `src/host/` |
| `src/components/` | Built-in tile components + registry |
| `src/agent/` & `src/shell/` | Viewing/build agent tools, spoiler gate, command palette, landing, timeline |
| `shared/` | Desktop-only main↔renderer contracts (IPC, prompts, `mod-guide.ts`, radio, telemetry, release). Cross-app contracts live in `../../libs/contracts/` |
| `tests/` | Desktop unit & boundary tests (`layers.test.ts`, `agent-settings.test.ts`, `custom-models.test.ts`, `health.test.ts`) |
| `scripts/` & `devscripts/` | Isolated real-app check scripts (`isolated.mjs`, `journey.mjs`, `packaged-check.mjs`, `*-check.mjs`) and dev utilities |
| `examples/` | Example mod (`examples/mods/lap-form/`) used by docs and check scripts |
| `build/` | Packaging hooks (`after-pack.js`, VMP signing, Squirrel ShipIt patch, macOS entitlements) |

### Key invariants

- **Layer boundaries:** Consumers (`components`, `kit`, `agent`, `shell`) only import `src/host` through its single entry point (`omfv`), never `src/data` or `src/layout` directly (`tests/layers.test.ts`).
- **Component & mod rules:** Any convention a mod must follow in `docs/architecture/COMPONENTS.md` is copied into `shared/mod-guide.ts` in the same change.
- **Usage counts:** Every event is allow-listed in `shared/telemetry.ts` (no free text); update `docs/architecture/TELEMETRY.md` in the same change.

## Documentation

- **`docs/architecture/`** — High-level design decisions (start with `ARCHITECTURE.md` and `DESIGN.md`; also `HOST.md`, `COMPONENTS.md`, `AUTO_LAYOUT.md`, `MODS.md`, `BUILD_MODE.md`, `SPOILER_PREVENTION.md`, `TEAM_RADIO.md`, `TELEMETRY.md`, `PI_DURABLE.md`, `DEVELOPMENT.md`).
- **`docs/logs/`** — Empirical verification & measurement notebooks (`STATUS.md`, `CAPTIONS.md`). Record new real-session runs with a changelog entry.
- **Root `../../docs/`** — Cross-target contracts (`BACKFILL.md`, `REFDATA.md`, `SESSION_DATA.md`) and releases (`RELEASE.md`).
