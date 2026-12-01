import React from 'react';
import { AbsoluteFill, Sequence } from 'remotion';
import { Abs, Brand } from './kit';
import { RunScene, Shot, longClock } from './run-scene';
import { Flag } from './flags';
import { C } from './theme';
import { runDuration, type Pace } from './timing';
import type { Race } from './types';

const fmtDate = (iso: string) => {
  const d = new Date(iso);
  const mon = d.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' });
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${d.getUTCDate()} ${mon} ${d.getUTCFullYear()} · ${hh}:${mm} UTC`;
};

/** The race, all at once, for a beat. */
export const TitleScene: React.FC<{ race: Race }> = ({ race }) => {
  const name = race.title.replace(/^\d{4} /, '');
  return (
    <AbsoluteFill style={{ background: C.black }}>
      <Abs style={{ left: 0, right: 0, top: 290, textAlign: 'center' }}>
        <div style={{ fontSize: 28, color: C.dim, letterSpacing: '0.14em' }}>
          {race.title.slice(0, 4)} · {race.type.toUpperCase()}
        </div>
        <Flag title={race.title} height={72} style={{ margin: '28px auto 10px' }} />
        <div style={{ fontSize: Math.min(84, 1300 / (name.length * 0.6)), color: C.ink, fontWeight: 500, marginTop: 18, lineHeight: 1.1 }}>{name}</div>
        <div style={{ fontSize: 34, color: C.dim, marginTop: 26 }}>{race.dateUtc ? fmtDate(race.dateUtc) : ''}</div>
      </Abs>
      <Brand />
    </AbsoluteFill>
  );
};

/** The answer, held still: the first frame after the start, as the search showed it, with what it took. */
export const FinalScene: React.FC<{ race: Race }> = ({ race }) => {
  const si = race.steps.length - 1;
  const check = race.steps[si];
  const after = check.frames[check.frames.length - 1];
  const line = (value: string, label: string) => (
    <div style={{ fontSize: 32, lineHeight: 1.45, fontVariantNumeric: 'tabular-nums' }}>
      <span style={{ color: C.ink }}>{value}</span>
      <span style={{ color: C.dim }}> {label}</span>
    </div>
  );
  const note = (
    <>
      <div style={{ fontSize: 64, color: C.ink, lineHeight: 1.2, fontVariantNumeric: 'tabular-nums', marginBottom: 6 }}>{longClock(race.startS)}</div>
      {line(String(race.requests), 'Jev calls')}
      {line(`$${race.usd.toFixed(4)}`, 'Jev API cost')}
    </>
  );
  return <Shot race={race} si={si + 1} st={check} f={after} note={note} edge={C.green} />;
};

export const RaceVideo: React.FC<{ race: Race; pace: Pace }> = ({ race, pace }) => {
  const run = runDuration(race, pace);
  return (
    <AbsoluteFill style={{ background: C.black }}>
      <Sequence name="Title" durationInFrames={pace.title}>
        <TitleScene race={race} />
      </Sequence>
      <Sequence name="Run" from={pace.title} durationInFrames={run}>
        <RunScene race={race} pace={pace} />
      </Sequence>
      <Sequence name="Result" from={pace.title + run} durationInFrames={pace.final}>
        <FinalScene race={race} />
      </Sequence>
    </AbsoluteFill>
  );
};
