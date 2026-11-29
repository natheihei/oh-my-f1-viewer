/**
 * Playback & Audio Controls docked at the bottom of the mobile screen when a session is open.
 *
 * Includes:
 * - Interactive scrub slider across `[clock.start, clock.end]` with smooth local drag preview
 * - Transport buttons: -10s, Play/Pause, +10s, and GO LIVE (for live sessions)
 * - Master Volume slider + Mute toggle + currently heard feed name
 */
import { useState } from 'react';
import { formatClockSec } from './TopBar';
import { callRpc, useCompanionSlice } from './wsClient';

export function PlaybackBar() {
  const session = useCompanionSlice((s) => s.snapshot.session);
  const clock = useCompanionSlice((s) => s.snapshot.clock);
  const volume = useCompanionSlice((s) => s.snapshot.volume);
  const audio = useCompanionSlice((s) => s.snapshot.audio);
  const streams = useCompanionSlice((s) => s.snapshot.streams);
  const feeds = useCompanionSlice((s) => s.snapshot.feeds);

  const [scrubValue, setScrubValue] = useState<number | null>(null);
  const [volumeDrag, setVolumeDrag] = useState<number | null>(null);

  if (!session) return null;

  const min = clock.start;
  const max = Math.max(clock.start, clock.end);
  const hasRange = max > min;
  const displayTime = scrubValue ?? clock.timeSec;
  const displayVolume = volumeDrag ?? volume;
  const muted = displayVolume === 0;

  const heardStream = audio ? streams[audio] : undefined;
  const heardFeed = heardStream ? feeds.find((f) => f.id === heardStream.feed)?.label ?? heardStream.feed : null;

  const commitSeek = (nextTime: number) => {
    setScrubValue(null);
    void callRpc('playback.seek', { time: nextTime }).catch(() => {});
  };

  return (
    <footer className="c-playback" data-testid="companion-playback">
      <div className="c-scrub-row">
        <span className="c-scrub-time">{formatClockSec(displayTime)}</span>
        <input
          type="range"
          className="c-slider"
          data-testid="companion-scrub"
          aria-label="Session timeline"
          min={min}
          max={hasRange ? max : min + 1}
          step={1}
          disabled={!hasRange}
          value={Math.min(max, Math.max(min, displayTime))}
          onChange={(e) => setScrubValue(Number(e.target.value))}
          onPointerUp={(e) => commitSeek(Number((e.target as HTMLInputElement).value))}
          onTouchEnd={(e) => commitSeek(Number((e.target as HTMLInputElement).value))}
          onKeyUp={(e) => commitSeek(Number((e.target as HTMLInputElement).value))}
        />
        <span className="c-scrub-time c-scrub-end">{hasRange ? formatClockSec(max) : '--:--'}</span>
      </div>

      <div className="c-transport-row">
        <div className="c-transport-btns">
          <button
            type="button"
            className="c-ctrl-btn"
            data-testid="companion-seek-back"
            aria-label="Seek back 10 seconds"
            onClick={() => void callRpc('playback.seekBy', { seconds: -10 }).catch(() => {})}
          >
            -10s
          </button>
          <button
            type="button"
            className="c-ctrl-btn c-ctrl-btn-primary"
            data-testid="companion-play-toggle"
            aria-label={clock.playing ? 'Pause' : 'Play'}
            onClick={() => void callRpc('playback.toggle').catch(() => {})}
          >
            {clock.buffering ? '…' : clock.playing ? 'PAUSE' : 'PLAY'}
          </button>
          <button
            type="button"
            className="c-ctrl-btn"
            data-testid="companion-seek-fwd"
            aria-label="Seek forward 10 seconds"
            onClick={() => void callRpc('playback.seekBy', { seconds: 10 }).catch(() => {})}
          >
            +10s
          </button>
          {clock.live ? (
            <button
              type="button"
              className={`c-ctrl-btn ${clock.atLiveEdge ? 'c-ctrl-btn-live-on' : 'c-ctrl-btn-live'}`}
              data-testid="companion-go-live"
              onClick={() => void callRpc('playback.goLive').catch(() => {})}
            >
              LIVE
            </button>
          ) : null}
        </div>

        <div className="c-volume-box">
          <button
            type="button"
            className={`c-ctrl-btn c-mute-btn ${muted ? 'c-mute-btn-muted' : ''}`}
            data-testid="companion-mute"
            aria-label={muted ? 'Unmute' : 'Mute'}
            onClick={() => void callRpc('audio.toggleMute').catch(() => {})}
          >
            {muted ? 'MUTE' : 'VOL'}
          </button>
          <input
            type="range"
            className="c-slider c-volume-slider"
            data-testid="companion-volume"
            aria-label="Master volume"
            min={0}
            max={1}
            step={0.05}
            value={displayVolume}
            onChange={(e) => {
              const v = Number(e.target.value);
              setVolumeDrag(v);
              void callRpc('audio.setVolume', { volume: v }).catch(() => {});
            }}
            onPointerUp={() => setVolumeDrag(null)}
            onTouchEnd={() => setVolumeDrag(null)}
          />
          {heardFeed ? (
            <span className="c-heard-feed" title={heardFeed}>
              {heardFeed}
            </span>
          ) : null}
        </div>
      </div>
    </footer>
  );
}
