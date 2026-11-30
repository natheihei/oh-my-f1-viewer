# OMFV Live Ingestor (`@omfv/ingest`)

Standalone Node.js CLI (`omfv-live-ingest`) that connects to F1's live SignalR Core feed, captures all 17 feeds (15 timing + `CarData.z`/`Position.z` telemetry when signed in to F1 TV), gzips immutable chunks locally, and writes the v1 static manifest + chunks directly to **Cloudflare R2** (S3 API) or a **local directory** (e.g. served by Nginx/Caddy).

No Cloudflare Worker, Durable Object, or database required.

## Quick start

```bash
# From the repo root (once):
npm install --allow-git=all
npm run build:libs

cd apps/ingest

# 1. Sign in to F1 TV (optional; enables CarData.z + Position.z telemetry)
npm run login              # Opens Chromium at account.formula1.com
npm run login -- --paste   # Headless paste mode (hidden TTY / stdin)
npm run status             # Check saved token status & expiry (never prints token)
npm run logout             # Remove saved token and browser profile
```

### Publish to Cloudflare R2

Save credentials once in `~/.config/omfv-live-ingest/config.env` (`chmod 600`; shell env vars and CLI flags override it):

```bash
mkdir -p ~/.config/omfv-live-ingest
cat <<'EOF' > ~/.config/omfv-live-ingest/config.env
OMFV_R2_ACCOUNT_ID=<cloudflare-account-id>
OMFV_R2_BUCKET=omfv-replay-chunks
OMFV_R2_ACCESS_KEY_ID=<r2-access-key-id>
OMFV_R2_SECRET_ACCESS_KEY=<r2-secret-access-key>
EOF
chmod 600 ~/.config/omfv-live-ingest/config.env
```

Then run from `apps/ingest/`:

```bash
npm run ingest                               # default: flush immutable chunks every 30s
npm run ingest -- --chunk-interval-ms 15000  # custom flush interval
```

### Publish to a local directory

```bash
npm run ingest -- --output-dir /var/www/omfv-replay --chunk-interval-ms 30000
```

Run `npm run ingest -- --help` for all CLI flags and environment variables.

## Checks

```bash
npm run check   # typecheck + unit/E2E tests
npm run build   # tsc -> dist/
```

## Docs

- Shared v1 backfill wire & storage contract: [../../docs/BACKFILL.md](../../docs/BACKFILL.md)
- Ingestor design decisions: [docs/architecture/INGESTOR.md](docs/architecture/INGESTOR.md)
- Live capture run log: [docs/logs/RUN_LOG.md](docs/logs/RUN_LOG.md)
