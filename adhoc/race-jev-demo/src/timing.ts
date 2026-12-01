import type { Race, Step } from './types';

/** How long each beat lasts, in frames at 30 fps. Later races get a faster pace. */
export type Pace = {
  title: number;
  frame: number; // per picture read
  gap: number; // the pause between steps, where the filmstrip zooms into the next step's range
  tail: number;
  final: number;
};

// The pause between steps is about 0.55 s.
export const FULL: Pace = { title: 27, frame: 5, gap: 17, tail: 4, final: 45 };
export const QUICK: Pace = { ...FULL, frame: 4, gap: 16 };

/** The first race sets the scene at full pace; the rest move a little quicker. */
export const paceFor = (i: number): Pace => (i === 0 ? FULL : QUICK);

/** Steps a race runs through faster (1-based, inclusive), so a long search doesn't drag. */
const FASTER: { title: RegExp; from: number; to: number; speed: number }[] = [{ title: /bahrain/i, from: 2, to: 13, speed: 1.4 }];

/** How much faster step `si` (0-based) plays than the race's pace. */
export const stepSpeed = (race: Race, si: number) =>
  FASTER.find((x) => x.title.test(race.title) && si + 1 >= x.from && si + 1 <= x.to)?.speed ?? 1;

/**
 * When each picture comes on and goes off, in reading order and in (fractional) frames, and how long the pause after
 * each step lasts. A pause plays fast only when the steps on both sides of it do.
 */
export const schedule = (race: Race, p: Pace) => {
  const starts: number[] = [];
  const ends: number[] = [];
  const gaps: number[] = [];
  let at = 0;
  race.steps.forEach((st, si) => {
    if (si > 0) {
      const g = p.gap / Math.min(stepSpeed(race, si - 1), stepSpeed(race, si));
      gaps.push(g);
      at += g;
    }
    const d = p.frame / stepSpeed(race, si);
    st.frames.forEach(() => {
      starts.push(at);
      ends.push(at + d);
      at += d;
    });
  });
  return { starts, ends, gaps, end: at };
};
export const runDuration = (race: Race, p: Pace) => Math.ceil(schedule(race, p).end + p.tail);
export const raceDuration = (race: Race, p: Pace) => p.title + runDuration(race, p) + p.final;

export const spacing = (st: Step) => {
  const t = st.frames.map((f) => f.time);
  return t.length > 1 ? (t[t.length - 1] - t[0]) / (t.length - 1) : 0;
};
