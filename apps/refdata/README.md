# OMFV Refdata (`omfv-refdata`)

Static reference data hosted on Cloudflare R2 for the OMFV client — replacing third-party circuit APIs (MultiViewer) with data derived directly from Formula 1's own `livetiming.formula1.com` archives plus optional curated JSON overlays.

## Buckets & URL contract

| Bucket | Access | Purpose |
| --- | --- | --- |
| `omfv-refdata` | Public (custom domain `https://refdata.oh-my-f1-viewer.yueyao.run`) | Serves versioned static JSON under `v1/` |
| `omfv-refdata-backups` | Private (no public domain) | Timestamped snapshots copied from `omfv-refdata` before every publish or rollback |

### Schema versioning vs. rollback backups

- **Schema versioning (`v1/`):** Contract alignment between data and installed clients. Additive optional fields stay under `v1/`; breaking format changes move to `v2/` while `v1/` stays live for older clients.
- **Rollback backups (`omfv-refdata-backups`):** Cloudflare R2 does not support S3-style native object versioning. Every `publish` copies all existing `v1/` objects into `omfv-refdata-backups/<YYYYMMDD-HHMMSSZ>/v1/` before uploading new files (with a 90-day lifecycle expiry rule on `omfv-refdata-backups`).

### Object layout (`v1`)

```text
v1/
  circuits/
    {circuitKey}.json     # one file per F1 circuit key, with optional byYear overrides inside
```

See [libs/contracts/src/refdata.ts](../../libs/contracts/src/refdata.ts) for the exact TypeScript contract (`CircuitRefdataV1`).

Every field except `schemaVersion` and `circuitKey` is optional/nullable. If a circuit isn't hosted yet (404) or omits `outline`, the OMFV client derives the outline on the fly from `location` telemetry and degrades gracefully for missing `pitLoss`, `corners`, `rotation`, and `marshalSectors`.

## Local secrets config (`~/.config/omfv-refdata/`)

`refdata` keeps its own isolated config directory at `~/.config/omfv-refdata/` (separate from `ingest/` and the desktop app):
- `config.env` (`chmod 600`): R2 credentials (and optional `OMFV_F1TV_TOKEN`)
- `f1tv-token.json` (`chmod 600`): F1 TV sign-in saved by `npm run refdata:login`
- `browser-profile/`: Playwright Chromium profile used by `npm run refdata:login`

### 1. Sign in to F1 TV (needed for `refdata:build` only)

Since Nov 2026, `livetiming.formula1.com/static/` requires an F1 TV subscription token. Sign in once:

```bash
cd apps/refdata
npm run login                  # Opens Chromium at account.formula1.com
npm run login -- --paste       # Headless paste fallback (cookie or JWT, hidden TTY)
npm run login -- --status      # Check saved token status & expiry (never prints token)
npm run login -- --logout      # Clear saved token & browser profile
```

### 2. Save R2 credentials (`config.env`, needed for `refdata:publish` / `refdata:rollback`)

```bash
mkdir -p ~/.config/omfv-refdata
cat <<'EOF' > ~/.config/omfv-refdata/config.env
OMFV_R2_ACCOUNT_ID=<cloudflare-account-id>
OMFV_R2_ACCESS_KEY_ID=<r2-access-key-id>
OMFV_R2_SECRET_ACCESS_KEY=<r2-secret-access-key>
OMFV_R2_BUCKET=omfv-refdata
OMFV_R2_BACKUP_BUCKET=omfv-refdata-backups
EOF
chmod 600 ~/.config/omfv-refdata/config.env
```

Precedence: CLI flags > shell environment > `~/.config/omfv-refdata/config.env` > `~/.config/omfv-refdata/f1tv-token.json`. Override the config folder with `--config-dir <dir>` or `OMFV_REFDATA_CONFIG_DIR`.

## Commands

### 1. Build locally (dry-run, no R2 access needed)

```bash
cd apps/refdata
npm run build:data                              # all seasons 2023..current
npm run build:data -- --years 2025,2026         # selected seasons
npm run build:data -- --circuit 9               # single circuit (e.g. Austin)
```

Writes `apps/refdata/out/v1/circuits/{circuitKey}.json`. Every generated file is validated against the client parser (`parseCircuitRefdata`) before writing.

To test the built files against the desktop app locally, serve `apps/refdata/out` over HTTP and set `OMFV_REFDATA_URL`:

```bash
python3 -m http.server 8787 --directory apps/refdata/out
cd apps/desktop && OMFV_REFDATA_URL=http://127.0.0.1:8787 npm start
```

### 2. Publish to R2

Requires `OMFV_R2_*` credentials in `~/.config/omfv-refdata/config.env` (or shell env) scoped to `omfv-refdata` and `omfv-refdata-backups`:

```bash
cd apps/refdata
npm run publish -- --dry-run    # preview backup + uploads
npm run publish                 # back up live v1/ -> omfv-refdata-backups, then upload
```

### 3. Roll back

```bash
cd apps/refdata
npm run rollback -- --list
npm run rollback -- --snapshot 20261128-214500Z --dry-run
npm run rollback -- --snapshot 20261128-214500Z
```

Rollback takes a `pre-rollback-<timestamp>` safety backup of the current live objects before restoring the chosen snapshot.

## Curated overlays

Optional hand-curated overrides (e.g. `rotation`, `corners`, `marshalSectors`, `byYear` season overrides) live in [curated/circuits/](curated/circuits/README.md). Curated fields take precedence over auto-derived fields while preserving any derived fields the overlay omits.

## One-time Cloudflare R2 setup

```bash
wrangler r2 bucket create omfv-refdata
wrangler r2 bucket create omfv-refdata-backups
wrangler r2 bucket domain add omfv-refdata --domain refdata.oh-my-f1-viewer.yueyao.run --zone-id f8d56bf4156478406384eefdd6a9eb55 -y
wrangler r2 bucket lifecycle add omfv-refdata-backups expire-backups-90d "" --expire-days 90 -y
```

Then in the Cloudflare Dashboard (**R2 → Manage R2 API Tokens → Create API Token**), create an API token with **Object Read & Write** scoped to `omfv-refdata` and `omfv-refdata-backups`, and save its `OMFV_R2_ACCESS_KEY_ID` and `OMFV_R2_SECRET_ACCESS_KEY` into `~/.config/omfv-refdata/config.env`.
