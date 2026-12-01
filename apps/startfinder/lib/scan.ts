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
import { clock, CLOCK_VIEW, CORNER, WHOLE, zoomViewFromBox, type Frame, type FrameSource, type View } from './frames';
import { boxOf, choiceOf, noulOf, pictureRef, type Jev, type Picture, type Question } from './jev';

/** A frame as a picture of a request, with where it came from for the run's record. */
const pic = (ref: string, f: Frame): Picture => ({ ref, jpeg: f.jpeg, time: f.time, file: f.file, full: f.full, box: f.box ?? null });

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
/** Minimum probability for a light source (gantry or pit exit) to be considered visible in a frame. */
const VISIBLE = 0.5;
/**
 * A light counts as lit from this sure. Lit lights read 0.9 and more, and lights just gone out 0.1 and less, but a
 * second later, with the cars under the gantry, the same question reads about 0.5.
 */
const LIT = 0.8;
/** The last check of the answer: above this is yes, below one less this is no. */
const YES = 0.6;
/** Minimum probability step for relative signal changes during coarse/refinement scans. */
const SIGNAL_DROP = 0.3;
/** Minimum visibility on a wide `around` strip to trigger proactive Jev `box` zoom for a distant pit-exit light. */
const PROACTIVE_BOX_VISIBLE = 0.25;
/** Minimum context frames kept on each side of the bracket before dropping to consecutive frames. */
const CONSECUTIVE_MARGIN = 1;
/** Maximum frame span allowed in the final confirmation check (2 = straddle one mid-exposure dimming frame). */
const MAX_CONFIRM_SPAN = 2;
/** Maximum confirmation checks performed when walking the final boundary via Jev's state truth table. */
const MAX_CONFIRM_STEPS = 4;
/** A light turning green is the start only this close before the lap counter: the formation lap starts on green too. */
const GREEN_BEFORE_COUNTER = 30;

const DIGITS_0_5 = Object.fromEntries('012345'.split('').map((d) => [d, null]));
const DIGITS_0_9 = Object.fromEntries('0123456789'.split('').map((d) => [d, null]));

/**
 * Atomic Jev questions for reading the F1 session countdown clock cleanly without multi-digit attention bleed:
 * coarse strips read only visibility + seconds, the full timestamp is read as a concrete choice on just the
 * two boundary frames, and the fine consecutive tick strip uses a single 3-way choice (`before | after | other`).
 */
const CLOCK_QUESTIONS = {
  seen: (image: string): Question => ({
    type: 'noul',
    instructions: `Does \`${image}\` show an F1 session clock (time remaining such as 17:57, 1:00:00, or 59:59 beside Q1, SQ1, or P1/P2/P3, not a "STARTS IN" countdown before the session)?`,
  }),
  sec1: (image: string): Question => ({
    type: 'choice',
    instructions: `In the F1 session countdown clock in \`${image}\`, what is the tens digit of the seconds (first digit after the final colon)?`,
    criteria: DIGITS_0_5,
  }),
  sec2: (image: string): Question => ({
    type: 'choice',
    instructions: `In the F1 session countdown clock in \`${image}\`, what is the ones digit of the seconds (last digit after the final colon)?`,
    criteria: DIGITS_0_9,
  }),
  timestamp: (image: string, candidates: string[]): Question => ({
    type: 'choice',
    instructions: `What time does the F1 session countdown clock in \`${image}\` show?`,
    criteria: {
      ...Object.fromEntries(candidates.map((t) => [t, `The clock shows ${t}`])),
      other: 'A different time (earlier or later than these) or unreadable',
    },
  }),
  tick: (image: string, beforeStr: string, afterStr: string): Question => ({
    type: 'choice',
    instructions: `What time does the F1 session countdown clock in \`${image}\` show?`,
    criteria: {
      before: `The clock shows ${beforeStr}`,
      after: `The clock shows ${afterStr}`,
      other: `Neither ${beforeStr} nor ${afterStr}, transitioning between them, or unreadable`,
    },
  }),
} as const;

/**
 * Atomic Jev questions for F1 start signals (kept together for auditing, per TypeSafe System One craft):
 * visibility is asked as a Noul separately from the Choice over light states, so code can ignore frames
 * where a light is off-screen (cutaways, medical-car shots, camera switches to already-green pit exit).
 */
const LIGHT_QUESTIONS = {
  gantryVisible: (image: string): Question => ({
    type: 'noul',
    instructions: `Are the F1 race start lights (the overhead start light gantry above the starting grid) visible in \`${image}\`?`,
  }),
  gantryState: (image: string): Question => ({
    type: 'choice',
    instructions: `What state are the F1 race start lights in \`${image}\`?`,
    criteria: {
      red: 'One or more red start lights are glowing',
      green: 'Green start lights are glowing',
      off: 'The start lights are all dark/unlit',
    },
  }),
  pitExitVisible: (image: string): Question => ({
    type: 'noul',
    instructions: `Is the F1 pit exit light (the traffic light at the end of the pit lane) visible in \`${image}\`?`,
  }),
  pitExitState: (image: string): Question => ({
    type: 'choice',
    instructions: `What state is the F1 pit exit light in \`${image}\`?`,
    criteria: {
      red: 'The pit exit light is glowing red',
      green: 'The pit exit light is glowing green',
      off: 'The pit exit light is dark/unlit',
    },
  }),
  locateLight: (image: string, kind: SignalTransition): Question => ({
    type: 'box',
    instructions:
      kind === 'gantry-out'
        ? `Where are the F1 race start lights (the overhead start light gantry) in \`${image}\`?`
        : `Where is the F1 pit exit light (or start signal light) in \`${image}\`?`,
  }),
} as const;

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
   * safety car (on the overhead gantry or at pit exit). `pit exit`: the pit exit light, red and then green.
   */
  signal: 'lights' | 'pit exit';
  /** How many strips back from the counter the start signal is looked for, 10.5 s each. */
  leadUpStrips: number;
  /**
   * For a session whose counter is a clock: how long it counts down from, in seconds. The start can then be
   * counted back from the clock. Null for a race.
   */
  clockSeconds: number | null;
  /** Maximum elapsed seconds on the session clock that will still be counted back to the start. */
  clockWithinSeconds: number;
  /** Whether the session clock may exceed 60 minutes and include an hours digit (`1:MM:SS`, e.g. 90-min practice). */
  allowHours: boolean;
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
      leadUpStrips: 3,
      clockSeconds: null,
      clockWithinSeconds: 0,
      allowHours: false,
    };
  }
  const none = 'No session clock with the time left is shown, or it cannot be read. The F1 logo alone, or a "STARTS IN" countdown before the session, are not a session clock';
  const pitExit = {
    signal: 'pit exit' as const,
    leadUpStrips: 0,
  };
  if (type === 'practice') {
    const name = 'practice session';
    return {
      name,
      definition: `The ${name} starts at the moment the light at the end of the pit lane (the pit exit light) or the overhead start lights turn green.`,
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
          instructions: `What does the session clock in the timing graphics in \`${image}\` show: the time left in the session as minutes and seconds or hours, minutes, and seconds (such as 59:51 or 1:29:51), beside a label such as P1, FP1, P2 or P3?`,
          criteria: { first: 'A session clock: the time left in the practice session, as MM:SS or H:MM:SS (such as 59:51 or 1:29:51)', none },
        }),
      },
      ...pitExit,
      // Standard practice is 60 minutes (extended 90-minute sessions like 1:29:51 are detected automatically).
      clockSeconds: 60 * 60,
      // FIA rules do not stop the practice clock under red flags, so counting back up to 5 minutes is safe.
      clockWithinSeconds: CLOCK_WITHIN_PRACTICE,
      allowHours: true,
    };
  }
  const sprint = type === 'sprint-qualifying';
  const name = sprint ? 'sprint qualifying session' : 'qualifying session';
  const [q1, q2, q3] = sprint ? ['SQ1', 'SQ2', 'SQ3'] : ['Q1', 'Q2', 'Q3'];
  return {
    name,
    definition: `The ${name} starts at the moment the light at the end of the pit lane (the pit exit light) or the overhead start lights turn green.`,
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
    // Timing towers frequently stay off-screen for 15–60 s at the start of Q1/SQ1; a red flag cannot occur that early.
    clockWithinSeconds: CLOCK_WITHIN_QUALI,
    allowHours: false,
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

/** Visibility + state probabilities for one light source (overhead start gantry or pit exit light). */
export interface SignalState {
  visible: number;
  red: number;
  green: number;
  off: number;
}

/** The start signals as read in one frame: overhead gantry lights (for races/sprints) and pit exit light. */
export interface LightReading {
  frame: Frame;
  gantry: SignalState | null;
  pitExit: SignalState;
  request: number;
}

/** Which physical signal transition we are following down to consecutive frames. */
type SignalTransition = 'gantry-out' | 'gantry-green' | 'pit-green';
/** Filter passed into `readLights` / `change` during refinement (`any-green` allows gantry or pit exit once zoomed). */
type TransitionFilter = SignalTransition | 'any-green';
/** Atomic classification of one frame's signal state for the final confirmation truth table. */
type SignalPhase = 'before' | 'after' | 'unsettled' | 'hidden';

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
  /** Frame span of the final confirmation check (1 for consecutive frames, 2 when straddling a dimmed transition frame). */
  spanFrames?: number;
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

interface ClockSecReading {
  frame: Frame;
  /** Seconds part (`0..59`) on the clock, or null where the clock isn't visible. */
  sec: number | null;
  sure: number;
  request: number;
}

interface ClockTickReading {
  frame: Frame;
  side: 'before' | 'after' | 'other';
  sure: number;
  request: number;
}

/**
 * Maximum elapsed seconds counted back from the session clock: Q1/SQ1 timing towers commonly appear 15–60 s
 * after the green light (while still far too early for a red flag to have paused the clock); in practice, FIA
 * rules never pause the clock during a red flag.
 */
const CLOCK_WITHIN_QUALI = 90;
const CLOCK_WITHIN_PRACTICE = 600;
/** Extended practice session length (e.g., 90-minute Pirelli tyre-test / sprint-weekend FP1 showing `1:29:xx`). */
const PRACTICE_EXTENDED_SECONDS = 90 * 60;
/** How far before and after the start the clock gives the light is looked for, in seconds. */
const CLOCK_EARLY = 1.5;
const CLOCK_LATE = 1;
const formatClock = (seconds: number) => {
  if (seconds >= 3600) {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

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
    for (let back = 0; back < 4; back += 1) {
      lo = this.scannedBefore(hi);
      const found = await this.appears(lo, hi);
      if (!found) break;
      Object.assign(seen, found);
      if (found.lap === 'first' && found.after !== null) break;
      // If `appears` narrowed to an inner sub-interval whose left edge turned out to already show the counter
      // (e.g. a borderline 0.77 read on the wider strip that read 0.97 once zoomed in), keep closing in below it.
      if (found.after === null && found.index > lo) {
        hi = found.index;
        continue;
      }
      if (lo === 0) break;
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

  /** Reads only clock visibility and the two seconds digits (`00..59`) on each coarse frame to avoid multi-digit bleed. */
  private async readClockSeconds(indices: number[]): Promise<ClockSecReading[]> {
    const corners: Frame[] = [];
    for (const index of indices) corners.push(await this.source.capture(index, CLOCK_VIEW));
    const refs = corners.map(() => pictureRef());
    const questions: Record<string, Question> = {};
    corners.forEach((_, i) => {
      const img = `frames[${i}].image`;
      questions[`seen_${i}`] = CLOCK_QUESTIONS.seen(img);
      questions[`s1_${i}`] = CLOCK_QUESTIONS.sec1(img);
      questions[`s2_${i}`] = CLOCK_QUESTIONS.sec2(img);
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
      const s1 = choiceOf(reply.answers[`s1_${i}`]);
      const s2 = choiceOf(reply.answers[`s2_${i}`]);
      if ((noulOf(reply.answers[`seen_${i}`]) ?? 0) < 0.5 || !s1 || !s2) return { frame, sec: null, sure: 0, request: reply.n };
      const sec = Number(s1.choice) * 10 + Number(s2.choice);
      const sure = Math.min(s1.probabilities[s1.choice] ?? 0, s2.probabilities[s2.choice] ?? 0);
      return { frame, sec, sure, request: reply.n };
    });
  }

  /**
   * Reads the exact full timestamps of the two already-captured coarse tick boundary frames using a concrete
   * timestamp `choice` over valid session times matching their seconds digits (e.g. `11:51 | 10:51 | other`).
   * Avoids positional digit-index confusion (`11:51` misread as `15:51` or `44:42`).
   */
  private async readClockTime(
    before: ClockSecReading,
    after: ClockSecReading,
    length: number,
  ): Promise<{ beforeLeft: number; afterLeft: number; effectiveLength: number; sure: number; outOfWindow: boolean } | null> {
    if (before.sec === null || after.sec === null) return null;
    const within = this.session.clockWithinSeconds;
    const lengths = this.session.allowHours ? [length, PRACTICE_EXTENDED_SECONDS] : [length];
    const afterByLabel = new Map<string, { afterLeft: number; effectiveLength: number }>();
    const beforeByLabel = new Map<string, { beforeLeft: number; effectiveLength: number }>();
    const beforeLabels: string[] = [];
    const afterLabels: string[] = [];
    for (const L of lengths) {
      for (let s = L - 1; s >= Math.max(0, L - within - 1); s -= 1) {
        if (s % 60 !== after.sec) continue;
        const aLabel = formatClock(s);
        const bLabel = formatClock(s + 1);
        if (!afterByLabel.has(aLabel)) {
          afterByLabel.set(aLabel, { afterLeft: s, effectiveLength: L });
          afterLabels.push(aLabel);
        }
        if (!beforeByLabel.has(bLabel)) {
          beforeByLabel.set(bLabel, { beforeLeft: s + 1, effectiveLength: L });
          beforeLabels.push(bLabel);
        }
      }
    }
    const frames = [before.frame, after.frame];
    const refs = frames.map(() => pictureRef());
    const reply = await this.jev.ask(
      {
        video: `Two frames of an F1 ${this.session.name} session clock, zoomed in on the top left corner.`,
        frames: frames.map((_, i) => ({ image: refs[i] })),
      },
      {
        t_0: CLOCK_QUESTIONS.timestamp('frames[0].image', beforeLabels),
        t_1: CLOCK_QUESTIONS.timestamp('frames[1].image', afterLabels),
      },
      frames.map((f, i) => pic(refs[i], f)),
    );
    const c0 = choiceOf(reply.answers.t_0);
    const c1 = choiceOf(reply.answers.t_1);
    if (!c0 || !c1) return null;
    if (c0.choice === 'other' && c1.choice === 'other') {
      return { beforeLeft: -1, afterLeft: -1, effectiveLength: length, sure: 0, outOfWindow: true };
    }
    const bHit = beforeByLabel.get(c0.choice);
    const aHit = afterByLabel.get(c1.choice);
    const p0 = c0.probabilities[c0.choice] ?? 0;
    const p1 = c1.probabilities[c1.choice] ?? 0;
    if (bHit && aHit && aHit.afterLeft === bHit.beforeLeft - 1) {
      return { beforeLeft: bHit.beforeLeft, afterLeft: aHit.afterLeft, effectiveLength: aHit.effectiveLength, sure: Math.min(p0, p1), outOfWindow: false };
    }
    if (aHit && p1 >= 0.85 && p0 < 0.75) {
      return { beforeLeft: aHit.afterLeft + 1, afterLeft: aHit.afterLeft, effectiveLength: aHit.effectiveLength, sure: p1, outOfWindow: false };
    }
    if (bHit && p0 >= 0.85 && p1 < 0.75) {
      return { beforeLeft: bHit.beforeLeft, afterLeft: bHit.beforeLeft - 1, effectiveLength: bHit.effectiveLength, sure: p0, outOfWindow: false };
    }
    return null;
  }

  /** Atomic 3-way classification (`before | after | other`) for the consecutive frames around a clock tick. */
  private async readClockTick(indices: number[], beforeStr: string, afterStr: string): Promise<ClockTickReading[]> {
    const corners: Frame[] = [];
    for (const index of indices) corners.push(await this.source.capture(index, CLOCK_VIEW));
    const refs = corners.map(() => pictureRef());
    const questions: Record<string, Question> = {};
    corners.forEach((_, i) => {
      questions[`tick_${i}`] = CLOCK_QUESTIONS.tick(`frames[${i}].image`, beforeStr, afterStr);
    });
    const reply = await this.jev.ask(
      {
        video: `Consecutive frames of a replay of an F1 ${this.session.name}, zoomed in on the top left corner as the session clock ticks from ${beforeStr} to ${afterStr}.`,
        frames: corners.map((_, i) => ({ image: refs[i] })),
      },
      questions,
      corners.map((f, i) => pic(refs[i], f)),
    );
    return corners.map((frame, i) => {
      const a = choiceOf(reply.answers[`tick_${i}`]);
      const side = (a?.choice ?? 'other') as ClockTickReading['side'];
      return { frame, side, sure: a ? (a.probabilities[a.choice] ?? 0) : 0, request: reply.n };
    });
  }

  /**
   * The start, counted back from the session clock in the second after it is first seen: the frame the clock
   * ticks over in, less what it had counted off by then. The clock shows whole seconds left and starts from
   * `length`, so it ticks over to `v` exactly `length - v - 1` seconds after the start.
   */
  private async byClock(length: number): Promise<ClockStart | null> {
    const seen = this.lapSeen!;
    const fmtSec = (s: number | null) => (s === null ? '-' : `:${String(s).padStart(2, '0')}`);
    const span = (frames: Frame[]) => `${clock(frames[0].time)} to ${clock(frames.at(-1)!.time)}`;
    // Scan up to ~6.7 s from where the clock appears: if the graphic comes up paused at 1:00:00 / 18:00 / 12:00
    // a few seconds before the green light, continuing past strip 3 catches the first :00 -> :59 tick.
    const step = Math.ceil(this.source.fps / (STRIP - 1));
    const within = this.session.clockWithinSeconds;
    let before: ClockSecReading | null = null;
    let after: ClockSecReading | null = null;
    let mins: Awaited<ReturnType<Scan['readClockTime']>> = null;
    for (let from = seen.index; from <= seen.index + 5 * (STRIP - 1) * step; from += (STRIP - 1) * step) {
      const indices = Array.from({ length: STRIP }, (_, k) => from + k * step).filter((i) => i <= this.source.lastIndex);
      const coarse = await this.readClockSeconds(indices);
      const at = coarse.findIndex((x, k) => x.sec !== null && coarse[k + 1]?.sec === (x.sec + 59) % 60);
      this.log(`clock: ${coarse.map((r) => `${clock(r.frame.time)} ${fmtSec(r.sec)}`).join(', ')}`);
      const text = `Read the session clock, ${span(coarse.map((r) => r.frame))}: ${at < 0 ? 'no tick could be read' : `it ticks from ${fmtSec(coarse[at].sec)} to ${fmtSec(coarse[at + 1].sec)} between ${clock(coarse[at].frame.time)} and ${clock(coarse[at + 1].frame.time)}`}.`;
      await this.onLook({ kind: 'clock', frames: coarse.map((r) => r.frame), notes: coarse.map((r) => (r.sec === null ? '' : fmtSec(r.sec))), hit: null, text, request: coarse[0].request });
      if (at < 0) continue;
      const candBefore = coarse[at];
      const candAfter = coarse[at + 1];
      const candMins = await this.readClockTime(candBefore, candAfter, length);
      // A fade-in blip on a paused pre-start `1:00:00` / `18:00` / `12:00` graphic can look like `:01 -> :00`
      // and read `other` (since `1:00:00` isn't a post-start time); keep stepping to catch `:00 -> :59`.
      if (candMins?.outOfWindow && candAfter.sec === 0) continue;
      before = candBefore;
      after = candAfter;
      mins = candMins;
      break;
    }
    if (!before || !after) {
      this.clockWhy = 'no tick of the clock could be read in the seconds after it appears';
      return null;
    }
    if (!mins) {
      this.clockWhy = 'the minutes of the session clock could not be read cleanly';
      return null;
    }
    if (mins.outOfWindow) {
      this.log(`clock: not believed, the clock is not in its first ${within} s`);
      this.clockWhy = `it is not within ${within} s of ${formatClock(length)}, and a red flag may have stopped it since the start`;
      return null;
    }
    const beforeStr = formatClock(mins.beforeLeft);
    const afterStr = formatClock(mins.afterLeft);
    const reads = mins.afterLeft;
    // Then every frame between the two using an atomic 3-way choice (`before | after | other`).
    let tick = after.frame;
    let sure = Math.min(before.sure, after.sure, mins.sure);
    if (after.frame.index - before.frame.index > 1) {
      const indices = Array.from({ length: after.frame.index - before.frame.index }, (_, k) => before.frame.index + 1 + k);
      const fine = await this.readClockTick(indices, beforeStr, afterStr);
      const firstAfter = fine.findIndex((x) => x.side === 'after');
      // Every frame after `firstAfter` must show `after`, and before `firstAfter` at most one mid-transition `other` frame is tolerated.
      const clean =
        firstAfter >= 0 &&
        fine.every((x, k) => {
          if (k >= firstAfter) return x.side === 'after';
          if (k === firstAfter - 1) return x.side === 'before' || x.side === 'other';
          return x.side === 'before';
        });
      const label = (r: ClockTickReading) => (r.side === 'before' ? beforeStr : r.side === 'after' ? afterStr : '-');
      this.log(`clock: ${fine.map((r) => `${clock(r.frame.time)} ${label(r)}`).join(', ')}`);
      const text = `Read the session clock, ${span(fine.map((r) => r.frame))}, consecutive frames: ${!clean ? 'the tick could not be read' : `${afterStr} comes up at ${clock(fine[firstAfter].frame.time)}`}.`;
      await this.onLook({ kind: 'clock', frames: fine.map((r) => r.frame), notes: fine.map((r) => (r.side === 'other' ? '' : label(r))), hit: clean ? fine[firstAfter].frame.index : null, text, request: fine[0].request });
      if (!clean) {
        this.clockWhy = 'the frame it ticks over in could not be read';
        return null;
      }
      tick = fine[firstAfter].frame;
      sure = Math.min(sure, ...fine.filter((x) => x.side !== 'other').map((x) => x.sure));
    }
    const effectiveLength = mins.effectiveLength;
    const elapsed = effectiveLength - reads - 1;
    const frame = tick.index - Math.round(elapsed * this.source.fps);
    const start = `${formatClock(reads)} comes up at ${clock(tick.time)}, and the clock starts from ${formatClock(effectiveLength)}, so the start is ${elapsed} s before, at ${clock(this.source.timeOf(frame))}`;
    if (elapsed < 0 || elapsed > within || frame < 0) {
      this.log(`clock: ${start}: not believed, the clock is not in its first ${within} s`);
      this.clockWhy = `it reads ${formatClock(reads)} there, not within ${within} s of ${formatClock(effectiveLength)}, and a red flag may have stopped it since the start`;
      return null;
    }
    this.log(`clock: ${start} (least sure digit ${sure.toFixed(2)})`);
    return { seconds: this.source.timeOf(frame), frame, tickSeconds: tick.time, reads, sure };
  }

  private static readSignalState(vis: unknown, state: unknown): SignalState {
    const c = choiceOf(state as never);
    return {
      visible: noulOf(vis as never) ?? 0,
      red: c?.probabilities.red ?? 0,
      green: c?.probabilities.green ?? 0,
      off: c?.probabilities.off ?? 0,
    };
  }

  /**
   * Asks Jev once to localize a small/distant start light with a `box` question so refinement strips and
   * the final check can zoom in on it instead of reading a 10-20 px dot in a wide shot.
   */
  private async locateLightZoom(frame: Frame, kind: SignalTransition): Promise<View | null> {
    const ref = pictureRef();
    const reply = await this.jev.ask(
      {
        video: `A frame of a replay of an F1 ${this.session.name} showing the start signal light. ${this.session.definition}`,
        frame: { video_time: clock(frame.time), image: ref },
      },
      { light_box: LIGHT_QUESTIONS.locateLight('frame.image', kind) },
      [pic(ref, frame)],
    );
    const res = boxOf(reply.answers.light_box);
    if (!res) return null;
    const view = zoomViewFromBox(res.box, 'light');
    if (!view?.box) return null;
    const b = res.box;
    const c = view.box;
    this.log(
      `box ${clock(frame.time)}: light at [${b.left.toFixed(2)}..${b.right.toFixed(2)}, ${b.top.toFixed(2)}..${b.bottom.toFixed(2)}] (conf ${(res.confidence ?? 0).toFixed(2)}) -> zooming to [${c.left.toFixed(2)}..${c.right.toFixed(2)}, ${c.top.toFixed(2)}..${c.bottom.toFixed(2)}]`,
    );
    return view;
  }

  /**
   * The start signals in each of these frames, whole or zoomed on a detected light box: separate visibility
   * + state questions for the F1 race start lights (gantry) and the F1 pit exit light, bundled in one request.
   */
  private async readLights(indices: number[], only?: TransitionFilter, view: View = WHOLE): Promise<LightReading[]> {
    const frames: Frame[] = [];
    for (const index of [...new Set(indices.map((i) => Math.min(this.source.lastIndex, Math.max(0, Math.round(i)))))].sort((a, b) => a - b)) {
      frames.push(await this.source.capture(index, view));
    }
    const askGantry = !only || only === 'gantry-out' || only === 'gantry-green' || only === 'any-green';
    const askPit = !only || only === 'pit-green' || only === 'any-green';
    const refs = frames.map(() => pictureRef());
    const questions: Record<string, Question> = {};
    frames.forEach((_, i) => {
      const img = `frames[${i}].image`;
      if (askGantry) {
        questions[`gantry_vis_${i}`] = LIGHT_QUESTIONS.gantryVisible(img);
        questions[`gantry_state_${i}`] = LIGHT_QUESTIONS.gantryState(img);
      }
      if (askPit) {
        questions[`pit_vis_${i}`] = LIGHT_QUESTIONS.pitExitVisible(img);
        questions[`pit_state_${i}`] = LIGHT_QUESTIONS.pitExitState(img);
      }
    });
    const zoomed = view.box ? ', zoomed in on the start signal light' : '';
    const reply = await this.jev.ask(
      {
        video: `Frames of a replay of an F1 ${this.session.name}, in time order, from the seconds around its start${zoomed}. ${this.session.definition}`,
        frames: frames.map((f, i) => ({ video_time: clock(f.time), image: refs[i] })),
      },
      questions,
      frames.map((f, i) => pic(refs[i], f)),
    );
    const hidden: SignalState = { visible: 0, red: 0, green: 0, off: 0 };
    return frames.map((frame, i) => ({
      frame,
      gantry: askGantry ? Scan.readSignalState(reply.answers[`gantry_vis_${i}`], reply.answers[`gantry_state_${i}`]) : null,
      pitExit: askPit ? Scan.readSignalState(reply.answers[`pit_vis_${i}`], reply.answers[`pit_state_${i}`]) : hidden,
      request: reply.n,
    }));
  }

  private static signalOf(reading: LightReading, kind: SignalTransition): SignalState | null {
    return kind === 'pit-green' ? reading.pitExit : reading.gantry;
  }

  private static isVisible(s: SignalState | null | undefined): s is SignalState {
    return !!s && s.visible >= VISIBLE;
  }

  /** Finds a green-light turn-on (`not-green -> green`) in a list of visible readings for one light source. */
  private static greenChange(visible: { i: number; s: SignalState }[]): { from: number; to: number } | null {
    // High-confidence green (>= LIT) first.
    const toPos = visible.findIndex((x) => x.s.green >= LIT);
    let fromPos = toPos - 1;
    while (fromPos >= 0 && visible[fromPos].s.green > 1 - YES) fromPos -= 1;
    if (toPos > 0 && fromPos >= 0) return { from: visible[fromPos].i, to: visible[toPos].i };
    // Relative green rise for small/distant lights (e.g. edge pit-exit light reading 0.01 -> 0.62 on a wide shot).
    const relTo = visible.findIndex((x) => x.s.green >= YES);
    if (relTo > 0) {
      let relFrom = relTo - 1;
      while (relFrom >= 0 && visible[relFrom].s.green > 1 - YES) relFrom -= 1;
      if (relFrom >= 0 && visible[relTo].s.green - visible[relFrom].s.green >= SIGNAL_DROP) {
        return { from: visible[relFrom].i, to: visible[relTo].i };
      }
    }
    return null;
  }

  /**
   * Where the start signal changes in a strip, evaluating the truth table over visibility + state:
   * frames where a light is not visible (cutaways, medical-car shots, camera switches) are ignored rather
   * than mistaken for dark/unlit lights.
   */
  private change(lights: LightReading[], only?: TransitionFilter): { from: number; to: number; by: SignalTransition } | null {
    if (this.session.signal === 'pit exit') {
      // Qualifying/practice: pit exit light (or overhead start gantry, e.g. COTA) visible on both sides,
      // transitioning not-green (red or off) -> green.
      if (!only || only === 'pit-green' || only === 'any-green') {
        const visible = lights.map((l, i) => ({ i, s: l.pitExit })).filter((x) => Scan.isVisible(x.s));
        const hit = Scan.greenChange(visible);
        if (hit) return { ...hit, by: 'pit-green' };
      }
      if (!only || only === 'gantry-green' || only === 'any-green') {
        const visible = lights.map((l, i) => ({ i, s: l.gantry })).filter((x): x is { i: number; s: SignalState } => Scan.isVisible(x.s));
        const hit = Scan.greenChange(visible);
        if (hit) return { ...hit, by: 'gantry-green' };
      }
      return null;
    }

    if (!only || only === 'gantry-out') {
      // Race/sprint standing start: overhead gantry visible on both sides, transitioning red -> off.
      // Pick the *last* red -> off transition so any earlier cutaway or pre-grid false read is skipped.
      const visible = lights.map((l, i) => ({ i, s: l.gantry })).filter((x): x is { i: number; s: SignalState } => Scan.isVisible(x.s));
      let lastFrom = -1;
      let lastTo = -1;
      for (let a = 0; a < visible.length; a += 1) {
        if (visible[a].s.red < LIT) continue;
        const b = visible.findIndex((x, k) => k > a && (x.s.off >= YES || x.s.red <= 1 - YES));
        if (b > a) {
          lastFrom = visible[a].i;
          lastTo = visible[b].i;
        }
      }
      if (lastFrom >= 0) return { from: lastFrom, to: lastTo, by: 'gantry-out' };
      if (only === 'gantry-out') {
        let best: { from: number; to: number; drop: number } | null = null;
        for (let k = 1; k < visible.length; k += 1) {
          const drop = visible[k - 1].s.red - visible[k].s.red;
          if (visible[k - 1].s.red >= YES && drop >= SIGNAL_DROP && (!best || drop > best.drop)) {
            best = { from: visible[k - 1].i, to: visible[k].i, drop };
          }
        }
        if (best) return { from: best.from, to: best.to, by: 'gantry-out' };
      }
    }

    if (!only || only === 'pit-green' || only === 'any-green') {
      // Safety-car start from the pit lane: pit exit light visible on both sides, transitioning not-green -> green.
      const visible = lights.map((l, i) => ({ i, s: l.pitExit })).filter((x) => Scan.isVisible(x.s));
      const hit = Scan.greenChange(visible);
      if (hit) return { ...hit, by: 'pit-green' };
    }

    if (!only || only === 'gantry-green' || only === 'any-green') {
      // Safety-car start from the grid: overhead gantry visible on both sides, transitioning not-green -> green.
      const visible = lights.map((l, i) => ({ i, s: l.gantry })).filter((x): x is { i: number; s: SignalState } => Scan.isVisible(x.s));
      const hit = Scan.greenChange(visible);
      if (hit) return { ...hit, by: 'gantry-green' };
    }

    return null;
  }

  private static describeReading(l: LightReading): string {
    const parts: string[] = [];
    if (l.gantry && l.gantry.visible >= VISIBLE) {
      parts.push(`gantry(v=${l.gantry.visible.toFixed(2)} r=${l.gantry.red.toFixed(2)} g=${l.gantry.green.toFixed(2)} o=${l.gantry.off.toFixed(2)})`);
    }
    if (l.pitExit.visible >= VISIBLE) {
      parts.push(`pit(v=${l.pitExit.visible.toFixed(2)} r=${l.pitExit.red.toFixed(2)} g=${l.pitExit.green.toFixed(2)} o=${l.pitExit.off.toFixed(2)})`);
    }
    if (!parts.length) {
      const gv = l.gantry ? `gv=${l.gantry.visible.toFixed(2)} ` : '';
      parts.push(`hidden(${gv}pv=${l.pitExit.visible.toFixed(2)})`);
    }
    return `${clock(l.frame.time)} ${parts.join(' ')}`;
  }

  private static noteOf(l: LightReading, only?: TransitionFilter): string {
    if (only === 'pit-green' || ((!only || only === 'any-green') && !Scan.isVisible(l.gantry) && Scan.isVisible(l.pitExit))) {
      if (!Scan.isVisible(l.pitExit)) return '';
      if (l.pitExit.green >= LIT) return 'green';
      if (l.pitExit.red >= LIT) return 'red';
      return '';
    }
    if (Scan.isVisible(l.gantry)) {
      if (l.gantry.red >= LIT) return 'red';
      if (l.gantry.green >= LIT) return 'green';
    }
    return '';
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
    const look = async (indices: number[], spacing: number, only?: TransitionFilter, view: View = WHOLE) => {
      const lights = await this.readLights(indices, only, view);
      const found = this.change(lights, only);
      this.log(`lights: ${lights.map(Scan.describeReading).join(', ')}`);
      const span = `${clock(lights[0].frame.time)} to ${clock(lights.at(-1)!.frame.time)}`;
      const apart = spacing <= 1 ? 'consecutive frames' : `${this.apart(spacing)} apart`;
      const between = found ? `between ${clock(lights[found.from].frame.time)} and ${clock(lights[found.to].frame.time)}` : '';
      const what = !found
        ? 'the start signal is not seen to change'
        : found.by === 'gantry-out'
          ? `the red start lights go out ${between}`
          : found.by === 'pit-green'
            ? `the pit exit light turns green ${between}`
            : `the start lights turn green ${between}`;
      await this.onLook({
        kind: 'lights',
        frames: lights.map((l) => l.frame),
        notes: lights.map((l) => Scan.noteOf(l, only)),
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
    let prevLo: number | null = null;
    let nextHi: number | null = null;
    let by: SignalTransition | null = null;
    let coarseFrom: LightReading | null = null;
    let coarseTo: LightReading | null = null;
    const recordCoarse = (lights: LightReading[], found: { from: number; to: number; by: SignalTransition }) => {
      lo = lights[found.from].frame.index;
      hi = lights[found.to].frame.index;
      prevLo = found.from > 0 ? lights[found.from - 1].frame.index : null;
      nextHi = found.to + 1 < lights.length ? lights[found.to + 1].frame.index : null;
      by = found.by;
      coarseFrom = lights[found.from];
      coarseTo = lights[found.to];
    };
    let view: View = WHOLE;
    if (around) {
      // Where the clock puts the start: one strip across the seconds around it, checking both pit exit and gantry green.
      const spacing = Math.max(1, Math.ceil((around.to - around.from) / (STRIP - 1)));
      const aroundIndices = Array.from({ length: STRIP }, (_, k) => Math.min(around.to, around.from + k * spacing));
      const { lights, found } = await look(aroundIndices, spacing, 'any-green');
      if (found) {
        recordCoarse(lights, found);
      } else {
        // Distant/edge pit-exit or gantry lights often read borderline visibility (0.25–0.50) or weak green on a wide shot.
        // Because the clock already narrowed us to a 2.5 s window, try one Jev `box` zoom before falling back.
        const scoreOf = (l: LightReading) => Math.max(l.pitExit.green * l.pitExit.visible, (l.gantry?.green ?? 0) * (l.gantry?.visible ?? 0));
        const visOf = (l: LightReading) => Math.max(l.pitExit.visible, l.gantry?.visible ?? 0);
        const candidates = lights.filter((l) => visOf(l) >= PROACTIVE_BOX_VISIBLE);
        if (candidates.length) {
          const best = candidates.reduce((a, b) => (scoreOf(b) > scoreOf(a) ? b : a));
          const kind: SignalTransition = (best.gantry?.green ?? 0) * (best.gantry?.visible ?? 0) > best.pitExit.green * best.pitExit.visible ? 'gantry-green' : 'pit-green';
          const zoomed = await this.locateLightZoom(best.frame, kind);
          if (zoomed) {
            view = zoomed;
            const retry = await look(aroundIndices, spacing, 'any-green', view);
            if (retry.found) recordCoarse(retry.lights, retry.found);
          }
        }
      }
    }
    for (let back = 0; !around && back < this.session.leadUpStrips && by === null && end > 0; back += 1) {
      const { lights, found } = await look(Array.from({ length: STRIP }, (_, k) => end - (STRIP - 1 - k) * coarse), coarse);
      if (found) recordCoarse(lights, found);
      // Overlap consecutive lead-up strips by 2 frames so a lights-out near the seam always has dark context.
      end = lights[Math.min(2, lights.length - 1)].frame.index;
    }
    if (by === null || !coarseFrom || !coarseTo) return false;
    this.bracket = { from: this.source.timeOf(lo), to: this.source.timeOf(hi) };

    // When the coarse bracket had modest visibility or state confidence on a wide shot (e.g. a tiny pit-exit
    // light at the edge of the screen), ask Jev once for a bounding box and zoom in for refinement & check.
    if (view === WHOLE) {
      const sFrom = Scan.signalOf(coarseFrom, by);
      const sTo = Scan.signalOf(coarseTo, by);
      const needsZoom =
        (sFrom?.visible ?? 0) < LIT ||
        (sTo?.visible ?? 0) < LIT ||
        (by === 'gantry-out' ? (sFrom?.red ?? 0) < LIT || (sTo?.off ?? 0) < LIT : (sTo?.green ?? 0) < LIT);
      if (needsZoom) {
        const litFrame = by === 'gantry-out' ? (coarseFrom as LightReading).frame : (coarseTo as LightReading).frame;
        view = (await this.locateLightZoom(litFrame, by)) ?? WHOLE;
      }
    }

    const maxConsecutive = STRIP - 1 - 2 * CONSECUTIVE_MARGIN;
    const isAllAfter = (lights: LightReading[], kind: SignalTransition) => {
      const visible = lights.map((l) => Scan.signalOf(l, kind)).filter(Scan.isVisible);
      if (!visible.length) return false;
      return kind === 'gantry-out'
        ? visible.every((s) => s.red < LIT) && visible.at(-1)!.red < YES
        : visible.every((s) => s.green > 1 - LIT) && visible[0].green > 1 - YES;
    };
    const isAllBefore = (lights: LightReading[], kind: SignalTransition) => {
      const visible = lights.map((l) => Scan.signalOf(l, kind)).filter(Scan.isVisible);
      if (!visible.length) return false;
      return kind === 'gantry-out'
        ? visible.every((s) => s.red > 1 - LIT) && visible[0].red >= YES
        : visible.every((s) => s.green < LIT) && visible.at(-1)!.green <= 1 - YES;
    };
    let shifted = 0;
    for (;;) {
      const between = hi - lo;
      // Keep context frames on both sides of the bracket before dropping to consecutive frames so Jev never
      // sees an edge-squeezed 7:1 strip (which pulls the lone dark frame's probability up).
      const spacing = between <= maxConsecutive ? 1 : Math.max(2, Math.ceil(between / (STRIP - 1)));
      const pad = Math.floor(((STRIP - 1) * spacing - between) / 2);
      const indices = Array.from({ length: STRIP }, (_, k) => lo - pad + k * spacing);
      // Once zoomed into a green start light, allow either pit-green or gantry-green in case the close-up
      // clarifies which light source it is (e.g. an overhead start gantry turning green at Q1 start).
      const filter: TransitionFilter = view !== WHOLE && by !== 'gantry-out' ? 'any-green' : by;
      let { lights, found } = await look(indices, spacing, filter, view);
      if (!found && view !== WHOLE) {
        const anyVisible = lights.some((l) => Scan.isVisible(l.gantry) || Scan.isVisible(l.pitExit));
        if (!anyVisible) {
          this.log('box: light left the zoomed crop (camera move/cut); falling back to whole frames');
          view = WHOLE;
          ({ lights, found } = await look(indices, spacing, by, WHOLE));
        }
      }
      if (!found) {
        // Coarse multi-frame strips can smear "lit" onto the first dark frame (or vice versa): when refining
        // [lo, hi] reveals all frames are already past (or still before) the transition, step once into the
        // neighbouring interval from the previous strip.
        if (shifted < 1) {
          if (isAllAfter(lights, by) && prevLo !== null && prevLo < lo) {
            this.log(`lights: ${clock(this.source.timeOf(lo))}..${clock(this.source.timeOf(hi))} is already past the start; shifting back to ${clock(this.source.timeOf(prevLo))}..${clock(this.source.timeOf(lo))}`);
            hi = lo;
            lo = prevLo;
            prevLo = null;
            nextHi = null;
            shifted += 1;
            this.bracket = { from: this.source.timeOf(lo), to: this.source.timeOf(hi) };
            continue;
          }
          if (isAllBefore(lights, by) && nextHi !== null && nextHi > hi) {
            this.log(`lights: ${clock(this.source.timeOf(lo))}..${clock(this.source.timeOf(hi))} is still before the start; shifting forward to ${clock(this.source.timeOf(hi))}..${clock(this.source.timeOf(nextHi))}`);
            lo = hi;
            hi = nextHi;
            prevLo = null;
            nextHi = null;
            shifted += 1;
            this.bracket = { from: this.source.timeOf(lo), to: this.source.timeOf(hi) };
            continue;
          }
        }
        return false;
      }
      by = found.by;
      // The answer is the first frame clearly after the signal changes. Walk the boundary with the
      // state-driven confirmation truth table, fetching neighbouring frames on demand if needed.
      if (spacing === 1) {
        return this.confirm(lights, found, by, view);
      }
      const nextLo = lights[found.from].frame.index;
      const nextHiIdx = lights[found.to].frame.index;
      // No closer than before: Jev can't tell the frames between apart.
      if (nextHiIdx - nextLo >= between) return false;
      prevLo = found.from > 0 ? lights[found.from - 1].frame.index : null;
      nextHi = found.to + 1 < lights.length ? lights[found.to + 1].frame.index : null;
      lo = nextLo;
      hi = nextHiIdx;
      shifted = 0;
      this.bracket = { from: this.source.timeOf(lo), to: this.source.timeOf(hi) };
    }
  }

  private phaseOf(s: SignalState, kind: SignalTransition): SignalPhase {
    if (!Scan.isVisible(s)) return 'hidden';
    if (kind === 'gantry-out') {
      if (s.red >= YES) return 'before';
      if (s.off >= YES && s.red <= 1 - YES) return 'after';
      return 'unsettled';
    }
    // Both pit-exit green starts (qualifying, practice, safety-car pit lane) and gantry green starts accept
    // `not-green` (red or off) -> `green`, handling pit exit lights that go dark briefly before turning green.
    if (s.green <= 1 - YES) return 'before';
    if (s.green >= YES) return 'after';
    return 'unsettled';
  }

  /**
   * Walks the final boundary using Jev's own atomic `before`/`after`/`unsettled` classifications, fetching
   * neighbouring frames on demand when a mid-shutoff dimming frame sits on the boundary or when both checked
   * frames land on the same side of the transition. Always selects `after` (the first clearly off/green frame).
   */
  private async confirm(lights: LightReading[], found: { from: number; to: number }, kind: SignalTransition, view: View = WHOLE): Promise<boolean> {
    const cache = new Map<number, Frame>(lights.map((l) => [l.frame.index, l.frame]));
    const frameAt = async (index: number): Promise<Frame | null> => {
      if (index < 0 || index > this.source.lastIndex) return null;
      let frame = cache.get(index);
      if (!frame) {
        frame = await this.source.capture(index, view);
        cache.set(index, frame);
      }
      return frame;
    };

    const tried = new Set<string>();
    let bIdx = lights[found.from].frame.index;
    let aIdx = bIdx + 1;

    for (let step = 0; step < MAX_CONFIRM_STEPS; step += 1) {
      const key = `${bIdx}:${aIdx}`;
      if (tried.has(key)) break;
      tried.add(key);

      const before = await frameAt(bIdx);
      const after = await frameAt(aIdx);
      if (!before || !after) break;

      const res = await this.check(before, after, kind, view);
      if (res.ok) return true;

      if (res.beforePhase === 'before' && res.afterPhase === 'unsettled') {
        if (aIdx - bIdx >= MAX_CONFIRM_SPAN) break;
        aIdx += 1;
      } else if (res.beforePhase === 'unsettled' && res.afterPhase === 'after') {
        if (aIdx - bIdx >= MAX_CONFIRM_SPAN) break;
        bIdx -= 1;
      } else if (res.beforePhase === 'before' && res.afterPhase === 'before') {
        bIdx = aIdx;
        aIdx = aIdx + 1;
      } else if (res.beforePhase === 'after' && res.afterPhase === 'after') {
        aIdx = bIdx;
        bIdx = bIdx - 1;
      } else {
        break;
      }
    }
    return false;
  }

  /**
   * The last check of an answer: Jev is asked about the two boundary frames alone, using the same atomic
   * visibility + state questions. Both frames must have the target light visible, so a camera cut to an
   * already-green pit exit light or an obscured gantry is never accepted.
   */
  private async check(before: Frame, after: Frame, kind: SignalTransition, view: View = WHOLE): Promise<{ ok: boolean; beforePhase: SignalPhase; afterPhase: SignalPhase }> {
    const gap = Math.max(1, after.index - before.index);
    const pair = gap === 1 ? 'Two consecutive frames' : `Two frames (${gap} frames apart, straddling a transition frame)`;
    const zoomed = view.box ? ' (zoomed in on the start signal light)' : '';
    const refs = [pictureRef(), pictureRef()];
    const isPit = kind === 'pit-green';
    const questions: Record<string, Question> = isPit
      ? {
          pit_vis_before: LIGHT_QUESTIONS.pitExitVisible('before.image'),
          pit_state_before: LIGHT_QUESTIONS.pitExitState('before.image'),
          pit_vis_after: LIGHT_QUESTIONS.pitExitVisible('after.image'),
          pit_state_after: LIGHT_QUESTIONS.pitExitState('after.image'),
        }
      : {
          gantry_vis_before: LIGHT_QUESTIONS.gantryVisible('before.image'),
          gantry_state_before: LIGHT_QUESTIONS.gantryState('before.image'),
          gantry_vis_after: LIGHT_QUESTIONS.gantryVisible('after.image'),
          gantry_state_after: LIGHT_QUESTIONS.gantryState('after.image'),
        };
    const reply = await this.jev.ask(
      { video: `${pair}${zoomed} of a replay of an F1 ${this.session.name}. ${this.session.definition}`, before: { video_time: clock(before.time), image: refs[0] }, after: { video_time: clock(after.time), image: refs[1] } },
      questions,
      [
        pic(refs[0], before),
        pic(refs[1], after),
      ],
    );
    const b = isPit
      ? Scan.readSignalState(reply.answers.pit_vis_before, reply.answers.pit_state_before)
      : Scan.readSignalState(reply.answers.gantry_vis_before, reply.answers.gantry_state_before);
    const a = isPit
      ? Scan.readSignalState(reply.answers.pit_vis_after, reply.answers.pit_state_after)
      : Scan.readSignalState(reply.answers.gantry_vis_after, reply.answers.gantry_state_after);

    const beforePhase = this.phaseOf(b, kind);
    const afterPhase = this.phaseOf(a, kind);
    const toCounter = (this.lapSeen!.index - after.index) / this.source.fps;
    const pitSession = this.session.signal === 'pit exit';
    // The 0..30 s pre-counter guard filters formation-lap green lights in races; timed sessions already pin
    // their pit-exit search to the session clock window and often display `18:00` / `12:00` before green.
    const near = pitSession || (toCounter >= 0 && toCounter <= GREEN_BEFORE_COUNTER);
    const lightsOut = kind === 'gantry-out' && beforePhase === 'before' && afterPhase === 'after';
    const greenOn = kind !== 'gantry-out' && beforePhase === 'before' && afterPhase === 'after' && near;
    const ok = lightsOut || greenOn;
    const label = isPit ? 'pit exit light' : 'start gantry';
    const read = `${label} visible ${b.visible.toFixed(2)}/${a.visible.toFixed(2)}, red ${b.red.toFixed(2)}->${a.red.toFixed(2)}, green ${b.green.toFixed(2)}->${a.green.toFixed(2)}, off ${b.off.toFixed(2)}->${a.off.toFixed(2)}`;
    this.log(`check ${clock(after.time)}: ${read} -> ${ok ? `accepted${greenOn && !pitSession ? ' as a start behind the safety car' : ''}` : 'not accepted'}`);
    if (ok) {
      this.found = {
        seconds: after.time,
        frame: after.index,
        name: greenOn ? 'green light' : 'lights out',
        by: 'light',
        spanFrames: gap,
        before: lightsOut ? b.red : 1 - b.green,
        after: lightsOut ? a.off : a.green,
      };
    }
    const verdict = ok ? `Accepted: ${greenOn ? 'green light' : 'lights out'} is at ${clock(after.time)} (${after.time.toFixed(2)} s)` : 'Not accepted: the change is not between these two';
    await this.onLook({ kind: 'check', frames: [before, after], notes: ['before', 'after'], hit: ok ? after.index : null, text: `Checked ${clock(before.time)} and ${clock(after.time)}: ${read}. ${verdict}.`, request: reply.n });
    return { ok, beforePhase, afterPhase };
  }
}
