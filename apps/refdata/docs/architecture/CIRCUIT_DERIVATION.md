# Refdata circuit derivation & publishing architecture

High-level design decisions for `@omfv/refdata`. For the shared v1 R2 bucket & schema contract, see [../../../../docs/REFDATA.md](../../../../docs/REFDATA.md). For exact derivation math and schema fields, read `libs/timingdb/src/circuit-derive.ts`, `libs/contracts/src/refdata.ts`, and `lib/build-circuits.ts`.

## Design decisions

### 1. Derived strictly from F1's own archives (no MultiViewer)
All auto-derived circuit outlines, pit-loss medians, and marshal-sector counts come solely from Formula 1's `livetiming.formula1.com/static/` archives ingested through `@omfv/timingdb`. Using the exact same `circuitDerive` code as the desktop client guarantees parity between hosted refdata and the desktop app's on-the-fly fallback.

### 2. Curated overlays take precedence without dropping derived fields
Optional JSON files under `curated/circuits/{circuitKey}.json` allow hand-curating fields that cannot be derived cleanly from raw archives (e.g., `rotation`, `corners`, `byYear` layout/pit-loss changes). Merging preserves any auto-derived fields that an overlay omits, and every generated file is validated against `@omfv/contracts/refdata`'s client parser (`parseCircuitRefdata`) before writing.

### 3. Explicit snapshot backups for rollback safety
Because Cloudflare R2 lacks S3-style native object versioning, `publish` always performs server-side `CopyObject` backups of every existing `v1/circuits/` key into `omfv-refdata-backups/<YYYYMMDD-HHMMSSZ>/` (which carries a 90-day lifecycle expiry) before uploading. `rollback` likewise takes a `pre-rollback-<timestamp>` safety backup of the current live circuits before restoring the chosen snapshot's circuits. Both stay inside `v1/circuits/` because startfinder publishes session starts to `v1/starts/` in the same bucket, with backups of its own: rolling back circuits must never roll back starts, or the other way round.

### 4. One-time Cloudflare R2 provisioning
Buckets (`omfv-refdata` with public custom domain `refdata.oh-my-f1-viewer.yueyao.run`, and private `omfv-refdata-backups` with a 90-day expiry lifecycle) are provisioned once with `wrangler r2 bucket ...` and accessed via a bucket-scoped Read & Write R2 API token stored in `~/.config/omfv-refdata/config.env`.
