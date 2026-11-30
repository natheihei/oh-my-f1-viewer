import { describe, expect, it } from 'vitest';
import type { AudioChannelView, DriverRadio, RadioUtterance } from 'omfv';
import { byDriver, cellNote, cellState, channelDots, channelMuted, describeMessage, dotAction, dotsOf, duckText, nudgeDuck, formatAgo, formatLength, formatProgressPct, headerSlots, isOn, litSegments, liveBrightness, pushLevel, queueLine, slotKey, summaryText, toggleDriver, toggleEvery, type DotsInput } from './model';

const radio = (over: Partial<DriverRadio> = {}): DriverRadio => ({
  driver: 44,
  status: 'listening',
  speaking: false,
  utterance: null,
  error: null,
  loadingDetail: null,
  downloadProgress: null,
  ...over,
});

const message = (over: Partial<RadioUtterance> = {}): RadioUtterance => ({
  id: '44-1000',
  driver: 44,
  startDateMs: 1000,
  endDateMs: 8000,
  lap: 31,
  durationMs: 7000,
  partial: false,
  hasAudio: true,
  ...over,
});

const dots = (over: Partial<DotsInput> = {}) => dotsOf({ utterances: [], speaking: false, liveId: null, playingId: null, queuedIds: new Set(), nowMs: null, ...over });

const channel = (over: Partial<AudioChannelView> = {}): AudioChannelView => ({ name: 'team_radio', label: 'Team radio', volume: 1, duck: 0.35, muted: false, active: null, queue: [], ...over });
const lease = (owner: string, over: Record<string, unknown> = {}) => ({ id: owner, channel: 'team_radio', owner, state: 'active', position: 0, ...over }) as unknown as NonNullable<AudioChannelView['active']>;

describe('team_radio model', () => {
  it('formats lengths and download percentages', () => {
    expect(formatLength(7000)).toBe('0:07');
    expect(formatLength(75_400)).toBe('1:15');
    expect(formatLength(-5)).toBe('0:00');
    expect(formatProgressPct(null)).toBeNull();
    expect(formatProgressPct(0.426)).toBe(43);
    expect(formatProgressPct(1.5)).toBe(100);
  });

  it('keeps a switch with the place when the driver was given by one', () => {
    expect(slotKey(44)).toBe('44');
    expect(slotKey(44, 'P2')).toBe('P2');
  });

  it('says what stops a driver being listened to, where its dots would be', () => {
    expect(cellNote(radio({ status: 'error', error: 'boom' }))).toMatchObject({ text: 'ERROR', title: 'boom', error: true });
    expect(cellNote(radio({ status: 'no_onboard' }))).toMatchObject({ text: 'NO ONBOARD' });
    expect(cellNote(radio({ status: 'no_resources' }))).toMatchObject({ text: 'NO RESOURCES' });
    expect(cellNote(radio({ status: 'loading' }))).toMatchObject({ text: 'CONNECTING…' });
    expect(cellNote(radio({ status: 'loading', downloadProgress: 0.42 }))).toMatchObject({ text: 'VOICE MODEL 42%' });
    expect(cellNote(radio())).toBeNull();
    expect(cellNote(radio({ status: 'idle' }))).toBeNull();
  });

  it('says what a driver\'s radio is doing', () => {
    expect(cellState(true, true, true)).toBe('air');
    expect(cellState(false, true, true)).toBe('waiting');
    expect(cellState(false, false, true)).toBe('talking');
    expect(cellState(false, false, false)).toBe('idle');
  });

  it('lists who is heard and who waits, next first, with how far behind each is', () => {
    const waiting = channel({
      active: lease('t1', { drivers: [1], delaySec: 3.4 }),
      queue: [lease('t1', { drivers: [16], sinceClockSec: 12.5, position: 2 }), lease('t2', { drivers: [44], sinceClockSec: 10, position: 1 }), lease('t1', { drivers: [4], position: 3 })],
    });
    expect(queueLine(waiting, 16)).toEqual({ air: 1, airBehindSec: 3, next: [{ driver: 44, behindSec: 6 }, { driver: 16, behindSec: 3 }, { driver: 4, behindSec: null }] });
    expect(queueLine(waiting, null).next[0]).toEqual({ driver: 44, behindSec: null });
    expect(queueLine(undefined, 16)).toEqual({ air: null, airBehindSec: null, next: [] });
  });

  it('moves what the main sound is turned down to by whole percents, within 0 to 1', () => {
    expect(nudgeDuck(0.35, 0.05)).toBe(0.4);
    expect(nudgeDuck(0.35, -0.01)).toBe(0.34);
    expect(nudgeDuck(0.98, 0.05)).toBe(1);
    expect(nudgeDuck(0.02, -0.05)).toBe(0);
    expect(duckText(0.35)).toBe('MAIN 35%');
    expect(duckText(1)).toBe('MAIN 100%');
  });

  it('keeps the last five voice levels for the bars', () => {
    let levels: number[] = [];
    for (const v of [0.1, 0.2, 0.3, 0.4, 0.5, 2]) levels = pushLevel(levels, v);
    expect(levels).toEqual([0.2, 0.3, 0.4, 0.5, 1]);
  });

  it('says how long ago a message was said', () => {
    expect(formatAgo(45_900)).toBe('45s ago');
    expect(formatAgo(1_390_000)).toBe('23m 10s ago');
    expect(formatAgo(3_725_000)).toBe('1h 02m ago');
    expect(formatAgo(-5)).toBe('0s ago');
    expect(describeMessage(message({ lap: 3 }), 1000 + 1_390_000)).toBe('L3 · 23m 10s ago · 0:07');
    expect(describeMessage(message({ lap: null }), null)).toBe('0:07');
  });

  it('draws a dot for each message, and plays one again only while its recording is kept', () => {
    const got = dots({ utterances: [message({ id: 'a' }), message({ id: 'b', hasAudio: false })], nowMs: 61_000 });
    expect(got).toMatchObject([
      { id: 'a', kind: 'past', canReplay: true, title: 'L31 · 1m 00s ago · 0:07. Click to play it again' },
      { id: 'b', kind: 'past', canReplay: false },
    ]);
  });

  it('marks the dot that is heard, the ones that wait, and the one being said', () => {
    const utterances = [message({ id: 'a' }), message({ id: 'b' }), message({ id: 'c' })];
    const got = dots({ utterances, speaking: true, liveId: 'c', playingId: 'a', queuedIds: new Set(['b']) });
    expect(got.map((d) => d.kind)).toEqual(['playing', 'queued', 'live']);
    // The ones waiting and playing have their recordings, so they can be played from the start; the live one has none yet.
    expect(got.map((d) => dotAction(d, false))).toEqual(['stop', 'replay', null]);
    // Frozen by a pause, the playing one plays its recording instead of stopping.
    expect(dotAction(got[0], true)).toBe('replay');
    // Heard as it is said: the live dot is the playing one.
    expect(dots({ utterances, speaking: true, liveId: 'c', playingId: 'c' }).map((d) => d.kind)).toEqual(['past', 'past', 'playing']);
  });

  it('adds a dot for what is being said before it has a row', () => {
    expect(dots({ speaking: true, liveId: 'x' })).toMatchObject([{ id: 'x', kind: 'live' }]);
    expect(dots({ speaking: true })).toMatchObject([{ id: 'live', kind: 'live' }]);
    expect(dots({ speaking: true, liveId: 'x', queuedIds: new Set(['x']) })).toMatchObject([{ id: 'x', kind: 'queued', spoken: true }]);
    // The one being said is marked whatever its colour, and no other is.
    expect(dots({ utterances: [message({ id: 'a' }), message({ id: 'x' })], speaking: true, liveId: 'x', playingId: 'x' })).toMatchObject([
      { id: 'a', spoken: false },
      { id: 'x', kind: 'playing', spoken: true },
    ]);
    expect(dots({ utterances: [message({ id: 'a' })], playingId: 'a' })).toMatchObject([{ kind: 'playing', spoken: false }]);
    expect(dots({ speaking: false, liveId: null })).toEqual([]);
  });

  it('reads a driver\'s heard and waiting messages from the channel', () => {
    const ch = channel({
      active: lease('replay:a', { drivers: [44], utterance: 'a' }),
      queue: [lease('tile-1', { drivers: [44], utterance: 'b' }), lease('tile-1', { drivers: [1], utterance: 'z' }), lease('tile-2', { drivers: [44], utterance: 'q' })],
    });
    const got = channelDots('tile-1', 44, ch, null);
    expect(got.playingId).toBe('a');
    expect([...got.queuedIds]).toEqual(['b']);
    expect(channelDots('tile-1', 1, ch, null).playingId).toBeNull();
    // A lease with no row yet stands for what is being said.
    expect(channelDots('tile-1', 44, channel({ active: lease('tile-1', { drivers: [44] }) }), 'live-row').playingId).toBe('live-row');
    expect(channelDots('tile-1', 44, undefined, null)).toEqual({ playingId: null, queuedIds: new Set() });
  });

  it('keeps each driver\'s messages in order', () => {
    const got = byDriver([message({ id: 'a' }), message({ id: 'b', driver: 1 }), message({ id: 'c' })]);
    expect(got.get(44)?.map((u) => u.id)).toEqual(['a', 'c']);
    expect(got.get(1)?.map((u) => u.id)).toEqual(['b']);
  });

  it('mutes every driver from the top, and brings back the ones that were on', () => {
    const keys = ['44', '1', '16'];
    const some = { off: ['1'], allOff: false };
    const muted = toggleEvery(some, keys);
    expect(keys.filter((k) => isOn(muted, k))).toEqual([]);
    expect(keys.filter((k) => isOn(toggleEvery(muted, keys), k))).toEqual(['44', '16']);
    // A driver clicked while all are muted comes on alone.
    expect(keys.filter((k) => isOn(toggleDriver(muted, '1', keys), k))).toEqual(['1']);
    // With every driver turned off one by one, the top switch turns them all on.
    expect(toggleEvery({ off: ['44', '1', '16', 'P9'], allOff: false }, keys)).toEqual({ off: ['P9'], allOff: false });
    expect(toggleDriver(some, '1', keys)).toEqual({ off: [], allOff: false });
    expect(toggleDriver(some, '44', keys)).toEqual({ off: ['1', '44'], allOff: false });
  });

  it('sums up the line on top', () => {
    expect(summaryText(4, 6, 0)).toBe('4 OF 6 ON');
    expect(summaryText(4, 6, 1)).toBe('4 OF 6 ON · 1 WAITING');
  });

  it('knows when nothing on the channel can be heard', () => {
    expect(channelMuted(1, channel())).toBe(false);
    expect(channelMuted(1, undefined)).toBe(false);
    expect(channelMuted(0, channel())).toBe(true);
    expect(channelMuted(1, channel({ muted: true }))).toBe(true);
    expect(channelMuted(1, channel({ volume: 0 }))).toBe(true);
  });

  it('fills the title bar’s slots from the channel and live.radio', () => {
    const listening = { 44: { driver: 44, status: 'listening' as const, speaking: false, utterance: null, error: null } };
    expect(headerSlots('tile-1', [44], channel(), listening, false)).toEqual({});
    expect(headerSlots('tile-1', [44], channel({ active: lease('tile-1') }), listening, false)).toEqual({ audio: 'on' });
    expect(headerSlots('tile-1', [44], channel({ active: lease('tile-1') }), listening, true)).toEqual({ audio: 'muted' });
    expect(headerSlots('tile-1', [44], channel({ active: lease('tile-2'), queue: [lease('tile-1')] }), listening, false)).toEqual({ audio: 'queued' });
    expect(headerSlots('tile-1', [44], channel({ active: lease('tile-2') }), listening, false)).toEqual({});
    expect(headerSlots('tile-1', [44, 1], channel(), { ...listening, 1: { ...listening[44], driver: 1, status: 'loading' } }, false)).toEqual({ status: 'load' });
    expect(headerSlots('tile-1', [44], channel(), { 44: { ...listening[44], status: 'error', error: 'boom' } }, false)).toEqual({ status: 'error' });
    // Another tile's driver failing is not this tile's.
    expect(headerSlots('tile-1', [44], channel(), { ...listening, 1: { ...listening[44], driver: 1, status: 'error' } }, false)).toEqual({});
  });

  it('keeps the meter flat on engine noise and lights it on a voice', () => {
    expect(litSegments(0.2, 0.1, false, false, 16)).toBe(0);
    expect(litSegments(0, 0.9, false, false, 16)).toBeGreaterThan(0);
    expect(litSegments(0, 0.9, false, false, 16)).toBeLessThanOrEqual(3);
    expect(litSegments(0.25, 0.9, true, false, 16)).toBe(16);
    expect(litSegments(0, 0, true, false, 16)).toBe(1);
    expect(litSegments(0.1, 0.5, false, true, 0)).toBe(0);
    expect(liveBrightness(0.25, 0.9)).toBe(1);
    expect(liveBrightness(0, 0)).toBeGreaterThan(0);
  });
});
