# Circuit Reference Data (`v1`)

Static circuit reference data hosted on Cloudflare R2 for OMFV — replacing third-party circuit APIs (MultiViewer) with data derived from Formula 1's own `livetiming.formula1.com` archives plus optional curated JSON overlays.

- **Writer:** `apps/refdata/` (`@omfv/refdata`)
- **Reader:** `apps/desktop/electron/timingdb/circuit.ts` (with on-the-fly outline fallback via `@omfv/timingdb`)
- **TypeScript contract:** [libs/contracts/src/refdata.ts](../libs/contracts/src/refdata.ts) (`@omfv/contracts/refdata`)

## Buckets & URL contract

| Bucket | Access | Purpose |
| --- | --- | --- |
| `omfv-refdata` | Public (`https://refdata.oh-my-f1-viewer.yueyao.run`) | Serves versioned static JSON under `v1/` |
| `omfv-refdata-backups` | Private (no public domain) | Timestamped snapshots copied from `omfv-refdata` before every publish or rollback (90-day lifecycle expiry) |

## Schema versioning & rollback safety

- **Schema versioning (`v1/`):** Additive optional fields stay under `v1/`. Breaking format changes move to `v2/` while `v1/` stays live for older clients.
- **Rollback backups (`omfv-refdata-backups`):** Because Cloudflare R2 does not support S3-style native object versioning, every publish copies all live `v1/` objects into `omfv-refdata-backups/<YYYYMMDD-HHMMSSZ>/v1/` before uploading new files, and every rollback takes a `pre-rollback-<timestamp>` safety backup first.

## Object layout (`v1`)

```text
v1/
  circuits/
    {circuitKey}.json     # one file per F1 circuit key, with optional byYear overrides inside
```

Every field except `schemaVersion` and `circuitKey` is optional/nullable. If a circuit returns 404 or omits `outline`, the desktop client derives the outline on the fly from `location` telemetry and degrades gracefully for missing `pitLoss`, `corners`, `rotation`, and `marshalSectors`.

Clients read from `DEFAULT_REFDATA_BASE_URL` unless overridden by `OMFV_REFDATA_URL` (e.g. pointing at a local HTTP server serving `apps/refdata/out`).
