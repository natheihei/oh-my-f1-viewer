# OMFV Refdata (`apps/refdata/`)

> **Monorepo root:** See [../../AGENTS.md](../../AGENTS.md) for repo-wide workspace layout, shared `libs/*`, and boundary rules.

Node.js CLI (`@omfv/refdata`) that derives static v1 circuit reference data from F1's `livetiming.formula1.com` archives, merges optional curated overlays, and publishes to Cloudflare R2 with backup/rollback snapshots. Built on `@omfv/contracts/refdata`, `@omfv/timingdb`, `@omfv/r2`, and `@omfv/cli-auth`, with isolated config under `~/.config/omfv-refdata/`.

## Commands (run from `apps/refdata/`)

- `npm run check` — `tsc --noEmit` + Vitest unit tests (`lib/*.test.ts`).
- `npm run build` — compiles TypeScript into `dist/`.
- `npm run login` — F1 TV sign-in (`--paste`, `--status`, `--logout`).
- `npm run build:data [-- --years ... --circuit ...]` — writes circuit JSON to `out/v1/circuits/{circuitKey}.json`.
- `npm run publish [-- --dry-run]` — snapshots live `v1/circuits/` to `omfv-refdata-backups` and uploads `out/v1/circuits/`.
- `npm run rollback [-- --list | --snapshot <id>]` — takes a safety backup and restores a snapshot's `v1/circuits/`. Never touches startfinder's `v1/starts/` in the same bucket.

## Layout

| Path | Role |
| --- | --- |
| `build.ts`, `publish.ts`, `rollback.ts`, `login.ts` | CLI entrypoints |
| `lib/f1-archive.ts` | Minimal F1 static archive fetcher (`livetiming.formula1.com/static`) |
| `lib/build-circuits.ts` | Archive ingestion into `@omfv/timingdb`, derivation assembly, curated overlay merge, client-parser validation |
| `lib/r2.ts`, `lib/auth.ts`, `lib/config.ts` | Thin wrappers over `@omfv/r2` and `@omfv/cli-auth` bound to `omfv-refdata` buckets & `~/.config/omfv-refdata/` |
| `curated/circuits/` | Optional hand-curated per-circuit JSON overlays (`rotation`, `corners`, `marshalSectors`, `byYear`) |

## Documentation

- **Root contract:** [../../docs/REFDATA.md](../../docs/REFDATA.md) (v1 bucket layout, schema versioning, client degradation rules).
- **`docs/architecture/`** — `CIRCUIT_DERIVATION.md` (why F1 archives only, overlay precedence, snapshot backup/rollback design).
- **`docs/logs/`** — `BUILD_LOG.md` (recorded build/publish runs and circuit coverage notes; keep its changelog updated).
