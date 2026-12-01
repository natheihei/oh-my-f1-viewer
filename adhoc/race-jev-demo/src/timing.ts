import type { Race, Step } from './types';

/** How long each beat lasts, in frames at 30 fps. Later races get a faster pace. */
export type Pace = {
  title: number;
  frame: number; // per picture read
  zoom: number; // the timeline easing onto a new step's range
  gap: number; // extra hold on a step's last picture, so the next step reads as a new pass
  tail: number;
  final: number;
};

export const FULL: Pace = { title: 27, frame: 5, zoom: 14, gap: 12, tail: 4, final: 45 };
export const QUICK: Pace = { ...FULL, frame: 4, gap: 9 };

/** The first race sets the scene at full pace; the rest move a little quicker. */
export const paceFor = (i: number): Pace => (i === 0 ? FULL : QUICK);

export const frameCount = (race: Race) => race.steps.reduce((s, st) => s + st.frames.length, 0);
/** When each picture comes on, in reading order: one after another, with a pause where a step ends. */
export const readStarts = (race: Race, p: Pace) => {
  const out: number[] = [];
  let at = 0;
  race.steps.forEach((st, si) => {
    if (si > 0) at += p.gap;
    st.frames.forEach(() => {
      out.push(at);
      at += p.frame;
    });
  });
  return out;
};
export const runDuration = (race: Race, p: Pace) => frameCount(race) * p.frame + (race.steps.length - 1) * p.gap + p.tail;
export const raceDuration = (race: Race, p: Pace) => p.title + runDuration(race, p) + p.final;

export const spacing = (st: Step) => {
  const t = st.frames.map((f) => f.time);
  return t.length > 1 ? (t[t.length - 1] - t[0]) / (t.length - 1) : 0;
};

export const fmtGap = (s: number) => (s >= 10 ? `${Math.round(s)} s` : s >= 1 ? `${s.toFixed(1)} s` : `${s.toFixed(2)} s`);

/** The name of each phase: first the lap counter appearing, then the start lights changing. */
export const stepName = (race: Race, i: number) => {
  if (race.steps[i].kind === 'scan') return 'not started → lap 1';
  return race.startName.includes('green') ? 'lights red → green' : 'lights on → off';
};

export const stepRange = (st: Step) => {
  const f = st.frames;
  if (st.kind === 'check') return `${f[0].clock} and ${f[f.length - 1].clock}`;
  return `${f[0].clock} → ${f[f.length - 1].clock} · every ${fmtGap(spacing(st))}`;
};

export const nextLine = (race: Race, i: number) => {
  const next = race.steps[i + 1];
  if (!next) return null;
  return `next: ${stepName(race, i + 1).toLowerCase()} · ${stepRange(next)}`;
};

/**
 * The two pictures of this step that bound the next step's range: the last at or before its start and the first
 * at or after its end. -1 / n when the range runs past the strip (reading the lights back from the lap counter).
 */
export const anchors = (race: Race, i: number): [number, number] | null => {
  const st = race.steps[i];
  const next = race.steps[i + 1];
  if (!next) return null;
  const t0 = next.frames[0].time;
  const t1 = next.frames[next.frames.length - 1].time;
  const tol = 0.1;
  let left = -1;
  st.frames.forEach((f, j) => {
    if (f.time <= t0 + tol) left = j;
  });
  let right = st.frames.length;
  for (let j = st.frames.length - 1; j >= 0; j--) if (st.frames[j].time >= t1 - tol) right = j;
  if (right <= left) right = Math.min(st.frames.length, left + 1);
  return [left, right];
};

export const stepGapLabel = (st: Step) => (st.kind === 'check' ? '✓' : fmtGap(spacing(st)));
