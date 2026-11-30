# OMFV Product Site (`site/`)

> **Monorepo root:** See [../AGENTS.md](../AGENTS.md) for the overall repo layout.

`site/` is an **isolated** Astro + Tailwind CSS v4 static build with its own `package.json`, `package-lock.json`, and `node_modules/`. It is intentionally outside npm workspaces and must never import from `apps/*` or `libs/*` (it keeps its own logo/favicon copies from `../icons/`).

## Commands (run from `site/`)

- `npm install` — install site dependencies independently.
- `npm run dev` — local dev server (`http://localhost:4321`).
- `npm run check` — `astro check`.
- `npm run build` — writes static output to `dist/`.

## Docs

- Overview & file layout: [README.md](README.md)
- Cloudflare Workers deployment & release flow: [DEPLOY.md](DEPLOY.md) (and root [../docs/RELEASE.md](../docs/RELEASE.md))
