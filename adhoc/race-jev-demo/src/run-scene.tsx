import React from 'react';
import { AbsoluteFill, Img, staticFile, useCurrentFrame } from 'remotion';
import { Abs, BarRow, Brand } from './kit';
import { Flag } from './flags';
import { C } from './theme';
import { schedule, spacing, type Pace } from './timing';
import type { Frame, LightRead, Race, Step } from './types';

const LIGHT_ROWS = (r: LightRead) => [
  { label: 'visible', value: r.vis, color: C.ink },
  { label: 'red', value: r.red, color: C.red },
  { label: 'green', value: r.green, color: C.green },
  { label: 'off', value: r.off, color: C.mute },
];

/** Jev's answers for the picture on screen, laid over it. */
const ReadPanel: React.FC<{ st: Step; f: Frame; w?: number }> = ({ st, f, w = 392 }) => {
  const grow = 1;
  const head = (text: string) => (
    <div style={{ fontSize: 17, color: C.ink, letterSpacing: '0.08em', height: 28, display: 'flex', alignItems: 'center' }}>{text}</div>
  );
  if (st.kind === 'scan') {
    const c = f.read.counter ?? { first: 0, later: 0, none: 0 };
    return (
      <div style={{ display: 'flex', gap: 18 }}>
        <div style={{ width: 150, height: 150, boxShadow: `0 0 0 1px ${C.rule}`, flex: 'none' }}>
          <Img src={staticFile(f.sent)} style={{ width: '100%', height: '100%', display: 'block' }} />
        </div>
        <div style={{ width: 300 }}>
          {head('LAP COUNTER')}
          <BarRow label='lap 1' value={c.first} color={C.ink} grow={grow} width={300} size={20} labelW={84} />
          <BarRow label='later' value={c.later} color={C.dim} grow={grow} width={300} size={20} labelW={84} />
          <BarRow label='none' value={c.none} color={C.faint} grow={grow} width={300} size={20} labelW={84} />
        </div>
      </div>
    );
  }
  const group = (title: string, r: LightRead | null | undefined) =>
    r ? (
      <div style={{ marginBottom: 8 }}>
        {head(title)}
        {LIGHT_ROWS(r).map((x) => (
          <BarRow key={x.label} {...x} grow={grow} width={w} size={19} labelW={98} />
        ))}
      </div>
    ) : (
      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
        {head(title)}
        <span style={{ fontSize: 17, color: C.faint, alignSelf: 'center' }}>not asked</span>
      </div>
    );
  return (
    <div style={{ width: w }}>
      {group('START GANTRY', f.read.gantry)}
      {group('PIT EXIT LIGHT', f.read.pit)}
    </div>
  );
};



/** What Jev made of the picture, as a word in the middle and the colour of the frame around what it looked at. */
const callOf = (st: Step, f: Frame, greenStart = false): { text: string; edge: string | null } => {
  const r = f.read;
  if (st.kind === 'scan') {
    const c = r.counter ?? { first: 0, later: 0, none: 1 };
    const best = (['first', 'later', 'none'] as const).reduce((a, b) => (c[b] > c[a] ? b : a));
    if (best === 'first') return { text: 'lap 1', edge: C.green };
    if (best === 'later') return { text: 'later lap', edge: C.red };
    return { text: 'no lap counter', edge: null };
  }
  // Gantry lights going dark is the start, so it gets the go colour; the pit exit only goes green.
  const light = (l: LightRead | null | undefined, name: string, offIsGo: boolean) => {
    if (!l || l.vis < 0.5) return null;
    const best = (['red', 'green', 'off'] as const).reduce((a, b) => (l[b] > l[a] ? b : a));
    return { text: `${name} (${best})`, edge: best === 'red' ? C.red : best === 'green' || (best === 'off' && offIsGo) ? C.green : null };
  };
  // A race started from the pit lane is decided by the pit exit light, so that one leads.
  const gantry = () => light(r.gantry, 'start gantry', true);
  const pit = () => light(r.pit, 'pit exit', false);
  return (greenStart ? pit() ?? gantry() : gantry() ?? pit()) ?? { text: 'no lights', edge: null };
};

/** How far apart this step's pictures are, rounded: 30 s, 4.3 s, 0.6 s, 0.08 s, then a single frame. */
const resolutionOf = (st: Step, fps: number) => {
  const s = spacing(st);
  if (s <= 1.5 / fps) return '1 frame';
  if (s >= 120) return `${Math.round(s / 60)} min`;
  if (s >= 10) return `${Math.round(s)} s`;
  if (s >= 1) return `${s.toFixed(1)} s`;
  return `${Number(s.toPrecision(1))} s`;
};

/**
 * The phase as "from → to", with the side Jev just saw as a block: not started in white, lap 1 and the race start in
 * green, the red light in red.
 */
const PhaseName: React.FC<{ race: Race; st: Step; f: Frame }> = ({ race, st, f }) => {
  const greenStart = race.startName.includes('green');
  const best3 = <K extends string>(o: Record<K, number>, keys: readonly K[]) => keys.reduce((a, b) => (o[b] > o[a] ? b : a));
  let from = 'not started';
  let to = 'lap 1';
  let lit: { side: 'from' | 'to'; color: string } | null = null;
  if (st.kind === 'scan') {
    const c = f.read.counter ?? { first: 0, later: 0, none: 1 };
    const b = best3(c, ['first', 'later', 'none'] as const);
    if (b === 'first') lit = { side: 'to', color: C.green };
    else if (b === 'none') lit = { side: 'from', color: C.ink };
  } else {
    [from, to] = ['red light', 'race start'];
    const g = f.read.gantry;
    const p = f.read.pit;
    // The light that decides the start: the gantry, or the pit exit on a race that starts there.
    const seen = (x: LightRead | null | undefined) => (x && x.vis >= 0.5 ? x : null);
    const l = greenStart ? seen(p) ?? seen(g) : seen(g);
    if (l) {
      const b = best3(l, ['red', 'green', 'off'] as const);
      if (b === 'red') lit = { side: 'from', color: C.red };
      else if (b === 'green' || !greenStart) lit = { side: 'to', color: C.green };
    }
  }
  const word = (text: string, side: 'from' | 'to') =>
    // Every word keeps the same padding, lit or not, so the line never shifts when the block moves.
    lit?.side === side ? (
      <span style={{ background: lit.color, color: C.black, padding: '0 10px' }}>{text}</span>
    ) : (
      <span style={{ padding: '0 10px' }}>{text}</span>
    );
  return (
    <div style={{ fontSize: 40, color: C.ink, lineHeight: 1.3 }}>
      {word(from, 'from')}
      <span style={{ color: C.dim }}> → </span>
      {word(to, 'to')}
    </div>
  );
};

/** Every picture in reading order, with the step it belongs to. */
export const reading = (race: Race) => race.steps.flatMap((st, si) => st.frames.map((f) => ({ si, st, f })));

// The picture fills the width, between the race line and the handle.
const RV = { x: 40, y: 100, w: 1360, h: 765 };

/**
 * A picture Jev was shown zoomed in: the square of the frame it covers, outlined, and that square itself
 * enlarged in the middle under "Jev box".
 */
/** How big the enlarged Jev box is, and where: nearly the picture's full height, against its right edge. */
const JEV_SIDE = 650;
const JEV_TOP = 64;

const JevBox: React.FC<{ f: Frame }> = ({ f }) => {
  const b = f.box!;
  return (
    <>
      {/* Everything but the square Jev looked at sits back. */}
      <div
        style={{
          position: 'absolute',
          left: b.left * RV.w,
          top: b.top * RV.h,
          width: (b.right - b.left) * RV.w,
          height: (b.bottom - b.top) * RV.h,
          boxShadow: `inset 0 0 0 3px ${C.ink}, 0 0 0 3000px rgba(0,0,0,0.62)`,
        }}
      />
      <div style={{ position: 'absolute', right: 20, top: JEV_TOP - 38, width: JEV_SIDE }}>
        <div style={{ fontSize: 24, color: C.ink, height: 38, lineHeight: '34px' }}>Jev box</div>
        <div style={{ width: JEV_SIDE, height: JEV_SIDE, boxShadow: `0 0 0 3px ${C.ink}` }}>
          <Img src={staticFile(f.sent)} style={{ width: '100%', height: '100%', display: 'block' }} />
        </div>
      </div>
    </>
  );
};

const ease = (x: number) => (x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2);
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

// The filmstrip under the picture, right of the handle: one thumbnail per picture of the step.
const STRIP = { x: 380, y: 878, w: 1020, tw: 120, th: 58 };
const UNREAD = 0.5;

/**
 * The step's pictures as a time axis: each thumbnail sits at its time, the one on screen outlined and each one
 * already read underlined in its border colour. Between steps (`gp`, 0 to 1) the two pictures the next step lies
 * between are picked out, the strip zooms until they reach the ends, and the next step's pictures grow in between
 * them. Where the next range isn't between two of them (the start-light search after the lap counter), the old
 * pictures fade as the strip zooms.
 */
const Strip: React.FC<{ race: Race; si: number; fi: number; gp: number | null }> = ({ race, si, fi, gp }) => {
  const green = race.startName.includes('green');
  const W = STRIP.w - STRIP.tw;
  const st = race.steps[si];
  const under = (s: Step, f: Frame) => callOf(s, f, green).edge ?? C.rule;
  const out: React.ReactNode[] = [];
  const thumb = (key: string, f: Frame, x: number, o: number, outline: boolean, line: string | null, scale = 1) => {
    if (o <= 0.01 || x < -STRIP.tw - 20 || x > STRIP.w + 20) return;
    out.push(
      <div key={key} style={{ position: 'absolute', left: x, top: 0, width: STRIP.tw, transform: `scale(${scale})` }}>
        <Img
          src={staticFile(f.full)}
          style={{ width: '100%', height: STRIP.th, objectFit: 'cover', display: 'block', opacity: o, outline: outline ? `3px solid ${C.ink}` : 'none', outlineOffset: -3 }}
        />
        {line && <div style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 5, background: line }} />}
      </div>,
    );
  };
  const a = st.frames[0].time;
  const b = st.frames[st.frames.length - 1].time;
  if (gp === null) {
    st.frames.forEach((f, i) => thumb(`o${i}`, f, ((f.time - a) / (b - a || 1)) * W, i > fi ? UNREAD : 1, i === fi, i < fi ? under(st, f) : null));
  } else {
    const nx = race.steps[si + 1];
    const na = nx.frames[0].time;
    const nb = nx.frames[nx.frames.length - 1].time;
    const near = (time: number) => st.frames.findIndex((f) => Math.abs(f.time - time) < 0.005);
    const ends = [near(na), near(nb)].filter((i) => i >= 0);
    const pick = clamp01(gp / 0.2); // the pair is picked out
    const z = ease(clamp01((gp - 0.15) / 0.6)); // the strip zooms to the next range
    const grow = ease(clamp01((gp - 0.45) / 0.45)); // the next step's pictures grow in
    const done = gp > 0.92;
    const va = a + (na - a) * z;
    const vb = b + (nb - b) * z;
    const X = (time: number) => ((time - va) / (vb - va || 1)) * W;
    st.frames.forEach((f, i) => {
      const picked = ends.includes(i);
      const o = done ? 0 : picked ? 1 : (1 - 0.65 * pick) * (ends.length ? 1 : 1 - z);
      thumb(`o${i}`, f, X(f.time), o, picked && pick > 0.3, under(st, f));
    });
    nx.frames.forEach((f, i) => {
      // Where a pair was picked, the next step's first and last pictures are that pair: they take over at the end.
      const isEnd = ends.length > 0 && (i === 0 || i === nx.frames.length - 1);
      if (isEnd) thumb(`n${i}`, f, X(f.time), done ? UNREAD : 0, false, null);
      else thumb(`n${i}`, f, X(f.time), UNREAD * grow, false, null, 0.5 + 0.5 * grow);
    });
  }
  return (
    <Abs style={{ left: STRIP.x, top: STRIP.y, width: STRIP.w, height: STRIP.th + 8, overflow: 'hidden' }}>{out}</Abs>
  );
};

const PANEL: React.CSSProperties = { background: 'rgba(0,0,0,0.84)', boxShadow: `inset 0 0 0 1px ${C.rule}` };

const two = (n: number) => String(n).padStart(2, '0');

/** 00:09:07.18 */
export const longClock = (s: number) => {
  const cs = Math.round(s * 100);
  const sec = Math.floor(cs / 100);
  return `${two(Math.floor(sec / 3600))}:${two(Math.floor(sec / 60) % 60)}:${two(sec % 60)}.${two(cs % 100)}`;
};

/** The steps as a row of squares at the top of the note: done in grey, the current one white, the rest dark. */
export const Stepper: React.FC<{ race: Race; si: number; center?: boolean }> = ({ race, si, center }) => (
  <div style={{ display: 'flex', gap: 6, marginBottom: 12, justifyContent: center ? 'center' : 'flex-start' }}>
    {race.steps.map((s, i) => (
      <span key={s.n} style={{ width: 14, height: 14, background: i < si ? C.rule : i === si ? C.ink : C.line }} />
    ))}
  </div>
);

/** One screen of the search: the picture Jev was shown, its read bottom-left (hidden when `read` is false), and a note beside it. */
export const Shot: React.FC<{
  race: Race;
  st: Step;
  f: Frame;
  note: React.ReactNode;
  edge?: string | null;
  read?: boolean;
  below?: React.ReactNode; // under the picture, right of the handle
}> = ({ race, st, f, note, edge, read = true, below }) => {
  const e = edge === undefined ? callOf(st, f, race.startName.includes('green')).edge : edge;
  return (
    <AbsoluteFill style={{ background: C.black }}>
      <Abs style={{ left: 40, top: 28, right: 40, display: 'flex', alignItems: 'center', gap: 14, fontSize: 24, color: C.dim, letterSpacing: '0.06em' }}>
        <Flag title={race.title} height={22} />
        {race.title.toUpperCase()}
      </Abs>
      <Abs style={{ left: 0, right: 0, top: 76, height: 1, background: C.line }} />

      {/* The colour of what Jev saw sits outside the picture, so it never covers a light at the edge. */}
      <Abs style={{ left: RV.x, top: RV.y, width: RV.w, height: RV.h, background: C.ground, overflow: 'hidden', boxShadow: e ? `0 0 0 8px ${e}` : `0 0 0 1px ${C.line}` }}>
        <Img src={staticFile(f.full)} style={{ width: '100%', height: '100%', display: 'block' }} />
        {f.box && <JevBox f={f} />}
        <div style={{ position: 'absolute', right: 0, top: 0, background: 'rgba(0,0,0,0.8)', color: C.ink, fontSize: 30, padding: '6px 14px', fontVariantNumeric: 'tabular-nums' }}>
          {longClock(f.time)}
        </div>
        {/* Jev's read, and beside it where the search stands: always here, over whatever is behind. */}
        <div style={{ position: 'absolute', left: 20, bottom: 20, display: 'flex', alignItems: 'flex-end', gap: 16 }}>
          {/* Hidden rather than removed, so the note stays where it was on the steps before. */}
          <div style={{ ...PANEL, padding: '12px 18px 8px', visibility: read ? 'visible' : 'hidden' }}>
            <ReadPanel st={st} f={f} />
          </div>
          <div style={{ ...PANEL, padding: '14px 28px 16px' }}>{note}</div>
        </div>
      </Abs>

      {below}
      <Brand />
    </AbsoluteFill>
  );
};

/**
 * The search as the app runs it: one picture after another, Jev's read laid over each, and how far apart this step's
 * pictures are in the middle.
 */
export const RunScene: React.FC<{ race: Race; pace: Pace }> = ({ race, pace }) => {
  const t = useCurrentFrame();
  const all = reading(race);
  const { starts, ends, gaps } = schedule(race, pace);
  let j = 0;
  while (j + 1 < starts.length && starts[j + 1] <= t) j++;
  const { si, st, f } = all[j];
  const fi = st.frames.indexOf(f);
  // After a step's last picture comes the pause before the next step.
  const gapAt = ends[j];
  const inGap = fi === st.frames.length - 1 && si < race.steps.length - 1 && t >= gapAt;
  const gp = inGap ? clamp01((t - gapAt) / gaps[si]) : null;
  const note = (
    <>
      <Stepper race={race} si={si} />
      <div style={{ fontSize: 22, color: C.dim, lineHeight: 1.4, marginBottom: 4, fontVariantNumeric: 'tabular-nums' }}>
        {longClock(st.frames[0].time)} – {longClock(st.frames[st.frames.length - 1].time)}
      </div>
      <PhaseName race={race} st={st} f={f} />
      <div style={{ fontSize: 56, color: C.ink, lineHeight: 1.15, fontVariantNumeric: 'tabular-nums' }}>
        {resolutionOf(st, race.fps)}
        <span style={{ fontSize: 30, color: C.dim }}> per step</span>
      </div>
    </>
  );
  return <Shot race={race} st={st} f={f} note={note} below={<Strip race={race} si={si} fi={fi} gp={gp} />} />;
};
