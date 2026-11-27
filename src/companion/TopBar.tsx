/**
 * Sticky mobile Top Bar: session title (or "No Session"), live/replay clock + lap badge,
 * connection status indicator, TV Mode toggle, and "Strip on TV" toggle.
 */
import { callRpc, useCompanionStore } from './wsClient';

export function formatClockSec(sec: number): string {
  const clamped = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = clamped % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function TopBar() {
  const status = useCompanionStore((s) => s.status);
  const session = useCompanionStore((s) => s.snapshot.session);
  const countdown = useCompanionStore((s) => s.snapshot.countdown);
  const clock = useCompanionStore((s) => s.snapshot.clock);
  const sessionData = useCompanionStore((s) => s.snapshot.sessionData);
  const tv = useCompanionStore((s) => s.snapshot.tv);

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

  const toggleTvMode = () => {
    void callRpc('tv.setMode', { tvMode: !tv.tvMode }).catch(() => {});
  };

  const toggleStripOnTv = () => {
    void callRpc('tv.setMode', { showStripOnTv: !tv.showStripOnTv }).catch(() => {});
  };

  return (
    <header className="c-topbar" data-testid="companion-topbar">
      <div className="c-topbar-main">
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
      </div>

      <div className="c-topbar-actions">
        <button
          type="button"
          className={`c-chip-btn ${tv.tvMode ? 'c-chip-btn-on' : ''}`}
          data-testid="companion-tv-toggle"
          aria-pressed={tv.tvMode}
          onClick={toggleTvMode}
        >
          TV {tv.tvMode ? 'ON' : 'OFF'}
        </button>
        <button
          type="button"
          className={`c-chip-btn ${tv.showStripOnTv ? 'c-chip-btn-on' : ''}`}
          data-testid="companion-strip-toggle"
          aria-pressed={tv.showStripOnTv}
          onClick={toggleStripOnTv}
          title="Show suggestion strip on the TV screen while in TV Mode"
        >
          STRIP ON TV
        </button>
      </div>
    </header>
  );
}
