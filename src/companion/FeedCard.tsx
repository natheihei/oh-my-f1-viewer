/**
 * Live Feed Card rendered by `hostShim.ts`'s `<Video />` on the phone companion.
 *
 * Mobile browsers (especially iOS Safari) cannot play Widevine DRM F1 TV streams and the phone must
 * never open extra F1 TV video streams. Instead, every video component (`video`, `battle`, `chase`,
 * or user mods calling `<Video />`) renders this crisp live telemetry card showing:
 * - Team colour bar & driver code (or feed name for Main / Tracker / Data)
 * - Feed type badge (ONBOARD / MAIN / TRACKER / DATA)
 * - Live telemetry pill queried strictly at `asOf: 'playhead'` (position, gap, tyre compound, speed)
 * - Tap-to-hear TV audio routing when rendered outside a preview
 */
import { useMemo, type CSSProperties } from 'react';
import type { Channel } from '../../shared/api';
import { rosterOf } from '../../shared/sessionData';
import { tyreColour } from '../kit/colors';
import { styleOf } from '../host/codes';
import { callRpc } from './wsClient';
import { useDriverStyles, useLive, useSql, type Stream } from './hostShim';

const DRIVER_TELEMETRY_SQL = `
WITH
  pos AS (SELECT position FROM position WHERE driver_number = ?1 ORDER BY date DESC LIMIT 1),
  ivl AS (SELECT gap_to_leader, interval FROM intervals WHERE driver_number = ?1 ORDER BY date DESC LIMIT 1),
  st  AS (SELECT compound FROM stints WHERE driver_number = ?1 ORDER BY stint_number DESC LIMIT 1),
  car AS (SELECT speed FROM car_data WHERE driver_number = ?1 ORDER BY date DESC LIMIT 1)
SELECT
  (SELECT position FROM pos) AS position,
  (SELECT gap_to_leader FROM ivl) AS gap_to_leader,
  (SELECT interval FROM ivl) AS interval,
  (SELECT compound FROM st) AS compound,
  (SELECT speed FROM car) AS speed`;

const FEED_KIND_LABEL: Record<Channel['kind'], string> = {
  main: 'MAIN',
  onboard: 'ONBOARD',
  data: 'DATA',
  tracker: 'TRACKER',
  other: 'FEED',
};

function formatGap(position: number | null, gap: unknown, interval: unknown): string | null {
  if (position === 1) return 'LEADER';
  const raw = gap ?? interval;
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return `+${raw.toFixed(1)}s`;
  const text = String(raw).trim();
  if (!text) return null;
  if (/^[+-]/.test(text) || /lap/i.test(text)) return text;
  const num = Number(text);
  return Number.isFinite(num) ? `+${num.toFixed(1)}s` : text;
}

function formatCompound(compound: unknown): { label: string; color: string } | null {
  if (typeof compound !== 'string' || !compound.trim()) return null;
  const upper = compound.trim().toUpperCase();
  const pretty = upper.charAt(0) + upper.slice(1).toLowerCase();
  return { label: pretty, color: tyreColour(upper) };
}

function DriverTelemetryPill({ driverNumber }: { driverNumber: number }) {
  // Strictly playhead-gated SQL query; never looks ahead of the TV playhead.
  const view = useSql(DRIVER_TELEMETRY_SQL, [driverNumber], { asOf: 'playhead' });
  const row = view.state === 'ready' ? view.rows[0] : undefined;

  const parts = useMemo(() => {
    if (!row) return null;
    const pos = typeof row.position === 'number' && Number.isFinite(row.position) ? row.position : null;
    const gap = formatGap(pos, row.gap_to_leader, row.interval);
    const tyre = formatCompound(row.compound);
    const speed = typeof row.speed === 'number' && Number.isFinite(row.speed) && row.speed >= 0 ? Math.round(row.speed) : null;
    if (pos == null && gap == null && tyre == null && speed == null) return null;
    return { pos, gap, tyre, speed };
  }, [row]);

  if (!parts) {
    return <span className="feed-card-pill feed-card-pill-muted">LIVE FEED</span>;
  }

  return (
    <span className="feed-card-pill" data-testid="feed-card-telemetry">
      {parts.pos != null ? <span className="feed-card-pos">P{parts.pos}</span> : null}
      {parts.gap ? (
        <>
          {parts.pos != null ? <span className="feed-card-sep">·</span> : null}
          <span className="feed-card-gap">{parts.gap}</span>
        </>
      ) : null}
      {parts.tyre ? (
        <>
          <span className="feed-card-sep">·</span>
          <span className="feed-card-tyre" style={{ '--tyre': parts.tyre.color } as CSSProperties}>
            {parts.tyre.label}
          </span>
        </>
      ) : null}
      {parts.speed != null ? (
        <>
          <span className="feed-card-sep">·</span>
          <span className="feed-card-speed">{parts.speed} km/h</span>
        </>
      ) : null}
    </span>
  );
}

export function FeedCard({ stream, className = '' }: { stream: Stream | null; className?: string }) {
  const feeds = useLive((s) => s.feeds);
  const sessionData = useLive((s) => s.sessionData);
  const clock = useLive((s) => s.clock);
  const styles = useDriverStyles();

  if (!stream) {
    return <div className={`video video-off feed-card-empty ${className}`} data-testid="video-off" />;
  }

  const channel = feeds.find((c) => c.id === stream.feed);
  const kind: Channel['kind'] = channel?.kind ?? 'main';
  const driverNumber = channel?.number ?? null;
  const driverStyle = driverNumber != null ? styleOf(styles, driverNumber) : null;
  const rosterDriver = driverNumber != null ? rosterOf(sessionData).find((d) => d.driver_number === driverNumber) : undefined;

  const accentColor =
    driverStyle?.colour ??
    (kind === 'main' ? 'var(--color-accent)' : 'var(--color-rule)');

  const headline = driverStyle ? driverStyle.code : stream.label || channel?.label || stream.feed;
  const subline = rosterDriver
    ? [rosterDriver.first_name, rosterDriver.last_name].filter(Boolean).join(' ') || rosterDriver.full_name || channel?.label || ''
    : channel?.label && channel.label !== headline
      ? channel.label
      : '';

  const canHear = !stream.quiet && stream.id != null;
  const onTapHear = () => {
    if (!canHear || stream.id == null) return;
    void callRpc('audio.set', { video: stream.id }).catch(() => {});
    if (stream.heard === 'muted') void callRpc('audio.toggleMute').catch(() => {});
  };

  const lapSummary =
    sessionData.state === 'ready' && sessionData.lapCount != null
      ? `LAP ${sessionData.lapCount.current}/${sessionData.lapCount.total}`
      : clock.live
        ? 'LIVE'
        : 'FEED';

  return (
    <div
      className={`feed-card ${canHear ? 'feed-card-hearable' : ''} ${stream.heard === 'on' ? 'feed-card-heard' : ''} ${className}`}
      style={{ '--feed-accent': accentColor } as CSSProperties}
      data-testid="companion-feed-card"
      data-feed={stream.feed}
      data-kind={kind}
      data-status={stream.status}
      data-heard={stream.heard ?? undefined}
      onClick={canHear ? onTapHear : undefined}
    >
      <div className="feed-card-bar" aria-hidden />
      <div className="feed-card-body">
        <div className="feed-card-top">
          <span className="feed-card-code">{headline}</span>
          {driverNumber != null ? <span className="feed-card-num">#{driverNumber}</span> : null}
          <span className="feed-card-kind">{FEED_KIND_LABEL[kind]}</span>
          {stream.heard ? (
            <span className={`feed-card-audio ${stream.heard === 'on' ? 'feed-card-audio-on' : ''}`}>
              {stream.heard === 'on' ? 'AUD' : 'MUTE'}
            </span>
          ) : null}
        </div>
        {subline ? <div className="feed-card-sub">{subline}</div> : null}
        <div className="feed-card-bottom">
          {driverNumber != null ? (
            <DriverTelemetryPill driverNumber={driverNumber} />
          ) : (
            <span className="feed-card-pill feed-card-pill-muted">
              {stream.status === 'error' ? stream.error || 'ERROR' : lapSummary}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
