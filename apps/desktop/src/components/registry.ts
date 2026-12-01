/** Every component a tile can show: video, charts, and views that mix them. Each is added here. */
import type { ComponentDefinition } from '../host';
import GapEvolution from './gap-evolution/main';
import PitWindow from './pit-window/main';
import PitWindows from './pit-windows/main';
import RaceControl from './race-control/main';
import RaceStatus from './race-status/main';
import SectorTable from './sector-table/main';
import SpeedRibbon from './speed-ribbon/main';
import CarTelemetry from './car-telemetry/main';
import PedalBarcode from './pedal-barcode/main';
import TimingTower from './timing-tower/main';
import TrackMap from './track-map/main';
import TyreDeg from './tyre-deg/main';
import TyreStrategy from './tyre-strategy/main';
import Battle from './battle/main';
import Chase from './chase/main';
import TeamRadio from './team-radio/main';
import VideoTile from './video/main';

export const components: ComponentDefinition[] = [
  VideoTile,
  Battle,
  Chase,
  TeamRadio,
  TimingTower,
  GapEvolution,
  TyreStrategy,
  TyreDeg,
  PitWindow,
  PitWindows,
  SectorTable,
  RaceControl,
  RaceStatus,
  TrackMap,
  CarTelemetry,
  PedalBarcode,
  SpeedRibbon,
];
