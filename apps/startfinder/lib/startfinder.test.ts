// A whole run, against a made-up video and a made-up Jev: only the network and the window are stood in for. A frame
// of the made-up video is its own number, so the stand-in for Jev can "see" which frames it was sent.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseArgs } from './args';
import { resolveToken, signInWith, signOut, tokenFrom } from './auth';
import { parseEnvFile } from './config';
import { clock, type Frame, type FrameSource } from './frames';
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
    capture: async (wanted: number, view: { width: number } = { width: 1120 }): Promise<Frame> => {
      const index = Math.min(lastIndex, Math.max(0, Math.round(wanted)));
      return { time: index / FPS, index, jpeg: Buffer.from(`frame:${index}`), width: view.width, height: view.width, file: `/nowhere/${index}.jpg`, full: `/nowhere/${index}_full.jpg` };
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
  /** A race started behind the safety car: no red lights, a light that turns green. */
  safetyCar?: boolean;
  /** Frames the lap counter is out of the picture in, as it is for a replay or under a banner: from, up to. */
  counterAway?: [number, number][];
  /** The last frame the lights are lit in reads as not quite lit, as one did at Silverstone: 0.7. */
  dimLastLit?: boolean;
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
    const frames = new Map<string, number>();
    for (const [ref, asset] of Object.entries(body.assets as Record<string, { part: string }>)) {
      frames.set(ref, Number((await (form.get(asset.part) as File).text()).split(':')[1]));
    }
    const frameOf = (ref: string) => frames.get(ref)!;
    const answers: Record<string, unknown> = {};
    for (const [id, question] of Object.entries(body.questions as Record<string, any>)) {
      const options = question.criteria ? Object.keys(question.criteria) : [];
      if (/^(seen|d\d)_\d+$/.test(id)) {
        // The clock's digits: whole seconds left, from three and a half seconds after the start.
        const i = frameOf(body.state.frames[Number(id.split('_')[1])].image);
        const since = i - world.starts[0];
        const left = (world.length ?? 0) - 1 - Math.floor(since / FPS);
        const text = `${String(Math.floor(left / 60)).padStart(2, '0')}${String(left % 60).padStart(2, '0')}`;
        answers[id] = id.startsWith('seen_') ? noul(since >= COUNTER_AFTER) : choice(text[Number(id[1])], options);
      } else if (/^counter_\d+$/.test(id)) {
        // The counter comes up a few seconds after the first start. A race's counts laps from there, and
        // qualifying's is on its first part until the second begins.
        const i = frameOf(body.state.frames[Number(id.split('_')[1])].image);
        const since = i - world.starts[0];
        const away = (world.counterAway ?? []).some(([from, to]) => i >= from && i < to);
        const first = world.qualifying ? world.starts.length < 2 || i < world.starts[1] : since < LAP;
        answers[id] = choice(since < COUNTER_AFTER || away ? 'none' : first ? 'first' : 'later', options);
      } else {
        // The start signal in one picture: of a strip read on the way back from the lap counter, or of the last check.
        const [what, which] = id.split('_');
        const image = /\d/.test(which ?? '') ? body.state.frames[Number(which)].image : body.state[which ?? what].image;
        const i = frameOf(image);
        const started = world.starts.some((s) => s <= i && i < s + 60 * FPS);
        if (!world.lightShown) answers[id] = noul(false);
        else if (world.qualifying) answers[id] = noul(what === 'green' ? started : !started && world.starts.some((s) => i < s && i >= s - 20 * FPS));
        else if (what === 'green') answers[id] = noul(!!world.safetyCar && started);
        else if (world.dimLastLit && world.starts.includes(i + 1)) answers[id] = { type: 'noul', noul: 0.7 };
        else answers[id] = noul(!world.safetyCar && !started && world.starts.some((s) => i < s && i >= s - 4 * FPS));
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
    // Kept with the run, and not among the starts found.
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
    // The clock's tick is read in two looks and puts the start on the same frame. The light is then looked for in
    // the two and a half seconds around there only: three strips, down to consecutive frames.
    expect(kinds(file)).toBe('scan scan scan clock clock lights lights lights check');
    expect(jev.requests).toBe(9);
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

  it('does not count back from a clock that is not in its first seconds', async () => {
    // The clock is out of the picture for the first minute of Q1, and the light isn't shown.
    const q1 = 15_408;
    const { input, lines } = run({ starts: [q1], lightShown: false, qualifying: true, length: 1080, counterAway: [[q1, q1 + 60 * FPS]] }, 'qualifying', 5_472);
    const file = await findStart(input);
    expect(file.found).toBe(false);
    expect(file.clock).toBeNull();
    expect(lines.some((l) => /not believed, the clock is not in its first 10 s/.test(l))).toBe(true);
    expect(file.reason).toMatch(/session clock appears at 6:08\.\d\d, on Q1, but the start could not be counted back from it: it reads 16:58 there, not within 10 s of 18:00/);
    // Without the clock the light is not looked for at all.
    expect(file.steps.filter((s) => s.kind === 'lights')).toHaveLength(0);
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

  it('reads the command line', () => {
    expect(parseArgs(['--year', '2026', '--event', 'las vegas', '--session', 'sprint', '--user-data-dir=/x'])).toMatchObject({ year: 2026, event: 'las vegas', session: 'sprint', contentId: null });
    expect(parseArgs(['--content-id', '1000010442', '--keep-open'])).toMatchObject({ contentId: 1000010442, keepOpen: true });
    expect(parseArgs(['--session', 'sq']).session).toBe('sprint-qualifying');
    expect(parseArgs(['--session', 'fp2']).session).toBe('practice2');
    expect(() => parseArgs(['--session', 'warmup'])).toThrow(/--session is one of: race, sprint, qualifying, sprint-qualifying, practice1/);
  });
});
