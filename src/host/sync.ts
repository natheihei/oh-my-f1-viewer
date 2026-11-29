/**
 * Lining the session's data up with its video by hand. The viewer opens the sync strip from SYNC ± beside the
 * timeline, or from a chart waiting on it, steps the video to the start (lights out, or the green light) and marks
 * it, then nudges the mark if it's off. The mark wins over anything fetched and is kept per video in the session
 * database: see `sessionSync` in data/sessionData.ts for what it does to the data.
 *
 * Not an agent tool: the agent can't see the picture, so it can only point the viewer here.
 */
import Type from 'typebox';
import { create } from 'zustand';
import { sessionControl, useSession } from '../data/session';
import { sessionSync, useSync } from '../data/sessionData';
import { write } from './op';

/** F1 TV's streams run at 50 frames a second, so this is one frame. */
export const FRAME_SEC = 1 / 50;

export interface SyncStrip {
  /** `find` while stepping to the start, `adjust` once it's marked. Null when the strip is closed. */
  step: 'find' | 'adjust' | null;
  /** Where the video was when the strip opened, and whether it played: cancelling goes back there. */
  returnTo: { timeSec: number; playing: boolean } | null;
  /** The video second of the start: the mark being adjusted, or the one in use when the strip opened. */
  startSec: number | null;
  /** How far the mark has been moved since it was made, in seconds: later is positive. */
  nudgedSec: number;
}

const CLOSED: SyncStrip = { step: null, returnTo: null, startSec: null, nudgedSec: 0 };

export const useSyncStrip = create<SyncStrip>(() => CLOSED);

function control() {
  const sync = sessionSync();
  if (!sync || !useSync.getState().open) throw new Error('No session data is open to line up.');
  return sync;
}

/** Closes the strip when the session closes. */
useSync.subscribe((sync) => {
  if (!sync.open && useSyncStrip.getState().step !== null) useSyncStrip.setState(CLOSED, true);
});

export const syncOps = {
  begin: write(
    { description: 'Open the sync strip to mark the start of the session on the video. The video pauses, at the start in use if there is one.' },
    () => {
      const sync = control();
      const { timeSec, playing } = useSession.getState().clock;
      const startSec = sync.startVideoSec();
      sessionControl.pause();
      if (startSec !== null) sessionControl.seek(startSec);
      useSyncStrip.setState({ step: 'find', returnTo: { timeSec, playing }, startSec, nudgedSec: 0 }, true);
    },
  ),
  step: write(
    { description: 'Step the paused video while finding the start: negative goes back.', args: Type.Object({ seconds: Type.Number() }) },
    ({ seconds }) => {
      if (useSyncStrip.getState().step !== 'find') return;
      sessionControl.pause();
      sessionControl.seekBy(seconds);
    },
  ),
  mark: write({ description: 'Mark the frame on screen as the start of the session, and play on from it.' }, async () => {
    const sync = control();
    const next = sync.markHere();
    const startSec = useSession.getState().clock.timeSec;
    useSyncStrip.setState({ step: 'adjust', startSec, nudgedSec: 0 });
    sessionControl.play();
    await sync.setMark(next.ms);
  }),
  nudge: write(
    { description: 'Move the mark of the start later in the video, or earlier when negative.', args: Type.Object({ seconds: Type.Number() }) },
    async ({ seconds }) => {
      const sync = control();
      const mark = useSync.getState().mark;
      if (!mark) return;
      const { startSec, nudgedSec } = useSyncStrip.getState();
      useSyncStrip.setState({ startSec: startSec !== null ? startSec + seconds : null, nudgedSec: nudgedSec + seconds });
      await sync.setMark(mark.ms + seconds * 1000);
    },
  ),
  done: write({ description: 'Close the sync strip, keeping the mark.' }, () => useSyncStrip.setState(CLOSED, true)),
  cancel: write({ description: 'Close the sync strip. Before a mark, the video goes back to where it was.' }, () => {
    const { step, returnTo } = useSyncStrip.getState();
    useSyncStrip.setState(CLOSED, true);
    if (step !== 'find' || !returnTo) return;
    sessionControl.seek(returnTo.timeSec);
    if (returnTo.playing) sessionControl.play();
  }),
  remove: write({ description: "Remove the viewer's mark of the start, going back to OMFV's own placing." }, async () => {
    const sync = control();
    if (!useSync.getState().fallback) throw new Error('There is nothing to fall back on without the mark.');
    useSyncStrip.setState(CLOSED, true);
    await sync.setMark(null);
  }),
};
