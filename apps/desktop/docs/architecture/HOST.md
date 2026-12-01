# Host architecture

`src/host` (imported by components and mods as `omfv`) is the single read/write surface for every consumer in the desktop app: built-in tile components, user/agent-built [mods](MODS.md), the shell, and the agent. `tests/layers.test.ts` enforces that no consumer imports from `src/data` or `src/layout` directly. See [DESIGN.md](DESIGN.md) for the layering rationale.

> **Source of truth:** Exact `LiveState` fields, op names, argument schemas, and return types live in code and should be read directly from `src/host/index.ts` and its op modules (`layout-ops.ts`, `suggestions.ts`, `components.ts`, `sync.ts`, `health.ts`, `backgrounds.ts`, `radio.ts`, `audio-channels.ts`).

## Three-surface model

Everything the host exposes falls into three deliberate buckets:

1. **Live state (`useLive(select)`, `read()`):** One reactive snapshot of the app's current state (session, feeds, streams, audio/channels, radio, clock, layout, suggestions, schedule/events, sessionData, circuit, sync, components, mods, build, health, attachments, spec, background). Selectors must return primitives or stable references so subscribers only re-render on real changes.
2. **Queries (side-effect-free):** Catalog lookups, session feeds, health inspection, and spoiler-scoped SQL reads (`host.data.sql`, `useSql`, `useSqlWindow`).
3. **Writes (operations):** Self-describing operations (`defineOp` in `src/host/op.ts`) with TypeBox argument schemas and descriptions. Because ops describe themselves, the agent's tools (`src/agent/tools.ts`) are generated directly from the same definitions the shell calls — preventing UI/agent drift.

## Architectural invariants

- **No gates in the host:** The host never checks *who* is calling or *whether* an action should be allowed (e.g., `host.playback.seek` seeks anywhere, forward included). Policy belongs to the caller: the spoiler check lives in the agent's tool wrapper (`src/agent/tools.ts` + `src/agent/spoiler-gate.ts`), not in the host.
- **Tile `id` vs. component `key`:**
  - A tile's `id` (`tile-1`, `tile-2`, …) is stable across moves, resizes, re-tiles, prop edits, and mod reloads until the tile is closed. Health reports, look-ahead approvals, and mutations address tiles by `id`. Ids reset per app run and are never persisted.
  - A component's `key` (built from type + props) only deduplicates identical views on screen and changes whenever props change; it never identifies a tile.
- **Driver places (`P1`, `P2`, …):** Components only ever see concrete car numbers. Place resolution (`src/host/places.ts`) swaps a place like `"P1"` into the current car number before rendering and re-renders when running order changes.
- **Shared mod surface:** Mods compile against the host's emitted `.d.ts` declarations (`dist-types/`) and import `omfv` / `omfv/kit` from the app's runtime registry (`globalThis.__omfvShared`), so built-in components and third-party mods use the exact same primitives.
- **Audio & team radio separation:** Listening (`useRadioListen`), reading stored messages (`radio_utterances` SQL table), and playing audio over named ducking channels (`audioChannels`) are kept as separate primitives so tiles and mods can compose them independently (see [TEAM_RADIO.md](TEAM_RADIO.md)).
