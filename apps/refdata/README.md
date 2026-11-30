# OMFV Refdata (`@omfv/refdata`)

Builds and publishes static v1 circuit reference data (outlines, pit loss, marshal sectors, plus optional curated overlays) to Cloudflare R2 from Formula 1's own `livetiming.formula1.com` archives.

## Prerequisites

From the repo root (once):

```bash
npm install --allow-git=all
npm run build:libs
```

## Quick start (from `apps/refdata/`)

### 1. Sign in to F1 TV (needed for `build:data` only)

Credentials live isolated under `~/.config/omfv-refdata/`:

```bash
npm run login                  # Opens Chromium at account.formula1.com
npm run login -- --paste       # Headless paste fallback (hidden TTY / stdin)
npm run login -- --status      # Check saved token status & expiry
npm run login -- --logout      # Clear saved token & browser profile
```

### 2. Build locally (no R2 credentials needed)

```bash
npm run build:data                              # all seasons 2023..current
npm run build:data -- --years 2025,2026         # selected seasons
npm run build:data -- --circuit 9               # single circuit (e.g. Austin)
```

Writes validated JSON to `apps/refdata/out/v1/circuits/{circuitKey}.json`. To test locally against the desktop app:

```bash
python3 -m http.server 8787 --directory apps/refdata/out
cd apps/desktop && OMFV_REFDATA_URL=http://127.0.0.1:8787 npm start
```

### 3. Publish & rollback (Cloudflare R2)

Save bucket-scoped R2 credentials in `~/.config/omfv-refdata/config.env` (`chmod 600`):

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

```bash
npm run publish -- --dry-run
npm run publish
npm run rollback -- --list
npm run rollback -- --snapshot <YYYYMMDD-HHMMSSZ> --dry-run
npm run rollback -- --snapshot <YYYYMMDD-HHMMSSZ>
```

## Checks

```bash
npm run check   # typecheck + unit tests
npm run build   # tsc -> dist/
```

## Docs

- Shared v1 R2 bucket & schema contract: [../../docs/REFDATA.md](../../docs/REFDATA.md)
- Circuit derivation & publishing design: [docs/architecture/CIRCUIT_DERIVATION.md](docs/architecture/CIRCUIT_DERIVATION.md)
- Build & publish run log: [docs/logs/BUILD_LOG.md](docs/logs/BUILD_LOG.md)
- Curated circuit overlays: [curated/circuits/README.md](curated/circuits/README.md)
