/**
 * `/tv` & `/companion`: desktop pairing and Remote TV Mode panel.
 *
 * Shows the inline SVG QR code, LAN pairing URL, connected phone count, Remote TV Mode toggle,
 * auto-enter TV Mode toggle, "Show strip on TV" toggle, and "Regenerate token" button.
 */
import { useEffect, useState } from 'react';
import { host, useLive } from '../host';

export function CompanionPanel({ onClose }: { onClose: () => void }) {
  const companion = useLive((s) => s.companion);
  const { server, tvMode, autoTvMode, showStripOnTv } = companion;
  const [copied, setCopied] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [rotateError, setRotateError] = useState<string | null>(null);

  useEffect(() => {
    void host.companion.refreshStatus().catch(() => undefined);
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

  const connectedLabel =
    server.connectedCount === 1 ? '1 phone connected' : `${server.connectedCount} phones connected`;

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
