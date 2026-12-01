import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  acquireChannel,
  clearChannelLeases,
  effectiveChannelGain,
  findLease,
  hasAudibleChannel,
  isStreamDucked,
  releaseChannel,
  resetAudioChannels,
  setChannel,
  STREAM_CHANNEL,
  STREAM_DUCK_FACTOR,
  streamDuckFactor,
  syncStreamChannel,
  TEAM_RADIO_CHANNEL,
  useAudioChannels,
} from './audio-channels';

beforeEach(() => resetAudioChannels());
afterEach(() => resetAudioChannels());

const channel = (name: string) => useAudioChannels.getState().channels[name];

describe('audioChannels', () => {
  it('has the built-in channels from the start, and names any other by its name', () => {
    expect(Object.keys(useAudioChannels.getState().channels)).toEqual([STREAM_CHANNEL, TEAM_RADIO_CHANNEL]);
    expect(channel(TEAM_RADIO_CHANNEL)).toEqual({ name: TEAM_RADIO_CHANNEL, label: 'Team radio', volume: 1, duck: STREAM_DUCK_FACTOR, muted: false, active: null, queue: [] });
    setChannel('alerts', { volume: 0.5 });
    expect(channel('alerts')).toMatchObject({ label: 'alerts', volume: 0.5, duck: STREAM_DUCK_FACTOR });
  });

  it("turns the stream down to the playing channel's duck, the lowest when several play", () => {
    setChannel(TEAM_RADIO_CHANNEL, { duck: 0.6 });
    setChannel('alerts', { duck: 0.2 });
    expect(streamDuckFactor()).toBe(1);
    const radio = acquireChannel({ channel: TEAM_RADIO_CHANNEL, owner: 'tile-1' });
    expect(streamDuckFactor()).toBe(0.6);
    expect(effectiveChannelGain(STREAM_CHANNEL, 0.5)).toBeCloseTo(0.3);
    const alert = acquireChannel({ channel: 'alerts', owner: 'tile-2' });
    expect(streamDuckFactor()).toBe(0.2);
    releaseChannel(alert.id);
    setChannel(TEAM_RADIO_CHANNEL, { duck: 1 });
    expect(streamDuckFactor()).toBe(1);
    releaseChannel(radio.id);
  });

  it('sets only what is given, and refuses the stream channel', () => {
    setChannel(TEAM_RADIO_CHANNEL, { volume: 0.4, muted: true });
    setChannel(TEAM_RADIO_CHANNEL, { duck: 0.726 });
    expect(channel(TEAM_RADIO_CHANNEL)).toMatchObject({ volume: 0.4, muted: true, duck: 0.73 });
    expect(() => setChannel(STREAM_CHANNEL, { volume: 0.5 })).toThrow(/master volume/);
  });

  it('initializes with the built-in stream channel and syncs it with live.audio', () => {
    expect(channel(STREAM_CHANNEL)).toEqual({
      name: STREAM_CHANNEL,
      label: 'Main',
      volume: 1,
      duck: 1,
      muted: false,
      active: null,
      queue: [],
    });
    expect(hasAudibleChannel()).toBe(false);

    syncStreamChannel('v1', 'F1 LIVE');
    expect(channel(STREAM_CHANNEL).active).toMatchObject({
      id: 'stream:v1',
      channel: STREAM_CHANNEL,
      owner: 'v1',
      label: 'F1 LIVE',
      state: 'active',
      position: 0,
    });
    expect(hasAudibleChannel()).toBe(true);

    syncStreamChannel(null);
    expect(channel(STREAM_CHANNEL).active).toBeNull();
    expect(hasAudibleChannel()).toBe(false);
  });

  it('refuses direct acquireChannel on the built-in stream channel or empty name', () => {
    expect(() => acquireChannel({ channel: STREAM_CHANNEL, owner: 'tile-1' })).toThrow(/host\.audio\.set/);
    expect(() => acquireChannel({ channel: '   ', owner: 'tile-1' })).toThrow(/empty/);
  });

  it('grants strict FIFO exclusive leases and promotes queued consumers in order', () => {
    const a = acquireChannel({ channel: TEAM_RADIO_CHANNEL, owner: 'tile-1', label: 'HAM' });
    const b = acquireChannel({ channel: TEAM_RADIO_CHANNEL, owner: 'tile-2', label: 'VER' });
    const c = acquireChannel({ channel: TEAM_RADIO_CHANNEL, owner: 'tile-3', label: 'NOR' });

    expect(a).toMatchObject({ state: 'active', position: 0, owner: 'tile-1', label: 'HAM' });
    expect(a.acquiredAtMs).not.toBeNull();
    expect(b).toMatchObject({ state: 'queued', position: 1, owner: 'tile-2', label: 'VER', acquiredAtMs: null });
    expect(c).toMatchObject({ state: 'queued', position: 2, owner: 'tile-3', label: 'NOR', acquiredAtMs: null });

    const view1 = channel(TEAM_RADIO_CHANNEL);
    expect(view1.active?.id).toBe(a.id);
    expect(view1.queue.map((q) => [q.id, q.position])).toEqual([
      [b.id, 1],
      [c.id, 2],
    ]);

    // Release active lease -> b becomes active, c moves to position 1
    expect(releaseChannel(a.id)).toBe(true);
    expect(releaseChannel(a.id)).toBe(false);
    const view2 = channel(TEAM_RADIO_CHANNEL);
    expect(view2.active).toMatchObject({ id: b.id, state: 'active', position: 0 });
    expect(view2.active?.acquiredAtMs).not.toBeNull();
    expect(view2.queue.map((q) => [q.id, q.position])).toEqual([[c.id, 1]]);
    expect(findLease(b.id)?.state).toBe('active');
    expect(findLease(c.id)?.position).toBe(1);

    // Release b -> c becomes active, queue empty
    expect(releaseChannel(b.id)).toBe(true);
    const view3 = channel(TEAM_RADIO_CHANNEL);
    expect(view3.active).toMatchObject({ id: c.id, state: 'active', position: 0 });
    expect(view3.queue).toEqual([]);

    // Release c -> channel idle
    expect(releaseChannel(c.id)).toBe(true);
    expect(channel(TEAM_RADIO_CHANNEL).active).toBeNull();
  });

  it('cancels a queued lease cleanly without disrupting active or remaining queued leases', () => {
    const a = acquireChannel({ channel: TEAM_RADIO_CHANNEL, owner: 'tile-1' });
    const b = acquireChannel({ channel: TEAM_RADIO_CHANNEL, owner: 'tile-2' });
    const c = acquireChannel({ channel: TEAM_RADIO_CHANNEL, owner: 'tile-3' });

    expect(releaseChannel(b.id)).toBe(true);
    const view = channel(TEAM_RADIO_CHANNEL);
    expect(view.active?.id).toBe(a.id);
    expect(view.queue.map((q) => [q.id, q.position])).toEqual([[c.id, 1]]);
    expect(findLease(b.id)).toBeNull();
  });

  it('isolates different named channels from each other', () => {
    const r = acquireChannel({ channel: TEAM_RADIO_CHANNEL, owner: 'tile-1' });
    const a = acquireChannel({ channel: 'alerts', owner: 'tile-2' });
    expect(r.state).toBe('active');
    expect(a.state).toBe('active');
    expect(channel(TEAM_RADIO_CHANNEL).active?.id).toBe(r.id);
    expect(channel('alerts').active?.id).toBe(a.id);
  });

  it('ducks stream channel only while a non-stream channel has an active, unmuted, audible lease', () => {
    expect(isStreamDucked()).toBe(false);
    expect(streamDuckFactor()).toBe(1);
    expect(effectiveChannelGain(STREAM_CHANNEL, 0.8)).toBeCloseTo(0.8);

    const lease = acquireChannel({ channel: TEAM_RADIO_CHANNEL, owner: 'tile-1' });
    expect(isStreamDucked()).toBe(true);
    expect(streamDuckFactor()).toBe(STREAM_DUCK_FACTOR);
    expect(effectiveChannelGain(STREAM_CHANNEL, 0.8)).toBeCloseTo(0.8 * STREAM_DUCK_FACTOR);
    expect(effectiveChannelGain(TEAM_RADIO_CHANNEL, 0.8)).toBeCloseTo(0.8);

    // Muting team_radio lifts ducking on stream
    setChannel(TEAM_RADIO_CHANNEL, { muted: true });
    expect(isStreamDucked()).toBe(false);
    expect(effectiveChannelGain(STREAM_CHANNEL, 0.8)).toBeCloseTo(0.8);
    expect(effectiveChannelGain(TEAM_RADIO_CHANNEL, 0.8)).toBe(0);

    // Unmuting restores ducking; setting volume to 0 lifts it again
    setChannel(TEAM_RADIO_CHANNEL, { muted: false });
    expect(isStreamDucked()).toBe(true);
    setChannel(TEAM_RADIO_CHANNEL, { volume: 0 });
    expect(isStreamDucked()).toBe(false);
    expect(effectiveChannelGain(TEAM_RADIO_CHANNEL, 0.8)).toBe(0);

    // Restoring volume re-ducks; releasing lease lifts ducking
    setChannel(TEAM_RADIO_CHANNEL, { volume: 0.5 });
    expect(isStreamDucked()).toBe(true);
    expect(effectiveChannelGain(TEAM_RADIO_CHANNEL, 0.8)).toBeCloseTo(0.4);
    releaseChannel(lease.id);
    expect(isStreamDucked()).toBe(false);
    expect(effectiveChannelGain(STREAM_CHANNEL, 0.8)).toBeCloseTo(0.8);
  });

  it('normalizes channel volume and preserves preferences when clearing leases', () => {
    setChannel(TEAM_RADIO_CHANNEL, { volume: 1.4 });
    expect(channel(TEAM_RADIO_CHANNEL).volume).toBe(1);
    setChannel(TEAM_RADIO_CHANNEL, { volume: -0.5 });
    expect(channel(TEAM_RADIO_CHANNEL).volume).toBe(0);
    setChannel(TEAM_RADIO_CHANNEL, { volume: 0.726 });
    expect(channel(TEAM_RADIO_CHANNEL).volume).toBe(0.73);
    setChannel(TEAM_RADIO_CHANNEL, { muted: true });

    acquireChannel({ channel: TEAM_RADIO_CHANNEL, owner: 'tile-1' });
    acquireChannel({ channel: TEAM_RADIO_CHANNEL, owner: 'tile-2' });
    clearChannelLeases();

    expect(channel(TEAM_RADIO_CHANNEL)).toEqual({
      name: TEAM_RADIO_CHANNEL,
      label: 'Team radio',
      volume: 0.73,
      duck: STREAM_DUCK_FACTOR,
      muted: true,
      active: null,
      queue: [],
    });
  });
});
