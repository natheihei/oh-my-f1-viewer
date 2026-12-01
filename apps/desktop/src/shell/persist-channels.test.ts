import { beforeEach, describe, expect, it, vi } from 'vitest';

// The host pulls in the browser-only player and grid.
vi.mock('shaka-player/dist/shaka-player.compiled-es2021', () => ({ default: {} }));
vi.mock('gridstack', () => ({ GridStack: {} }));

import { resetAudioChannels, useAudioChannels } from '../data/audio-channels';
import { changedChannels, parseSavedChannels, restoreChannels, saveChannels } from './persist-channels';
import type { UiStorage } from './ui-state';

const memory = (start: Record<string, unknown> = {}): UiStorage & { data: Record<string, unknown> } => {
  const data = { ...start };
  return { data, get: (key) => data[key], set: (key, value) => void (data[key] = value) };
};

const channels = () => useAudioChannels.getState().channels;

describe('saved audio channels', () => {
  beforeEach(() => resetAudioChannels());

  it('keeps only what parses, and never the stream channel', () => {
    expect(parseSavedChannels(null)).toBeNull();
    expect(parseSavedChannels([])).toBeNull();
    expect(parseSavedChannels({ team_radio: { volume: 0.5, muted: 'yes', duck: 2 }, stream: { volume: 0.1 }, alerts: {}, bad: 3 })).toEqual({ team_radio: { volume: 0.5 }, alerts: {} });
  });

  it('saves what differs from the defaults, and a channel left alone as empty', () => {
    expect(changedChannels(channels())).toEqual({ team_radio: {} });
  });

  it('restores what was saved, registering a channel a mod named', () => {
    const storage = memory({ audioChannels: { team_radio: { volume: 0.4, duck: 0.6 }, alerts: { muted: true } } });
    restoreChannels(storage);
    expect(channels().team_radio).toMatchObject({ volume: 0.4, duck: 0.6, muted: false });
    expect(channels().alerts).toMatchObject({ label: 'alerts', volume: 1, muted: true });
    saveChannels(channels(), storage);
    expect(storage.data.audioChannels).toEqual({ team_radio: { volume: 0.4, duck: 0.6 }, alerts: { muted: true } });
  });

  it('leaves the defaults when nothing was saved', () => {
    restoreChannels(memory());
    expect(changedChannels(channels())).toEqual({ team_radio: {} });
  });
});
