// Turns startfinder runs into the video's data: src/data/races.json plus images under public/races/<contentId>/.
// Usage: node scripts/prep.mjs <startsDir> <runsDir> <contentId@dateUtc[@outDir]>...
// An outDir (holding starts/ and runs/) overrides the default dirs for that race, e.g. a rerun kept apart.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const [startsDir, runsDir, ...ids] = process.argv.slice(2);
const root = path.resolve(import.meta.dirname, '..');

const clock = (s) => {
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  return `${m}:${r.toFixed(2).padStart(5, '0')}`;
};

/** Copies (and shrinks) an image once; returns its path under public/. */
function image(runDir, rel, outDir, width) {
  const src = path.join(runDir, rel);
  const name = path.basename(rel).replace(/\.jpg$/, `_w${width}.jpg`);
  const dst = path.join(outDir, name);
  if (!fs.existsSync(dst)) execFileSync('magick', [src, '-resize', `${width}x>`, '-quality', '88', dst]);
  return path.relative(path.join(root, 'public'), dst);
}

const prob = (a) => (a?.type === 'noul' ? a.noul : null);
const choice = (a) => (a?.type === 'choice' ? a.probabilities : null);

function lightRead(ans, vis, state) {
  if (!ans[vis] && !ans[state]) return null;
  const p = choice(ans[state]) ?? {};
  return { vis: prob(ans[vis]) ?? 0, red: p.red ?? 0, green: p.green ?? 0, off: p.off ?? 0 };
}

/** startfinder's zoomViewFromBox: a padded square (in 16:9 pixels), at least 20% of the width and 2.5x the box. */
const zoomBox = (b) => {
  const side = Math.max(0.2 * 16, (b.right - b.left) * 2.5 * 16, (b.bottom - b.top) * 2.5 * 9);
  const w = side / 16;
  const h = side / 9;
  if (w >= 0.75 || h >= 0.75) return null;
  const left = Math.min(1 - w, Math.max(0, (b.left + b.right) / 2 - w / 2));
  const top = Math.min(1 - h, Math.max(0, (b.top + b.bottom) / 2 - h / 2));
  return { left, top, right: left + w, bottom: top + h };
};

const races = [];
for (const spec of ids) {
  const [id, dateUtc, resultsDir] = spec.split('@');
  const sDir = resultsDir ? path.join(resultsDir, 'starts') : startsDir;
  const rDir = resultsDir ? path.join(resultsDir, 'runs') : runsDir;
  const start = JSON.parse(fs.readFileSync(path.join(sDir, `${id}.json`), 'utf8'));
  const runDir = path.join(rDir, start.metadata.run);
  const trace = JSON.parse(fs.readFileSync(path.join(runDir, 'trace.json'), 'utf8'));
  const outDir = path.join(root, 'public', 'races', id);
  fs.mkdirSync(outDir, { recursive: true });

  // Where Jev was asked to find a small start light (a `light_box` box question): the zoomed square later
  // steps read, as startfinder's zoomViewFromBox (apps/startfinder/lib/frames.ts) builds it.
  const boxReq = trace.requests.find((r) => r.answers?.light_box?.box);
  const lightBox = boxReq ? zoomBox(boxReq.answers.light_box.box) : null;

  const steps = trace.steps.map((step) => {
    const req = trace.requests.find((r) => r.n === step.request);
    // Which suffix each sent picture was asked about: `frames[i]` → `_i`, `before`/`after` → `_before`/`_after`.
    const suffixOf = new Map();
    if (req?.state?.frames) req.state.frames.forEach((f, i) => suffixOf.set(req.pictures[f.image].sent, `_${i}`));
    for (const k of ['before', 'after']) if (req?.state?.[k]) suffixOf.set(req.pictures[req.state[k].image].sent, `_${k}`);

    const frames = step.frames.map((f) => {
      const sfx = suffixOf.get(f.sent);
      const ans = req?.answers ?? {};
      let read = null;
      if (step.kind === 'scan') {
        read = { counter: choice(ans[`counter${sfx}`]) };
      } else {
        read = {
          gantry: lightRead(ans, `gantry_vis${sfx}`, `gantry_state${sfx}`),
          pit: lightRead(ans, `pit_vis${sfx}`, `pit_state${sfx}`),
        };
      }
      const zoomed = f.sent.includes('_zoom') || f.sent.includes('_light_');
      const crop = f.sent.includes('_corner_') ? 'corner' : zoomed ? 'zoom' : 'whole';
      return {
        time: f.time,
        clock: clock(f.time),
        note: f.note,
        picked: f.picked,
        crop,
        sent: image(runDir, f.sent, outDir, crop === 'corner' ? 280 : 640),
        ...(zoomed && lightBox ? { box: lightBox } : {}),
        full: image(runDir, f.full, outDir, 1440),
        read,
      };
    });
    return {
      n: step.n,
      kind: step.kind,
      result: step.result,
      tokens: req?.inputTokens ?? 0,
      ms: req?.ms ?? 0,
      frames,
    };
  });

  races.push({
    id,
    title: start.title,
    type: start.type,
    dateUtc: dateUtc ?? null,
    startName: start.start.name,
    startS: start.start.ms / 1000,
    startClock: clock(start.start.ms / 1000),
    frame: start.start.frame,
    fps: start.start.fps,
    confidence: start.confidence,
    counter: start.counter,
    model: start.metadata.model,
    requests: start.metadata.cost.requests,
    inputTokens: start.metadata.cost.inputTokens,
    usd: start.metadata.cost.usd,
    tookMs: start.metadata.tookMs,
    steps,
  });
  console.log(`${start.title}: ${steps.length} steps`);
}

fs.mkdirSync(path.join(root, 'src', 'data'), { recursive: true });
fs.writeFileSync(path.join(root, 'src', 'data', 'races.json'), JSON.stringify(races, null, 1));
