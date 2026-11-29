/**
 * Lining the data up with the video by hand: SYNC ± beside the timeline, and the strip it opens over it. The
 * strip steps the paused video to the start, marks it, then nudges the mark. See src/host/sync.ts.
 */
import { useEffect, useRef, useState } from 'react';
import { FRAME_SEC, host, useLive, type SessionInfo } from '../host';

/** Seconds ←/→ step the video by while finding the start, and nudge the mark by once it's made. */
const STEP_SEC = 1;
/** What ⇧ nudges a mark by: a frame is finer than the eye can line a chart up with. */
const FINE_NUDGE_SEC = 0.1;

/** What starts the session's clock: lights out in a race or sprint, the pit exit going green otherwise. */
function startOf(type: SessionInfo['type'] | undefined): { name: string; find: string } {
  return type === 'race' || type === 'sprint'
    ? { name: 'lights out', find: 'Step to the frame where the lights go out' }
    : { name: 'the green light', find: 'Step to the frame where the pit exit light turns green' };
}

function videoTime(sec: number): string {
  const tenths = Math.max(0, Math.round(sec * 10));
  const s = Math.floor(tenths / 10);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}.${tenths % 10}`;
}

function signed(sec: number): string {
  const rounded = Math.round(sec * 10) / 10;
  return `${rounded < 0 ? '−' : '+'}${Math.abs(rounded).toFixed(1)} s`;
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
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  const back = e.key === 'ArrowLeft';
  if (back || e.key === 'ArrowRight') {
    const sign = back ? -1 : 1;
    if (step === 'find') return () => stepBy(sign * (e.shiftKey ? FRAME_SEC : STEP_SEC));
    return () => void host.sync.nudge({ seconds: sign * (e.shiftKey ? FINE_NUDGE_SEC : STEP_SEC) }).catch(() => {});
  }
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
    // Capturing, so the timeline's own arrows and the palette never see these keys.
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [step]);

  useEffect(() => setError(null), [step]);

  if (!step) return null;
  const start = startOf(type);
  const mark = () => host.sync.mark().catch((e: Error) => setError(e.message));
  const nudge = (seconds: number) => () => void host.sync.nudge({ seconds }).catch((e: Error) => setError(e.message));

  return (
    <div className="sync-strip" data-testid="sync-strip" data-step={step} role="region" aria-label="Sync with the video">
      <div className="sync-strip-line">
        <span className="sync-strip-label">sync</span>
        {step === 'find' ? (
          <span className="sync-strip-text">{error ?? blocked ?? `${start.find}, then mark it.`}</span>
        ) : (
          <span className="sync-strip-text">
            {error ??
              (live || strip.startSec === null
                ? `Marked ${start.name} · saved on this computer`
                : `${start.name[0].toUpperCase()}${start.name.slice(1)} at ${videoTime(strip.startSec)} · saved on this computer`)}
          </span>
        )}
        {step === 'find' && !live ? <span className="sync-strip-time">{videoTime(timeSec)}</span> : null}
      </div>
      <div className="sync-strip-line">
        {step === 'find' ? (
          <>
            <button type="button" className="sync-step" aria-label="Back one second" onClick={() => stepBy(-STEP_SEC)}>
              −1s
            </button>
            <button type="button" className="sync-step" aria-label="Back one frame" onClick={() => stepBy(-FRAME_SEC)}>
              −1f
            </button>
            <button type="button" className="sync-step" aria-label="Forward one frame" onClick={() => stepBy(FRAME_SEC)}>
              +1f
            </button>
            <button type="button" className="sync-step" aria-label="Forward one second" onClick={() => stepBy(STEP_SEC)}>
              +1s
            </button>
            <span className="sync-strip-keys">← → a second · ⇧ a frame</span>
            <span className="sync-strip-gap" />
            <button type="button" className="sync-action sync-action-main" data-testid="sync-mark" disabled={blocked !== null} title={blocked ?? undefined} onClick={mark}>
              Mark {start.name} <kbd>↵</kbd>
            </button>
            <button type="button" className="sync-action" data-testid="sync-cancel" onClick={() => host.sync.cancel()}>
              Cancel <kbd>esc</kbd>
            </button>
          </>
        ) : (
          <>
            <button type="button" className="sync-step" aria-label="Move the start a second earlier" onClick={nudge(-STEP_SEC)}>
              −1s
            </button>
            <button type="button" className="sync-step" aria-label="Move the start a tenth earlier" onClick={nudge(-FINE_NUDGE_SEC)}>
              −0.1
            </button>
            <span className="sync-strip-nudged" data-testid="sync-nudged">
              {signed(strip.nudgedSec)}
            </span>
            <button type="button" className="sync-step" aria-label="Move the start a tenth later" onClick={nudge(FINE_NUDGE_SEC)}>
              +0.1
            </button>
            <button type="button" className="sync-step" aria-label="Move the start a second later" onClick={nudge(STEP_SEC)}>
              +1s
            </button>
            <span className="sync-strip-keys">If unsure, mark late: early shows data before the picture does</span>
            <span className="sync-strip-gap" />
            <button type="button" className="sync-action sync-action-main" data-testid="sync-done" onClick={() => host.sync.done()}>
              Done <kbd>↵</kbd>
            </button>
          </>
        )}
      </div>
    </div>
  );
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
              Remove manual mark
            </button>
          ) : null}
          {sync.blocked ? <div className="sync-menu-note">{sync.blocked}</div> : null}
        </div>
      ) : null}
    </div>
  );
}
