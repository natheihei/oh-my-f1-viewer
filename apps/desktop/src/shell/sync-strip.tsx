/**
 * Lining the data up with the video by hand: SYNC ± beside the timeline, and the strip it opens over it. The
 * strip steps the paused video to the start with its buttons, marks it, then moves the mark with the same buttons.
 * See src/host/sync.ts.
 */
import { useEffect, useRef, useState } from 'react';
import { FRAME_SEC, host, useLive, type SessionInfo, type SyncState } from '../host';

/**
 * The steps on both sides of the strip, in seconds: they move the paused video while finding the start, and the
 * mark once it's made. The largest two get near the start quickly, and the smallest is a frame. The arrows are left
 * to the timeline, a 10 s skip, as everywhere.
 */
const STEPS = [30, 10, 1, 0.1, FRAME_SEC];

/** One line for both steps of the strip, under its buttons. */
const HINT = `${FRAME_SEC} s is one frame · if unsure, mark late: early shows data before the picture does`;

/** What starts the session's clock: lights out in a race or sprint, the pit exit going green otherwise. */
function startOf(type: SessionInfo['type'] | undefined): { name: string; find: string } {
  return type === 'race' || type === 'sprint'
    ? { name: 'lights out', find: 'Step to the frame where the lights go out' }
    : { name: 'the green light', find: 'Step to the frame where the pit exit light turns green' };
}

/** A video time to the hundredth, fine enough to tell frames apart. */
function videoTime(sec: number): string {
  const hundredths = Math.max(0, Math.round(sec * 100));
  const s = Math.floor(hundredths / 100);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}.${pad(hundredths % 100)}`;
}

/** A step's label, like −0.02s: the sign of `sign`, and the step as written. */
function stepLabel(sign: 1 | -1, sec: number): string {
  return `${sign < 0 ? '−' : '+'}${sec}s`;
}

/** Steps the paused video while finding the start: negative goes back. */
function stepBy(seconds: number): void {
  host.playback.pause();
  host.playback.seekBy({ seconds });
}

/** A key the strip takes while it's open, or null to leave it to the rest of the app. */
function stripKey(e: KeyboardEvent, step: 'find' | 'adjust'): (() => void) | null {
  const target = e.target as HTMLElement | null;
  if (target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA') return null;
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return null;
  if (e.key === 'Enter') return step === 'find' ? () => void host.sync.mark().catch(() => {}) : () => host.sync.done();
  if (e.key === 'Escape') return step === 'find' ? () => host.sync.cancel() : () => host.sync.done();
  return null;
}

export function SyncStrip() {
  const strip = useLive((s) => s.syncStrip);
  const blocked = useLive((s) => s.sync.blocked);
  const live = useLive((s) => s.sync.kind === 'live');
  const type = useLive((s) => s.session?.type);
  const timeSec = useLive((s) => s.clock.timeSec - s.clock.start);
  const [error, setError] = useState<string | null>(null);
  const { step } = strip;

  useEffect(() => {
    if (!step) return;
    // The palette is hidden while the strip is open, so a key typed there would go nowhere.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    const onKey = (e: KeyboardEvent) => {
      const act = stripKey(e, step);
      if (!act) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      act();
    };
    // Capturing, so the palette never sees Enter or Esc while the strip is open.
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [step]);

  useEffect(() => setError(null), [step]);

  if (!step) return null;
  const start = startOf(type);
  const finding = step === 'find';
  const mark = () => host.sync.mark().catch((e: Error) => setError(e.message));
  const move = (seconds: number) => () =>
    finding ? stepBy(seconds) : void host.sync.nudge({ seconds }).catch((e: Error) => setError(e.message));
  const button = (sign: 1 | -1, sec: number) => {
    const frame = sec === FRAME_SEC;
    const amount = frame ? 'one frame' : sec === 1 ? 'one second' : `${sec} seconds`;
    const label = finding
      ? `${sign < 0 ? 'Back' : 'Forward'} ${amount}`
      : `Move the start ${amount} ${sign < 0 ? 'earlier' : 'later'}`;
    return (
      <button
        key={`${sign}${sec}`}
        type="button"
        className="sync-step"
        aria-label={label}
        title={frame ? 'One frame' : undefined}
        onPointerUp={(e) => e.currentTarget.blur()}
        onClick={move(sign * sec)}
      >
        {stepLabel(sign, sec)}
      </button>
    );
  };

  return (
    <div className="sync-strip" data-testid="sync-strip" data-step={step} role="region" aria-label="Sync with the video">
      <div className="sync-strip-line">
        <span className="sync-strip-label">sync</span>
        <span className="sync-strip-text">
          {error ??
            (finding
              ? (blocked ?? `${start.find}, then mark it.`)
              : live || strip.startSec === null
                ? `Marked ${start.name} · saved on this computer`
                : `${start.name[0].toUpperCase()}${start.name.slice(1)} at ${videoTime(strip.startSec)} · saved on this computer`)}
        </span>
        {finding && !live ? (
          <span className="sync-strip-time" data-testid="sync-time" title="The frame on screen">
            {videoTime(timeSec)}
          </span>
        ) : null}
      </div>
      <div className="sync-strip-line">
        {STEPS.map((sec) => button(-1, sec))}
        {[...STEPS].reverse().map((sec) => button(1, sec))}
        <span className="sync-strip-keys">{HINT}</span>
        <span className="sync-strip-gap" />
        {finding ? (
          <>
            <button type="button" className="sync-action sync-action-main" data-testid="sync-mark" disabled={blocked !== null} title={blocked ?? undefined} onClick={mark}>
              Mark {start.name} <kbd>↵</kbd>
            </button>
            <button type="button" className="sync-action" data-testid="sync-cancel" onClick={() => host.sync.cancel()}>
              Cancel <kbd>esc</kbd>
            </button>
          </>
        ) : (
          <button type="button" className="sync-action sync-action-main" data-testid="sync-done" onClick={() => host.sync.done()}>
            Done <kbd>↵</kbd>
          </button>
        )}
      </div>
    </div>
  );
}

/** What places the video now, in a line: the viewer's mark, OMFV's published start, or a live stream's default lead. */
export function syncSourceNote(sync: Pick<SyncState, 'source' | 'published'>): string | null {
  switch (sync.source) {
    case 'mark':
      return 'Lined up by your mark.';
    case 'published': {
      const p = sync.published;
      const what = p?.name ?? 'the start';
      const by = p?.by ? `, found by the ${p.by}` : '';
      const within = p?.precisionMs != null && p.precisionMs >= 500 ? `, to within ${Math.round(p.precisionMs / 1000)} s` : '';
      return `Lined up by OMFV's start: ${what}${by}${within}.`;
    }
    case 'default':
      return "Lined up by the stream's usual delay.";
    default:
      return null;
  }
}

/** SYNC ± beside the timeline: the one place the sync is changed. Lit while the data waits for a mark. */
export function SyncSlot() {
  const sync = useLive((s) => s.sync);
  const open = useLive((s) => s.syncStrip.step !== null);
  const [menu, setMenu] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menu) return;
    const away = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setMenu(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenu(false);
    };
    window.addEventListener('pointerdown', away);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', away);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu]);

  if (!sync.open) return null;
  const note = syncSourceNote(sync);
  const begin = () => {
    setMenu(false);
    try {
      host.sync.begin();
    } catch {
      // The data closed in between: the slot goes with it.
    }
  };
  return (
    <div className="sync-slot" ref={ref}>
      <button
        type="button"
        className={`timeline-tag sync-slot-button${sync.needed && !open ? ' sync-slot-needed' : ''}${open || menu ? ' sync-slot-on' : ''}`}
        data-testid="sync-slot"
        aria-haspopup="menu"
        aria-expanded={menu}
        title="Adjust the sync between the video and the data"
        onPointerUp={(e) => e.currentTarget.blur()}
        onClick={() => (open ? host.sync.cancel() : setMenu((m) => !m))}
      >
        sync ±
      </button>
      {menu ? (
        <div className="sync-menu" role="menu" data-testid="sync-menu">
          <button type="button" role="menuitem" className="sync-menu-item" data-testid="sync-mark-manually" disabled={sync.blocked !== null} title={sync.blocked ?? undefined} onClick={begin}>
            Mark the start manually
          </button>
          {sync.mark && sync.fallback ? (
            <button
              type="button"
              role="menuitem"
              className="sync-menu-item"
              data-testid="sync-remove"
              onClick={() => {
                setMenu(false);
                void host.sync.remove().catch(() => {});
              }}
            >
              {sync.published ? "Use OMFV's start" : 'Remove manual mark'}
            </button>
          ) : null}
          {note ? (
            <div className="sync-menu-note" data-testid="sync-source">
              {note}
            </div>
          ) : null}
          {sync.blocked ? <div className="sync-menu-note">{sync.blocked}</div> : null}
        </div>
      ) : null}
    </div>
  );
}
