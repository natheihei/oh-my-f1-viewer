/**
 * Finds the start of a session in its replay: the first frame after the start signal is given. All of it is fixed
 * code. Jev is only its eyes: it is shown frames and asked closed questions about them, what the timing graphics
 * count and whether a light is lit, and decides nothing.
 *
 * What the graphics count is the session's counter: the lap counter of a race or a sprint, and the session clock
 * of qualifying or sprint qualifying. It comes up a few seconds after the start, on lap 1 or in Q1.
 *
 * 1. Forward through the video until a frame shows the counter. The start is before that frame.
 * 2. Closer and closer between the last frame without it and the first with it, to the second it appears in.
 * 3. Back from there by the start signal, to the two neighbouring frames it changes between.
 * 4. The second of them is the answer, once a last question of the two alone agrees.
 */
import { clock, CLOCK_VIEW, CORNER, type Frame, type FrameSource } from './frames';
import { choiceOf, noulOf, pictureRef, type Jev, type Picture, type Question } from './jev';

/** A frame as a picture of a request, with where it came from for the run's record. */
const pic = (ref: string, f: Frame): Picture => ({ ref, jpeg: f.jpeg, time: f.time, file: f.file, full: f.full });

/** How many frames are read in one request. */
export const STRIP = 8;

/** How far apart the frames of the scan are after that, in seconds, for a race that started late: a strip of 8 covers 40 minutes. */
export const SCAN_STEP_SECONDS = 300;

/**
 * How sure Jev must be that a frame shows a lap. Jev has said lap 1 at 0.63 of a corner with only the F1 logo in
 * it, and the scan reads many frames with no lap counter in them.
 */
const SCAN_SURE = 0.8;
/** How long after a frame that shows a lap the counter is looked for again, in seconds, to believe it. */
const AGAIN_SECONDS = [7, 14, 21];
/** The frame after one that shows a lap is word enough when it is this close, in seconds, and shows a lap as well. */
const AGAIN_WITHIN = 60;
/** Closing in on the frame the lap counter appears in stops once it is known to within this many seconds. */
const APPEARS_WITHIN = 1;
/** How sure Jev must be of a lap counter that is there in one frame and not in the next, for it to count. */
const PLAIN = 0.95;
/** How many steps of the scan back from the lap counter an earlier appearance of it is looked for, when no start signal comes before it. */
const STEPS_BACK = 3;
/** How far apart the frames leading up to the lap counter are, in seconds: it appears 3 to 10 s after the start. */
const LEAD_UP_SPACING = 1.5;
/**
 * A light counts as lit from this sure. Lit lights read 0.9 and more, and lights just gone out 0.1 and less, but a
 * second later, with the cars under the gantry, the same question reads about 0.5.
 */
const LIT = 0.8;
/** The last check of the answer: above this is yes, below one less this is no. */
const YES = 0.6;
/** How far the pit exit light's green must rise above what it read while red, to count as having turned. */
const GREEN_RISE = 0.3;
/** A light turning green is the start only this close before the lap counter: the formation lap starts on green too. */
const GREEN_BEFORE_COUNTER = 30;

export type SessionType = 'race' | 'sprint' | 'qualifying' | 'sprint-qualifying' | 'practice';

/** What differs between the kinds of session: what its graphics count, what starts it, and where its replay has the start. */
interface Session {
  /** As in "a replay of an F1 race". */
  name: string;
  /** One sentence saying what the start is, for a question. */
  definition: string;
  /** Where the scan looks first, in video seconds: where the start usually is in a replay of this kind. */
  early: number[];
  counter: {
    /** `lap counter` or `session clock`. */
    what: string;
    /** What it shows at the start, and after: `lap 1` and `a later lap`, or `Q1` and `a later part`. */
    first: string;
    later: string;
    /** What it never showed, when the session isn't in the video. */
    shown: string;
    question: (image: string) => Question;
  };
  /**
   * What starts it. `lights`: the red start lights going out, or failing that a light turning green behind the
   * safety car. `pit exit`: the pit exit light, red and then green.
   */
  signal: 'lights' | 'pit exit';
  /** The signal's two halves, as questions of one picture. */
  red: (image: string) => string;
  green: (image: string) => string;
  /** How many strips back from the counter the start signal is looked for, 10.5 s each. */
  leadUpStrips: number;
  /**
   * For a session whose counter is a clock: how long it counts down from, in seconds. The start can then be
   * counted back from the clock. Null for a race.
   */
  clockSeconds: number | null;
}

const every30 = (from: number) => Array.from({ length: STRIP }, (_, k) => from + k * 30);

function sessionFor(type: SessionType): Session {
  if (type === 'race' || type === 'sprint') {
    const name = type === 'race' ? 'race' : 'sprint race';
    return {
      name,
      definition: `The ${name} starts at the moment the start signal is given. Normally that is the red start lights above the grid going out. When the ${name} is started behind the safety car instead, as on a wet track, it is a light turning green: the start lights above the grid, or the pit exit light at the end of the pit lane when the cars are lined up there behind the safety car.`,
      // A race's replay usually begins eight or nine minutes before its start. Of ten races measured, the eight
      // that started on time did so between 7:56 and 8:54: a frame every half minute from 6:30 to 10:00 has the
      // start between two neighbours for all of those.
      early: every30(390),
      counter: {
        what: 'lap counter',
        first: 'lap 1',
        later: 'a later lap',
        shown: 'a lap',
        question: (image) => ({
          type: 'choice',
          instructions: `What does the lap counter in the timing graphics in \`${image}\` show?`,
          criteria: {
            first: 'Lap 1: the first lap, such as LAP 1/57 or 1 / 57',
            later: 'A later lap than the first, such as LAP 2/57, LAP 5/57 or LAP 31/57',
            none: 'No lap counter with a lap number is shown, or it cannot be read. The F1 logo alone, or the words FORMATION LAP, are not a lap counter',
          },
        }),
      },
      signal: 'lights',
      red: (image) => `Are red lights lit on the start light gantry (the row of round signal lamps above the start line) in \`${image}\`?`,
      green: (image) => `Is a green start signal lit in \`${image}\`: green lights on the start light gantry above the start line, or the pit exit light at the end of the pit lane showing green?`,
      leadUpStrips: 3,
      clockSeconds: null,
    };
  }
  const none = 'No session clock with the time left is shown, or it cannot be read. The F1 logo alone, or a "STARTS IN" countdown before the session, are not a session clock';
  const pitExit = {
    signal: 'pit exit' as const,
    red: (image: string) => `Is the pit exit light (the traffic light at the end of the pit lane) showing red in \`${image}\`?`,
    green: (image: string) => `Is the pit exit light (the traffic light at the end of the pit lane) showing green in \`${image}\`?`,
    leadUpStrips: 0,
  };
  if (type === 'practice') {
    const name = 'practice session';
    return {
      name,
      definition: `The ${name} starts at the moment the light at the end of the pit lane (the pit exit light) turns from red to green.`,
      // Five practice replays measured start between 19:23 and 19:29.
      early: every30(1050),
      counter: {
        what: 'session clock',
        first: 'the session running',
        // A practice session has one part, so there is no later one to meet.
        later: 'a later part',
        shown: 'the session running',
        question: (image) => ({
          type: 'choice',
          instructions: `What does the session clock in the timing graphics in \`${image}\` show: the time left in the session as minutes and seconds, such as 59:51, beside a label such as P1, FP1, P2 or P3?`,
          criteria: { first: 'A session clock: the time left in the practice session, as minutes and seconds', none },
        }),
      },
      ...pitExit,
      // A practice session is an hour.
      clockSeconds: 60 * 60,
    };
  }
  const sprint = type === 'sprint-qualifying';
  const name = sprint ? 'sprint qualifying session' : 'qualifying session';
  const [q1, q2, q3] = sprint ? ['SQ1', 'SQ2', 'SQ3'] : ['Q1', 'Q2', 'Q3'];
  return {
    name,
    definition: `The ${name} starts at the moment the light at the end of the pit lane (the pit exit light) turns from red to green.`,
    // Two qualifying replays measured start at 5:08, and one sprint qualifying at 19:23.
    early: sprint ? every30(1050) : every30(210),
    counter: {
      what: 'session clock',
      first: q1,
      later: 'a later part',
      shown: 'a part of the session',
      question: (image) => ({
        type: 'choice',
        instructions: `What does the session clock in the timing graphics in \`${image}\` show: the time left in a part of the session as minutes and seconds, such as 17:51, beside a label saying which part it is?`,
        criteria: {
          first: `${q1}: the label beside the clock says ${q1}, the first part of the session`,
          later: `${q2} or ${q3}: the label beside the clock says ${q2} or ${q3}, a later part of the session`,
          none,
        },
      }),
    },
    ...pitExit,
    // Q1 has been 18 minutes and SQ1 12 since 2023.
    clockSeconds: sprint ? 12 * 60 : 18 * 60,
  };
}

/** What the counter says in the top left corner of one frame: lap 1 or Q1, a later lap or part, or no counter to read. */
export interface LapReading {
  /** The corner the counter was read in. */
  frame: Frame;
  lap: 'first' | 'later' | 'none';
  sure: number;
  /** The request it was read in. */
  request: number;
}

/** The start signal as read in one frame: how sure Jev is that red start lights are lit, and that a green one is. */
export interface LightReading {
  frame: Frame;
  red: number;
  green: number;
  request: number;
}

/** One request's worth of looking: the frames read, and what was made of them. */
export interface Look {
  /** What was read: the counter, the digits of the session clock, the start signal, or the answer's two frames. */
  kind: 'scan' | 'clock' | 'lights' | 'check';
  frames: Frame[];
  /** What was read in each frame, in a word or two. */
  notes: string[];
  /** The number of the frame picked out, if any. */
  hit: number | null;
  text: string;
  /** The request to Jev the frames were read in. */
  request: number;
}

export interface Found {
  /** The video second of the first frame after the start. */
  seconds: number;
  frame: number;
  /** `lights out`, or `green light` for qualifying and for a race started behind the safety car. */
  name: 'lights out' | 'green light';
  /** What showed it: the signal seen to change between two frames, or the session clock counted back. */
  by: 'light' | 'session clock';
  /**
   * By the light: Jev's yes to the two halves of the last check, the signal as it was in the frame before, and
   * changed in this one. By the clock: the least sure it was of any digit, for both.
   */
  before: number;
  after: number;
}

/** A start counted back from the session clock: the frame the clock ticks over in, less what it had counted off by then. */
export interface ClockStart {
  seconds: number;
  frame: number;
  /** The video second of the first frame the clock shows `reads` in, and `reads` as seconds left. */
  tickSeconds: number;
  reads: number;
  /** The least sure Jev was of any digit it read on the way. */
  sure: number;
}

interface ClockReading {
  frame: Frame;
  /** Seconds left on the clock, or null where it couldn't be read. */
  left: number | null;
  sure: number;
  request: number;
}

/** A start counted back from the clock is believed only this soon before the clock is first seen, in seconds: later, a red flag may have stopped it. */
const CLOCK_WITHIN = 10;
/** How far before and after the start the clock gives the light is looked for, in seconds. */
const CLOCK_EARLY = 1.5;
const CLOCK_LATE = 1;
/** The pit exit light is plainly red, or plainly green, in a frame of the last check when one reads this much above the other. */
const PLAIN_SIDE = 0.4;
const mmss = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

export class Scan {
  found: Found | null = null;
  /** The start as the session clock gives it, for qualifying: the answer itself when the light isn't seen, and a second opinion when it is. */
  clockStart: ClockStart | null = null;
  /** Why the start could not be counted back from the clock, when it couldn't. */
  private clockWhy = '';
  /** Why no start was found, once `run` has ended without one. */
  reason: string | null = null;
  /** The two video seconds the start signal was last seen to change between. */
  bracket: { from: number; to: number } | null = null;
  /**
   * The first frame the counter was seen in and what it showed. `after` is the last frame known to be without it,
   * once the scan has closed in on where it appears.
   */
  lapSeen: { index: number; lap: 'first' | 'later'; after: number | null } | null = null;
  /** The frames the forward scan has read, in order. */
  private readonly scannedAt: number[] = [];
  readonly session: Session;

  constructor(
    private readonly source: FrameSource,
    private readonly jev: Jev,
    type: SessionType,
    private readonly log: (text: string) => void = () => {},
    /** Hears each look as it is taken. */
    private readonly onLook: (look: Look) => void | Promise<void> = () => {},
  ) {
    this.session = sessionFor(type);
  }

  /**
   * Looks for the start, and returns it or null with `reason` set.
   *
   * Going forward and never looking past the first frame with the counter, what it finds is the first start, not a
   * restart after a red flag or the start of Q2, and it needs nothing of the video past the start.
   */
  async run(): Promise<Found | null> {
    const fps = this.source.fps;
    const c = this.session.counter;
    const shows = (lap: string) => (lap === 'first' ? c.first : c.later);
    while (!this.lapSeen) {
      const indices = this.nextScan();
      if (!indices.length) {
        this.reason = `The whole video was scanned, ${clock(this.source.duration, 0)} of it, and the ${c.what} never showed ${c.shown}: the ${this.session.name} does not seem to start in it.`;
        return null;
      }
      const readings = await this.readLap(indices);
      this.scannedAt.push(...indices);
      let hit: LapReading | null = null;
      let again: LapReading[] = [];
      let misread: LapReading | null = null;
      for (let i = 0; i < readings.length && !hit; i += 1) {
        const r = readings[i];
        if (!this.shows(r)) continue;
        // One frame can be misread. The next of the strip bears it out when it is close and shows the counter too.
        // Minutes on it is no help, the counter being often out of the picture for a replay: then it is looked
        // for again within the half minute after.
        const next = readings[i + 1];
        if (next && next.frame.index - r.frame.index <= AGAIN_WITHIN * fps && this.shows(next)) {
          hit = r;
          break;
        }
        const near = AGAIN_SECONDS.map((sec) => r.frame.index + Math.round(sec * fps)).filter((k) => k <= this.source.lastIndex);
        again = near.length ? await this.readLap(near) : [];
        // At the very end of the video there is nothing after to look at, and a counter that shows is taken as it is.
        if (again.some((a) => this.shows(a)) || !near.length) hit = r;
        else misread = r;
      }
      const span = `${clock(readings[0].frame.time, 0)} to ${clock(readings.at(-1)!.frame.time, 0)}`;
      const apart = readings.length > 1 ? `, a frame every ${this.apart(readings[1].frame.index - readings[0].frame.index)}` : '';
      const what = hit ? `the ${c.what} shows ${shows(hit.lap)} at ${clock(hit.frame.time, 0)}` : `no ${c.what} yet`;
      await this.lapLook(readings, hit, `Scanned ${span}${apart}: ${what}.`);
      if (again.length) {
        const of = hit ?? misread!;
        await this.lapLook(again, null, `Looked again in the seconds after ${clock(of.frame.time, 0)}: ${hit ? `the ${c.what} is still there` : `no ${c.what}, so that frame was misread`}.`);
      }
      if (hit) this.lapSeen = { index: hit.frame.index, lap: hit.lap as 'first' | 'later', after: null };
    }
    let stepStart = await this.closeIn(this.lapSeen.index);
    let back = 0;
    while (this.lapSeen.lap === 'first' && this.lapSeen.after !== null) {
      if (this.session.clockSeconds === null) {
        if (await this.follow()) return this.found;
      } else {
        // Qualifying goes by its clock, and without it there is no start: a light found with nothing to say where
        // to look, and nothing to hold it against, is not taken.
        const k = await this.byClock(this.session.clockSeconds);
        this.clockStart = k;
        if (k) {
          // The light is looked for only around where the clock puts the start: the clock has been from 0.08 s
          // early to 0.70 s late of the light.
          if (await this.follow({ from: Math.max(0, k.frame - Math.round(CLOCK_EARLY * fps)), to: k.frame + Math.round(CLOCK_LATE * fps) })) return this.found;
          // The light wasn't plainly seen to turn there: the clock it set running gives the start, to about a second.
          this.found = { seconds: k.seconds, frame: k.frame, name: 'green light', by: 'session clock', before: k.sure, after: k.sure };
          return this.found;
        }
      }
      // No start signal before the counter: it may have come back there after a while out of the picture, still on
      // lap 1 or in Q1, with the frames of the scan before it falling in that while. Then it first appears a step
      // or two earlier: the start is before the first frame with it, wherever that is.
      const was = { ...this.lapSeen };
      let earlier = false;
      while (!earlier && back < STEPS_BACK && stepStart > 0) {
        back += 1;
        stepStart = await this.closeIn(stepStart);
        earlier = this.lapSeen.index < was.index && this.lapSeen.lap === 'first' && this.lapSeen.after !== null;
      }
      if (!earlier) {
        Object.assign(this.lapSeen, was);
        break;
      }
    }
    const at = clock(this.source.timeOf(this.lapSeen.index));
    if (this.lapSeen.lap !== 'first') this.reason = `The ${c.what} is first seen at ${at}, and it shows ${c.later}: ${c.first} went by with it out of the picture.`;
    else if (this.lapSeen.after === null) this.reason = `The ${c.what} already shows ${c.first} at ${at}, the earliest frame it could be looked for in: where it appears was not found.`;
    else if (this.session.clockSeconds !== null) this.reason = `The ${c.what} appears at ${at}, on ${c.first}, but the start could not be counted back from it: ${this.clockWhy}.`;
    else this.reason = `The ${c.what} appears at ${at}, on ${c.first}, but the start signal was not seen to change in the ${(this.session.leadUpStrips * (STRIP - 1) * LEAD_UP_SPACING).toFixed(1)} s before it: the broadcast may not have been showing it.`;
    return null;
  }

  private apart(frames: number): string {
    const s = frames / this.source.fps;
    if (s >= 90) return `${(s / 60).toFixed(1)} min`;
    return `${s >= 10 ? s.toFixed(0) : s.toFixed(2)} s`;
  }

  /**
   * Whether a frame shows the counter. That alone says the session has started by it: a frame with no counter to
   * read says nothing either way, because the counter is out of the picture for a replay or under a banner often
   * enough, and the timing tower is up before the start as well, with the championship standings in it.
   */
  private shows(r: LapReading | null | undefined): boolean {
    return !!r && r.lap !== 'none' && r.sure >= SCAN_SURE;
  }

  private async lapLook(readings: LapReading[], hit: LapReading | null, text: string): Promise<void> {
    this.log(`scan: ${readings.map((r) => `${clock(r.frame.time)} ${r.lap} ${r.sure.toFixed(2)}`).join(', ')}`);
    await this.onLook({
      kind: 'scan',
      frames: readings.map((r) => r.frame),
      notes: readings.map((r) => (this.shows(r) ? (r.lap === 'first' ? this.session.counter.first : 'later') : '')),
      hit: hit ? hit.frame.index : null,
      text,
      request: readings[0].request,
    });
  }

  /** The frames of the scan's next strip: where the session usually starts first, then on from there. None when the video is over. */
  private nextScan(): number[] {
    const last = this.source.lastIndex;
    const step = Math.max(1, Math.round(SCAN_STEP_SECONDS * this.source.fps));
    if (!this.scannedAt.length) {
      const early = this.session.early.map((sec) => Math.round(sec * this.source.fps)).filter((i) => i <= last);
      if (early.length) return early;
    }
    const from = this.scannedAt.length ? this.scannedAt.at(-1)! + step : 0;
    return Array.from({ length: STRIP }, (_, k) => from + k * step).filter((i) => i <= last);
  }

  /** The last frame the scan read before this one, or the video's first. */
  private scannedBefore(index: number): number {
    return this.scannedAt.findLast((i) => i < index) ?? 0;
  }

  /**
   * Closes in on the frame the counter first appears in, from the frame of the scan it was first seen in. It
   * appears in the step of the scan before that frame, unless the counter was out of the picture a step earlier
   * still: then it is found already showing a later lap or part, or showing from the step's first frame on, and
   * the step before is closed in on instead. Returns the start of the last step it looked in.
   */
  private async closeIn(from: number): Promise<number> {
    const seen = this.lapSeen!;
    let hi = from;
    let lo = hi;
    for (let back = 0; back < 3; back += 1) {
      lo = this.scannedBefore(hi);
      const found = await this.appears(lo, hi);
      if (!found) break;
      Object.assign(seen, found);
      if ((found.lap === 'first' && found.after !== null) || lo === 0) break;
      hi = lo;
    }
    const c = this.session.counter;
    this.log(`${c.what}: appears at ${clock(this.source.timeOf(seen.index))}${seen.after === null ? '' : `, not there at ${clock(this.source.timeOf(seen.after))}`}, ${seen.lap === 'first' ? c.first : c.later}`);
    return lo;
  }

  /**
   * The frame the counter appears in between two frames: the frames between are read, and again between the
   * two that differ, until they are within APPEARS_WITHIN seconds. Null when it isn't seen to stay in any.
   */
  private async appears(lo: number, hi: number): Promise<{ index: number; lap: 'first' | 'later'; after: number | null } | null> {
    const c = this.session.counter;
    let index = -1;
    let lap: 'first' | 'later' = this.lapSeen?.lap ?? 'later';
    let after: number | null = null;
    while (hi - lo > APPEARS_WITHIN * this.source.fps) {
      const gap = Math.max(1, Math.ceil((hi - lo) / (STRIP - 1)));
      const indices = [...new Set(Array.from({ length: STRIP }, (_, k) => Math.min(hi, lo + k * gap)))];
      const readings = await this.readLap(indices);
      // The first frame it is there in and stays for the next: the counter going away for a moment later on is nothing.
      // Failing that, one it is plainly there in: the frame after may be the moment it was out of the picture.
      let at = readings.findIndex((r, i) => this.shows(r) && (i === readings.length - 1 || this.shows(readings[i + 1])));
      if (at < 0) at = readings.findIndex((r) => this.shows(r) && r.sure >= PLAIN);
      const first = at < 0 ? null : readings[at];
      const span = `${clock(readings[0].frame.time)} to ${clock(readings.at(-1)!.frame.time)}`;
      const what = first ? `the ${c.what} is there from ${clock(first.frame.time)}, on ${first.lap === 'first' ? c.first : c.later}` : `the ${c.what} is not seen to stay`;
      await this.lapLook(readings, first, `Looked closer, ${span}: ${what}.`);
      if (!first) break;
      hi = first.frame.index;
      index = hi;
      lap = first.lap as 'first' | 'later';
      // There in the first frame too: only where it is by is known, not where it appears.
      if (at === 0) {
        after = null;
        break;
      }
      lo = readings[at - 1].frame.index;
      after = lo;
    }
    return index < 0 ? null : { index, lap, after };
  }

  /**
   * What the counter says in each of these frames: lap 1 or Q1, a later lap or part, or no counter. It is read in a
   * small square of the top left corner, which is all of the frame that is sent.
   */
  private async readLap(indices: number[]): Promise<LapReading[]> {
    const corners: Frame[] = [];
    for (const index of indices) corners.push(await this.source.capture(index, CORNER));
    const refs = corners.map(() => pictureRef());
    const questions: Record<string, Question> = {};
    corners.forEach((_, i) => {
      questions[`counter_${i}`] = this.session.counter.question(`frames[${i}].image`);
    });
    const reply = await this.jev.ask(
      {
        video: `Frames of a replay of an F1 ${this.session.name}, each zoomed in on the top left corner of the picture, where the timing graphics are.`,
        frames: corners.map((_, i) => ({ image: refs[i] })),
      },
      questions,
      corners.map((f, i) => pic(refs[i], f)),
    );
    return corners.map((f, i) => {
      const lap = choiceOf(reply.answers[`counter_${i}`]);
      return { frame: f, lap: (lap?.choice ?? 'none') as LapReading['lap'], sure: lap ? (lap.probabilities[lap.choice] ?? 0) : 0, request: reply.n };
    });
  }

  /** The session clock's digits in each of these frames, zoomed on the corner it is in, as seconds left. */
  private async readClock(indices: number[]): Promise<ClockReading[]> {
    const corners: Frame[] = [];
    for (const index of indices) corners.push(await this.source.capture(index, CLOCK_VIEW));
    const refs = corners.map(() => pictureRef());
    const digits = Object.fromEntries('0123456789'.split('').map((d) => [d, null]));
    const places = ['first digit of the minutes', 'second digit of the minutes', 'first digit of the seconds', 'second digit of the seconds'];
    const questions: Record<string, Question> = {};
    corners.forEach((_, i) => {
      questions[`seen_${i}`] = {
        type: 'noul',
        instructions: `Does \`frames[${i}].image\` show a session clock: the time left in the session, or in a part of it, as minutes and seconds, such as 17:57, beside a label such as Q1, SQ1 or P1? A "STARTS IN" countdown before the session is not a session clock.`,
      };
      places.forEach((place, k) => {
        questions[`d${k}_${i}`] = { type: 'choice', instructions: `The session clock in \`frames[${i}].image\` shows the time left as minutes and seconds, MM:SS. What is the ${place}?`, criteria: digits };
      });
    });
    const reply = await this.jev.ask(
      {
        video: `Consecutive moments of a replay of an F1 ${this.session.name}, each zoomed in on the top left corner of the picture, where the timing graphics are.`,
        frames: corners.map((_, i) => ({ image: refs[i] })),
      },
      questions,
      corners.map((f, i) => pic(refs[i], f)),
    );
    return corners.map((frame, i) => {
      const read = [0, 1, 2, 3].map((k) => choiceOf(reply.answers[`d${k}_${i}`]));
      if ((noulOf(reply.answers[`seen_${i}`]) ?? 0) < 0.5 || read.some((d) => !d)) return { frame, left: null, sure: 0, request: reply.n };
      const [m1, m2, s1, s2] = read.map((d) => Number(d!.choice));
      return { frame, left: (m1 * 10 + m2) * 60 + s1 * 10 + s2, sure: Math.min(...read.map((d) => d!.probabilities[d!.choice] ?? 0)), request: reply.n };
    });
  }

  /**
   * The start, counted back from the session clock in the second after it is first seen: the frame the clock
   * ticks over in, less what it had counted off by then. The clock shows whole seconds left and starts from
   * `length`, so it ticks over to `v` exactly `length - v - 1` seconds after the start. That only holds while
   * nothing has stopped the clock, as a red flag does, so it is only believed within CLOCK_WITHIN seconds of the
   * start. Null when the tick can't be read.
   */
  private async byClock(length: number): Promise<ClockStart | null> {
    const seen = this.lapSeen!;
    const look = async (indices: number[], text: (readings: ClockReading[]) => string) => {
      const readings = await this.readClock(indices);
      this.log(`clock: ${readings.map((r) => `${clock(r.frame.time)} ${r.left === null ? '-' : mmss(r.left)}`).join(', ')}`);
      await this.onLook({ kind: 'clock', frames: readings.map((r) => r.frame), notes: readings.map((r) => (r.left === null ? '' : mmss(r.left))), hit: null, text: text(readings), request: readings[0].request });
      return readings;
    };
    const span = (r: ClockReading[]) => `${clock(r[0].frame.time)} to ${clock(r.at(-1)!.frame.time)}`;
    // Just over a second of frames from where the clock comes up: one tick must fall between two of them.
    const step = Math.ceil(this.source.fps / (STRIP - 1));
    let at = -1;
    let coarse: ClockReading[] = [];
    for (let from = seen.index; at < 0 && from <= seen.index + 2 * (STRIP - 1) * step; from += (STRIP - 1) * step) {
      coarse = await look(
        Array.from({ length: STRIP }, (_, k) => from + k * step).filter((i) => i <= this.source.lastIndex),
        (r) => {
          const i = r.findIndex((x, k) => x.left !== null && r[k + 1]?.left === x.left - 1);
          return `Read the session clock, ${span(r)}: ${i < 0 ? 'no tick could be read' : `it ticks from ${mmss(r[i].left!)} to ${mmss(r[i + 1].left!)} between ${clock(r[i].frame.time)} and ${clock(r[i + 1].frame.time)}`}.`;
        },
      );
      at = coarse.findIndex((x, k) => x.left !== null && coarse[k + 1]?.left === x.left - 1);
    }
    if (at < 0) {
      this.clockWhy = 'no tick of the clock could be read in the seconds after it appears';
      return null;
    }
    const before = coarse[at];
    const after = coarse[at + 1];
    const reads = after.left!;
    // Then every frame between the two: the first that shows the new second.
    let tick = after;
    let sure = Math.min(before.sure, after.sure);
    if (after.frame.index - before.frame.index > 1) {
      const fine = await look(
        Array.from({ length: after.frame.index - before.frame.index }, (_, k) => before.frame.index + 1 + k),
        (r) => {
          const i = r.findIndex((x) => x.left === reads);
          return `Read the session clock, ${span(r)}, consecutive frames: ${i < 0 ? 'the tick could not be read' : `${mmss(reads)} comes up at ${clock(r[i].frame.time)}`}.`;
        },
      );
      const i = fine.findIndex((x) => x.left === reads);
      // Every frame before it must still show the old second, and every one after the new.
      if (i < 0 || fine.some((x, k) => x.left !== (k < i ? before.left : reads))) {
        this.clockWhy = 'the frame it ticks over in could not be read';
        return null;
      }
      tick = fine[i];
      sure = Math.min(sure, ...fine.map((x) => x.sure));
    }
    const elapsed = length - reads - 1;
    const frame = tick.frame.index - Math.round(elapsed * this.source.fps);
    const start = `${mmss(reads)} comes up at ${clock(tick.frame.time)}, and the clock starts from ${mmss(length)}, so the start is ${elapsed} s before, at ${clock(this.source.timeOf(frame))}`;
    if (elapsed < 0 || elapsed > CLOCK_WITHIN || frame < 0) {
      this.log(`clock: ${start}: not believed, the clock is not in its first ${CLOCK_WITHIN} s`);
      this.clockWhy = `it reads ${mmss(reads)} there, not within ${CLOCK_WITHIN} s of ${mmss(length)}, and a red flag may have stopped it since the start`;
      return null;
    }
    this.log(`clock: ${start} (least sure digit ${sure.toFixed(2)})`);
    return { seconds: this.source.timeOf(frame), frame, tickSeconds: tick.frame.time, reads, sure };
  }

  /** The start signal in each of these frames, of the whole picture: how sure Jev is of the red light, and of the green. */
  private async readLights(indices: number[]): Promise<LightReading[]> {
    const frames: Frame[] = [];
    for (const index of [...new Set(indices.map((i) => Math.min(this.source.lastIndex, Math.max(0, Math.round(i)))))].sort((a, b) => a - b)) {
      frames.push(await this.source.capture(index));
    }
    const refs = frames.map(() => pictureRef());
    const questions: Record<string, Question> = {};
    frames.forEach((_, i) => {
      questions[`red_${i}`] = { type: 'noul', instructions: this.session.red(`frames[${i}].image`) };
      questions[`green_${i}`] = { type: 'noul', instructions: this.session.green(`frames[${i}].image`) };
    });
    const reply = await this.jev.ask(
      {
        video: `Frames of a replay of an F1 ${this.session.name}, in time order, from the seconds around its start. ${this.session.definition}`,
        frames: frames.map((f, i) => ({ video_time: clock(f.time), image: refs[i] })),
      },
      questions,
      frames.map((f, i) => pic(refs[i], f)),
    );
    return frames.map((frame, i) => ({ frame, red: noulOf(reply.answers[`red_${i}`]) ?? 0, green: noulOf(reply.answers[`green_${i}`]) ?? 0, request: reply.n }));
  }

  /**
   * Where the start signal changes in a strip. For a race: the last frame the red lights are lit in and the first
   * they are out in, or else the last frame with no green light and the first with one. For qualifying: the last
   * frame the pit exit light is red in and the first it is green in. The two are neighbours when the change is
   * clean, and further apart when Jev is unsure of the frames between. Null when no change is seen.
   */
  private change(lights: LightReading[], only?: 'red' | 'green'): { from: number; to: number; by: 'red' | 'green' } | null {
    if (this.session.signal === 'pit exit') {
      // Red, and then green: a picture that cuts to a light already green shows no change. The light is small in
      // the picture, among other red lamps, and Jev's two readings of it move with what else is in the request:
      // green has read 0.42 right after turning, and red 0.49 right before. So a frame is red when it reads a
      // good deal more red than green, and green is measured against what it read while the light was red.
      // Between two frames already known to be either side of the change, the first is the red one.
      const red = only ? 0 : lights.findIndex((l) => l.red - l.green >= GREEN_RISE);
      if (red < 0) return null;
      let low = lights[red].green;
      for (let to = red + 1; to < lights.length; to += 1) {
        const l = lights[to];
        if (l.green - low >= GREEN_RISE) {
          let from = to - 1;
          while (from > red && lights[from].green - low >= GREEN_RISE / 2) from -= 1;
          return { from, to, by: 'green' };
        }
        if (l.red - l.green >= GREEN_RISE) low = Math.min(low, l.green);
      }
      return null;
    }
    if (only !== 'green') {
      // Out, after having been lit: the lights are off as well before they come on.
      const lit = lights.findIndex((l) => l.red >= LIT);
      const to = lit < 0 ? -1 : lights.findIndex((l, i) => i > lit && l.red <= 1 - YES);
      if (to > 0) {
        let from = to - 1;
        while (lights[from].red < LIT) from -= 1;
        return { from, to, by: 'red' };
      }
    }
    if (only !== 'red') {
      const to = lights.findIndex((l) => l.green >= LIT);
      let from = to - 1;
      while (from >= 0 && lights[from].green > 1 - YES) from -= 1;
      if (to > 0 && from >= 0) return { from, to, by: 'green' };
    }
    return null;
  }

  /**
   * Follows the start signal back from the counter: the strip of frames before the counter appears is read for
   * the lights, then the frames between the two the signal changes between, until they are consecutive. The first
   * frame after the change is then checked as the answer. False when the lights can't be followed: the broadcast
   * was not showing them, or Jev could not tell.
   */
  private async follow(around?: { from: number; to: number }): Promise<boolean> {
    const seen = this.lapSeen!;
    const coarse = Math.max(1, Math.round(LEAD_UP_SPACING * this.source.fps));
    const look = async (indices: number[], spacing: number, only?: 'red' | 'green') => {
      const lights = await this.readLights(indices);
      const found = this.change(lights, only);
      this.log(`lights: ${lights.map((l) => `${clock(l.frame.time)} red ${l.red.toFixed(2)} green ${l.green.toFixed(2)}`).join(', ')}`);
      const span = `${clock(lights[0].frame.time)} to ${clock(lights.at(-1)!.frame.time)}`;
      const apart = spacing <= 1 ? 'consecutive frames' : `${this.apart(spacing)} apart`;
      const between = found ? `between ${clock(lights[found.from].frame.time)} and ${clock(lights[found.to].frame.time)}` : '';
      const green = this.session.signal === 'pit exit' ? 'the pit exit light turns green' : 'a green light comes on';
      const what = found ? (found.by === 'red' ? `the red start lights go out ${between}` : `${green} ${between}`) : 'the start signal is not seen to change';
      await this.onLook({
        kind: 'lights',
        frames: lights.map((l) => l.frame),
        notes: lights.map((l) => (l.red >= LIT ? 'red' : l.green >= LIT ? 'green' : '')),
        hit: found ? lights[found.to].frame.index : null,
        text: `Read the start signal, ${span}, ${apart}: ${what}.`,
        request: lights[0].request,
      });
      return { lights, found };
    };
    // Back from the counter, a strip at a time, until the signal is seen to change.
    let end = seen.index;
    let lo = -1;
    let hi = -1;
    let by: 'red' | 'green' | null = null;
    if (around) {
      // Where the clock puts the start: one strip across the seconds around it, and nowhere else.
      const spacing = Math.max(1, Math.ceil((around.to - around.from) / (STRIP - 1)));
      const { lights, found } = await look(Array.from({ length: STRIP }, (_, k) => Math.min(around.to, around.from + k * spacing)), spacing);
      if (found) {
        lo = lights[found.from].frame.index;
        hi = lights[found.to].frame.index;
        by = found.by;
      }
    }
    for (let back = 0; !around && back < this.session.leadUpStrips && by === null && end > 0; back += 1) {
      const { lights, found } = await look(Array.from({ length: STRIP }, (_, k) => end - (STRIP - 1 - k) * coarse), coarse);
      if (found) {
        lo = lights[found.from].frame.index;
        hi = lights[found.to].frame.index;
        by = found.by;
      }
      end = lights[0].frame.index;
    }
    if (by === null) return false;
    this.bracket = { from: this.source.timeOf(lo), to: this.source.timeOf(hi) };
    for (;;) {
      const between = hi - lo;
      const spacing = Math.max(1, Math.ceil(between / (STRIP - 1)));
      // Once consecutive, the two neighbours sit in the middle, with what led up to them on either side.
      const indices = spacing === 1 ? Array.from({ length: STRIP }, (_, k) => lo - Math.floor((STRIP - 1 - between) / 2) + k) : Array.from({ length: STRIP }, (_, k) => Math.min(hi, lo + k * spacing));
      const { lights, found } = await look(indices, spacing, by);
      if (!found) return false;
      // The answer is the first frame the signal is no longer as it was in. When Jev was unsure of a frame between
      // the two, that frame is tried first and the ones after it next: the last frame with the lights lit has read
      // 0.79, just short of lit.
      if (spacing === 1) {
        for (let k = found.from + 1; k <= found.to; k += 1) {
          if (await this.check(lights[k - 1].frame, lights[k].frame)) return true;
        }
        return false;
      }
      lo = lights[found.from].frame.index;
      hi = lights[found.to].frame.index;
      // No closer than before: Jev can't tell the frames between apart.
      if (hi - lo >= between) return false;
      this.bracket = { from: this.source.timeOf(lo), to: this.source.timeOf(hi) };
    }
  }

  /**
   * The last check of an answer: Jev is asked about the frame and the one before it alone. Lights out is the red
   * lights lit before and out after. Behind the safety car it is no green light before and one after, and only
   * shortly before the lap counter appears, because the formation lap of an ordinary start sets off on green too.
   * For qualifying it is the pit exit light plainly red before and plainly green after: each reading 0.4 above
   * the other. Anything less is not taken, and the session clock gives the start instead.
   */
  private async check(before: Frame, after: Frame): Promise<boolean> {
    const refs = [pictureRef(), pictureRef()];
    const reply = await this.jev.ask(
      { video: `Two consecutive frames of a replay of an F1 ${this.session.name}. ${this.session.definition}`, before: { video_time: clock(before.time), image: refs[0] }, after: { video_time: clock(after.time), image: refs[1] } },
      {
        before: { type: 'noul', instructions: this.session.red('before.image') },
        after: { type: 'noul', instructions: this.session.red('after.image') },
        green_before: { type: 'noul', instructions: this.session.green('before.image') },
        green_after: { type: 'noul', instructions: this.session.green('after.image') },
      },
      [
        pic(refs[0], before),
        pic(refs[1], after),
      ],
    );
    const b = noulOf(reply.answers.before) ?? 0;
    const a = noulOf(reply.answers.after) ?? 0;
    const gb = noulOf(reply.answers.green_before) ?? 0;
    const ga = noulOf(reply.answers.green_after) ?? 0;
    const pit = this.session.signal === 'pit exit';
    const toCounter = (this.lapSeen!.index - after.index) / this.source.fps;
    const near = toCounter >= 0 && toCounter <= GREEN_BEFORE_COUNTER;
    const lightsOut = !pit && b >= YES && a <= 1 - YES;
    const greenOn = pit ? b - gb >= PLAIN_SIDE && ga - a >= PLAIN_SIDE && near : !lightsOut && gb <= 1 - YES && ga >= YES && near;
    const ok = lightsOut || greenOn;
    const read = pit
      ? `the pit exit light red ${b.toFixed(2)} before and ${a.toFixed(2)} after, green ${gb.toFixed(2)} before and ${ga.toFixed(2)} after`
      : `red lights lit ${b.toFixed(2)} before and ${a.toFixed(2)} after, a green light ${gb.toFixed(2)} before and ${ga.toFixed(2)} after`;
    this.log(`check ${clock(after.time)}: ${read} -> ${ok ? `accepted${greenOn && !pit ? ' as a start behind the safety car' : ''}` : 'not accepted'}`);
    if (ok) {
      this.found = { seconds: after.time, frame: after.index, name: greenOn ? 'green light' : 'lights out', by: 'light', before: pit ? b : greenOn ? 1 - gb : b, after: greenOn ? ga : 1 - a };
    }
    const verdict = ok ? `Accepted: ${greenOn ? 'green light' : 'lights out'} is at ${clock(after.time)} (${after.time.toFixed(2)} s)` : 'Not accepted: the change is not between these two';
    await this.onLook({ kind: 'check', frames: [before, after], notes: ['before', 'after'], hit: ok ? after.index : null, text: `Checked ${clock(before.time)} and ${clock(after.time)}: ${read}. ${verdict}.`, request: reply.n });
    return ok;
  }
}
