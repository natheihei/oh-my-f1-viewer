import { describe, expect, it } from 'vitest';
import { audioChannelSlots, type DriverRadio, type RadioPlayback } from './radio-slots';

const radio = (more: Partial<DriverRadio> = {}): DriverRadio => ({
  driver: 44,
  status: 'listening',
  speaking: false,
  utterance: null,
  error: null,
  loadingDetail: null,
  downloadProgress: null,
  ...more,
});

const playback = (more: Partial<RadioPlayback> = {}): RadioPlayback => ({ channel: 'team_radio', state: 'idle', queuePosition: null, delaySec: null, waiting: [], muted: false, ...more });

describe('audioChannelSlots', () => {
  it('shows nothing for a quiet listener', () => {
    expect(audioChannelSlots(radio(), playback())).toEqual({});
    expect(audioChannelSlots(null, null)).toEqual({});
  });

  it('shows loading and errors from listening', () => {
    expect(audioChannelSlots(radio({ status: 'loading' }))).toEqual({ status: 'load' });
    expect(audioChannelSlots(radio({ status: 'error', error: 'x' }), playback())).toEqual({ status: 'error' });
  });

  it('shows whether the radio is heard, waiting or muted from playing', () => {
    expect(audioChannelSlots(radio(), playback({ state: 'playing' }))).toEqual({ audio: 'on' });
    expect(audioChannelSlots(radio(), playback({ state: 'queued', queuePosition: 1 }))).toEqual({ audio: 'queued' });
    expect(audioChannelSlots(radio(), playback({ state: 'playing', muted: true }))).toEqual({ audio: 'muted' });
    expect(audioChannelSlots(radio(), playback({ state: 'queued', muted: true }))).toEqual({ audio: 'muted' });
  });
});
