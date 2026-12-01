import { beforeEach, describe, expect, it, vi } from 'vitest';

const clock = { timeSec: 900, playing: true, start: 0 };
const control = {
  pause: vi.fn(),
  play: vi.fn(),
  seek: vi.fn((t: number) => void (clock.timeSec = t)),
  seekBy: vi.fn((d: number) => void (clock.timeSec += d)),
};
vi.mock('../data/session', () => ({
  sessionControl: control,
  useSession: { getState: () => ({ clock }) },
}));

const sync = {
  markHere: vi.fn(() => ({ kind: 'replay' as const, ms: clock.timeSec * 1000 })),
  setMark: vi.fn(async (_ms: number | null) => {}),
  startVideoSec: vi.fn((): number | null => null),
};
vi.mock('../data/session-data', async () => {
  const { create } = await import('zustand');
  const useSync = create(() => ({ open: true, kind: 'replay', blocked: null, needed: true, mark: null as { kind: 'replay'; ms: number } | null, fallback: false, published: null, source: null }));
  return { sessionSync: () => sync, useSync };
});

const { syncOps, useSyncStrip } = await import('./sync');
const { useSync } = await import('../data/session-data');

describe('the sync strip', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(clock, { timeSec: 900, playing: true });
    useSync.setState({ open: true, needed: true, mark: null, fallback: false });
    useSyncStrip.setState({ step: null, returnTo: null, startSec: null, nudgedSec: 0 }, true);
  });

  it('pauses to find the start, and goes back to where the viewer was on cancel', () => {
    syncOps.begin();
    expect(control.pause).toHaveBeenCalled();
    expect(useSyncStrip.getState()).toMatchObject({ step: 'find', returnTo: { timeSec: 900, playing: true } });
    clock.timeSec = 899;
    syncOps.cancel();
    expect(control.seek).toHaveBeenLastCalledWith(900);
    expect(control.play).toHaveBeenCalled();
    expect(useSyncStrip.getState().step).toBeNull();
  });

  it('opens at the start in use, so a mark made before is quick to correct', () => {
    sync.startVideoSec.mockReturnValueOnce(512.9);
    syncOps.begin();
    expect(control.seek).toHaveBeenCalledWith(512.9);
    expect(useSyncStrip.getState().startSec).toBe(512.9);
  });

  it('marks the frame on screen, plays on, and nudges the mark from there', async () => {
    syncOps.begin();
    clock.timeSec = 512.9;
    await syncOps.mark();
    expect(sync.setMark).toHaveBeenLastCalledWith(512_900);
    expect(control.play).toHaveBeenCalled();
    expect(useSyncStrip.getState()).toMatchObject({ step: 'adjust', startSec: 512.9, nudgedSec: 0 });
    useSync.setState({ mark: { kind: 'replay', ms: 512_900 } });
    await syncOps.nudge({ seconds: 0.1 });
    expect(sync.setMark).toHaveBeenLastCalledWith(513_000);
    expect(useSyncStrip.getState().nudgedSec).toBeCloseTo(0.1);
    // Once marked, cancelling keeps the mark and the video where it is.
    syncOps.cancel();
    expect(control.seek).not.toHaveBeenCalledWith(900);
    expect(useSyncStrip.getState().step).toBeNull();
  });

  it('has no mark to nudge before one is made', async () => {
    syncOps.begin();
    await expect(syncOps.nudge({ seconds: 1 })).rejects.toThrow(/no mark to move/);
    expect(sync.setMark).not.toHaveBeenCalled();
  });

  it('removes a mark only when there is something to fall back on', async () => {
    useSync.setState({ mark: { kind: 'replay', ms: 512_900 }, fallback: false });
    await expect(syncOps.remove()).rejects.toThrow(/nothing to fall back on/);
    useSync.setState({ fallback: true });
    await syncOps.remove();
    expect(sync.setMark).toHaveBeenLastCalledWith(null);
  });

  it('closes when the session data does', () => {
    syncOps.begin();
    useSync.setState({ open: false });
    expect(useSyncStrip.getState().step).toBeNull();
  });
});
