/**
 * `/tv` & `/companion`: desktop pairing, TV Display routing, and Remote TV Mode panel.
 *
 * Shows the inline SVG QR code, LAN pairing URL, connected phone count, Remote TV Mode toggles,
 * connected displays (one-click Move & Fullscreen), Fullscreen toggle, keep-awake status,
 * macOS Display Settings shortcut / AirPlay hint, and "Regenerate token" button.
 */
import { useEffect, useState } from 'react';
import { host, useLive, type CompanionDisplay, type CompanionView } from '../host';

function displayName(display: CompanionDisplay): string {
  if (display.label.trim()) return display.label.trim();
  return display.primary ? 'Primary Display' : `Display ${display.id}`;
}

export function CompanionPanel({ onClose }: { onClose: () => void }) {
  const companion = useLive((s) => s.companion);
  return <CompanionPanelView companion={companion} onClose={onClose} />;
}

export function CompanionPanelView({ companion, onClose }: { companion: CompanionView; onClose: () => void }) {
  const { server, tvMode, autoTvMode, showStripOnTv, window: win } = companion;
  const [copied, setCopied] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [rotateError, setRotateError] = useState<string | null>(null);
  const [displayBusy, setDisplayBusy] = useState(false);
  const [displayError, setDisplayError] = useState<string | null>(null);

  useEffect(() => {
    void host.companion.refreshStatus().catch(() => undefined);
    void host.companion.refreshWindowState().catch(() => undefined);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const copyUrl = async () => {
    if (!server.url) return;
    try {
      await navigator.clipboard.writeText(server.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard unavailable in restricted contexts.
    }
  };

  const regenerate = async () => {
    if (rotating) return;
    setRotating(true);
    setRotateError(null);
    try {
      await host.companion.regenerateToken();
    } catch (e) {
      setRotateError(e instanceof Error ? e.message : String(e));
    } finally {
      setRotating(false);
    }
  };

  const toggleFullscreen = async () => {
    if (displayBusy) return;
    setDisplayBusy(true);
    setDisplayError(null);
    try {
      await host.companion.setFullscreen(!win.fullscreen);
    } catch (e) {
      setDisplayError(e instanceof Error ? e.message : String(e));
    } finally {
      setDisplayBusy(false);
    }
  };

  const moveToDisplay = async (displayId: number) => {
    if (displayBusy) return;
    setDisplayBusy(true);
    setDisplayError(null);
    try {
      await host.companion.moveToDisplay({ displayId, fullscreen: true });
    } catch (e) {
      setDisplayError(e instanceof Error ? e.message : String(e));
    } finally {
      setDisplayBusy(false);
    }
  };

  const openDisplaySettings = async () => {
    setDisplayError(null);
    try {
      await host.companion.openDisplaySettings();
    } catch (e) {
      setDisplayError(e instanceof Error ? e.message : String(e));
    }
  };

  const connectedLabel =
    server.connectedCount === 1 ? '1 phone connected' : `${server.connectedCount} phones connected`;
  const activeDisplay = win.displays.find((d) => d.current) ?? null;
  const showAirPlayControls = win.platform === 'darwin' || win.displays.length <= 1;

  return (
    <div className="companion-panel" role="dialog" aria-label="Remote TV Mode and Phone Companion" data-testid="tv-panel">
      <div className="bg-panel-head">
        <span>Remote TV &amp; Phone Companion</span>
        <button type="button" className="tile-close" aria-label="Close companion settings" title="Close" onClick={onClose}>
          ×
        </button>
      </div>
      <div className="companion-panel-body">
        <div className="companion-qr-col">
          {server.qrSvg ? (
            <div
              className="companion-qr"
              data-testid="tv-qr"
              aria-label="Phone companion QR code"
              dangerouslySetInnerHTML={{ __html: server.qrSvg }}
            />
          ) : (
            <div className="companion-qr companion-qr-empty" data-testid="tv-qr">
              {server.error ? 'server unavailable' : 'starting…'}
            </div>
          )}
          <div className="companion-status" data-testid="tv-connected-count" data-connected={server.connectedCount > 0}>
            <span className={`companion-dot ${server.connectedCount > 0 ? 'companion-dot-on' : ''}`} />
            <span>{connectedLabel}</span>
          </div>
          {win.awakeHeld ? (
            <div className="companion-status" data-testid="tv-awake-status" data-connected="true">
              <span className="companion-dot companion-dot-on" />
              <span>Keep awake active</span>
            </div>
          ) : null}
        </div>

        <div className="companion-controls-col">
          <div className="companion-section">
            <div className="companion-label">Pairing URL (same Wi-Fi)</div>
            {server.url ? (
              <div className="companion-url-row">
                <code className="companion-url" data-testid="tv-url" title={server.url}>
                  {server.url}
                </code>
                <button type="button" className="bg-toggle" onClick={() => void copyUrl()}>
                  {copied ? 'copied' : 'copy'}
                </button>
              </div>
            ) : (
              <div className="companion-note" data-testid="tv-url">
                {server.error ?? 'Waiting for companion server…'}
              </div>
            )}
            {server.urls.length > 1 ? (
              <div className="companion-alt-urls">
                {server.urls.slice(1).map((u) => (
                  <div key={u} className="companion-alt-url" title={u}>
                    {u}
                  </div>
                ))}
              </div>
            ) : null}
          </div>

          <div className="companion-toggles">
            <div className="companion-row">
              <div>
                <div className="companion-row-title">Remote TV Mode</div>
                <div className="companion-row-desc">Unobstructed 10-foot display: hides palette &amp; timeline, scales typography and charts.</div>
              </div>
              <button
                type="button"
                className="bg-toggle"
                data-testid="tv-mode-toggle"
                aria-pressed={tvMode}
                onClick={() => host.companion.setMode({ tvMode: !tvMode })}
              >
                {tvMode ? 'on' : 'off'}
              </button>
            </div>

            <div className="companion-row">
              <div>
                <div className="companion-row-title">Auto-enter TV Mode</div>
                <div className="companion-row-desc">Switch to TV Mode automatically when a phone connects.</div>
              </div>
              <button
                type="button"
                className="bg-toggle"
                data-testid="tv-auto-toggle"
                aria-pressed={autoTvMode}
                onClick={() => host.companion.setMode({ autoTvMode: !autoTvMode })}
              >
                {autoTvMode ? 'on' : 'off'}
              </button>
            </div>

            <div className="companion-row">
              <div>
                <div className="companion-row-title">Show strip on TV</div>
                <div className="companion-row-desc">Show a translucent suggestion strip along the bottom of the TV while in TV Mode.</div>
              </div>
              <button
                type="button"
                className="bg-toggle"
                data-testid="tv-strip-toggle"
                aria-pressed={showStripOnTv}
                onClick={() => host.companion.setMode({ showStripOnTv: !showStripOnTv })}
              >
                {showStripOnTv ? 'on' : 'off'}
              </button>
            </div>
          </div>

          <div className="companion-section border-b border-line pb-2.5" data-testid="tv-display-section">
            <div className="flex items-center justify-between gap-2">
              <div className="companion-label">TV Display</div>
              {win.awakeHeld ? (
                <span className="text-gain uppercase" style={{ fontSize: 'var(--text-s)', letterSpacing: '0.06em' }}>
                  awake
                </span>
              ) : null}
            </div>

            <div className="companion-row">
              <div>
                <div className="companion-row-title">Fullscreen</div>
                <div className="companion-row-desc">
                  {activeDisplay
                    ? `Active on ${displayName(activeDisplay)} (${activeDisplay.width}×${activeDisplay.height}).`
                    : 'Expand OMFV to fill the active display.'}
                </div>
              </div>
              <button
                type="button"
                className="bg-toggle"
                data-testid="tv-fullscreen-toggle"
                aria-pressed={win.fullscreen}
                disabled={displayBusy}
                onClick={() => void toggleFullscreen()}
              >
                {win.fullscreen ? 'on' : 'off'}
              </button>
            </div>

            {win.displays.length > 0 ? (
              <div className="mt-1 flex flex-col gap-1" data-testid="tv-display-list">
                {win.displays.map((d) => {
                  const name = displayName(d);
                  return (
                    <button
                      key={d.id}
                      type="button"
                      disabled={displayBusy}
                      data-testid={`tv-display-${d.id}`}
                      data-current={d.current}
                      onClick={() => void moveToDisplay(d.id)}
                      className={`flex w-full items-center justify-between gap-2 border px-2 py-1 text-left ${
                        d.current ? 'border-ink bg-select text-ink' : 'border-line bg-black text-dim hover:border-rule hover:text-ink'
                      }`}
                      style={{ fontSize: 'var(--text-s)', cursor: 'pointer' }}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate font-medium text-ink">{name}</span>
                        <span className="shrink-0 text-mute tabular-nums">
                          {d.width}×{d.height}
                        </span>
                        {d.current ? (
                          <span className="shrink-0 bg-ink px-1 text-black font-bold" style={{ fontSize: '9px' }}>
                            ACTIVE
                          </span>
                        ) : null}
                        {!d.internal ? (
                          <span className="shrink-0 border border-line px-1 text-dim" style={{ fontSize: '9px' }}>
                            EXTERNAL
                          </span>
                        ) : null}
                        {d.primary ? (
                          <span className="shrink-0 border border-line px-1 text-dim" style={{ fontSize: '9px' }}>
                            PRIMARY
                          </span>
                        ) : null}
                      </span>
                      <span className="shrink-0 uppercase text-dim" style={{ fontSize: '10px', letterSpacing: '0.05em' }}>
                        {d.current && win.fullscreen ? 'fullscreen' : 'move & full'}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : null}

            {showAirPlayControls ? (
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="bg-toggle"
                  data-testid="tv-display-settings"
                  onClick={() => void openDisplaySettings()}
                >
                  Open Display Settings
                </button>
                <span className="companion-note">
                  macOS Control Center → Screen Mirroring → Use as Separate Display
                </span>
              </div>
            ) : null}

            {displayError ? <div className="companion-error">{displayError}</div> : null}
          </div>

          <div className="companion-actions">
            <button
              type="button"
              className="bg-toggle companion-rotate"
              data-testid="tv-rotate-token"
              disabled={rotating}
              onClick={() => void regenerate()}
            >
              {rotating ? 'Regenerating…' : 'Regenerate token'}
            </button>
            <span className="companion-note">Disconnects existing phones and issues a new QR code.</span>
          </div>
          {rotateError ? <div className="companion-error">{rotateError}</div> : null}
        </div>
      </div>
      <div className="bg-panel-foot">scan QR from phone on the same Wi-Fi · esc close</div>
    </div>
  );
}
