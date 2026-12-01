import { describe, expect, it } from 'vitest';
import {
  deriveMarshalSectors,
  deriveOutlineFromLapSamples,
  deriveOutlineFromTrace,
  derivePitLoss,
  rankOutlineLaps,
  type LocationSample,
  type PitLossLap,
} from './circuit-derive.js';

/** Builds a synthetic circular track (~5.0 km perimeter, radius 800m = 8000 units) sampled at ~4 Hz over 80s. */
function circleLap(points = 320, radius = 8000, startAngle = 0, extraPoints = 0): LocationSample[] {
  const out: LocationSample[] = [];
  for (let i = 0; i < points + extraPoints; i++) {
    const angle = startAngle + (i / points) * Math.PI * 2;
    out.push({
      date: i * 250,
      x: Math.round(Math.cos(angle) * radius),
      y: Math.round(Math.sin(angle) * radius),
    });
  }
  return out;
}

describe('outline derivation', () => {
  it('ranks clean green flying laps fastest-first and excludes pit/lap-1/neutralised laps', () => {
    const ranked = rankOutlineLaps([
      { driver_number: 1, lap_number: 1, date_start: 0, date_end: 95_000, lap_duration: 95, track_status: 'AllClear' },
      { driver_number: 1, lap_number: 2, date_start: 95_000, date_end: 185_000, lap_duration: 90, is_pit_in_lap: 1, track_status: 'AllClear' },
      { driver_number: 1, lap_number: 3, date_start: 185_000, date_end: 295_000, lap_duration: 110, track_status: 'SCDeployed' },
      { driver_number: 1, lap_number: 4, date_start: 295_000, date_end: 380_000, lap_duration: 85, track_status: 'AllClear' },
      { driver_number: 44, lap_number: 5, date_start: 380_000, date_end: 463_000, lap_duration: 83, track_status: 'AllClear' },
      { driver_number: 16, lap_number: 6, date_start: 463_000, date_end: 570_000, lap_duration: 107, track_status: 'AllClear' },
    ]);
    expect(ranked.map((l) => [l.driver_number, l.lap_number])).toEqual([
      [44, 5],
      [1, 4],
    ]);
  });

  it('derives an evenly resampled closed outline from a clean lap, ignoring (0, 0) samples and trimming overshoot', () => {
    const raw = [{ date: -500, x: 0, y: 0 }, ...circleLap(320, 8000, 0, 4)];
    const outline = deriveOutlineFromLapSamples(raw, 200);
    expect(outline).not.toBeNull();
    expect(outline!.x).toHaveLength(200);
    expect(outline!.y).toHaveLength(200);
    // Starts near (8000, 0) and sits on radius ~8000 throughout.
    expect(Math.hypot(outline!.x[0] - 8000, outline!.y[0])).toBeLessThan(150);
    const radii = outline!.x.map((x, i) => Math.hypot(x, outline!.y[i]));
    expect(Math.min(...radii)).toBeGreaterThan(7900);
    expect(Math.max(...radii)).toBeLessThan(8100);
  });

  it('rejects a lap with a telemetry dropout gap or an open trace', () => {
    const gapped = circleLap(320);
    gapped.splice(100, 40);
    expect(deriveOutlineFromLapSamples(gapped)).toBeNull();
    expect(deriveOutlineFromLapSamples(circleLap(320).slice(0, 180))).toBeNull();
  });

  it('extracts a closed loop from a continuous multi-lap trace when no lap boundaries are known', () => {
    const twoLaps = circleLap(320, 8000, 0.3, 350);
    const outline = deriveOutlineFromTrace(twoLaps, 160);
    expect(outline).not.toBeNull();
    expect(outline!.x).toHaveLength(160);
    const radii = outline!.x.map((x, i) => Math.hypot(x, outline!.y[i]));
    expect(Math.min(...radii)).toBeGreaterThan(7850);
    expect(Math.max(...radii)).toBeLessThan(8150);
  });
});

describe('pit loss & marshal sector derivation', () => {
  function raceLaps(): PitLossLap[] {
    const laps: PitLossLap[] = [];
    // 5 drivers, 12 laps, base pace 85s.
    for (const d of [1, 4, 16, 44, 63]) {
      for (let lap = 1; lap <= 12; lap++) {
        let dur = 85 + (d % 3) * 0.2;
        let pitIn = 0;
        let pitOut = 0;
        let status = 'AllClear';

        // Green stops on laps 5->6 for drivers 1 and 4: +10s in, +12s out = 22.0s loss.
        if ((d === 1 || d === 4) && lap === 5) {
          pitIn = 1;
          dur += 10;
        }
        if ((d === 1 || d === 4) && lap === 6) {
          pitOut = 1;
          dur += 12;
        }

        // VSC on lap 8->9: non-pitting cars run 115s (+30s); driver 16 pits and loses 14.5s relative to VSC cars.
        if (lap === 8 || lap === 9) {
          status = 'VSCDeployed';
          dur = 115;
          if (d === 16 && lap === 8) {
            pitIn = 1;
            dur = 122;
          }
          if (d === 16 && lap === 9) {
            pitOut = 1;
            dur = 122.5;
          }
        }

        // SC on lap 10->11: non-pitting cars run 130s; driver 44 pits and loses 12.0s relative to SC cars.
        if (lap === 10 || lap === 11) {
          status = 'SCDeployed';
          dur = 130;
          if (d === 44 && lap === 10) {
            pitIn = 1;
            dur = 136;
          }
          if (d === 44 && lap === 11) {
            pitOut = 1;
            dur = 136;
          }
        }

        laps.push({
          driver_number: d,
          lap_number: lap,
          lap_duration: dur,
          is_pit_in_lap: pitIn,
          is_pit_out_lap: pitOut,
          track_status: status,
        });
      }
    }
    return laps;
  }

  it('derives green, SC and VSC pit loss from lap summaries', () => {
    expect(derivePitLoss([raceLaps()])).toEqual({
      normal: 22,
      safetyCar: 12,
      virtualSafetyCar: 14.5,
    });
  });

  it('derives marshal sector count from race control sector numbers', () => {
    expect(deriveMarshalSectors([null, 1, 14, 7, 16, undefined])).toBe(16);
    expect(deriveMarshalSectors([null, undefined, 0])).toBeNull();
  });
});
