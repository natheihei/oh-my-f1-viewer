# OMFV Desktop (`oh-my-f1-viewer`)

The Electron + React multi-view F1 TV player: synced race feed and onboards, timing/telemetry charts, spoiler-safe viewing agent, and `/build` mode for creating custom tile mods.

## Run from source

Install workspace dependencies once from the repo root, download castLabs' Widevine Electron binary, and build the shared libs:

```bash
# From the repo root
npm install --allow-git=all
node node_modules/electron/install.js
npm run build:libs
```

Then run from this directory (`apps/desktop/`):

```bash
npm run dev      # Vite dev server + Electron watch + app
npm run build    # Compile main process, mod .d.ts types, and production renderer
npm start        # Build and launch Electron
npm run check    # Typecheck + Vitest unit tests
npm run dist     # Build and package installers via electron-builder
```

On macOS and Windows, live DRM streams also require VMP signing with castLabs EVS (`npm run vmp:sign`); see [../../docs/RELEASE.md](../../docs/RELEASE.md#vmp-sign-the-app).

## More

- Repo overview: [../../README.md](../../README.md)
- Architecture & conventions: [docs/architecture/](docs/architecture/)
- Real-session verification logs: [docs/logs/](docs/logs/)
