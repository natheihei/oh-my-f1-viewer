# OMFV Startfinder (`apps/startfinder/`)

> **Monorepo root:** See [../../AGENTS.md](../../AGENTS.md) for repo-wide workspace layout, shared `libs/*`, and boundary rules.

Electron + TypeSafe Jev tool (`@omfv/startfinder`) that detects the session start frame in F1 TV replays, and publishes the starts to `omfv-refdata/v1/starts/` for the desktop app. Uses `@omfv/f1tv`, `@omfv/contracts`, `@omfv/r2`, and `@omfv/cli-auth`, with its own isolated config/profile in `~/.config/omfv-startfinder/` and default run outputs (`starts/`, `runs/`) in `~/.cache/omfv-startfinder/`.

## Commands (run from `apps/startfinder/`)

- `npm run check` — `tsc --noEmit` + Vitest unit tests (`lib/startfinder.test.ts`).
- `npm run build` — compiles main/CLI TypeScript (`dist/`) and bundles the Shaka renderer (`build.mjs` → `dist/renderer/`).
- `npm run login` — F1 TV sign-in CLI (`--paste`, `--status`, `--logout`).
- `npm start -- ...` — builds and launches Electron (`dist/main.js`) for a single replay (or pass `--batch`).
- `npm run batch -- ...` — builds and launches Electron in batch mode (`--batch`) with year/event/session filters, `out/starts/*.json` reconciliation, window reuse, and `--concurrency`.
- `npm run publish [-- --dry-run | --content-id <id,...> | --withdraw <id> --reason "..."]` — Node only: backs up live `v1/starts/` and uploads the new or changed found starts, or withdraws one. `--publish` on `npm start` / `npm run batch` does the same for what the run found.
- `npm run rollback [-- --list | --snapshot <id>]` — lists or restores the `v1/starts/` backup snapshots (never `v1/circuits/`).

## Layout

| Path | Role |
| --- | --- |
| `main.ts` | Electron main entry: profile/DRM setup, F1 TV lookup, single & batch runners, `--publish` |
| `publish.ts`, `rollback.ts` | Node CLI entries for publishing, withdrawing and rolling back starts |
| `login.ts` | Standalone Node F1 TV sign-in CLI (no Electron needed) |
| `build.mjs` | esbuild script bundling `renderer/` into `dist/renderer/` |
| `renderer/` | Paused 1080p Shaka video window (`window.sf.reset()` for clean reuse) + live step list UI |
| `lib/batch.ts` | Catalog enumeration/filtering, `out/starts/*.json` reconciliation, bounded-concurrency worker pool |
| `lib/scan.ts` | Fixed search procedure (races, sprints, qualifying, sprint qualifying, practice) |
| `lib/frames.ts` | Seek + paint wait + page capture + corner/clock crops |
| `lib/jev.ts` | TypeSafe Jev SDK client and token/USD cost tracking |
| `lib/f1tv.ts` | F1 TV catalog lookup and playback setup via `@omfv/f1tv` |
| `lib/run.ts` | Run orchestration, `StartFile` / `TraceFile` writers |
| `lib/publish.ts` | `StartFile` to `v1/starts/` documents, publish plan (new, changed, withdrawn), withdraw, rollback, over `@omfv/r2` |
| `lib/auth.ts` & `lib/config.ts` | Thin wrappers over `@omfv/cli-auth` bound to `~/.config/omfv-startfinder/` |

## Documentation

- **Root contract:** [../../docs/REFDATA.md](../../docs/REFDATA.md) (the `v1/starts/` format, withdrawing, how the desktop uses a start).
- **`docs/architecture/`** — `SCAN_PROCEDURE.md` (why Electron/Widevine page capture, Jev closed-question design, scan strategy, known limits).
- **`docs/logs/`** — `DETECTION_RESULTS.md` (real-replay accuracy/cost/timing runs and crop-size experiments). Update its changelog whenever new replay runs are recorded.
