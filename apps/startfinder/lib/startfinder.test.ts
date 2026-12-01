// A whole run, against a made-up video and a made-up Jev: only the network and the window are stood in for. A frame
// of the made-up video is its own number, so the stand-in for Jev can "see" which frames it was sent.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseArgs } from './args';
import { resolveToken, signInWith, signOut, tokenFrom } from './auth';
import { enumerateReplays, isFatalBatchError, planBatch, reconcileStarts, runBatch, type CatalogClient, type CatalogReplay } from './batch';
import { defaultOutDir, parseEnvFile } from './config';
import { clock, zoomViewFromBox, type Frame, type FrameSource, type View } from './frames';
import { findStart, type RunInput } from './run';

const FPS = 50;

/* eslint-disable @typescript-eslint/no-explicit-any */

function fakeSource(seconds: number): FrameSource {
  const lastIndex = Math.floor((seconds - 0.5) * FPS);
  const source = {
    duration: seconds,
    fps: FPS,
    sourceWidth: 1920,
    sourceHeight: 1080,
    frameSec: 1 / FPS,
    lastIndex,
    indexAt: (s: number) => Math.min(lastIndex, Math.max(0, Math.round(s * FPS))),
    timeOf: (i: number) => Math.round((i / FPS) * 1000) / 1000,
    // The corner of a frame is that frame again: the made-up Jev answers by what a question is about, not by the picture.
    capture: async (wanted: number, view: View = { box: null, width: 1120, name: 'whole' }): Promise<Frame> => {
      const index = Math.min(lastIndex, Math.max(0, Math.round(wanted)));
      return { time: index / FPS, index, jpeg: Buffer.from(`frame:${index}:${view.name}`), width: view.width, height: view.width, file: `/nowhere/${index}.jpg`, full: `/nowhere/${index}_full.jpg`, box: view.box ?? null };
    },
  };
  return source as unknown as FrameSource;
}

/** A made-up session: when it starts (and starts again), and what its pictures would show. */
interface World {
  /** Frame numbers of each start: the first is the answer, the rest are restarts, or the later parts of qualifying. */
  starts: number[];
  /** Qualifying: the start is the pit exit light going from red to green, and the counter is the session clock. */
  qualifying?: boolean;
  /** Qualifying: how long the first part's clock counts down from, in seconds. */
  length?: number;
  /** Whether the start signal is on screen as it changes. */
  lightShown: boolean;
  /** A race started behind the safety car: no red lights, a light that turns green (on gantry, or pit lane when `safetyCarPit` is set). */
  safetyCar?: boolean;
  /** Safety-car start from the pit lane: gantry is not visible, pit exit light is visible and turns red -> green. */
  safetyCarPit?: boolean;
  /** Tiny edge pit-exit light: low confidence on whole frame (g=0.62, vis=0.65), crystal clear once zoomed via Jev box. */
  edgeGreenLight?: boolean;
  /** Camera cuts directly to an already-green pit exit light (pit exit wasn't visible before): must NOT be accepted. */
  pitCutToGreen?: boolean;
  /** Frames the lap counter is out of the picture in, as it is for a replay or under a banner: from, up to. */
  counterAway?: [number, number][];
  /** The last frame the lights are lit in reads as not quite lit, as one did at Silverstone: 0.7. */
  dimLastLit?: boolean;
  /** Multi-frame context pull: in an 8-frame strip, the first dark frame reads 0.61 (Chinese GP pattern); 2-frame check is clean. */
  pulledFirstDark?: boolean;
  /** Coarse-strip bleed: on the 1.5 s coarse strip, the first dark frame after lights-out reads 0.87 (Barcelona GP pattern). */
  coarseBleedLit?: boolean;
  /** Safety-car green light reads 0.76 on refinement strips (just below LIT=0.80), 0.90 on coarse & 2-frame check (Bahrain-in-Malaysia pattern). */
  dimGreenRefine?: boolean;
  /** The frame right before lights out is half-dimmed mid-exposure, reading 0.52 in isolation (2026 Dutch GP pattern). */
  midExposureShutoff?: boolean;
  /** The frame right before lights out reads off on the 8-frame strip but half-dimmed (0.56) in isolation (2025 Bahrain GP pattern). */
  afterMidExposureShutoff?: boolean;
  /** On the consecutive strip, `start` itself is pulled to red=0.85 so check starts on `(start, start+1)` (both `after`) and must walk back. */
  stripShiftForward?: boolean;
  /** False pre-grid red spike 7–8 s before lights out (e.g. medical car tail lights in 2025 Qatar GP). */
  preGridFalseRed?: boolean;
  /** Session clock appears BEFORE the green light (e.g. 2026 Italian Q / Singapore SQ showing 18:00/12:00 early). */
  clockBeforeStart?: boolean;
  /** Pit exit light goes dark/off before turning green (2026 United States GP Qualifying pattern). */
  pitOffBeforeGreen?: boolean;
  /** Qualifying/practice where pit exit is hidden/side-on and the overhead start gantry turns off -> green (COTA pattern). */
  qualifyingGantry?: boolean;
  /** Pit exit light has borderline visibility (0.40) on wide shots, crystal clear once zoomed via proactive Jev box. */
  pitBorderlineWide?: boolean;
  /** One blurred/transitioning frame right before a clock tick reads `other` on the fine tick strip. */
  blurredClockTick?: boolean;
}

/** In a made-up race the lap counter comes up this long after the start, and a lap takes this long. */
const COUNTER_AFTER = 3.5 * FPS;
const LAP = 90 * FPS;

const choice = (pick: string, options: string[], sure = 0.97) => ({
  type: 'choice',
  choice: pick,
  confidence: sure,
  probabilities: Object.fromEntries(options.map((o) => [o, o === pick ? sure : (1 - sure) / Math.max(1, options.length - 1)])),
});
const noul = (yes: boolean) => ({ type: 'noul', noul: yes ? 0.97 : 0.03 });

/** Jev, as a made-up one that sees the frames it is sent. */
function fakeJev(world: World): { fetch: typeof fetch; requests: number } {
  const state = { requests: 0, fetch: null as unknown as typeof fetch };
  state.fetch = (async (_url: unknown, init?: { body?: BodyInit; headers?: Record<string, string> }) => {
    state.requests += 1;
    // As the SDK sends it: a form whose `request` part is the JSON, with each picture's bytes in a part of its own.
    const form = await new Response(init?.body, { headers: { 'Content-Type': init!.headers!['Content-Type'] } }).formData();
    const body = JSON.parse(String(form.get('request')));
    const frames = new Map<string, { index: number; view: string }>();
    for (const [ref, asset] of Object.entries(body.assets as Record<string, { part: string }>)) {
      const [, idx, viewName] = (await (form.get(asset.part) as File).text()).split(':');
      frames.set(ref, { index: Number(idx), view: viewName || 'whole' });
    }
    const frameOf = (ref: string) => frames.get(ref)!.index;
    const viewOf = (ref: string) => frames.get(ref)!.view;
    const answers: Record<string, unknown> = {};
    for (const [id, question] of Object.entries(body.questions as Record<string, any>)) {
      const options = question.criteria ? Object.keys(question.criteria) : [];
      if (id === 'light_box') {
        answers[id] = { type: 'box', box: { left: 0.01, right: 0.07, top: 0.37, bottom: 0.46 }, confidence: 0.46 };
        continue;
      }
      if (/^(seen|s1|s2|t|tick)_\d+$/.test(id)) {
        // The clock's digits: whole seconds left, from COUNTER_AFTER (or before start when `clockBeforeStart`).
        const [prefix, idxStr] = id.split('_');
        const i = frameOf(body.state.frames[Number(idxStr)].image);
        const since = i - world.starts[0];
        const minSince = world.clockBeforeStart ? -4.5 * FPS : COUNTER_AFTER;
        const left = since < 0 ? (world.length ?? 0) : (world.length ?? 0) - 1 - Math.floor(since / FPS);
        const hrs = Math.floor(left / 3600);
        const mins = Math.floor((left >= 3600 ? left % 3600 : left) / 60);
        const secs = left % 60;
        const mm = String(mins).padStart(2, '0');
        const ss = String(secs).padStart(2, '0');
        const fmt = left >= 3600 ? `${hrs}:${mm}:${ss}` : `${Math.floor(left / 60)}:${ss}`;
        if (prefix === 'seen') {
          answers[id] = noul(since >= minSince);
        } else if (prefix === 's1') {
          answers[id] = choice(ss[0], options);
        } else if (prefix === 's2') {
          answers[id] = choice(ss[1], options);
        } else if (prefix === 't') {
          answers[id] = choice(options.includes(fmt) ? fmt : 'other', options);
        } else {
          // Atomic 3-way fine tick choice (`before | after | other`).
          const beforeText = String(question.criteria.before ?? '');
          const afterText = String(question.criteria.after ?? '');
          const blurred = world.blurredClockTick && since >= 0 && since % FPS === FPS - 1;
          const pick = blurred ? 'other' : beforeText.includes(fmt) ? 'before' : afterText.includes(fmt) ? 'after' : 'other';
          answers[id] = choice(pick, options);
        }
      } else if (/^counter_\d+$/.test(id)) {
        // The counter comes up a few seconds after the first start. A race's counts laps from there, and
        // qualifying's is on its first part until the second begins.
        const i = frameOf(body.state.frames[Number(id.split('_')[1])].image);
        const since = i - world.starts[0];
        const minSince = world.clockBeforeStart ? -4.5 * FPS : COUNTER_AFTER;
        const away = (world.counterAway ?? []).some(([from, to]) => i >= from && i < to);
        const first = world.qualifying ? world.starts.length < 2 || i < world.starts[1] : since < LAP;
        answers[id] = choice(since < minSince || away ? 'none' : first ? 'first' : 'later', options);
      } else {
        // Atomic visibility + state questions for gantry and pit exit light (in a strip or the 2-frame check).
        const m = id.match(/^(gantry|pit)_(vis|state)_(\d+|before|after)$/);
        if (!m) throw new Error(`unexpected question id: ${id}`);
        const [, source, kind, target] = m;
        const isStrip = /^\d+$/.test(target);
        const image = isStrip ? body.state.frames[Number(target)].image : body.state[target].image;
        const i = frameOf(image);
        const zoomed = viewOf(image) === 'light';
        const stripSpacing = isStrip && body.state.frames.length > 1 ? frameOf(body.state.frames[1].image) - frameOf(body.state.frames[0].image) : 0;
        const started = world.starts.some((s) => s <= i && i < s + 60 * FPS);
        const stateChoice = (red: number, green: number, off: number) => {
          const probabilities = { red, green, off };
          const pick = red >= green && red >= off ? 'red' : green >= off ? 'green' : 'off';
          return { type: 'choice', choice: pick, confidence: probabilities[pick], probabilities };
        };

        if (world.edgeGreenLight) {
          if (zoomed) {
            // Zoomed into the edge pit-exit light: pit exit is crystal clear red -> green.
            if (source === 'pit') {
              if (kind === 'vis') answers[id] = noul(true);
              else answers[id] = started ? stateChoice(0.01, 0.97, 0.02) : stateChoice(0.97, 0.01, 0.02);
            } else {
              if (kind === 'vis') answers[id] = noul(false);
              else answers[id] = stateChoice(0.05, 0.05, 0.9);
            }
          } else {
            // Wide shot: tiny edge light reads modestly on gantry (0.01 -> 0.62) and low on pit_vis.
            if (source === 'gantry') {
              if (kind === 'vis') answers[id] = { type: 'noul', noul: started ? 0.74 : 0.55 };
              else answers[id] = started ? stateChoice(0.36, 0.62, 0.02) : stateChoice(0.66, 0.01, 0.33);
            } else {
              if (kind === 'vis') answers[id] = { type: 'noul', noul: 0.25 };
              else answers[id] = stateChoice(0.5, 0.2, 0.3);
            }
          }
          continue;
        }

        if (source === 'pit') {
          const isPitRace = !!world.safetyCarPit || !!world.pitCutToGreen;
          const visible = world.lightShown && !world.qualifyingGantry && (world.qualifying || (isPitRace && (!world.pitCutToGreen || started)));
          if (world.pitBorderlineWide && !zoomed) {
            if (kind === 'vis') answers[id] = { type: 'noul', noul: 0.4 };
            else answers[id] = started ? stateChoice(0.25, 0.55, 0.2) : stateChoice(0.65, 0.15, 0.2);
          } else if (kind === 'vis') {
            answers[id] = noul(visible);
          } else if (!visible) {
            answers[id] = stateChoice(0.05, 0.05, 0.9);
          } else if (started) {
            if (world.dimGreenRefine && isStrip && stripSpacing < 50) answers[id] = stateChoice(0.14, 0.76, 0.1);
            else answers[id] = stateChoice(0.01, 0.97, 0.02);
          } else if (world.pitOffBeforeGreen) {
            answers[id] = stateChoice(0.32, 0.01, 0.67);
          } else if (world.starts.some((s) => i < s && i >= s - 20 * FPS)) {
            answers[id] = stateChoice(0.97, 0.01, 0.02);
          } else {
            answers[id] = stateChoice(0.02, 0.02, 0.96);
          }
        } else {
          // Gantry start lights
          const visible = world.lightShown && ((!world.qualifying && !world.safetyCarPit && !world.pitCutToGreen) || !!world.qualifyingGantry);
          if (kind === 'vis') {
            answers[id] = noul(visible);
          } else if (!visible) {
            answers[id] = stateChoice(0.05, 0.05, 0.9);
          } else if (world.safetyCar || world.qualifyingGantry) {
            if (!started) answers[id] = stateChoice(0.02, 0.02, 0.96);
            else if (world.dimGreenRefine && isStrip && stripSpacing < 50) answers[id] = stateChoice(0.14, 0.76, 0.1);
            else answers[id] = stateChoice(0.01, 0.97, 0.02);
          } else if (world.dimLastLit && world.starts.includes(i + 1)) {
            answers[id] = stateChoice(0.7, 0.01, 0.29);
          } else if (world.midExposureShutoff && world.starts.includes(i + 1)) {
            const r = isStrip ? 0.8 : 0.52;
            answers[id] = stateChoice(r, 0.01, 1 - r - 0.01);
          } else if (world.afterMidExposureShutoff && world.starts.includes(i + 1)) {
            const r = isStrip ? 0.2 : 0.56;
            answers[id] = stateChoice(r, 0.01, 1 - r - 0.01);
          } else if (world.stripShiftForward && isStrip && stripSpacing === 1 && world.starts.includes(i)) {
            answers[id] = stateChoice(0.85, 0.01, 0.14);
          } else if (world.pulledFirstDark && isStrip && world.starts.includes(i)) {
            answers[id] = stateChoice(0.61, 0.01, 0.38);
          } else if (world.coarseBleedLit && isStrip && stripSpacing >= 50 && world.starts.some((s) => i >= s && i < s + stripSpacing)) {
            answers[id] = stateChoice(0.87, 0.01, 0.12);
          } else if (world.preGridFalseRed && world.starts.some((s) => i >= s - 8 * FPS && i < s - 6 * FPS)) {
            answers[id] = stateChoice(0.85, 0.01, 0.14);
          } else if (!started && world.starts.some((s) => i < s && i >= s - 4 * FPS)) {
            answers[id] = stateChoice(0.97, 0.01, 0.02);
          } else {
            answers[id] = stateChoice(0.01, 0.01, 0.98);
          }
        }
      }
    }
    return new Response(JSON.stringify({ model: 'jev-made-up', answers, usage: { input_tokens: 1000, output_tokens: 0 } }), { status: 200 });
  }) as unknown as typeof fetch;
  return state;
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function run(world: World, type: string, seconds: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'startfinder-'));
  dirs.push(dir);
  const jev = fakeJev(world);
  const lines: string[] = [];
  const input: RunInput = {
    args: parseArgs([]),
    env: { TYPESAFE_API_KEY: 'made-up' },
    config: path.join(dir, 'config'),
    replay: { contentId: 42, title: 'A made-up session', type: type as never, year: 2026, event: 'Nowhere', meetingKey: '7', sessionKey: '11', channel: {} as never },
    frames: fakeSource(seconds),
    win: { webContents: { executeJavaScript: async () => undefined } } as never,
    outRoot: path.join(dir, 'out'),
    runDir: path.join(dir, 'out', 'runs', 'one'),
    log: (...parts) => void lines.push(parts.join(' ')),
    fetch: jev.fetch,
  };
  return { input, jev, lines, dir };
}

const kinds = (file: { steps: { kind: string }[] }) => file.steps.map((s) => s.kind).join(' ');
/** The video seconds a step read. */
const times = (step: { frames: { time: number }[] }) => step.frames.map((f) => f.time);

describe('a run, on a made-up video', () => {
  it('finds lights out of a race to the frame, and writes it out', async () => {
    const start = 26_680; // 533.60 s
    const { input, jev, dir, lines } = run({ starts: [start], lightShown: true }, 'race', 7_897);
    const file = await findStart(input);
    expect(file.found).toBe(true);
    expect(file.start).toMatchObject({ name: 'lights out', frame: start, ms: 533_600, fps: FPS, precisionMs: 20 });
    // One strip where a race usually starts, two to close in on the lap counter, four of lights, and the check:
    // a request each, and nothing else is asked.
    expect(kinds(file)).toBe('scan scan scan lights lights lights lights check');
    expect(jev.requests).toBe(8);
    expect(file.steps[0]).toMatchObject({ n: 1, result: expect.stringMatching(/the lap counter shows lap 1 at 9:00/) });
    expect(times(file.steps[0])).toEqual([390, 420, 450, 480, 510, 540, 570, 600]);
    expect(file.steps.at(-1)!.result).toMatch(/Accepted: lights out is at 8:53\.60/);
    // The lap counter was all it asked of the scan's frames: one question a frame.
    expect(lines.some((l) => /^scan: 6:30\.00 none 0\.97, /.test(l))).toBe(true);
    // The counter came up 3.5 s after the start, and the scan knew it to within a second.
    expect(file.counter).toMatchObject({ what: 'lap counter', shows: 'lap 1' });
    expect(file.counter!.ms).toBeGreaterThanOrEqual(537_100);
    expect(file.counter!.ms).toBeLessThan(538_100);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'out', 'starts', '42.json'), 'utf8'))).toMatchObject({ contentId: 42, sessionKey: 11, found: true, start: { ms: 533_600 } });
    // The start file says when and how it was found, and where the run is. The trace has the run whole: each
    // step with the pictures it read, and each request to Jev with its questions and its answers in full.
    const written = JSON.parse(fs.readFileSync(path.join(dir, 'out', 'starts', '42.json'), 'utf8'));
    expect(written.metadata).toMatchObject({ run: 'one', model: 'jev-made-up', cost: { requests: 8 } });
    expect(Date.parse(written.metadata.detectedAt)).toBeGreaterThan(0);
    expect(written.steps).toBeUndefined();
    const trace = JSON.parse(fs.readFileSync(path.join(dir, 'out', 'runs', 'one', 'trace.json'), 'utf8'));
    expect(trace.start).toEqual(written.start);
    expect(trace.requests).toHaveLength(8);
    expect(trace.steps.map((s: { request: number }) => s.request)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(trace.steps[0].frames[5]).toMatchObject({ time: 540, note: 'lap 1', picked: true });
    const first = trace.requests[0];
    expect(Object.keys(first.questions)).toHaveLength(8);
    expect(first.answers.counter_5).toMatchObject({ type: 'choice', choice: 'first', probabilities: { first: 0.97 } });
    expect(Object.values(first.pictures as Record<string, { time: number }>).map((p) => p.time)).toEqual([390, 420, 450, 480, 510, 540, 570, 600]);
    expect(Object.values(first.pictures as Record<string, { box: { left: number; right: number } | null }>)[0].box).toMatchObject({ left: 0, right: 0.2 });
    expect(trace.steps[0].frames[0].box).toMatchObject({ left: 0, right: 0.2 });
    expect(trace.steps.at(-1)!.frames[0].box).toBeNull();
    expect(trace.events.some((e: { text: string }) => /lap counter: appears at/.test(e.text))).toBe(true);
    expect(trace.events.some((e: { text: string }) => /check .*accepted/.test(e.text))).toBe(true);
    expect(JSON.stringify(first.state)).toContain(Object.keys(first.pictures)[0]);
    // Every request is in what the run says it cost.
    expect(file.metadata.cost.requests).toBe(jev.requests);
    expect(file.metadata.cost.inputTokens).toBe(jev.requests * 1000);
  });

  it('finds lights out of a sprint the same way', async () => {
    const start = 24_179; // 483.58 s
    const { input } = run({ starts: [start], lightShown: true }, 'sprint', 3_600);
    const file = await findStart(input);
    expect(file.start).toMatchObject({ name: 'lights out', frame: start });
    expect(file.type).toBe('sprint');
  });

  it('finds the first start of a race that is started again, past the first strip of the scan', async () => {
    const start = 255_117; // 1:25:02.34, after a long delay
    const restart = 400_000;
    const { input } = run({ starts: [start, restart], lightShown: true }, 'race', 11_583);
    const file = await findStart(input);
    expect(file.found).toBe(true);
    expect(file.start).toMatchObject({ name: 'lights out', frame: start });
    // Not where a race usually starts, so the scan went on from there: two strips, a frame every five minutes,
    // before the lap counter turned up.
    expect(file.steps[0]).toMatchObject({ kind: 'scan' });
    expect(times(file.steps[0])).toEqual([390, 420, 450, 480, 510, 540, 570, 600]);
    expect(file.steps[1]).toMatchObject({ kind: 'scan' });
    expect(times(file.steps[1])).toEqual([900, 1200, 1500, 1800, 2100, 2400, 2700, 3000]);
    expect(file.steps.filter((s) => s.kind === 'scan' && s.frames.length > 1 && s.frames[1].time - s.frames[0].time === 300)).toHaveLength(2);
    // Nothing past the first lap counter was looked at, so the restart never came into it.
    expect(Math.max(...file.steps.flatMap(times))).toBeLessThan(restart / FPS);
  });

  it('is not thrown by the lap counter being out of the picture when the scan passes', async () => {
    const start = 26_680; // 533.60 s: the counter comes up at 537.10 s
    // Away at 9:30, the frame of the scan after the one it is first seen in: it is looked for again in the seconds after.
    const later = run({ starts: [start], lightShown: true, counterAway: [[28_400, 28_600]] }, 'race', 7_897);
    const one = await findStart(later.input);
    expect(one.start?.frame).toBe(start);
    expect(one.steps[1]).toMatchObject({ kind: 'scan', result: expect.stringMatching(/Looked again in the seconds after 9:00: the lap counter is still there/) });
    expect(times(one.steps[1])).toEqual([547, 554, 561]);
    // Away at 9:00, the first frame of the scan after the start, and back two seconds on: a frame with no counter
    // says nothing, the scan goes on to 9:30, and the start is still within reach of where the counter comes back.
    const first = run({ starts: [start], lightShown: true, counterAway: [[26_900, 27_100]] }, 'race', 7_897);
    const file = await findStart(first.input);
    expect(file.start?.frame).toBe(start);
    expect(file.steps[0].result).toMatch(/the lap counter shows lap 1 at 9:30/);
  });

  it('goes on past a frame with the lap counter under a banner, and comes back for lap 1', async () => {
    const start = 255_372; // 1:25:07.44
    // Covered at 1:30:00, the first frame of the scan after the start, and for a minute around it.
    const { input } = run({ starts: [start], lightShown: true, counterAway: [[268_500, 271_500]] }, 'race', 11_583);
    const file = await findStart(input);
    expect(file.start?.frame).toBe(start);
    // The frame under the banner counted for nothing: the scan went on to the next, which showed a later lap.
    expect(file.steps.some((s) => /^Scanned 55:00 to 1:30:00.*no lap counter yet/.test(s.result))).toBe(true);
    expect(file.steps.some((s) => /the lap counter shows a later lap at 1:35:00/.test(s.result))).toBe(true);
    // Closing in found it already on a later lap where the banner went, so the step of the scan before was closed in on.
    expect(file.counter).toMatchObject({ what: 'lap counter', shows: 'lap 1' });
    expect(file.counter!.ms).toBeLessThan(5_112_000);
  });

  it('looks for lap 1 further back when the counter comes back with no start signal before it', async () => {
    const start = 26_000; // 520.00 s: the counter comes up at 523.50 s, and is away from 538 s to 572 s
    const { input, lines } = run({ starts: [start], lightShown: true, counterAway: [[26_900, 28_600]] }, 'race', 7_897);
    const file = await findStart(input);
    expect(file.start?.frame).toBe(start);
    // First seen at 10:00, and found to come up at 9:32: half a minute after the start, too late for the lights.
    expect(file.steps[0].result).toMatch(/the lap counter shows lap 1 at 10:00/);
    expect(lines.some((l) => /^lap counter: appears at 9:3[12]\.\d\d, .*lap 1/.test(l))).toBe(true);
    // Two steps of the scan back it was there on lap 1 too, a few seconds after the start.
    expect(file.counter!.ms).toBeGreaterThanOrEqual(523_500);
    expect(file.counter!.ms).toBeLessThan(524_500);
  });

  it('checks the next frame when Jev is unsure of the last one the lights are lit in', async () => {
    const start = 26_568; // 531.36 s
    const { input } = run({ starts: [start], lightShown: true, dimLastLit: true }, 'race', 7_897);
    const file = await findStart(input);
    expect(file.start?.frame).toBe(start);
    // The frame before was checked first and turned down, with the lights still lit in it.
    const checks = file.steps.filter((s) => s.kind === 'check');
    expect(checks).toHaveLength(2);
    expect(checks[0].result).toMatch(/Not accepted/);
    expect(checks[1].result).toMatch(/Accepted: lights out is at 8:51\.36/);
  });

  it('finds the green light of a race started behind the safety car', async () => {
    const start = 255_372; // 1:25:07.44
    const { input } = run({ starts: [start], lightShown: true, safetyCar: true }, 'race', 11_583);
    const file = await findStart(input);
    expect(file.found).toBe(true);
    expect(file.start).toMatchObject({ name: 'green light', frame: start, ms: 5_107_440, precisionMs: 20 });
  });

  it('finds the pit exit green light of a safety-car start from the pit lane', async () => {
    const start = 255_372; // 2025 Belgian GP pattern: gantry hidden, pit exit visible red -> green
    const { input } = run({ starts: [start], lightShown: true, safetyCarPit: true }, 'race', 11_583);
    const file = await findStart(input);
    expect(file.found).toBe(true);
    expect(file.start).toMatchObject({ name: 'green light', frame: start, ms: 5_107_440, precisionMs: 20 });
  });

  it('does not accept a camera cut straight to an already-green pit exit light', async () => {
    const start = 255_372; // 2026 Bahrain-in-Malaysia pattern: pit exit not visible before the cut
    const { input } = run({ starts: [start], lightShown: true, pitCutToGreen: true }, 'race', 11_583);
    const file = await findStart(input);
    expect(file.found).toBe(false);
  });

  it('localizes a tiny edge green light with Jev box and zooms in for refinement and check', async () => {
    const start = 255_372; // 2026 Bahrain-in-Malaysia edge pit-exit light pattern
    const { input, lines } = run({ starts: [start], lightShown: true, edgeGreenLight: true }, 'race', 11_583);
    const file = await findStart(input);
    expect(file.found).toBe(true);
    expect(file.start).toMatchObject({ name: 'green light', frame: start, ms: 5_107_440, precisionMs: 20 });
    expect(lines.some((l) => /^box .*zooming to \[0\.00\.\.0\.20/.test(l))).toBe(true);
    expect(file.events.some((e) => /^box .*zooming to \[0\.00\.\.0\.20/.test(e.text))).toBe(true);
    expect(file.steps.at(-1)!.frames[0].box).toMatchObject({ left: 0, right: 0.2 });
  });

  it('recovers when multi-frame context pulls the first dark frame above 0.40 on the consecutive strip', async () => {
    const start = 27_359; // 547.18 s (2026 Chinese GP pattern)
    const { input } = run({ starts: [start], lightShown: true, pulledFirstDark: true }, 'race', 7_897);
    const file = await findStart(input);
    expect(file.found).toBe(true);
    expect(file.start).toMatchObject({ name: 'lights out', frame: start, ms: 547_180, precisionMs: 20 });
  });

  it('shifts back into the preceding coarse interval when coarse context bleed puts lo past lights out', async () => {
    const start = 25_750; // 515.00 s (2026 Barcelona GP pattern)
    const { input, lines } = run({ starts: [start], lightShown: true, coarseBleedLit: true }, 'race', 7_897);
    const file = await findStart(input);
    expect(file.found).toBe(true);
    expect(file.start).toMatchObject({ name: 'lights out', frame: start, ms: 515_000, precisionMs: 20 });
    expect(lines.some((l) => /already past the start; shifting back/.test(l))).toBe(true);
  });

  it('refines a safety-car green light whose refinement probability lands just below LIT', async () => {
    const start = 255_372;
    const { input } = run({ starts: [start], lightShown: true, safetyCar: true, dimGreenRefine: true }, 'race', 11_583);
    const file = await findStart(input);
    expect(file.found).toBe(true);
    expect(file.start).toMatchObject({ name: 'green light', frame: start, ms: 5_107_440, precisionMs: 20 });
  });

  it('straddles a half-dimmed mid-exposure shutoff frame with a 2-frame check (40 ms precision)', async () => {
    const start = 25_799; // 515.98 s (2026 Dutch GP pattern: 515.96 s half-dimmed at 0.52)
    const { input } = run({ starts: [start], lightShown: true, midExposureShutoff: true }, 'race', 7_897);
    const file = await findStart(input);
    expect(file.found).toBe(true);
    expect(file.start).toMatchObject({ name: 'lights out', frame: start, ms: 515_980, precisionMs: 40 });
    const checks = file.steps.filter((s) => s.kind === 'check');
    expect(checks).toHaveLength(2);
    expect(checks[0].result).toMatch(/Not accepted/);
    expect(checks[1].result).toMatch(/Accepted: lights out is at 8:35\.98/);
  });

  it('steps `after` forward via the truth table when `after` is a half-dimmed shutoff frame', async () => {
    const start = 26_544; // 530.88 s (2025 Bahrain GP pattern: 530.86 s reads red=0.56 in isolation)
    const { input } = run({ starts: [start], lightShown: true, afterMidExposureShutoff: true }, 'race', 7_897);
    const file = await findStart(input);
    expect(file.found).toBe(true);
    expect(file.start).toMatchObject({ name: 'lights out', frame: start, ms: 530_880, precisionMs: 40 });
    const checks = file.steps.filter((s) => s.kind === 'check');
    expect(checks).toHaveLength(2);
    expect(checks[0].result).toMatch(/Not accepted/);
    expect(checks[1].result).toMatch(/Accepted: lights out is at 8:50\.88/);
  });

  it('walks backward via the truth table when both initially checked frames are already off', async () => {
    const start = 26_680; // 533.60 s
    const { input } = run({ starts: [start], lightShown: true, stripShiftForward: true }, 'race', 7_897);
    const file = await findStart(input);
    expect(file.found).toBe(true);
    expect(file.start).toMatchObject({ name: 'lights out', frame: start, ms: 533_600, precisionMs: 20 });
    const checks = file.steps.filter((s) => s.kind === 'check');
    expect(checks).toHaveLength(2);
    expect(checks[0].result).toMatch(/Not accepted/);
    expect(checks[1].result).toMatch(/Accepted: lights out is at 8:53\.60/);
  });

  it('ignores a pre-grid false red spike before the real start lights come on', async () => {
    const start = 25_750; // 515.00 s (2025 Qatar GP pattern)
    const { input } = run({ starts: [start], lightShown: true, preGridFalseRed: true }, 'race', 7_897);
    const file = await findStart(input);
    expect(file.found).toBe(true);
    expect(file.start).toMatchObject({ name: 'lights out', frame: start, ms: 515_000, precisionMs: 20 });
  });

  it('says so when the start signal is not shown, and where the lap counter comes up', async () => {
    const start = 26_680;
    const { input, dir } = run({ starts: [start], lightShown: false }, 'race', 7_897);
    const file = await findStart(input);
    expect(file.found).toBe(false);
    expect(file.start).toBeNull();
    expect(file.reason).toMatch(/lap counter appears at 8:57\.\d\d, on lap 1, but the start signal was not seen to change in the 31\.5 s before it/);
    // Three strips back from the lap counter showed no light changing, and no earlier lap 1 was there to try.
    expect(file.steps.filter((s) => s.kind === 'lights')).toHaveLength(3);
    expect(file.steps.filter((s) => s.kind === 'check')).toHaveLength(0);
    expect(file.counter).toMatchObject({ shows: 'lap 1' });
    expect(file.between).toBeNull();
    // Kept with the run AND written to starts/{contentId}.json as found: false so batch mode reconciles it.
    expect(fs.existsSync(path.join(dir, 'out', 'runs', 'one', 'trace.json'))).toBe(true);
    const written = JSON.parse(fs.readFileSync(path.join(dir, 'out', 'starts', '42.json'), 'utf8'));
    expect(written).toMatchObject({ contentId: 42, found: false, start: null, reason: expect.stringMatching(/start signal was not seen/) });
  });

  it('does not write starts/{contentId}.json when a runtime error interrupts the scan', async () => {
    const { input, dir } = run({ starts: [26_680], lightShown: true }, 'race', 7_897);
    input.frames.capture = async () => {
      throw new Error('capture failed');
    };
    await expect(findStart(input)).rejects.toThrow(/capture failed/);
    expect(fs.existsSync(path.join(dir, 'out', 'runs', 'one', 'trace.json'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'out', 'starts', '42.json'))).toBe(false);
  });

  it('says so when the race never starts in the video', async () => {
    const { input } = run({ starts: [10_000_000], lightShown: true }, 'race', 1_800);
    const file = await findStart(input);
    expect(file.found).toBe(false);
    expect(file.reason).toMatch(/whole video was scanned, 30:00 of it, and the lap counter never showed a lap/);
    expect(file.counter).toBeNull();
  });

  it('finds the green light of qualifying by its session clock, and never looks at Q2', async () => {
    const q1 = 15_408; // 5:08.16
    const q2 = 90_000; // 30:00
    const { input, jev } = run({ starts: [q1, q2], lightShown: true, qualifying: true, length: 1080 }, 'qualifying', 5_472);
    const file = await findStart(input);
    expect(file.start).toMatchObject({ name: 'green light', frame: q1, ms: 308_160, precisionMs: 20 });
    expect(file.by).toBe('light');
    // Where qualifying usually starts, a frame every half minute: the clock is up in Q1 by 5:30.
    expect(file.steps[0]).toMatchObject({ kind: 'scan', result: expect.stringMatching(/the session clock shows Q1 at 5:30/) });
    expect(times(file.steps[0])).toEqual([210, 240, 270, 300, 330, 360, 390, 420]);
    // The clock's tick is read in two looks (+ a 2-frame minutes request) and puts the start on the same frame.
    // The light is then looked for in the two and a half seconds around there only: three strips, down to consecutive frames.
    expect(kinds(file)).toBe('scan scan scan clock clock lights lights lights check');
    expect(jev.requests).toBe(10);
    const lights = file.steps.filter((s) => s.kind === 'lights');
    expect(times(lights[0])[0]).toBeCloseTo(306.66);
    expect(times(lights[0]).at(-1)).toBeCloseTo(309.16);
    expect(file.clock).toMatchObject({ ms: 308_160, reads: '17:55' });
    expect(file.counter).toMatchObject({ what: 'session clock', shows: 'Q1' });
    expect(file.counter!.ms).toBeGreaterThanOrEqual(311_660);
    expect(file.counter!.ms).toBeLessThan(312_660);
    expect(Math.max(...file.steps.flatMap(times))).toBeLessThan(q2 / FPS);
  });

  it('comes back for SQ1 when the scan first meets the clock in SQ2', async () => {
    const sq1 = 15_408; // 5:08.16, long before where a sprint qualifying usually starts
    const sq2 = 51_408; // 17:08.16
    const { input } = run({ starts: [sq1, sq2], lightShown: true, qualifying: true, length: 720 }, 'sprint-qualifying', 5_472);
    const file = await findStart(input);
    expect(file.start).toMatchObject({ name: 'green light', frame: sq1 });
    expect(file.steps[0].result).toMatch(/the session clock shows a later part at 17:30/);
    expect(file.counter).toMatchObject({ what: 'session clock', shows: 'SQ1' });
    expect(file.clock?.ms).toBe(308_160);
  });

  it('goes by the session clock when the pit exit light is not shown turning green', async () => {
    const q1 = 15_408;
    const { input } = run({ starts: [q1], lightShown: false, qualifying: true, length: 1080 }, 'qualifying', 5_472);
    const file = await findStart(input);
    expect(file.found).toBe(true);
    expect(file.by).toBe('session clock');
    // 17:55 comes up four seconds after the start, and the clock starts from 18:00.
    expect(file.start).toMatchObject({ name: 'green light', frame: q1, precisionMs: 1000 });
    expect(file.clock).toMatchObject({ ms: 308_160, tickMs: 312_160, reads: '17:55' });
    // One strip around where the clock puts it showed no light turning.
    expect(file.steps.filter((s) => s.kind === 'lights')).toHaveLength(1);
    expect(file.steps.filter((s) => s.kind === 'check')).toHaveLength(0);
  });

  it('does not count back from a clock that is not in its first 90 seconds', async () => {
    // The clock is out of the picture for the first two minutes of Q1, and the light isn't shown.
    const q1 = 15_408;
    const { input, lines } = run({ starts: [q1], lightShown: false, qualifying: true, length: 1080, counterAway: [[q1, q1 + 120 * FPS]] }, 'qualifying', 5_472);
    const file = await findStart(input);
    expect(file.found).toBe(false);
    expect(file.clock).toBeNull();
    expect(lines.some((l) => /not believed, the clock is not in its first 90 s/.test(l))).toBe(true);
    expect(file.reason).toMatch(/session clock appears at 7:08\.\d\d, on Q1, but the start could not be counted back from it: it is not within 90 s of 18:00/);
    // Without the clock the light is not looked for at all.
    expect(file.steps.filter((s) => s.kind === 'lights')).toHaveLength(0);
  });

  it('accepts a Q1 session clock that first appears 55 seconds into the session', async () => {
    // 2026 British / Singapore Q pattern: timing tower stays off-screen for ~55 s after green light.
    const q1 = 15_408; // 5:08.16
    const { input } = run({ starts: [q1], lightShown: true, qualifying: true, length: 1080, counterAway: [[q1, q1 + 55 * FPS]] }, 'qualifying', 5_472);
    const file = await findStart(input);
    expect(file.found).toBe(true);
    expect(file.by).toBe('light');
    expect(file.start).toMatchObject({ name: 'green light', frame: q1, ms: 308_160, precisionMs: 20 });
  });

  it('accepts a qualifying green light even when the session clock appeared before green', async () => {
    // 2026 Italian Q / Singapore SQ pattern: clock shows 18:00 before green light so toCounter < 0.
    const q1 = 15_408;
    const { input } = run({ starts: [q1], lightShown: true, qualifying: true, length: 1080, clockBeforeStart: true }, 'qualifying', 5_472);
    const file = await findStart(input);
    expect(file.found).toBe(true);
    expect(file.by).toBe('light');
    expect(file.start).toMatchObject({ name: 'green light', frame: q1, ms: 308_160, precisionMs: 20 });
  });

  it('accepts a pit exit light that goes dark/off before turning green', async () => {
    // 2026 United States Q pattern: pit exit reads off=0.67, red=0.32, green=0.01 right before turning green.
    const q1 = 15_408;
    const { input } = run({ starts: [q1], lightShown: true, qualifying: true, length: 1080, pitOffBeforeGreen: true }, 'qualifying', 5_472);
    const file = await findStart(input);
    expect(file.found).toBe(true);
    expect(file.by).toBe('light');
    expect(file.start).toMatchObject({ name: 'green light', frame: q1, ms: 308_160, precisionMs: 20 });
  });

  it('accepts an overhead start gantry turning off -> green during qualifying when pit exit is not facing camera', async () => {
    // 2026 United States Q pattern: pit exit is side-on while overhead gantry turns dark -> green.
    const q1 = 15_408;
    const { input } = run({ starts: [q1], lightShown: true, qualifying: true, length: 1080, qualifyingGantry: true }, 'qualifying', 5_472);
    const file = await findStart(input);
    expect(file.found).toBe(true);
    expect(file.by).toBe('light');
    expect(file.start).toMatchObject({ name: 'green light', frame: q1, ms: 308_160, precisionMs: 20 });
  });

  it('proactively zooms via Jev box when the wide pit-exit around strip has borderline visibility', async () => {
    const q1 = 15_408;
    const { input, lines } = run({ starts: [q1], lightShown: true, qualifying: true, length: 1080, pitBorderlineWide: true }, 'qualifying', 5_472);
    const file = await findStart(input);
    expect(file.found).toBe(true);
    expect(file.by).toBe('light');
    expect(file.start).toMatchObject({ name: 'green light', frame: q1, ms: 308_160, precisionMs: 20 });
    expect(lines.some((l) => /^box .*zooming to /.test(l))).toBe(true);
  });

  it('tolerates a single transitioning frame on the fine clock tick strip', async () => {
    const q1 = 15_408;
    const { input } = run({ starts: [q1], lightShown: false, qualifying: true, length: 1080, blurredClockTick: true }, 'qualifying', 5_472);
    const file = await findStart(input);
    expect(file.found).toBe(true);
    expect(file.by).toBe('session clock');
    expect(file.start).toMatchObject({ name: 'green light', frame: q1, precisionMs: 1000 });
  });

  it('handles a 90-minute practice session with H:MM:SS clock (1:29:xx) and waits through a paused 1:00:00 clock', async () => {
    // 2026 Miami FP1 pattern: extended 90-minute practice session starting around 5:02.
    const start = 15_100; // 5:02.00
    const { input } = run({ starts: [start], lightShown: false, qualifying: true, length: 5400 }, 'practice', 5_875);
    const file = await findStart(input);
    expect(file.found).toBe(true);
    expect(file.by).toBe('session clock');
    expect(file.start).toMatchObject({ name: 'green light', frame: start, precisionMs: 1000 });
    expect(file.clock).toMatchObject({ ms: 302_000, reads: '1:29:55' });
    // 2026 Italian FP1 pattern: P1 1:00:00 appears 4.5 s before green light, paused until ticking to 59:59.
    const pStart = 58_465; // 19:29.30
    const paused = run({ starts: [pStart], lightShown: false, qualifying: true, length: 3600, clockBeforeStart: true }, 'practice', 5_875);
    const pFile = await findStart(paused.input);
    expect(pFile.found).toBe(true);
    expect(pFile.start).toMatchObject({ name: 'green light', frame: pStart, precisionMs: 1000 });
    expect(pFile.clock).toMatchObject({ ms: 1_169_300, reads: '59:59' });
  });

  it('finds the start of a practice session by its clock, whose green light is not shown', async () => {
    const start = 58_186; // 19:23.72
    const { input } = run({ starts: [start], lightShown: false, qualifying: true, length: 3600 }, 'practice', 5_875);
    const file = await findStart(input);
    expect(file.steps[0]).toMatchObject({ kind: 'scan', result: expect.stringMatching(/the session clock shows the session running at 19:30/) });
    expect(times(file.steps[0])).toEqual([1050, 1080, 1110, 1140, 1170, 1200, 1230, 1260]);
    expect(file.by).toBe('session clock');
    expect(file.start).toMatchObject({ name: 'green light', frame: start, precisionMs: 1000 });
    expect(file.clock).toMatchObject({ ms: 1_163_720, reads: '59:55' });
    expect(kinds(file)).toBe('scan scan scan clock clock lights');
  });

  it('takes the light of a practice session when it is plainly shown turning', async () => {
    const start = 58_293; // 19:25.86
    const { input } = run({ starts: [start], lightShown: true, qualifying: true, length: 3600 }, 'practice', 5_875);
    const file = await findStart(input);
    expect(file.by).toBe('light');
    expect(file.start).toMatchObject({ name: 'green light', frame: start, precisionMs: 20 });
  });

  it('takes no show before or after a session', async () => {
    const { input, jev } = run({ starts: [26_680], lightShown: true }, 'show', 5_472);
    await expect(findStart(input)).rejects.toThrow(/not a race, a sprint, qualifying, sprint qualifying or practice/);
    expect(jev.requests).toBe(0);
  });
});

describe('the F1 TV sign-in', () => {
  const jwt = (exp: number) => `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify({ exp, pad: 'x'.repeat(40) })).toString('base64url')}.sig`;
  const now = 1_800_000_000_000;

  it('takes a token as the cookie carries it, and as itself', () => {
    const token = jwt(now / 1000 + 3600);
    expect(tokenFrom(token)).toBe(token);
    expect(tokenFrom(`Bearer ${token}`)).toBe(token);
    expect(tokenFrom(`login-session=${encodeURIComponent(JSON.stringify({ data: { subscriptionToken: token } }))}; Path=/`)).toBe(token);
    expect(tokenFrom('not a token')).toBeNull();
  });

  it('keeps the token in its own folder, readable by the owner only, and knows when it has expired', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'startfinder-'));
    dirs.push(dir);
    expect(resolveToken(dir, {})).toMatchObject({ token: null, source: 'none' });
    const token = jwt(now / 1000 + 3600);
    signInWith(token, dir, now);
    expect(fs.statSync(path.join(dir, 'f1tv-token.json')).mode & 0o777).toBe(0o600);
    expect(resolveToken(dir, {}, now)).toMatchObject({ token, source: 'saved', expired: false, expiresAt: now + 3_600_000 });
    expect(resolveToken(dir, {}, now + 3_600_000).expired).toBe(true);
    // The environment wins over the file.
    const other = jwt(now / 1000 + 60);
    expect(resolveToken(dir, { OMFV_F1TV_TOKEN: other }, now)).toMatchObject({ token: other, source: 'env' });
    expect(() => signInWith(jwt(now / 1000 - 1), dir, now)).toThrow(/already expired/);
    expect(signOut(dir).token).toBe(true);
    expect(resolveToken(dir, {}).token).toBeNull();
  });

  it('resolves the default output dir under the user cache directory with overrides', () => {
    expect(defaultOutDir(undefined, {}, 'linux')).toBe(path.join(os.homedir(), '.cache', 'omfv-startfinder'));
    expect(defaultOutDir(undefined, { XDG_CACHE_HOME: '/custom/cache' }, 'linux')).toBe(path.join('/custom/cache', 'omfv-startfinder'));
    expect(defaultOutDir(undefined, { OMFV_STARTFINDER_OUT_DIR: '/env/out' }, 'linux')).toBe(path.resolve('/env/out'));
    expect(defaultOutDir('/cli/out', { OMFV_STARTFINDER_OUT_DIR: '/env/out' }, 'linux')).toBe(path.resolve('/cli/out'));
    expect(defaultOutDir(undefined, { LOCALAPPDATA: '/win/local' }, 'win32')).toBe(path.join('/win/local', 'omfv-startfinder'));
  });

  it('reads a config.env', () => {
    expect(parseEnvFile('# a key\nTYPESAFE_API_KEY="abc"\nexport OTHER=3.00 # dollars\nnot a line\n')).toEqual({ TYPESAFE_API_KEY: 'abc', OTHER: '3.00' });
  });
});

describe('small things', () => {
  it('writes a video time one way everywhere', () => {
    expect(clock(533.6)).toBe('8:53.60');
    expect(clock(4_736.42)).toBe('1:18:56.42');
    expect(clock(7_897, 0)).toBe('2:11:37');
  });

  it('builds a clamped square zoom view from a Jev bounding box', () => {
    const view = zoomViewFromBox({ left: 0.01, right: 0.07, top: 0.37, bottom: 0.46 }, 'light');
    expect(view).not.toBeNull();
    expect(view!.width).toBe(560);
    expect(view!.box!.left).toBe(0);
    expect(view!.box!.right).toBeCloseTo(0.2, 5);
    expect(view!.box!.bottom - view!.box!.top).toBeCloseTo((0.2 * 16) / 9, 5);
    expect(zoomViewFromBox({ left: 0.1, right: 0.9, top: 0.1, bottom: 0.9 })).toBeNull();
    expect(zoomViewFromBox({ left: 0.5, right: 0.4, top: 0.1, bottom: 0.2 })).toBeNull();
  });

  it('reads the command line', () => {
    expect(parseArgs(['--year', '2026', '--event', 'las vegas', '--session', 'sprint', '--user-data-dir=/x'])).toMatchObject({ year: 2026, event: 'las vegas', session: 'sprint', contentId: null });
    expect(parseArgs(['--content-id', '1000010442', '--keep-open'])).toMatchObject({ contentId: 1000010442, keepOpen: true });
    expect(parseArgs(['--session', 'sq']).session).toBe('sprint-qualifying');
    expect(parseArgs(['--session', 'fp2']).session).toBe('practice2');
    expect(() => parseArgs(['--session', 'warmup'])).toThrow(/--session is one of: race, sprint, qualifying, sprint-qualifying, practice1/);
  });

  it('reads --publish, which needs a run that can find something', () => {
    expect(parseArgs(['--content-id', '1000010442', '--publish']).publish).toBe(true);
    expect(parseArgs(['--batch', '--publish']).publish).toBe(true);
    expect(parseArgs([]).publish).toBe(false);
    expect(() => parseArgs(['--publish', '--frames', '100'])).toThrow('--frames');
    expect(() => parseArgs(['--batch', '--publish', '--dry-run'])).toThrow('npm run publish -- --dry-run');
  });

  it('reads batch mode flags and validates filter combinations', () => {
    const parsed = parseArgs([
      '--batch',
      '--year',
      '2023-2025,2026',
      '--event',
      'monaco,silverstone',
      '--session',
      'race,sq,fp',
      '--concurrency',
      '3',
      '--retry-not-found',
      '--dry-run',
      '--limit',
      '10',
    ]);
    expect(parsed).toMatchObject({
      batch: true,
      year: null,
      years: [2023, 2024, 2025, 2026],
      event: null,
      events: ['monaco', 'silverstone'],
      sessions: ['race', 'sprint-qualifying', 'practice'],
      concurrency: 3,
      retryNotFound: true,
      dryRun: true,
      limit: 10,
    });
    expect(parseArgs(['--batch', '-j', '2', '--years', '2024', '--force'])).toMatchObject({
      batch: true,
      year: 2024,
      years: [2024],
      concurrency: 2,
      force: true,
    });
    expect(() => parseArgs(['--batch', '--concurrency', '0'])).toThrow(/positive integer/);
    expect(() => parseArgs(['--batch', '--content-id', '42'])).toThrow(/--content-id cannot be used with --batch/);
    expect(() => parseArgs(['--year', '2023-2025'])).toThrow(/Multiple years require --batch/);
    expect(() => parseArgs(['--session', 'practice'])).toThrow(/require --batch/);
  });
});

describe('batch mode', () => {
  const sampleClient = (): CatalogClient => ({
    getVodSeasons: async () => [
      { year: 2022, pageId: 22 },
      { year: 2023, pageId: 23 },
      { year: 2024, pageId: 24 },
    ],
    listEvents: async (pageId) => {
      if (pageId === 22) return [{ pageId: 2201, name: '2022 Bahrain Grand Prix', shortName: 'Bahrain Grand Prix', round: 1, startMs: 1, endMs: 2, isTest: false }];
      if (pageId === 23) {
        return [
          { pageId: 2300, name: 'Pre-Season Testing', shortName: 'Testing', round: 0, startMs: 1, endMs: 2, isTest: true },
          { pageId: 2301, name: 'Formula 1 Monaco Grand Prix 2023', shortName: 'Monaco Grand Prix', round: 6, startMs: 10, endMs: 20, isTest: false },
          { pageId: 2302, name: 'Formula 1 British Grand Prix 2023', shortName: 'British Grand Prix', round: 10, startMs: 30, endMs: 40, isTest: false },
        ];
      }
      return [{ pageId: 2401, name: 'Formula 1 Chinese Grand Prix 2024', shortName: 'Chinese Grand Prix', round: 5, startMs: 50, endMs: 60, isTest: false }];
    },
    listSessions: async (eventPageId, year) => {
      if (eventPageId === 2301) {
        return [
          { contentId: 101, title: 'Practice 1', type: 'practice', year, startMs: 1, endMs: 2, meetingKey: '1', sessionKey: '11', hasOnboards: true, series: 'FORMULA 1', status: 'replay' },
          { contentId: 102, title: 'Practice 2', type: 'practice', year, startMs: 3, endMs: 4, meetingKey: '1', sessionKey: '12', hasOnboards: true, series: 'FORMULA 1', status: 'replay' },
          { contentId: 103, title: 'Pre-Race Show', type: 'show', year, startMs: 5, endMs: 6, meetingKey: '1', sessionKey: '13', hasOnboards: false, series: 'FORMULA 1', status: 'replay' },
          { contentId: 104, title: 'Race', type: 'race', year, startMs: 7, endMs: 8, meetingKey: '1', sessionKey: '14', hasOnboards: true, series: 'FORMULA 1', status: 'replay' },
          { contentId: 105, title: 'F2 Feature Race', type: 'race', year, startMs: 9, endMs: 10, meetingKey: '1', sessionKey: '15', hasOnboards: false, series: 'FORMULA 2', status: 'replay' },
        ];
      }
      if (eventPageId === 2302) {
        return [
          { contentId: 201, title: 'Qualifying', type: 'qualifying', year, startMs: 1, endMs: 2, meetingKey: '2', sessionKey: '21', hasOnboards: true, series: 'FORMULA 1', status: 'replay' },
          { contentId: 202, title: 'Race', type: 'race', year, startMs: 3, endMs: 4, meetingKey: '2', sessionKey: '22', hasOnboards: true, series: 'FORMULA 1', status: 'upcoming' },
        ];
      }
      if (eventPageId === 2401) {
        return [
          { contentId: 301, title: 'Sprint Qualifying', type: 'sprint-qualifying', year, startMs: 1, endMs: 2, meetingKey: '3', sessionKey: '31', hasOnboards: true, series: 'FORMULA 1', status: 'replay' },
          { contentId: 302, title: 'Sprint', type: 'sprint', year, startMs: 3, endMs: 4, meetingKey: '3', sessionKey: '32', hasOnboards: true, series: 'FORMULA 1', status: 'replay' },
        ];
      }
      return [];
    },
  });

  it('enumerates 2023+ F1 replay sessions and applies year, event, and session filters', async () => {
    const client = sampleClient();
    const all = await enumerateReplays(client);
    expect(all.map((r) => r.contentId)).toEqual([101, 102, 104, 201, 301, 302]);

    const onlyRacesAndSprints = await enumerateReplays(client, { sessions: ['race', 'sprint'] });
    expect(onlyRacesAndSprints.map((r) => r.contentId)).toEqual([104, 302]);

    const onlyFp2 = await enumerateReplays(client, { years: [2023], events: ['monaco'], sessions: ['practice2'] });
    expect(onlyFp2.map((r) => r.contentId)).toEqual([102]);

    const allPractice = await enumerateReplays(client, { sessions: ['practice'] });
    expect(allPractice.map((r) => r.contentId)).toEqual([101, 102]);
  });

  it('reconciles found and not_found files from out/starts/ and plans resume cleanly', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'startfinder-batch-'));
    dirs.push(dir);
    const startsDir = path.join(dir, 'starts');
    fs.mkdirSync(startsDir, { recursive: true });
    fs.writeFileSync(path.join(startsDir, '101.json'), JSON.stringify({ contentId: 101, found: true, start: { ms: 500_000 }, by: 'light', reason: null }));
    fs.writeFileSync(path.join(startsDir, '102.json'), JSON.stringify({ contentId: 102, found: false, start: null, by: null, reason: 'not shown' }));
    fs.writeFileSync(path.join(startsDir, '104.json.tmp'), '{half written');
    fs.writeFileSync(path.join(startsDir, '999.json'), 'not json');

    const warnings: string[] = [];
    const existing = reconcileStarts(dir, (...p) => warnings.push(p.join(' ')));
    expect(existing.get(101)?.found).toBe(true);
    expect(existing.get(102)?.found).toBe(false);
    expect(existing.has(104)).toBe(false);
    expect(warnings.some((w) => w.includes('999.json'))).toBe(true);

    const items: CatalogReplay[] = [101, 102, 104, 201].map((id) => ({
      contentId: id,
      title: `Session ${id}`,
      type: 'race',
      year: 2024,
      event: 'Monaco',
      round: 1,
      meetingKey: null,
      sessionKey: null,
    }));

    const resumed = planBatch(items, existing);
    expect(resumed.skippedFound.map((i) => i.contentId)).toEqual([101]);
    expect(resumed.skippedNotFound.map((i) => i.contentId)).toEqual([102]);
    expect(resumed.pending.map((i) => i.contentId)).toEqual([104, 201]);

    const retried = planBatch(items, existing, { retryNotFound: true });
    expect(retried.pending.map((i) => i.contentId)).toEqual([102, 104, 201]);

    const forced = planBatch(items, existing, { force: true, limit: 2 });
    expect(forced.pending.map((i) => i.contentId)).toEqual([101, 102]);
  });

  it('reuses a single window cleanly when concurrency is 1, and enforces concurrency limit when > 1', async () => {
    const items: CatalogReplay[] = [1, 2, 3, 4, 5].map((id) => ({
      contentId: id,
      title: `Race ${id}`,
      type: 'race',
      year: 2024,
      event: `Event ${id}`,
      round: id,
      meetingKey: null,
      sessionKey: null,
    }));
    const okResult = (found = true) => ({
      found,
      start: found ? { name: 'lights out', ms: 500_000, frame: 25_000, fps: 50, precisionMs: 20 } : null,
      by: found ? 'light' : null,
      reason: found ? null : 'not shown',
      metadata: { detectedAt: new Date().toISOString(), tookMs: 100, model: 'jev', cost: { requests: 2, inputTokens: 2000, usd: 0.001 }, run: 'r' },
    });

    // Concurrency = 1: exactly one window created and reused across all 3 items.
    let created = 0;
    let resets = 0;
    let destroyed = 0;
    const seq = await runBatch({
      pending: items.slice(0, 3),
      concurrency: 1,
      hooks: {
        createWindow: async () => ({ id: ++created }),
        resetWindow: async () => {
          resets += 1;
        },
        destroyWindow: async () => {
          destroyed += 1;
        },
        runReplay: async (item) => okResult(item.contentId !== 2),
      },
    });
    expect(created).toBe(1);
    expect(resets).toBe(2);
    expect(destroyed).toBe(1);
    expect(seq).toMatchObject({ attempted: 3, found: 2, notFound: 1, errors: 0, aborted: false });
    expect(seq.cost.requests).toBe(6);

    // Concurrency = 2 across 5 items: peak concurrency stays <= 2, at most 2 windows created.
    let active = 0;
    let peak = 0;
    let winCount = 0;
    const par = await runBatch({
      pending: items,
      concurrency: 2,
      hooks: {
        createWindow: async () => ({ id: ++winCount }),
        resetWindow: async () => {},
        destroyWindow: async () => {},
        runReplay: async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 15));
          active -= 1;
          return okResult(true);
        },
      },
    });
    expect(winCount).toBe(2);
    expect(peak).toBe(2);
    expect(par).toMatchObject({ attempted: 5, found: 5, errors: 0 });
  });

  it('recreates the window after a runtime error and aborts early on fatal auth errors', async () => {
    const items: CatalogReplay[] = [1, 2, 3].map((id) => ({
      contentId: id,
      title: `Race ${id}`,
      type: 'race',
      year: 2024,
      event: `Event ${id}`,
      round: id,
      meetingKey: null,
      sessionKey: null,
    }));

    const events: string[] = [];
    let winSeq = 0;
    const recovered = await runBatch({
      pending: items,
      concurrency: 1,
      hooks: {
        createWindow: async () => {
          const w = { id: ++winSeq };
          events.push(`create:${w.id}`);
          return w;
        },
        resetWindow: async (w) => {
          events.push(`reset:${w.id}`);
        },
        destroyWindow: async (w) => {
          events.push(`destroy:${w.id}`);
        },
        runReplay: async (item, w) => {
          events.push(`run:${item.contentId}@${w.id}`);
          if (item.contentId === 1) throw new Error('stream seek failed');
          return {
            found: true,
            start: { name: 'lights out', ms: 500_000, frame: 25_000, fps: 50, precisionMs: 20 },
            by: 'light',
            reason: null,
            metadata: { detectedAt: new Date().toISOString(), tookMs: 50, model: 'jev', cost: { requests: 1, inputTokens: 1000, usd: 0.0005 }, run: 'r' },
          };
        },
      },
    });
    expect(recovered).toMatchObject({ attempted: 3, found: 2, errors: 1, aborted: false });
    expect(events).toEqual(['create:1', 'run:1@1', 'destroy:1', 'create:2', 'run:2@2', 'reset:2', 'run:3@2', 'destroy:2']);

    // Fatal auth error aborts before touching remaining items.
    expect(isFatalBatchError(new Error('The F1 TV sign-in has expired.'))).toBe(true);
    expect(isFatalBatchError(Object.assign(new Error('Unauthorized'), { status: 401 }))).toBe(true);
    expect(isFatalBatchError(new Error('stream seek failed'))).toBe(false);

    const aborted = await runBatch({
      pending: items,
      concurrency: 1,
      hooks: {
        createWindow: async () => ({ id: 1 }),
        resetWindow: async () => {},
        destroyWindow: async () => {},
        runReplay: async () => {
          throw new Error('The F1 TV sign-in has expired.');
        },
      },
    });
    expect(aborted).toMatchObject({ attempted: 1, errors: 1, aborted: true });
  });
});
