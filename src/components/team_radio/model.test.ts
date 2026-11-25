import { describe, expect, it } from 'vitest';
import type { AudioChannelView, DriverRadio, DriverStyle, RadioPlayback } from 'omfv';
import { driverNumberForLabel, formatClockSec, formatProgressPct, litSegments, radioFooter, statusBadge, tileState, type DriverRadioState } from './model';

function radioState(overrides: Partial<DriverRadioState> = {}): DriverRadioState {
  return {
    status: 'listening',
    downloadProgress: null,
    statusDetail: null,
    error: null,
    speaking: false,
    playing: false,
    queued: false,
    queuePosition: null,
    muted: false,
    ...overrides,
  };
}

const STYLES = new Map<number, DriverStyle>([
  [44, { number: 44, code: 'HAM', colour: '#e8002d', dashed: false }],
  [1, { number: 1, code: 'VER', colour: '#3671c6', dashed: false }],
]);

describe('team_radio model', () => {
  it('formats clock times and download percentages cleanly', () => {
    expect(formatClockSec(0)).toBe('00:00');
    expect(formatClockSec(75)).toBe('01:15');
    expect(formatClockSec(3661)).toBe('01:01:01');
    expect(formatClockSec(-5)).toBe('00:00');
    expect(formatProgressPct(null)).toBeNull();
    expect(formatProgressPct(0.426)).toBe(43);
    expect(formatProgressPct(1.5)).toBe(100);
  });

  it('derives the right status badge for each radio state', () => {
    expect(statusBadge(radioState({ status: 'idle' }), false)).toEqual({ text: 'IDLE', tone: 'muted' });
    expect(statusBadge(radioState({ status: 'no_onboard' }), false)).toEqual({ text: 'NO ONBOARD', tone: 'muted' });
    expect(statusBadge(radioState({ status: 'downloading', downloadProgress: 0.65 }), false)).toEqual({
      text: 'DOWNLOADING 65%',
      tone: 'muted',
    });
    expect(statusBadge(radioState({ status: 'connecting' }), false)).toEqual({ text: 'CONNECTING', tone: 'muted' });
    expect(statusBadge(radioState({ status: 'error', error: 'boom' }), false)).toEqual({ text: 'ERROR', tone: 'error' });
    expect(statusBadge(radioState({ status: 'listening', speaking: true, playing: true }), false)).toEqual({
      text: 'ON AIR',
      tone: 'active',
    });
    expect(statusBadge(radioState({ status: 'listening', speaking: false, playing: true, muted: true }), false)).toEqual({
      text: 'MUTED',
      tone: 'emphasis',
    });
    expect(statusBadge(radioState({ status: 'listening', queued: true, queuePosition: 2 }), false)).toEqual({
      text: 'QUEUED #2',
      tone: 'emphasis',
    });
    expect(statusBadge(radioState({ status: 'listening', speaking: true, playing: false }), true)).toEqual({
      text: 'SPEAKING',
      tone: 'emphasis',
    });
    expect(statusBadge(radioState({ status: 'listening' }), false)).toEqual({ text: 'LISTENING', tone: 'muted' });
  });

  it('keeps the voice meter flat during engine noise and lights proportionally on speech', () => {
    // Engine noise (not speaking, low speech prob): zero lit segments even if RMS is non-zero.
    expect(litSegments(0.2, 0.1, false, false, 24)).toBe(0);
    // Rising edge before VAD locks on: tiny hint only.
    expect(litSegments(0.1, 0.7, false, false, 24)).toBeLessThanOrEqual(4);
    // Active speech: scales smoothly up to full 24 bars.
    const quiet = litSegments(0.02, 0.9, true, true, 24);
    const loud = litSegments(0.25, 0.95, true, true, 24);
    expect(quiet).toBeGreaterThanOrEqual(1);
    expect(loud).toBe(24);
    expect(loud).toBeGreaterThan(quiet);
  });

  it('resolves channel lease holder labels back to driver numbers when in the roster', () => {
    expect(driverNumberForLabel('VER', STYLES)).toBe(1);
    expect(driverNumberForLabel('44', STYLES)).toBe(44);
    expect(driverNumberForLabel('UNKNOWN', STYLES)).toBeNull();
  });

  it('produces informative footer text for queued, playing, listening, and preview states', () => {
    const channel: AudioChannelView = {
      name: 'team_radio',
      volume: 1,
      muted: false,
      active: {
        id: 'lease-1',
        channel: 'team_radio',
        owner: 'tile-1',
        label: 'VER',
        state: 'active',
        position: 0,
        acquiredAtMs: 1000,
        requestedAtMs: 1000,
      },
      queue: [
        {
          id: 'lease-2',
          channel: 'team_radio',
          owner: 'tile-2',
          label: 'HAM',
          state: 'queued',
          position: 1,
          acquiredAtMs: null,
          requestedAtMs: 1100,
        },
      ],
    };

    const queued = radioFooter(
      radioState({ status: 'listening', queued: true, queuePosition: 1 }),
      'team_radio',
      channel,
      null,
      false,
      STYLES,
    );
    expect(queued).toEqual({
      text: 'Waiting for VER · #1 in queue',
      holderDriver: 1,
      prefix: 'Waiting for ',
      suffix: ' · #1 in queue',
      tone: 'ink',
    });

    const playing = radioFooter(
      radioState({ status: 'listening', speaking: true, playing: true }),
      'team_radio',
      channel,
      null,
      false,
      STYLES,
    );
    expect(playing.text).toBe('Playing on team_radio · 1 waiting');
    expect(playing.tone).toBe('ink');

    const withLast = radioFooter(
      radioState({ status: 'listening' }),
      'team_radio',
      undefined,
      { lap: 24, clockSec: 1500 },
      false,
      STYLES,
    );
    expect(withLast.text).toBe('Last radio · L24');

    const idle = radioFooter(radioState({ status: 'idle' }), 'team_radio', undefined, null, false, STYLES);
    expect(idle.text).toBe('Monitors team radio · silences engine noise');
  });
});

describe('tileState', () => {
  const listening: DriverRadio = { driver: 44, status: 'listening', speaking: true, utterance: null, error: null, loadingDetail: null, downloadProgress: null };
  const idle: RadioPlayback = { channel: 'team_radio', state: 'idle', queuePosition: null, delaySec: null, muted: false };

  it('puts listening and playing together', () => {
    expect(tileState(listening, { ...idle, state: 'queued', queuePosition: 2 })).toMatchObject({ status: 'listening', speaking: true, queued: true, playing: false, queuePosition: 2 });
    expect(tileState(listening, { ...idle, state: 'playing', muted: true })).toMatchObject({ playing: true, muted: true });
  });

  it('tells a model download from a stream connecting, and shows the cap', () => {
    expect(tileState({ ...listening, status: 'loading' }, idle).status).toBe('connecting');
    expect(tileState({ ...listening, status: 'loading', downloadProgress: 0.4 }, idle).status).toBe('downloading');
    const over = tileState({ ...listening, status: 'over_limit' }, idle);
    expect(statusBadge(over, false)).toEqual({ text: 'OVER LIMIT', tone: 'muted' });
  });
});
