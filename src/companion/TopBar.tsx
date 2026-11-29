/**
 * Sticky single-row mobile Top Bar (~44px): connection dot, session title (or "No Session"),
 * compact live/replay clock + lap badge, and one unified TV & Display pill button that opens
 * the DisplaySheet bottom sheet.
 */
import { useCompanionSlice } from './wsClient';

export function formatClockSec(sec: number): string {
  const clamped = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = clamped % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export interface TopBarProps {
  displaySheetOpen?: boolean;
  onToggleDisplaySheet?: () => void;
}

export function TopBar({ displaySheetOpen = false, onToggleDisplaySheet }: TopBarProps) {
  const status = useCompanionSlice((s) => s.status);
  const session = useCompanionSlice((s) => s.snapshot.session);
  const countdown = useCompanionSlice((s) => s.snapshot.countdown);
  const clock = useCompanionSlice((s) => s.snapshot.clock);
  const sessionData = useCompanionSlice((s) => s.snapshot.sessionData);
  const tv = useCompanionSlice((s) => s.snapshot.tv);
  const win = useCompanionSlice((s) => s.snapshot.window);

  const title = session?.title ?? countdown?.title ?? 'No Session';
  const lapText =
    sessionData.state === 'ready' && sessionData.lapCount != null
      ? `L${sessionData.lapCount.current}/${sessionData.lapCount.total}`
      : null;

  const statusLabel =
    status === 'connected'
      ? 'CONNECTED'
      : status === 'reconnecting'
        ? 'RECONNECTING'
        : status === 'connecting'
          ? 'CONNECTING'
          : 'OFFLINE';

  const hasSecondaryActive = tv.showStripOnTv || win.fullscreen;

  return (
    <header className="c-topbar" data-testid="companion-topbar">
      <span
        className={`c-conn-dot c-conn-${status}`}
        data-testid="companion-connection-status"
        data-status={status}
        title={statusLabel}
        aria-label={statusLabel}
      />
      <span className="c-topbar-title" data-testid="companion-session-title" title={title}>
        {title}
      </span>
      {session ? (
        <span className="c-topbar-clock" data-testid="companion-clock">
          {clock.live ? (
            <span className={`c-live-badge ${clock.atLiveEdge ? 'c-live-edge' : ''}`}>LIVE</span>
          ) : null}
          <span>{formatClockSec(clock.timeSec)}</span>
          {lapText ? <span className="c-topbar-lap">{lapText}</span> : null}
        </span>
      ) : (
        <span className="c-topbar-status-text">{statusLabel}</span>
      )}
      <button
        type="button"
        className={`c-tv-pill ${tv.tvMode ? 'c-tv-pill-on' : ''} ${displaySheetOpen ? 'c-tv-pill-open' : ''}`}
        data-testid="companion-display-btn"
        aria-expanded={displaySheetOpen}
        aria-label={`TV and Display controls (TV Mode ${tv.tvMode ? 'on' : 'off'})`}
        onClick={() => onToggleDisplaySheet?.()}
        title="TV Mode, Strip on TV, Fullscreen & Display routing"
      >
        {hasSecondaryActive ? (
          <span
            className="c-tv-pill-dot"
            data-testid="companion-tv-indicator"
            aria-hidden="true"
          />
        ) : null}
        <span>TV {tv.tvMode ? 'ON' : 'OFF'} ▾</span>
      </button>
    </header>
  );
}
