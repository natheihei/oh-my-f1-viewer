import React from 'react';
import { AbsoluteFill, Series } from 'remotion';
import { RaceVideo } from './scenes';
import { C } from './theme';
import { paceFor, raceDuration } from './timing';
import type { Race } from './types';

export const seasonDuration = (races: Race[]) => races.reduce((s, r, i) => s + raceDuration(r, paceFor(i)), 0);

/** The races one after another: the first at full pace, the rest a little quicker. */
export const Season: React.FC<{ races: Race[] }> = ({ races }) => (
  <AbsoluteFill style={{ background: C.black }}>
    <Series>
      {races.map((race, i) => (
        <Series.Sequence key={race.id} name={race.title} durationInFrames={raceDuration(race, paceFor(i))}>
          <RaceVideo race={race} pace={paceFor(i)} />
        </Series.Sequence>
      ))}
    </Series>
  </AbsoluteFill>
);
