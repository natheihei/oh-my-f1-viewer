# Reference Data (`v1`)

Static reference data hosted on Cloudflare R2 for OMFV, in one bucket with one prefix per writer:

- **Circuits** (`v1/circuits/`): replacing third-party circuit APIs (MultiViewer) with data derived from Formula 1's own `livetiming.formula1.com` archives plus optional curated JSON overlays.
  - **Writer:** `apps/refdata/` (`@omfv/refdata`)
  - **Reader:** `apps/desktop/electron/timingdb/circuit.ts` (with on-the-fly outline fallback via `@omfv/timingdb`)
- **Session starts** (`v1/starts/`): the start (lights out or the green light) of each F1 TV replay, found by looking at its frames, so OMFV lines a replay's data up with its video without the viewer marking it.
  - **Writer:** `apps/startfinder/` (`@omfv/startfinder`, `npm run publish` or `--publish`)
  - **Reader:** `apps/desktop/electron/timingdb/published-start.ts`
- **TypeScript contract:** [libs/contracts/src/refdata.ts](../libs/contracts/src/refdata.ts) (`@omfv/contracts/refdata`)

## Buckets & URL contract

| Bucket | Access | Purpose |
| --- | --- | --- |
| `omfv-refdata` | Public (`https://refdata.oh-my-f1-viewer.yueyao.run`) | Serves versioned static JSON under `v1/` |
| `omfv-refdata-backups` | Private (no public domain) | Timestamped snapshots copied from `omfv-refdata` before every publish or rollback (90-day lifecycle expiry) |

Each writer backs up, publishes and rolls back its own prefix only: rolling back circuits never touches starts, nor the other way round. A snapshot holds the prefix of the writer that took it, under `<snapshot>/v1/circuits/` or `<snapshot>/v1/starts/`.

## Schema versioning & rollback safety

- **Schema versioning (`v1/`):** Additive optional fields stay under `v1/`. Breaking format changes move to `v2/` while `v1/` stays live for older clients.
- **Rollback backups (`omfv-refdata-backups`):** Because Cloudflare R2 does not support S3-style native object versioning, every publish copies all live objects under the writer's prefix into `omfv-refdata-backups/<YYYYMMDD-HHMMSSZ>/` before uploading new files, and every rollback takes a `pre-rollback-<timestamp>` safety backup first. A rollback copies the snapshot's files back but doesn't delete files added after it.

## Object layout (`v1`)

```text
v1/
  circuits/
    {circuitKey}.json     # one file per F1 circuit key, with optional byYear overrides inside
  starts/
    {contentId}.json      # one file per F1 TV video (content id), found or withdrawn
```

Every field except `schemaVersion` and `circuitKey` is optional/nullable. If a circuit returns 404 or omits `outline`, the desktop client derives the outline on the fly from `location` telemetry and degrades gracefully for missing `pitLoss`, `corners`, `rotation`, and `marshalSectors`.

## Session starts (`v1/starts/{contentId}.json`)

Keyed by the F1 TV content id, which is the same for every viewer. `start.ms` is the video millisecond of the first frame after lights out (or the green light) on the replay's main feed: the same thing a viewer's `replay` mark is, so it stands in for one.

```jsonc
{
  "schemaVersion": 1,
  "contentId": 1000010442,
  "status": "found",                 // or "withdrawn"
  "publishedAt": "2026-12-01T12:00:00.000Z",
  "sessionKey": 11420,               // optional, like everything below
  "meetingKey": 1300, "year": 2026, "title": "2026 Las Vegas Grand Prix", "type": "race",
  "start": { "name": "lights out", "ms": 533600, "precisionMs": 20, "frame": 26680, "fps": 50 },  // null when withdrawn
  "live": null,                      // reserved: { "leadMs" } of a live stream, which nothing publishes yet
  "by": "light",                     // or "session clock" (precisionMs about 1000)
  "confidence": { "before": 0.98, "after": 0.99 },
  "detectedAt": "2026-12-01T00:45:16.744Z", "model": "jev-1.14.0",
  "reason": null                     // why, when withdrawn
}
```

- **Never deleted, only withdrawn.** A start that shouldn't be used is published again with `status: "withdrawn"` and no start, so a client that downloaded it drops it. A 404 means "nothing published yet", never "remove what you have".
- **Publishing** (`apps/startfinder`, `npm run publish`) reads the live objects first, uploads only starts that are new or changed (ignoring `publishedAt`, so republishing doesn't change ETags), and leaves a withdrawn start withdrawn unless the local result was found after the withdrawal (a rerun with `--force`).
- **The client** uses, in order: the viewer's own mark, the published start of the video's kind (`start.ms` for a replay, `live.leadMs` for a stream with a frame time), then nothing for a replay (it waits for a mark) or the default lead for a live stream. A start whose `sessionKey` differs from the open session's is ignored. It caches the record with its ETag, revalidates it every time the video opens, and looks again every 10 minutes while the open video has neither a published start nor a mark. A 200 replaces the cached copy, withdrawn or not, unless its `publishedAt` is older. A 304, a 404, a network error or an unreadable body keeps it.

Clients read from `DEFAULT_REFDATA_BASE_URL` unless overridden by `OMFV_REFDATA_URL` (e.g. pointing at a local HTTP server serving `apps/refdata/out`). Both circuits and starts are read from that base URL.
