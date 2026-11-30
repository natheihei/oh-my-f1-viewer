# OMFV Live Ingestor (`apps/ingest/`)

> **Monorepo root:** See [../../AGENTS.md](../../AGENTS.md) for repo-wide workspace layout, shared `libs/*`, and boundary rules.

ESM Node.js CLI (`@omfv/ingest`) capturing F1's live SignalR Core feeds and publishing v1 immutable chunks + manifest directly to R2/S3 or a local directory. Built on `@omfv/contracts/backfill`, `@omfv/r2`, and `@omfv/cli-auth`, with its own isolated config in `~/.config/omfv-live-ingest/`.

## Commands (run from `apps/ingest/`)

- `npm run check` — `tsc --noEmit` + Vitest (`src/ingest.test.ts`).
- `npm run build` — compiles TypeScript to `dist/`.
- `npm run login` / `npm run status` / `npm run logout` — F1 TV sign-in management.
- `npm run ingest [-- options]` — runs the live SignalR ingestor via `tsx`.

## Layout

| Path | Role |
| --- | --- |
| `src/cli.ts` | CLI parsing, subcommands (`login`, `status`, `logout`, `run`), `config.env` wiring |
| `src/signalr.ts` | SignalR Core WebSocket client, reconnect backoff, gap tracking |
| `src/protocol.ts` | SignalR framing (`\x1e`), `.z` raw-deflate inflation, `SessionInfo` & finish detection |
| `src/publisher.ts` | Chunk buffering, gzip sealing, single-writer CAS lease, manifest & index publishing |
| `src/types.ts`, `src/storage.ts`, `src/auth.ts` | Thin re-exports/wrappers over `@omfv/contracts/backfill`, `@omfv/r2`, and `@omfv/cli-auth` |

## Documentation

- **Root contract:** [../../docs/BACKFILL.md](../../docs/BACKFILL.md) (v1 storage layout, manifest/chunk wire protocol, publisher + client contracts).
- **`docs/architecture/`** — `INGESTOR.md` (publisher & lease architecture decisions).
- **`docs/logs/`** — `RUN_LOG.md` (empirical live-session capture stats and notes; keep its changelog updated).
