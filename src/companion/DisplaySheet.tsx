/**
 * Unified TV & Display bottom sheet for the OMFV Phone Companion.
 *
 * Houses:
 * - Toggle rows for Remote TV Mode, Show Strip on TV, and Fullscreen, plus the Mac `AWAKE` badge
 * - Connected desktop displays list (e.g. MacBook screen, Apple TV AirPlay Extended Display, HDMI TV)
 *   with one-tap Move & Fullscreen and secondary windowed Move action
 * - Concise Apple TV AirPlay setup tip + "Open Mac Display Settings" shortcut on single-display setups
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
  const tv = useCompanionSlice((s) => s.snapshot.tv);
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

  const toggleTvMode = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await callRpc('tv.setMode', { tvMode: !tv.tvMode });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to toggle TV Mode');
    } finally {
      setBusy(false);
    }
  };

  const toggleStripOnTv = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await callRpc('tv.setMode', { showStripOnTv: !tv.showStripOnTv });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to toggle Strip on TV');
    } finally {
      setBusy(false);
    }
  };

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
        aria-label="TV and Display Controls"
        data-testid="companion-display-sheet"
      >
        <div className="c-sheet-head">
          <div className="c-sheet-title-group">
            <span className="c-sheet-title">TV &amp; DISPLAY</span>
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
            className="c-mini-btn c-sheet-close-btn"
            aria-label="Close TV and Display sheet"
            data-testid="companion-display-sheet-close"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div className="c-sheet-body">
          <div className="c-sheet-toggles">
            <div className="c-sheet-toggle-row">
              <div className="c-sheet-toggle-copy">
                <span className="c-sheet-toggle-title">Remote TV Mode</span>
                <span className="c-sheet-toggle-sub">10-foot canvas, hides desktop palette</span>
              </div>
              <button
                type="button"
                className={`c-sheet-switch ${tv.tvMode ? 'c-sheet-switch-on' : ''}`}
                data-testid="companion-tv-toggle"
                aria-pressed={tv.tvMode}
                disabled={busy}
                onClick={() => void toggleTvMode()}
              >
                {tv.tvMode ? 'ON' : 'OFF'}
              </button>
            </div>

            <div className="c-sheet-toggle-row">
              <div className="c-sheet-toggle-copy">
                <span className="c-sheet-toggle-title">Show Strip on TV</span>
                <span className="c-sheet-toggle-sub">Translucent suggestion strip on TV</span>
              </div>
              <button
                type="button"
                className={`c-sheet-switch ${tv.showStripOnTv ? 'c-sheet-switch-on' : ''}`}
                data-testid="companion-strip-toggle"
                aria-pressed={tv.showStripOnTv}
                disabled={busy}
                onClick={() => void toggleStripOnTv()}
              >
                {tv.showStripOnTv ? 'ON' : 'OFF'}
              </button>
            </div>

            <div className="c-sheet-toggle-row">
              <div className="c-sheet-toggle-copy">
                <span className="c-sheet-toggle-title">Fullscreen</span>
                <span className="c-sheet-toggle-sub">
                  {win.fullscreen ? 'Desktop window is fullscreen' : 'Desktop window is windowed'}
                </span>
              </div>
              <button
                type="button"
                className={`c-sheet-switch ${win.fullscreen ? 'c-sheet-switch-on' : ''}`}
                data-testid="companion-fullscreen-btn"
                aria-pressed={win.fullscreen}
                disabled={busy}
                onClick={() => void toggleFullscreen()}
              >
                {win.fullscreen ? 'ON' : 'OFF'}
              </button>
            </div>
          </div>

          <div className="c-sheet-subhead">
            <span>DISPLAYS{win.displays.length > 0 ? ` · ${win.displays.length}` : ''}</span>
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
