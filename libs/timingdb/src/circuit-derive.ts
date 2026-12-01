/**
 * Pure circuit derivation from Formula 1's own timing & telemetry data (no third-party sources).
 * Shared by both the `refdata/` static generator and the client's on-the-fly outline fallback.
 */
import type { CircuitOutline, CircuitPitLoss } from '@omfv/contracts/refdata';

export interface LocationSample {
  date: number;
  x: number;
  y: number;
}

export interface OutlineCandidateLap {
  driver_number: number;
  lap_number: number;
  date_start: number;
  date_end: number;
  lap_duration: number;
  is_pit_in_lap?: number | boolean | null;
  is_pit_out_lap?: number | boolean | null;
  track_status?: string | null;
}

export interface PitLossLap {
  driver_number: number;
  lap_number: number;
  lap_duration: number | null;
  is_pit_in_lap: number | boolean | null;
  is_pit_out_lap: number | boolean | null;
  track_status: string | null;
}

/** Units per metre in F1's `location` coordinate space (tenths of a metre). */
const UNITS_PER_METRE = 10;
/** Minimum plausible circuit length: 1.5 km. */
const MIN_TRACK_LENGTH = 1_500 * UNITS_PER_METRE;
/** Maximum plausible circuit length: 10 km. */
const MAX_TRACK_LENGTH = 10_000 * UNITS_PER_METRE;
/** Maximum straight-line jump between consecutive samples before assuming a gap: 250 m. */
const MAX_SAMPLE_GAP = 250 * UNITS_PER_METRE;
/** Default target point count for a clean, evenly spaced closed outline. */
const DEFAULT_OUTLINE_POINTS = 480;

const round1 = (n: number): number => Math.round(n * 10) / 10;

function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const isFlag = (value: number | boolean | null | undefined): boolean => value === true || value === 1;

/**
 * Ranks completed laps to pick the cleanest flying lap for deriving the track outline.
 * Filters out lap 1, pit in/out laps, neutralised laps, and slow outliers (>107% of median pace).
 */
export function rankOutlineLaps(laps: readonly OutlineCandidateLap[]): OutlineCandidateLap[] {
  const green = laps.filter(
    (l) =>
      l.lap_number >= 2 &&
      Number.isFinite(l.date_start) &&
      Number.isFinite(l.date_end) &&
      l.date_end > l.date_start &&
      Number.isFinite(l.lap_duration) &&
      l.lap_duration >= 45 &&
      l.lap_duration <= 240 &&
      !isFlag(l.is_pit_in_lap) &&
      !isFlag(l.is_pit_out_lap) &&
      (!l.track_status || l.track_status === 'AllClear'),
  );
  if (!green.length) return [];
  const med = median(green.map((l) => l.lap_duration))!;
  const clean = green.filter((l) => l.lap_duration <= med * 1.07 && l.lap_duration >= med * 0.85);
  return (clean.length ? clean : green).sort((a, b) => a.lap_duration - b.lap_duration);
}

/** Removes stationary / garage `(0, 0)` samples and duplicate consecutive coordinates. */
function cleanTrackPoints(samples: readonly LocationSample[]): Array<{ x: number; y: number; date: number }> {
  const out: Array<{ x: number; y: number; date: number }> = [];
  for (const s of samples) {
    if (!Number.isFinite(s.x) || !Number.isFinite(s.y)) continue;
    if (s.x === 0 && s.y === 0) continue;
    const prev = out[out.length - 1];
    if (prev && prev.x === s.x && prev.y === s.y) continue;
    out.push({ x: s.x, y: s.y, date: s.date });
  }
  return out;
}

/** Resamples a closed polyline to `count` evenly spaced points by arc length. */
export function resampleClosedLoop(points: ReadonlyArray<{ x: number; y: number }>, count = DEFAULT_OUTLINE_POINTS): CircuitOutline | null {
  if (points.length < 16 || count < 8) return null;
  const n = points.length;
  const cumulative = [0];
  for (let i = 0; i < n; i++) {
    const a = points[i];
    const b = points[(i + 1) % n];
    cumulative.push(cumulative[i] + Math.hypot(b.x - a.x, b.y - a.y));
  }
  const total = cumulative[n];
  if (total < MIN_TRACK_LENGTH || total > MAX_TRACK_LENGTH) return null;

  const xs: number[] = [];
  const ys: number[] = [];
  const step = total / count;
  let seg = 0;
  for (let i = 0; i < count; i++) {
    const target = i * step;
    while (seg < n - 1 && cumulative[seg + 1] < target) seg++;
    const segLen = cumulative[seg + 1] - cumulative[seg];
    const t = segLen > 0 ? (target - cumulative[seg]) / segLen : 0;
    const a = points[seg];
    const b = points[(seg + 1) % n];
    xs.push(Math.round(a.x + (b.x - a.x) * t));
    ys.push(Math.round(a.y + (b.y - a.y) * t));
  }
  return { x: xs, y: ys };
}

/**
 * Turns one clean flying lap's time-ordered `location` samples into a closed, evenly spaced
 * circuit outline. Returns null if the trace has gaps, too few points, or doesn't close back
 * near the start/finish line.
 */
export function deriveOutlineFromLapSamples(samples: readonly LocationSample[], pointCount = DEFAULT_OUTLINE_POINTS): CircuitOutline | null {
  const pts = cleanTrackPoints(samples);
  if (pts.length < 40) return null;

  let pathLen = 0;
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    if (d > MAX_SAMPLE_GAP) return null;
    pathLen += d;
  }
  if (pathLen < MIN_TRACK_LENGTH || pathLen > MAX_TRACK_LENGTH) return null;

  // Check closure: the end of the lap should sit close to the start (within 200m).
  // If the last few samples already overshot past the start point, trim the overlap.
  let end = pts.length;
  const start = pts[0];
  let bestDist = Math.hypot(pts[end - 1].x - start.x, pts[end - 1].y - start.y);
  const tailWindow = Math.min(12, Math.floor(pts.length / 4));
  for (let i = pts.length - 2; i >= pts.length - tailWindow; i--) {
    const d = Math.hypot(pts[i].x - start.x, pts[i].y - start.y);
    if (d < bestDist) {
      bestDist = d;
      end = i + 1;
    }
  }
  if (bestDist > 200 * UNITS_PER_METRE) return null;

  const trimmed = pts.slice(0, end);
  // Drop the final point if it sits essentially on top of the start point so the closing edge isn't degenerate.
  if (trimmed.length > 2 && Math.hypot(trimmed[trimmed.length - 1].x - start.x, trimmed[trimmed.length - 1].y - start.y) < 5 * UNITS_PER_METRE) {
    trimmed.pop();
  }
  return resampleClosedLoop(trimmed, pointCount);
}

/**
 * Fallback when no completed clean lap metadata is available (e.g. early in a live session):
 * scans one car's continuous `location` trace for the first closed circuit loop >= 1.5 km.
 */
export function deriveOutlineFromTrace(samples: readonly LocationSample[], pointCount = DEFAULT_OUTLINE_POINTS): CircuitOutline | null {
  const pts = cleanTrackPoints(samples);
  if (pts.length < 60) return null;

  // Split into contiguous segments without telemetry dropouts.
  const segments: Array<typeof pts> = [];
  let current: typeof pts = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    if (d > MAX_SAMPLE_GAP) {
      if (current.length >= 60) segments.push(current);
      current = [pts[i]];
    } else {
      current.push(pts[i]);
    }
  }
  if (current.length >= 60) segments.push(current);

  const CLOSE_RADIUS = 80 * UNITS_PER_METRE;
  for (const seg of segments) {
    const cum = [0];
    for (let i = 1; i < seg.length; i++) {
      cum.push(cum[i - 1] + Math.hypot(seg[i].x - seg[i - 1].x, seg[i].y - seg[i - 1].y));
    }
    if (cum[cum.length - 1] < MIN_TRACK_LENGTH) continue;

    // Pick a moving anchor point (skip the first few points in case the car just left the pit lane).
    const startIdx = Math.min(20, Math.floor(seg.length / 5));
    const anchor = seg[startIdx];
    let bestIdx = -1;
    let bestDist = CLOSE_RADIUS;
    for (let i = startIdx + 30; i < seg.length; i++) {
      const travelled = cum[i] - cum[startIdx];
      if (travelled < MIN_TRACK_LENGTH) continue;
      if (travelled > MAX_TRACK_LENGTH) break;
      const dist = Math.hypot(seg[i].x - anchor.x, seg[i].y - anchor.y);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      } else if (bestIdx !== -1 && dist > bestDist * 1.5) {
        break;
      }
    }
    if (bestIdx !== -1) {
      const loop = seg.slice(startIdx, bestIdx);
      const outline = resampleClosedLoop(loop, pointCount);
      if (outline) return outline;
    }
  }
  return null;
}

const isClear = (status: string | null | undefined): boolean => !status || status === 'AllClear';
const isVsc = (status: string | null | undefined): boolean => status === 'VSCDeployed' || status === 'VSCEnding';

/**
 * Estimates green-flag, safety-car, and virtual-safety-car pit stop time loss (seconds) from one or
 * more race sessions' `lap_summary` rows.
 *
 * - Green flag (`normal`): compares `(inLap + outLap)` against `2 * driverCleanMedian` from clean
 *   adjacent laps `[L-4..L+4]`, avoiding inter-team pace differences.
 * - Safety car / VSC (`safetyCar`, `virtualSafetyCar`): compares `(inLap + outLap)` against the
 *   sum of same-lap median durations of non-pitting cars on laps `L` and `L+1`, which accounts
 *   for the slower neutralised track pace.
 */
export function derivePitLoss(sessions: ReadonlyArray<readonly PitLossLap[]>): CircuitPitLoss {
  const normalSamples: number[] = [];
  const scSamples: number[] = [];
  const vscSamples: number[] = [];

  for (const laps of sessions) {
    const byDriver = new Map<number, Map<number, PitLossLap>>();
    const nonPitByLap = new Map<number, number[]>();

    for (const lap of laps) {
      if (lap.lap_duration == null || !Number.isFinite(lap.lap_duration) || lap.lap_duration <= 0) continue;
      let dMap = byDriver.get(lap.driver_number);
      if (!dMap) {
        dMap = new Map();
        byDriver.set(lap.driver_number, dMap);
      }
      dMap.set(lap.lap_number, lap);

      if (!isFlag(lap.is_pit_in_lap) && !isFlag(lap.is_pit_out_lap) && lap.track_status !== 'Red') {
        let list = nonPitByLap.get(lap.lap_number);
        if (!list) {
          list = [];
          nonPitByLap.set(lap.lap_number, list);
        }
        list.push(lap.lap_duration);
      }
    }

    for (const dMap of byDriver.values()) {
      for (const [lapNum, inLap] of dMap) {
        if (!isFlag(inLap.is_pit_in_lap)) continue;
        const outLap = dMap.get(lapNum + 1);
        if (!outLap || inLap.lap_duration == null || outLap.lap_duration == null) continue;
        // Skip red flags and double-pitting back-to-back laps.
        if (inLap.track_status === 'Red' || outLap.track_status === 'Red') continue;
        if (isFlag(outLap.is_pit_in_lap)) continue;

        const stopPair = inLap.lap_duration + outLap.lap_duration;

        if (isClear(inLap.track_status) && isClear(outLap.track_status)) {
          // Green flag: compare with this driver's own clean surrounding laps.
          const cleanNeighbors: number[] = [];
          for (const delta of [-4, -3, -2, -1, 2, 3, 4]) {
            const n = dMap.get(lapNum + delta);
            if (!n || n.lap_number <= 1 || n.lap_duration == null) continue;
            if (isFlag(n.is_pit_in_lap) || isFlag(n.is_pit_out_lap) || !isClear(n.track_status)) continue;
            cleanNeighbors.push(n.lap_duration);
          }
          const base = median(cleanNeighbors);
          if (base == null) continue;
          const loss = stopPair - 2 * base;
          if (loss >= 10 && loss <= 40) normalSamples.push(loss);
        } else if (inLap.track_status === 'SCDeployed' || outLap.track_status === 'SCDeployed') {
          const refIn = median(nonPitByLap.get(lapNum) ?? []);
          const refOut = median(nonPitByLap.get(lapNum + 1) ?? []);
          if (refIn == null || refOut == null) continue;
          const loss = stopPair - (refIn + refOut);
          if (loss >= 5 && loss <= 30) scSamples.push(loss);
        } else if (isVsc(inLap.track_status) || isVsc(outLap.track_status)) {
          const refIn = median(nonPitByLap.get(lapNum) ?? []);
          const refOut = median(nonPitByLap.get(lapNum + 1) ?? []);
          if (refIn == null || refOut == null) continue;
          const loss = stopPair - (refIn + refOut);
          if (loss >= 5 && loss <= 30) vscSamples.push(loss);
        }
      }
    }
  }

  const normal = normalSamples.length >= 2 ? round1(median(normalSamples)!) : null;
  let safetyCar = scSamples.length >= 1 ? round1(median(scSamples)!) : null;
  let virtualSafetyCar = vscSamples.length >= 1 ? round1(median(vscSamples)!) : null;

  // Guard against noisy SC/VSC samples exceeding green-flag pit loss.
  if (normal != null && safetyCar != null && safetyCar >= normal) safetyCar = null;
  if (normal != null && virtualSafetyCar != null && virtualSafetyCar >= normal) virtualSafetyCar = null;

  return { normal, safetyCar, virtualSafetyCar };
}

/**
 * Derives the circuit's marshal sector count from F1's own `RaceControlMessages` (`sector` column).
 * Returns null if no sector messages exist.
 */
export function deriveMarshalSectors(sectors: ReadonlyArray<number | null | undefined>): number | null {
  let highest = 0;
  for (const s of sectors) {
    if (typeof s === 'number' && Number.isInteger(s) && s > highest && s <= 60) highest = s;
  }
  return highest > 0 ? highest : null;
}
