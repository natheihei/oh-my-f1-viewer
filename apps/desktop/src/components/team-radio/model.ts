/**
 * What the `team-radio` tile shows, worked out from what the host's radio hooks return.
 * Kept pure and side-effect-free so it is easy to unit-test and fork.
 */
import type { AudioChannelView, DriverRadio, RadioDriverView, RadioUtterance, TileHeader } from 'omfv';

/** How many segments a cell's voice meter has. */
export const SEGMENTS = 16;
/** How far behind the picture a waiting message may start before it's dropped. */
export const MAX_DELAY_SEC = 20;

/** Download progress (0..1) as a whole percentage, or null if unknown. */
export function formatProgressPct(progress: number | null): number | null {
  if (progress == null || !Number.isFinite(progress)) return null;
  return Math.max(0, Math.min(100, Math.round(progress * 100)));
}

/**
 * How many of `count` meter segments are lit (0..count).
 * Stays flat on engine noise and responds crisply when the driver talks.
 */
export function litSegments(voiceRms: number, speechProb: number, speaking: boolean, playing: boolean, count = SEGMENTS): number {
  if (count <= 0) return 0;
  const rms = Number.isFinite(voiceRms) ? Math.max(0, voiceRms) : 0;
  const prob = Number.isFinite(speechProb) ? Math.max(0, Math.min(1, speechProb)) : 0;

  if (!speaking && !playing) {
    // Flat on background noise; only a bar or two as the speech probability rises.
    if (prob < 0.35) return 0;
    const hint = ((prob - 0.35) / 0.65) * 0.15;
    return Math.min(count, Math.round(hint * count));
  }

  // Denoised speech RMS usually sits in 0.02..0.30.
  const rmsLevel = Math.min(1, Math.pow(rms / 0.25, 0.55));
  const combined = Math.max(rmsLevel, prob * 0.35);
  return Math.max(1, Math.min(count, Math.round(combined * count)));
}

/** What a driver's switch is kept under: the place the tile was given, so "P2 is off" stays with P2, else the car. */
export const slotKey = (car: number, place?: string): string => place ?? String(car);

/** The tile's switches: the drivers turned off one by one, and the switch on top that mutes them all. */
export interface Switches {
  off: string[];
  allOff: boolean;
}

export const isOn = (s: Switches, key: string): boolean => !s.allOff && !s.off.includes(key);

/** A click on one driver. While all are muted, it turns on that driver alone. */
export function toggleDriver(s: Switches, key: string, keys: readonly string[]): Switches {
  if (s.allOff) return { allOff: false, off: keys.filter((k) => k !== key) };
  return { allOff: false, off: s.off.includes(key) ? s.off.filter((k) => k !== key) : [...s.off, key] };
}

/**
 * A click on the switch on top. It mutes every driver and keeps who was on, so a second click brings
 * those back. With nobody to bring back, it turns every driver on.
 */
export function toggleEvery(s: Switches, keys: readonly string[]): Switches {
  const noneLeft = keys.every((k) => s.off.includes(k));
  if (noneLeft) return { allOff: false, off: s.off.filter((k) => !keys.includes(k)) };
  return { allOff: !s.allOff, off: s.off };
}

/** A message's length as M:SS. */
export function formatLength(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** How long ago, as a hover note says it: "45s ago", "23m 10s ago", "1h 02m ago". */
export function formatAgo(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m ago`;
  if (m > 0) return `${m}m ${String(sec).padStart(2, '0')}s ago`;
  return `${sec}s ago`;
}

/** A stored message as its dot's hover note names it: its lap, how long ago it was said, and its length. */
export function describeMessage(u: RadioUtterance, nowMs: number | null): string {
  const parts: string[] = [];
  if (u.lap != null) parts.push(`L${u.lap}`);
  if (nowMs != null) parts.push(formatAgo(nowMs - u.startDateMs));
  parts.push(formatLength(u.durationMs));
  return parts.join(' · ');
}

/** What stops a driver being listened to, said where its dots would be. */
export interface CellNote {
  text: string;
  /** The hover note. */
  title: string;
  /** A note about a failure. */
  error?: boolean;
}

/** The note a cell shows in place of its dots, or null while the driver is listened to. */
export function cellNote(radio: DriverRadio): CellNote | null {
  if (radio.status === 'error') return { text: 'ERROR', title: radio.error ?? 'Listening failed', error: true };
  if (radio.status === 'no_onboard') return { text: 'NO ONBOARD', title: 'This session has no onboard for this driver' };
  if (radio.status === 'no_resources')
    return { text: 'NO RESOURCES', title: 'Not listened to: this computer is listening to as many drivers as it can keep up with. Remove a driver from a team radio tile to make room' };
  if (radio.status === 'loading') {
    const pct = formatProgressPct(radio.downloadProgress);
    if (pct != null || radio.loadingDetail) return { text: pct != null ? `VOICE MODEL ${pct}%` : 'VOICE MODEL', title: radio.loadingDetail ?? 'Downloading the voice model' };
    return { text: 'CONNECTING…', title: 'Connecting to the onboard sound' };
  }
  return null;
}

/**
 * A message's dot. `live` is being spoken and not played. `queued` waits
 * its turn, `playing` is the one heard now, and `past` is over.
 */
export type DotKind = 'past' | 'live' | 'queued' | 'playing';

export interface Dot {
  /** The message's id, or `live` for one spoken now that has no row yet. */
  id: string;
  kind: DotKind;
  /** It is being said now, whatever its kind: drawn as level bars in place of a square. */
  spoken: boolean;
  /** Its recording is kept, so a click can play it from its start. */
  canReplay: boolean;
  /** The hover note. */
  title: string;
}

export interface DotsInput {
  /** The driver's stored messages at the playhead, oldest first. */
  utterances: readonly RadioUtterance[];
  speaking: boolean;
  /** The message being spoken, by its id, when it has a row. */
  liveId: string | null;
  /** The message of this driver's that is heard now, live or again. */
  playingId: string | null;
  /** This driver's messages that wait their turn. */
  queuedIds: ReadonlySet<string>;
  /** The playhead, in UTC milliseconds, for how long ago each was said. Null when it isn't known. */
  nowMs: number | null;
}

const LIVE = 'live';

/** A driver's dots, oldest first: one for each message, and one for what is being said now. */
export function dotsOf({ utterances, speaking, liveId, playingId, queuedIds, nowMs }: DotsInput): Dot[] {
  const live = speaking ? (liveId ?? LIVE) : null;
  const dots: Dot[] = utterances.map((u) => {
    const what = describeMessage(u, nowMs);
    const spoken = u.id === live;
    if (u.id === playingId) return { id: u.id, kind: 'playing', spoken, canReplay: u.hasAudio, title: `${what}. Playing now. Click to stop` };
    if (queuedIds.has(u.id)) return { id: u.id, kind: 'queued', spoken, canReplay: u.hasAudio, title: `${what}. Waiting for its turn${u.hasAudio ? '. Click to play it now' : ''}` };
    if (spoken) return { id: u.id, kind: 'live', spoken, canReplay: false, title: 'Talking now' };
    return u.hasAudio
      ? { id: u.id, kind: 'past', spoken, canReplay: true, title: `${what}. Click to play it again` }
      : { id: u.id, kind: 'past', spoken, canReplay: false, title: `${what}. Its recording is no longer kept` };
  });
  // What is being said gets its row a moment after it starts, and none at all with nowhere to keep it.
  if (live != null && !utterances.some((u) => u.id === live)) {
    const kind: DotKind = playingId === live ? 'playing' : queuedIds.has(live) ? 'queued' : 'live';
    dots.push({ id: live, kind, spoken: true, canReplay: false, title: kind === 'playing' ? 'Playing now. Click to stop' : kind === 'queued' ? 'Waiting for its turn' : 'Talking now' });
  }
  return dots;
}

/**
 * What a click on a dot does. The one playing stops, unless it is a live message frozen by a pause: that one can't
 * be heard until the session plays, so the click plays its recording instead. Any other with a recording plays.
 */
export function dotAction(dot: Dot, frozen: boolean): 'replay' | 'stop' | null {
  if (dot.kind === 'playing') return frozen && dot.canReplay ? 'replay' : 'stop';
  return dot.canReplay ? 'replay' : null;
}

/** The voice's level, 0 to 1, for a bar of the message being said. */
export function liveBrightness(voiceRms: number, speechProb: number): number {
  return litSegments(voiceRms, speechProb, true, false, SEGMENTS) / SEGMENTS;
}

/** How many level bars the message being said is drawn as. */
export const LEVEL_BARS = 5;

/** The last few voice levels, oldest first, with one more added: what the bars of the message being said show. */
export function pushLevel(levels: readonly number[], level: number, count = LEVEL_BARS): number[] {
  return [...levels, Math.max(0, Math.min(1, level))].slice(-count);
}

/** What a cell's driver is doing: heard, waiting for a turn, talking unheard, or nothing. */
export type CellState = 'air' | 'waiting' | 'talking' | 'idle';

export function cellState(heard: boolean, waiting: boolean, speaking: boolean): CellState {
  return heard ? 'air' : waiting ? 'waiting' : speaking ? 'talking' : 'idle';
}

/** A driver's messages that are heard now and that wait, read from the channel. A replay counts as heard. */
export function channelDots(scope: string | null, driver: number, channel: AudioChannelView | undefined, liveId: string | null): { playingId: string | null; queuedIds: Set<string> } {
  const of = (lease: { drivers?: readonly number[] }) => lease.drivers?.includes(driver) ?? false;
  const active = channel?.active;
  const playingId = active && of(active) ? (active.utterance ?? liveId ?? LIVE) : null;
  const queuedIds = new Set<string>();
  for (const lease of channel?.queue ?? []) if (of(lease) && lease.owner === scope) queuedIds.add(lease.utterance ?? liveId ?? LIVE);
  return { playingId, queuedIds };
}

export interface QueueLine {
  /** The driver heard now, by car number, or null. */
  air: number | null;
  /** How many whole seconds behind the picture what is heard began. Null for a recording played again, and before it starts. */
  airBehindSec: number | null;
  /** Who waits for the channel, next first, each with how many whole seconds behind the picture their message is. */
  next: { driver: number; behindSec: number | null }[];
}

/**
 * The channel's queue, for the line that says who is heard and who is next. It is the whole channel's, other tiles'
 * turns included, since those are waited behind too. How far behind is from when the message was said to the session
 * time now, the same count the drop is made on, and null for a turn that doesn't say when.
 */
export function queueLine(channel: AudioChannelView | undefined, clockSec: number | null): QueueLine {
  const next: QueueLine['next'] = [];
  for (const lease of [...(channel?.queue ?? [])].sort((a, b) => a.position - b.position)) {
    const driver = lease.drivers?.[0];
    if (driver == null) continue;
    const since = lease.sinceClockSec;
    next.push({ driver, behindSec: since != null && clockSec != null ? Math.max(0, Math.floor(clockSec - since)) : null });
  }
  const delay = channel?.active?.delaySec;
  return { air: channel?.active?.drivers?.[0] ?? null, airBehindSec: delay != null ? Math.floor(delay) : null, next };
}

/** What the main sound is turned down to, moved by `delta` and kept to a whole percent from 0 to 1. */
export function nudgeDuck(duck: number, delta: number): number {
  return Math.max(0, Math.min(1, Math.round((duck + delta) * 100) / 100));
}

/** The chip that says what the main sound is turned down to while team radio plays: "MAIN 35%". */
export function duckText(duck: number): string {
  return `MAIN ${Math.round(duck * 100)}%`;
}

/** The line on top: how many drivers are on, and how many messages wait. */
export function summaryText(on: number, total: number, waiting: number): string {
  return `${on} OF ${total} ON${waiting > 0 ? ` · ${waiting} WAITING` : ''}`;
}

/** Whether nothing on the channel can be heard: the app's volume is 0, or the channel is muted or at 0. */
export function channelMuted(masterVolume: number, channel: AudioChannelView | undefined): boolean {
  return masterVolume <= 0 || (channel?.muted ?? false) || (channel?.volume ?? 1) <= 0;
}

/** Each driver's messages, from a list that is oldest first. */
export function byDriver(utterances: readonly RadioUtterance[]): Map<number, RadioUtterance[]> {
  const out = new Map<number, RadioUtterance[]>();
  for (const u of utterances) {
    const list = out.get(u.driver);
    if (list) list.push(u);
    else out.set(u.driver, [u]);
  }
  return out;
}

/**
 * The title bar's slots for the whole tile: whether one of its drivers is heard or waits, read from the
 * channel by the tile's own leases, and whether any of them is loading or failed, from `live.radio`.
 */
export function headerSlots(
  scope: string | null,
  drivers: readonly number[],
  channel: AudioChannelView | undefined,
  radio: Record<number, RadioDriverView>,
  muted: boolean,
): Pick<TileHeader, 'status' | 'audio'> {
  const out: Pick<TileHeader, 'status' | 'audio'> = {};
  const views = drivers.map((d) => radio[d]).filter((v): v is RadioDriverView => v != null);
  if (views.some((v) => v.status === 'error')) out.status = 'error';
  else if (views.some((v) => v.status === 'loading')) out.status = 'load';
  if (scope != null && channel?.active?.owner === scope) out.audio = muted ? 'muted' : 'on';
  else if (scope != null && channel?.queue.some((lease) => lease.owner === scope)) out.audio = muted ? 'muted' : 'queued';
  return out;
}
