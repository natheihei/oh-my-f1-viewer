# oh-my-f1-viewer

OMFV (oh-my-f1-viewer) is an agent-driven, multi-view F1 TV player built on Electron and React. The viewer tells an agent what to watch, and it opens the session and suggests tiles (video feeds and charts). In build mode, the agent can also build mods.

It was called `f1a` until 2026-11-16. Use **OMFV** or **oh-my-f1-viewer** in prose and `omfv` in code; keep `f1a` only where it reads or migrates the old profile (`~/.config/f1a`). Source logos and icons live in `icons/`.

## Directory index

This repo is an npm-workspaces monorepo (`apps/*`, `libs/*`) plus the isolated `site/` build. Run workspace commands (`npm run build:libs`, `npm run check`) from the repo root, and run target-specific commands from each `apps/<name>/` directory.

| Path | Role | Commands (from its directory) |
| --- | --- | --- |
| `apps/desktop/` | OMFV Electron + React desktop app (`oh-my-f1-viewer`) | `npm run dev`, `npm run build`, `npm run check`, `npm run dist` |
| `apps/ingest/` | Live timing & telemetry SignalR Core ingestor CLI (`@omfv/ingest`) | `npm run login`, `npm run ingest`, `npm run check` |
| `apps/refdata/` | Static circuit reference-data builder & R2 publisher (`@omfv/refdata`) | `npm run login`, `npm run build:data`, `npm run publish`, `npm run check` |
| `apps/startfinder/` | Replay start-frame detector on Electron + Jev (`@omfv/startfinder`) | `npm run login`, `npm start -- ...`, `npm run check` |
| `libs/contracts/` | `@omfv/contracts` — zero-dep cross-app wire/file contracts (`backfill`, `refdata`, `f1tv`, `session`) | Built via root `npm run build:libs` |
| `libs/timingdb/` | `@omfv/timingdb` — pure Node SQLite session store, feed ingestion, feed clock, circuit derivation | Built via root `npm run build:libs` |
| `libs/f1tv/` | `@omfv/f1tv` — vendored F1OpenViewer (`vendor/f1ov/`) and F1 TV catalog parsing | Built via root `npm run build:libs` |
| `libs/r2/` | `@omfv/r2` — zero-dep AWS SigV4 R2/S3 object store, local FS store, backup/rollback client | Built via root `npm run build:libs` |
| `libs/cli-auth/` | `@omfv/cli-auth` — shared `config.env` loader and F1 TV CLI auth (optional `playwright` peer) | Built via root `npm run build:libs` |
| `site/` | Product website (isolated Astro build, not in workspaces) | `npm run dev`, `npm run build`, `npm run check` |
| `adhoc/` | One-off standalone projects, each with its own `package.json` and README, not in workspaces (e.g. `race-jev-demo/`, a Remotion video of startfinder finding race starts with Jev) | See each project's README |
| `docs/` | Project-wide documentation (cross-target contracts and releases) | — |
| `tests/` | Repo-wide guardrails (`dependencies.test.ts` enforces zero phantom dependencies across workspaces, `naming.test.ts` enforces kebab-case names) | Run via root `npm run check` |

### Boundary rules

- `site/` is completely isolated and never imports from `apps/*` or `libs/*`.
- Projects under `adhoc/` are isolated the same way: they may read other targets' output files, but never import from `apps/*` or `libs/*`, and nothing imports from them.
- Every workspace under `apps/*` and `libs/*` must declare every bare package it imports in its own `package.json`, enforced by [tests/dependencies.test.ts](tests/dependencies.test.ts).
- Files and folders under `apps/*`, `libs/*`, `tests/` and `adhoc/` are named in kebab-case, like the packages, commands and config folders, enforced by [tests/naming.test.ts](tests/naming.test.ts). A built-in component's folder is its name, so tile IDs are kebab-case too (`timing-tower`). Code identifiers keep their own case, and SQL tables and columns stay snake_case.
- Each CLI app keeps its own isolated config directory (`~/.config/omfv-live-ingest/`, `~/.config/omfv-refdata/`, `~/.config/omfv-startfinder/`).

## Documentation structure

- **Repo root**
  - `README.md`: public overview and quickstart.
  - `docs/`: project-wide docs shared across targets (cross-app contracts such as live backfill, circuit refdata, session data, and the release process).
- **Each app (`apps/<name>/`)**
  - `README.md`: concise quickstart (what the target is and how to run it).
  - `AGENTS.md` (and `CLAUDE.md`): target-specific entry point, commands, and local doc pointers — read this before working inside an app.
  - `docs/architecture/`: high-level design decisions and invariants (avoid duplicating APIs that can be read directly from code).
  - `docs/logs/`: empirical run logs, measurements, and verification notebooks that cannot be extracted from code (each log keeps a changelog).
