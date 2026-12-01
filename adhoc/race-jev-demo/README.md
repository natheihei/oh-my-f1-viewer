# race-jev-demo

A one-off [Remotion](https://www.remotion.dev) video for Twitter: startfinder finding the start of 2026 Grands Prix with Jev, one race after another. It is a standalone npm project, not a workspace, and reads startfinder's output files only. Install it from this folder.

## Make the video

```bash
npm install
```

startfinder writes `starts/` and `runs/` (traces and the frames it sent to Jev). Turn them into this video's data with `scripts/prep.mjs`. It writes `src/data/races.json` and copies the frames to `public/races/`; both are gitignored, since the frames are F1 TV footage.

```bash
npm run prep -- ~/.cache/omfv-startfinder/starts ~/.cache/omfv-startfinder/runs <contentId@sessionStartUtc[@resultsDir]>...
```

Each race is its F1 TV content id and the session start in UTC, from `emfAttributes.sessionStartDate` in the public content API. A third part points that race at another results folder that holds its own `starts/` and `runs/`, such as a rerun kept apart. The 2026 season cut used:

```bash
V=$HOME/.cache/omfv-startfinder-video
npm run prep -- ~/.cache/omfv-startfinder/starts ~/.cache/omfv-startfinder/runs \
  1000010303@2026-07-05T14:00:00Z 1000010198@2026-03-15T07:00:00Z 1000010209@2026-03-29T05:00:00Z@$V \
  1000010257@2026-05-24T20:00:00Z@$V 1000010268@2026-06-07T13:00:00Z@$V 1000010314@2026-07-19T13:00:00Z \
  1000011022@2026-10-04T07:00:00Z 1000010442@2026-11-22T04:00:00Z@$V
```

Then preview with `npm run dev`, or render with `npm run render` (to `out/season.mp4`).

## Compositions

| Id | What |
| --- | --- |
| `Season` | The races in `SEASON_ORDER` (`src/root.tsx`), back to back. The first one gets the slower pace. |
| `OneRace` | Chinese GP alone, the styling reference. |
| `Bahrain` | Bahrain GP in Malaysia alone, the pit-lane start with the Jev box. |

## Layout

| Path | Role |
| --- | --- |
| `src/root.tsx` | Compositions and the season order |
| `src/scenes.tsx` | Title card, final slide, and `RaceVideo` (title → steps → final) |
| `src/run-scene.tsx` | One search step: the picture with its border, clock, Jev's answer bars, the note with the step squares, the Jev box crop, and the filmstrip that zooms into the next step's range between steps |
| `src/season.tsx` | Races in a row |
| `src/timing.ts` | Pace (frames per picture, pause between steps, final slide), and `FASTER`, the steps a race plays faster (Bahrain 2–13 at 1.4×) |
| `src/theme.ts`, `src/kit.tsx`, `src/flags.tsx` | Canvas size, colours, shared pieces, flags (from `flag-icons`) |
| `scripts/prep.mjs` | startfinder output → `races.json` and `public/races/` |
