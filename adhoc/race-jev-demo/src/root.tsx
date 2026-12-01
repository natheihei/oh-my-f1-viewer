import { loadFont } from '@remotion/fonts';
import { Composition, staticFile } from 'remotion';
import racesJson from './data/races.json';
import { RaceVideo } from './scenes';
import { Season, seasonDuration } from './season';
import { FPS, H, W } from './theme';
import { FULL, raceDuration } from './timing';
import type { Race } from './types';

for (const weight of ['400', '500', '700']) {
  void loadFont({ family: 'JetBrains Mono', url: staticFile(`fonts/jetbrains-mono-latin-${weight}-normal.woff2`), weight });
}

const races = racesJson as unknown as Race[];

// The season cut: which races play, in this order. Chinese stays in the data as the styling reference.
const SEASON_ORDER = ['Las Vegas', 'British', 'Bahrain', 'Japanese', 'Canadian', 'Monaco', 'Belgian'];
const season = SEASON_ORDER.map((name) => {
  const race = races.find((x) => x.title.includes(name));
  if (!race) throw new Error(`No race data for ${name}`);
  return race;
});

export const RemotionRoot: React.FC = () => {
  // The styling reference is the Chinese GP, whatever order the season plays in.
  const bahrain = races.find((r) => r.title.includes('Bahrain')) ?? races[0];
  const race = races.find((r) => r.title.includes('Chinese')) ?? races[0];
  return (
    <>
    <Composition
      id="OneRace"
      component={RaceVideo}
      durationInFrames={raceDuration(race, FULL)}
      fps={FPS}
      width={W}
      height={H}
      defaultProps={{ race, pace: FULL }}
    />
    <Composition
      id="Bahrain"
      component={RaceVideo}
      durationInFrames={raceDuration(bahrain, FULL)}
      fps={FPS}
      width={W}
      height={H}
      defaultProps={{ race: bahrain, pace: FULL }}
    />
    <Composition
      id="Season"
      component={Season}
      durationInFrames={seasonDuration(season)}
      fps={FPS}
      width={W}
      height={H}
      defaultProps={{ races: season }}
    />
    </>
  );
};
