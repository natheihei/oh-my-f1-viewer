/** Keeps each audio channel's volume, mute and duck across app restarts, like the master volume. */
import { useEffect } from 'react';
import { host, read, STREAM_CHANNEL, STREAM_DUCK_FACTOR, useLive, type AudioChannelView } from '../host';
import { loadUiState, saveUiState, type UiStorage } from './ui-state';

const KEY = 'audioChannels';

/** What a channel starts with. Only what differs is saved, so a new default reaches everyone who left it alone. */
export const CHANNEL_DEFAULTS = { volume: 1, muted: false, duck: STREAM_DUCK_FACTOR };

export interface SavedChannel {
  volume?: number;
  muted?: boolean;
  duck?: number;
}

/** By channel name. A channel left at its defaults is saved empty, so one a mod named is still listed next time. */
export type SavedChannels = Record<string, SavedChannel>;

const isLevel = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 1;

export function parseSavedChannels(value: unknown): SavedChannels | null {
  if (typeof value !== 'object' || value == null || Array.isArray(value)) return null;
  const out: SavedChannels = {};
  for (const [name, saved] of Object.entries(value)) {
    if (!name.trim() || name === STREAM_CHANNEL || typeof saved !== 'object' || saved == null) continue;
    const { volume, muted, duck } = saved as Record<string, unknown>;
    out[name] = { ...(isLevel(volume) ? { volume } : {}), ...(typeof muted === 'boolean' ? { muted } : {}), ...(isLevel(duck) ? { duck } : {}) };
  }
  return out;
}

/** What to save for the channels as they are: every one but `'stream'`, with what differs from the defaults. */
export function changedChannels(channels: Record<string, AudioChannelView>): SavedChannels {
  const out: SavedChannels = {};
  for (const ch of Object.values(channels)) {
    if (ch.name === STREAM_CHANNEL) continue;
    out[ch.name] = {
      ...(ch.volume !== CHANNEL_DEFAULTS.volume ? { volume: ch.volume } : {}),
      ...(ch.muted !== CHANNEL_DEFAULTS.muted ? { muted: ch.muted } : {}),
      ...(ch.duck !== CHANNEL_DEFAULTS.duck ? { duck: ch.duck } : {}),
    };
  }
  return out;
}

/** Hands the host what was saved. Call it once, before the first render. */
export function restoreChannels(storage?: UiStorage | null): void {
  const saved = loadUiState(KEY, parseSavedChannels, null, storage);
  if (saved == null) return;
  for (const [channel, settings] of Object.entries(saved)) host.audio.setChannel({ channel, ...settings });
}

export function saveChannels(channels: Record<string, AudioChannelView> = read().audioChannels, storage?: UiStorage | null): void {
  saveUiState(KEY, changedChannels(channels), storage);
}

/** Saves the channels whenever one's settings change, however they were changed. Who is playing on one doesn't count. */
export function usePersistChannels(): void {
  const settings = useLive((s) => JSON.stringify(changedChannels(s.audioChannels)));
  useEffect(() => saveChannels(), [settings]);
}
