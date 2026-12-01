/**
 * One run: the scan of scan.ts on a replay, with every look it takes drawn in the window as it happens and written
 * out with the result.
 */
import type { BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Args } from './args';
import type { Replay } from './f1tv';
import { clock, type Box, type FrameSource } from './frames';
import { Jev, JEV_MODEL, type Answer, type JsonValue, type Question } from './jev';
import { Scan, type Look } from './scan';

export interface RunInput {
  args: Args;
  env: NodeJS.ProcessEnv;
  config: string;
  replay: Replay;
  frames: FrameSource;
  win: BrowserWindow;
  outRoot: string;
  runDir: string;
  log: (...parts: unknown[]) => void;
  /** Instead of the network, for tests. */
  fetch?: typeof fetch;
}

/** One look of a run, as the trace keeps it. */
export interface StepRecord {
  n: number;
  /** What was read: the counter (`scan`), the clock's digits (`clock`), the start signal (`lights`), or the answer's two frames (`check`). */
  kind: Look['kind'];
  /** What was made of it. */
  result: string;
  /** Which of `requests` its frames were read in. */
  request: number;
  /** The frames read, in order. */
  frames: {
    /** The video second. */
    time: number;
    /** What was read in it, in a word or two. */
    note: string;
    /** Whether the step picked it out. */
    picked: boolean;
    /** The picture sent to Jev, and the whole frame it was cut from at full size: paths in the run's folder. */
    sent: string;
    full: string;
    /** Normalized crop region cut from `full`, or null when the whole frame was sent. */
    box: Box | null;
  }[];
}

/** One request to Jev and its answer, as the trace keeps it. */
export interface RequestRecord {
  n: number;
  /** The state as sent, with each picture standing as its reference. */
  state: JsonValue;
  questions: Record<string, Question>;
  /** The pictures sent, by the reference that stands for each in the state: paths in the run's folder. */
  pictures: Record<string, { time: number | null; sent: string | null; full: string | null; box: Box | null }>;
  /** Every answer whole, with its probabilities. */
  answers: Record<string, Answer>;
  model: string;
  inputTokens: number;
  ms: number;
}

/** One internal scan/control-flow event recorded during the run (zoom decisions, neighbor shifts, check verdicts). */
export interface TraceEvent {
  /** Milliseconds elapsed since the start of the run. */
  atMs: number;
  /** Latest completed step number at the time of this event (0 before step 1). */
  step: number;
  /** Latest Jev request number at the time of this event (0 before request 1). */
  request: number;
  text: string;
}

/** About the run that found a start. */
export interface Metadata {
  /** When the run ended, as an ISO timestamp. */
  detectedAt: string;
  /** How long the run took, in milliseconds, from the first look to the answer. */
  tookMs: number;
  /** The model that answered. */
  model: string;
  cost: { requests: number; inputTokens: number; usd: number };
  /** The run's folder under `runs/`, which holds its trace and every frame. */
  run: string;
}

/** What a run writes to `starts/{contentId}.json`: the start of one replay. */
export interface StartFile {
  contentId: number;
  sessionKey: number | null;
  meetingKey: number | null;
  year: number | null;
  title: string;
  type: string;
  found: boolean;
  start: {
    /** `lights out`, or `green light` for qualifying and for a race started behind the safety car. */
    name: string;
    /** The video millisecond of the first frame after the start. */
    ms: number;
    frame: number;
    fps: number;
    /** How far off the time may be: one frame by a light, about a second by the session clock. */
    precisionMs: number;
  } | null;
  /** Without a start: the two video milliseconds the start signal was last seen to change between, if it was. */
  between: { fromMs: number; toMs: number } | null;
  /** What showed the start: `light`, seen to change between two frames, or `session clock`, counted back. */
  by: string | null;
  /** By a light: Jev's yes to the two halves of the last check. By the clock: the least sure it was of a digit. */
  confidence: { before: number; after: number } | null;
  /**
   * Qualifying: the start as the session clock gives it, the millisecond the clock was seen to tick over at and
   * what it ticked to. A second opinion when the light gave the start, and the start itself when it didn't.
   */
  clock: { ms: number; tickMs: number; reads: string } | null;
  /**
   * The session's counter, the lap counter of a race or the session clock of qualifying: the video millisecond it
   * was first seen at, what it showed there, and the last millisecond it was seen not to be there, when the scan
   * closed in on where it appears.
   */
  counter: { what: string; ms: number; shows: string; notBeforeMs: number | null } | null;
  reason: string | null;
  metadata: Metadata;
}

/** What a run writes to its own folder as `trace.json`: the start, and everything that led to it. */
export interface TraceFile extends StartFile {
  steps: StepRecord[];
  requests: RequestRecord[];
  events: TraceEvent[];
}

const WHAT = {
  scan: 'the timing graphics, read in the top left corner of each frame',
  clock: 'the digits of the session clock, read in the top left corner of each frame',
  lights: 'the start signal, read in each frame',
  check: 'the answer and the frame before it, asked about alone',
} as const;

export async function findStart(input: RunInput): Promise<TraceFile> {
  const { args, env, config, replay, frames, win, outRoot, runDir, log } = input;
  const type = replay.type;
  if (type !== 'race' && type !== 'sprint' && type !== 'qualifying' && type !== 'sprint-qualifying' && type !== 'practice') {
    throw new Error(`"${replay.title}" is not a race, a sprint, qualifying, sprint qualifying or practice. Those are the sessions startfinder finds the start of.`);
  }
  const apiKey = env.TYPESAFE_API_KEY;
  if (!apiKey) throw new Error(`No Jev key. Put TYPESAFE_API_KEY=… in ${path.join(config, 'config.env')}.`);
  const page = (code: string) => win.webContents.executeJavaScript(code, true).catch(() => {});
  let answeredBy = JEV_MODEL;
  const jev = new Jev({
    apiKey,
    ...(input.fetch ? { fetch: input.fetch } : {}),
    onExchange: ({ state, questions, pictures, reply }) => {
      answeredBy = reply.model;
      requests.push({
        n: reply.n,
        state,
        questions,
        pictures: Object.fromEntries(
          pictures.map((p) => [
            p.ref,
            { time: p.time ?? null, sent: p.file ? within(p.file) : null, full: p.full ? within(p.full) : null, box: p.box ?? null },
          ]),
        ),
        answers: reply.answers,
        model: reply.model,
        inputTokens: reply.inputTokens,
        ms: reply.ms,
      });
      void page(`window.sf.spend(${JSON.stringify(`Jev $${jev.spent.usd.toFixed(4)} this run`)})`);
    },
  });
  /** A file of the run, as its path inside the run's folder. */
  const within = (file: string) => path.relative(runDir, file);
  const started = Date.now();
  const requests: RequestRecord[] = [];
  const steps: StepRecord[] = [];
  const events: TraceEvent[] = [];
  const looked = async (look: Look) => {
    const n = steps.length + 1;
    const decimals = look.kind === 'scan' && look.frames.length > 1 && look.frames[1].time - look.frames[0].time >= 60 ? 0 : 2;
    steps.push({
      n,
      kind: look.kind,
      result: look.text,
      request: look.request,
      frames: look.frames.map((f, i) => ({ time: f.time, note: look.notes[i] ?? '', picked: f.index === look.hit, sent: within(f.file), full: within(f.full), box: f.box ?? null })),
    });
    log(`${n}. ${look.text}`);
    const shown = look.frames.map((f, i) => ({
      time: `${clock(f.time, decimals)}${look.notes[i] ? ` ${look.notes[i]}` : ''}`,
      src: pathToFileURL(f.file).href,
      ...(f.index === look.hit ? { picked: true } : {}),
    }));
    const call = `${look.kind}(${clock(look.frames[0].time, decimals)} to ${clock(look.frames.at(-1)!.time, decimals)})`;
    await page(`window.sf.status(${JSON.stringify(`Step ${n}: ${call}`)})`);
    await page(`window.sf.step(${JSON.stringify({ n, call, why: WHAT[look.kind], text: look.text, frames: shown })})`);
  };
  const scan = new Scan(
    frames,
    jev,
    type,
    (text) => {
      events.push({ atMs: Date.now() - started, step: steps.length, request: requests.length, text });
      log(text);
    },
    looked,
  );
  log(`looking for the start of the ${scan.session.name}`);

  fs.mkdirSync(runDir, { recursive: true });
  let reason: string | null = null;
  let scanError: unknown = null;
  try {
    await scan.run();
    reason = scan.reason;
  } catch (e) {
    scanError = e;
    reason = (e as Error)?.message ?? String(e);
  }

  const found = scanError ? null : scan.found;
  const file: StartFile = {
    contentId: replay.contentId,
    sessionKey: replay.sessionKey ? Number(replay.sessionKey) : null,
    meetingKey: replay.meetingKey ? Number(replay.meetingKey) : null,
    year: replay.year,
    title: replay.title,
    type: replay.type,
    found: !!found,
    start: found ? { name: found.name, ms: Math.round(found.seconds * 1000), frame: found.frame, fps: frames.fps, precisionMs: found.by === 'session clock' ? 1000 : Math.round(((found.spanFrames ?? 1) * 1000) / frames.fps) } : null,
    between: !found && scan.bracket ? { fromMs: Math.round(scan.bracket.from * 1000), toMs: Math.round(scan.bracket.to * 1000) } : null,
    by: found?.by ?? null,
    confidence: found ? { before: found.before, after: found.after } : null,
    clock: scan.clockStart ? { ms: Math.round(scan.clockStart.seconds * 1000), tickMs: Math.round(scan.clockStart.tickSeconds * 1000), reads: clock(scan.clockStart.reads, 0) } : null,
    counter: scan.lapSeen
      ? {
          what: scan.session.counter.what,
          ms: Math.round(frames.timeOf(scan.lapSeen.index) * 1000),
          shows: scan.lapSeen.lap === 'first' ? scan.session.counter.first : scan.session.counter.later,
          notBeforeMs: scan.lapSeen.after === null ? null : Math.round(frames.timeOf(scan.lapSeen.after) * 1000),
        }
      : null,
    reason: found ? null : reason,
    metadata: { detectedAt: new Date().toISOString(), tookMs: Date.now() - started, model: answeredBy, cost: jev.spent, run: path.basename(runDir) },
  };
  const trace: TraceFile = { ...file, steps, requests, events };
  fs.writeFileSync(path.join(runDir, 'trace.json'), `${JSON.stringify(trace, null, 2)}\n`);
  if (scanError) {
    log(`ERROR: ${reason} (${steps.length} steps, Jev $${jev.spent.usd.toFixed(4)})`);
    log(`run kept in ${runDir}`);
    throw scanError;
  }

  // Write both found and not_found results to starts/{contentId}.json atomically so batch mode can
  // reconcile completed sessions directly from out/starts/ without a separate checkpoint file.
  const startsDir = path.join(outRoot, 'starts');
  fs.mkdirSync(startsDir, { recursive: true });
  const startPath = path.join(startsDir, `${replay.contentId}.json`);
  const tmpPath = `${startPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(file, null, 2)}\n`);
  fs.renameSync(tmpPath, startPath);

  if (found) {
    const second = found.by === 'light' && scan.clockStart ? `, the session clock says ${clock(scan.clockStart.seconds)} (${(scan.clockStart.seconds - found.seconds).toFixed(2)} s away)` : '';
    const text = `${found.name} at ${clock(found.seconds)} (${found.seconds.toFixed(2)} s) by the ${found.by}${second}, ${steps.length} steps, Jev $${jev.spent.usd.toFixed(4)}`;
    log(`FOUND: ${text} -> ${startPath}`);
    // Leave the answer's frame on screen.
    await frames.capture(found.frame).catch(() => {});
    await page(`window.sf.status("Done.")`);
    await page(`window.sf.result(${JSON.stringify(`${replay.title}: ${text}`)})`);
  } else {
    const where = file.between ? ` It lies between ${clock(file.between.fromMs / 1000)} and ${clock(file.between.toMs / 1000)}.` : '';
    log(`NOT FOUND: ${reason}${where} (${steps.length} steps, Jev $${jev.spent.usd.toFixed(4)}) -> ${startPath}`);
    await page(`window.sf.status("Done.")`);
    await page(`window.sf.result(${JSON.stringify(`${reason}${where}`)}, true)`);
  }
  log(`run kept in ${runDir}`);
  return trace;
}
