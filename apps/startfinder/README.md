# OMFV Startfinder (`@omfv/startfinder`)

Finds the exact start frame of an F1 TV replay by looking at its video frames: **lights out** for a race or sprint (or the green light behind a safety car), and the pit-exit **green light** (falling back to the session countdown clock) for qualifying, sprint qualifying, and practice.

It runs a fixed search procedure in code and uses [Jev](https://docs.typesafe.ai) (TypeSafe's judgment model) to answer closed visual questions about frames. Nothing in the desktop app consumes its output yet.

## Prerequisites

From the repo root (once):

```bash
npm install --allow-git=all
node node_modules/electron/install.js
npm run build:libs
```

## Quick start (from `apps/startfinder/`)

```bash
# 1. Sign in to F1 TV (isolated under ~/.config/omfv-startfinder/)
npm run login

# 2. Add your TypeSafe Jev API key
mkdir -p ~/.config/omfv-startfinder
cat <<'EOF' > ~/.config/omfv-startfinder/config.env
TYPESAFE_API_KEY=<jev-api-key>
EOF
chmod 600 ~/.config/omfv-startfinder/config.env

# 3. Find a session start
npm start -- --year 2026 --event "las vegas" --session race
npm start -- --year 2026 --event chinese --session sprint
npm start -- --year 2026 --event "las vegas" --session qualifying
npm start -- --year 2026 --event chinese --session sprint-qualifying
npm start -- --year 2026 --event mexico --session fp2
npm start -- --content-id 1000010442
```

- A run takes ~17 seconds and costs ~$0.0035.
- Exits `0` when a start is found, `1` otherwise.
- Pass `--keep-open` to leave the window open, `--frames 100,533.6` to dump JPEGs without calling Jev, or `--help` for all options.
- `npm run login` also accepts `-- --paste`, `-- --status`, and `-- --logout`.

## Output

Written under `apps/startfinder/out/` (or `--out <dir>`):

```text
starts/{contentId}.json             # detected start (written only when found)
runs/{contentId}_{time}/trace.json  # full step-by-step trace and Jev requests
runs/{contentId}_{time}/frames/     # full 1920x1080 frames + crops sent to Jev
```

## Checks

```bash
npm run check   # typecheck + unit tests
npm run build   # tsc + esbuild renderer bundle -> dist/
```

## Docs

- Procedure & design decisions: [docs/architecture/SCAN_PROCEDURE.md](docs/architecture/SCAN_PROCEDURE.md)
- Measured replay runs & image-size experiments: [docs/logs/DETECTION_RESULTS.md](docs/logs/DETECTION_RESULTS.md)
