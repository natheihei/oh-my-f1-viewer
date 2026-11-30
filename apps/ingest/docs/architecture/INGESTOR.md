# Ingestor architecture

High-level design decisions for `@omfv/ingest`. For the cross-app v1 storage layout and wire protocol shared with `apps/desktop`, see [../../../../docs/BACKFILL.md](../../../../docs/BACKFILL.md). For exact flag defaults and implementation details, read `src/publisher.ts`, `src/signalr.ts`, `src/protocol.ts`, and `src/cli.ts`.

## Design decisions

### 1. Direct-to-static-storage (no custom server or Worker)
Instead of operating a stateful server or Cloudflare Durable Object to fan out live history, the ingestor compresses immutable `.ndjson.gz` chunks locally and writes them directly to Cloudflare R2 (or a local directory behind Nginx/Caddy) via `@omfv/r2`'s zero-dependency SigV4 client. Clients read static files over plain HTTPS with aggressive CDN caching on immutable chunks and `no-store` on live `manifest.json`.

### 2. Upload-before-publish & optimistic CAS single-writer lease
- Immutable chunk objects are always uploaded **before** updating `manifest.json`, so an interrupted publish never leaves a manifest pointing to a missing chunk (orphan chunks are harmless).
- `manifest.json` updates use conditional PUT (`If-Match: <etag>` on update, `If-None-Match: *` on creation) with strong-ETag normalization (`W/"..."` stripped) for Cloudflare R2 compatibility.
- Each active writer holds a soft lease (`writer_id`, `lease_expires_at`). A second ingestor stops with exit code `2` unless `--takeover` is passed, preventing split-brain sequence numbering without external coordination services.

### 3. Between-sessions & post-finish immutability
- `--wait-for-live` defaults to on: if F1's initial `Subscribe` snapshot reports an already-`Finalised` session between race weekends, the ingestor ignores it and waits for the next live session instead of overwriting or reopening finished manifests.
- Once `SessionData` reports `Finalised`/`Ends`, trailing records for that session are dropped and the final manifest is sealed (`status: 'finished'`).

### 4. Bounded memory under storage outages
Timing and telemetry records are buffered separately and shed oldest telemetry first when hitting the pending memory cap, recording explicit `gaps` entries if timing records ever have to be dropped so the desktop client knows its exact coverage.

### 5. Pre-inflated `.z` telemetry
`CarData.z` and `Position.z` arrive over SignalR as base64 raw-deflate strings. The ingestor inflates them (with an output size cap) into plain JSON inside gzipped NDJSON chunks so they match OMFV's live processor format and compress cleanly at the chunk level.
