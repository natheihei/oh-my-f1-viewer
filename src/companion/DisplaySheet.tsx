/**
 * Touch-friendly Display Routing sheet for the OMFV Phone Companion.
 *
 * Lists every connected display on desktop OMFV (e.g. MacBook screen, Apple TV AirPlay Extended
 * Display, HDMI TV), lets one tap move & fullscreen OMFV onto that display, offers a secondary
 * windowed "Move" option and Fullscreen toggle, displays the Mac `AWAKE` keep-awake badge,
 * and shows a concise AirPlay setup tip + "Open Mac Display Settings" shortcut when only 1 display
 * is connected.
 */
import { useEffect, useState } from 'react';
import type { CompanionDisplay } from '../../shared/companion';
import { callRpc, useCompanionSlice } from './wsClient';

export function formatDisplayName(display: CompanionDisplay): string {
  if (display.label.trim()) return display.label.trim();
  return display.primary ? 'Primary Display' : `Display ${display.id}`;
}

export function formatDisplayResolution(display: CompanionDisplay): string {
  return `${display.width}×${display.height}`;
}

export function DisplaySheet({ onClose }: { onClose: () => void }) {
  const win = useCompanionSlice((s) => s.snapshot.window);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const moveToDisplay = async (displayId: number, fullscreen: boolean) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await callRpc('window.moveToDisplay', { displayId, fullscreen });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to move display');
    } finally {
      setBusy(false);
    }
  };

  const toggleFullscreen = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await callRpc('window.setFullscreen', { fullscreen: !win.fullscreen });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to toggle fullscreen');
    } finally {
      setBusy(false);
    }
  };

  const openDisplaySettings = async () => {
    setError(null);
    try {
      await callRpc('window.openDisplaySettings', {});
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to open Display Settings');
    }
  };

  return (
    <div
      className="c-sheet-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section
        className="c-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="TV Display Routing"
        data-testid="companion-display-sheet"
      >
        <div className="c-sheet-head">
          <div className="c-sheet-title-group">
            <span className="c-sheet-title">TV DISPLAY</span>
            {win.awakeHeld ? (
              <span
                className="c-badge c-badge-awake"
                data-testid="companion-awake-badge"
                title="Keep-awake is active during Remote TV Mode"
              >
                AWAKE
              </span>
            ) : null}
          </div>
          <button
            type="button"
            className="c-mini-btn"
            aria-label="Close display sheet"
            data-testid="companion-display-sheet-close"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div className="c-sheet-body">
          <div className="c-sheet-fs-row">
            <span className="c-sheet-fs-label">
              {win.fullscreen ? 'FULLSCREEN ACTIVE' : 'WINDOWED MODE'}
            </span>
            <button
              type="button"
              className={`c-mini-btn ${win.fullscreen ? 'c-mini-btn-on' : ''}`}
              data-testid="companion-sheet-fullscreen-btn"
              aria-pressed={win.fullscreen}
              disabled={busy}
              onClick={() => void toggleFullscreen()}
            >
              {win.fullscreen ? 'EXIT FULLSCREEN' : 'ENTER FULLSCREEN'}
            </button>
          </div>

          {win.displays.length > 0 ? (
            <div className="c-display-list" data-testid="companion-display-list">
              {win.displays.map((d) => {
                const name = formatDisplayName(d);
                const res = formatDisplayResolution(d);
                return (
                  <div
                    key={d.id}
                    className={`c-display-row ${d.current ? 'c-display-row-active' : ''}`}
                    data-testid={`companion-display-row-${d.id}`}
                  >
                    <button
                      type="button"
                      className="c-display-main"
                      data-testid={`companion-display-item-${d.id}`}
                      disabled={busy}
                      onClick={() => void moveToDisplay(d.id, true)}
                    >
                      <div className="c-display-top">
                        <span className="c-display-name">{name}</span>
                        <span className="c-display-res">{res}</span>
                      </div>
                      <div className="c-display-meta">
                        <div className="c-display-badges">
                          {d.current ? <span className="c-badge c-badge-ink">ACTIVE</span> : null}
                          {!d.internal ? <span className="c-badge">EXTERNAL</span> : null}
                          {d.primary ? <span className="c-badge">PRIMARY</span> : null}
                        </div>
                        <span className="c-display-action-hint">
                          {d.current && win.fullscreen ? 'FULLSCREEN' : 'MOVE & FULLSCREEN'}
                        </span>
                      </div>
                    </button>

                    <button
                      type="button"
                      className="c-display-move-btn"
                      data-testid={`companion-display-move-${d.id}`}
                      disabled={busy}
                      title={`Move OMFV to ${name} (windowed)`}
                      onClick={() => void moveToDisplay(d.id, false)}
                    >
                      MOVE
                    </button>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="c-sheet-empty">Waiting for display list from desktop OMFV…</div>
          )}

          {win.displays.length <= 1 ? (
            <div className="c-sheet-tip" data-testid="companion-airplay-tip">
              <p className="c-sheet-tip-text">
                To use Apple TV: connect via macOS Control Center → Screen Mirroring → Use as Separate Display
              </p>
              {win.platform === 'darwin' ? (
                <button
                  type="button"
                  className="c-mini-btn c-sheet-settings-btn"
                  data-testid="companion-open-display-settings"
                  onClick={() => void openDisplaySettings()}
                >
                  OPEN MAC DISPLAY SETTINGS
                </button>
              ) : null}
            </div>
          ) : null}

          {error ? <div className="c-strip-error">{error}</div> : null}
        </div>
      </section>
    </div>
  );
}
