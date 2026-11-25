/**
 * Monitors one driver's onboard audio and plays only team radio speech (silencing engine noise).
 * Multiple `team_radio` tiles share the `'team_radio'` audio output channel and take turns in FIFO order.
 */
import { useEffect, useState, type CSSProperties } from 'react';
import Type from 'typebox';
import {
  audioChannelSlots,
  defineComponent,
  Driver,
  DriverCode,
  host,
  keyPart,
  TEAM_RADIO_CHANNEL,
  useDriverRadio,
  useDriverStyles,
  useLive,
  useRadioLevel,
  useRadioPlayback,
  useTileHeader,
  useTileState,
} from 'omfv';
import { litSegments, radioFooter, statusBadge, tileState, type LastSpeech } from './model';

const SEGMENT_COUNT = 24;
/** How far behind the picture a queued message may start before it's dropped. */
const MAX_DELAY_SEC = 20;
const SEGMENTS = Array.from({ length: SEGMENT_COUNT }, (_, i) => i);

const ROOT_STYLE: CSSProperties = {
  position: 'absolute',
  inset: 0,
  display: 'flex',
  flexDirection: 'column',
  background: '#000',
  color: 'var(--color-ink)',
  fontFamily: 'var(--font-mono)',
  fontSize: 'var(--text-s)',
  lineHeight: '16px',
};

const TOP_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 6,
  padding: '5px 8px',
  borderBottom: '1px solid var(--color-line)',
  flexShrink: 0,
};

const TOP_LEFT_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  minWidth: 0,
  flex: 1,
};

const CONTROLS_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 4,
  flexShrink: 0,
};

const CHANNEL_STYLE: CSSProperties = {
  color: 'var(--color-mute)',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  fontSize: 'var(--text-s)',
};

const METER_WRAP_STYLE: CSSProperties = {
  flex: 1,
  minHeight: 0,
  display: 'flex',
  flexDirection: 'column',
  justifyContent: 'center',
  padding: '8px',
  gap: 6,
};

const METER_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'stretch',
  gap: 2,
  height: 24,
  width: '100%',
};

const METER_META_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  color: 'var(--color-mute)',
  fontSize: 'var(--text-s)',
  fontVariantNumeric: 'tabular-nums',
};

const FOOTER_STYLE: CSSProperties = {
  padding: '5px 8px',
  borderTop: '1px solid var(--color-quiet)',
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  flexShrink: 0,
};

function badgeStyle(tone: 'active' | 'emphasis' | 'muted' | 'error'): CSSProperties {
  const base: CSSProperties = {
    padding: '0 5px',
    lineHeight: '16px',
    letterSpacing: '0.06em',
    whiteSpace: 'nowrap',
    flexShrink: 0,
  };
  if (tone === 'active') {
    return { ...base, background: 'var(--color-ink)', color: '#000', fontWeight: 700 };
  }
  if (tone === 'emphasis') {
    return { ...base, border: '1px solid var(--color-ink)', color: 'var(--color-ink)', fontWeight: 700 };
  }
  if (tone === 'error') {
    return { ...base, border: '1px solid var(--color-accent)', color: 'var(--color-accent)', fontWeight: 700 };
  }
  return { ...base, border: '1px solid var(--color-line)', color: 'var(--color-dim)' };
}

function toggleButtonStyle(lit: boolean): CSSProperties {
  return {
    padding: '0 5px',
    lineHeight: '16px',
    letterSpacing: '0.06em',
    fontSize: 'var(--text-s)',
    fontFamily: 'inherit',
    cursor: 'pointer',
    background: lit ? 'var(--color-select)' : 'transparent',
    border: `1px solid ${lit ? 'var(--color-ink)' : 'var(--color-line)'}`,
    color: lit ? 'var(--color-ink)' : 'var(--color-dim)',
    fontWeight: lit ? 700 : 400,
    whiteSpace: 'nowrap',
  };
}

function TeamRadio({ props }: { props: { driver: number; channel?: string } }) {
  const channelName = props.channel?.trim() || TEAM_RADIO_CHANNEL;
  const [denoise, setDenoise] = useTileState('denoise', true);
  const [localMuted, setLocalMuted] = useTileState('muted', false);

  // Listening goes on while this tile is muted, so it still shows when the driver speaks. A message that
  // has waited more than MAX_DELAY_SEC for its turn is dropped: it would no longer match the picture.
  const listening = useDriverRadio(props.driver);
  const playback = useRadioPlayback(props.driver, { channel: channelName, denoise, enabled: !localMuted, maxDelaySec: MAX_DELAY_SEC });
  const level = useRadioLevel(props.driver);
  const radio = tileState(listening, playback);

  const channelView = useLive((s) => s.audioChannels[channelName]);
  const masterVolume = useLive((s) => s.volume);
  const currentLap = useLive((s) => (s.sessionData.state === 'ready' ? (s.sessionData.lapCount?.current ?? null) : null));
  const clockSec = useLive((s) => s.clock.timeSec);
  const styles = useDriverStyles();

  const [lastSpeech, setLastSpeech] = useState<LastSpeech | null>(null);

  useEffect(() => {
    setLastSpeech(null);
  }, [props.driver]);

  useEffect(() => {
    if (radio.speaking || radio.playing) {
      setLastSpeech({ lap: currentLap, clockSec });
    }
  }, [radio.speaking, radio.playing, currentLap, clockSec]);

  useEffect(() => {
    setLastSpeech((prev) => (prev && clockSec < prev.clockSec - 2 ? null : prev));
  }, [clockSec]);

  const baseSlots = audioChannelSlots(listening, playback);
  useTileHeader({
    ...baseSlots,
    ...(localMuted ? { audio: 'muted' as const } : {}),
  });

  const effectiveMuted = localMuted || radio.muted;
  const badge = statusBadge(radio, localMuted);
  const lit = litSegments(level.voiceRms, level.speechProb, radio.speaking, radio.playing, SEGMENT_COUNT);
  const footer = radioFooter(radio, channelName, channelView, lastSpeech, localMuted, styles);

  const onToggleMute = () => {
    if (!effectiveMuted) {
      setLocalMuted(true);
      return;
    }
    if (localMuted) setLocalMuted(false);
    if (channelView?.muted) {
      host.audio.setChannelMuted({ channel: channelName, muted: false });
    }
    if (channelView && channelView.volume <= 0) {
      host.audio.setChannelVolume({ channel: channelName, volume: 1 });
    }
    if (masterVolume <= 0) {
      host.audio.toggleMute();
    }
  };

  const activeLitColor = radio.playing && !effectiveMuted ? 'var(--color-ink)' : 'var(--color-dim)';
  const probPct = Math.round(Math.max(0, Math.min(1, level.speechProb)) * 100);

  return (
    <div style={ROOT_STYLE} data-testid="team-radio">
      <div style={TOP_STYLE}>
        <div style={TOP_LEFT_STYLE}>
          <span style={badgeStyle(badge.tone)} data-testid="team-radio-status">
            {badge.text}
          </span>
          <span style={CHANNEL_STYLE} title={`Audio channel: ${channelName}`}>
            ch: {channelName}
          </span>
        </div>
        <div style={CONTROLS_STYLE}>
          <button
            type="button"
            style={toggleButtonStyle(denoise)}
            onClick={() => setDenoise((v) => !v)}
            title={denoise ? 'Denoised team radio voice (DPDFNet2). Click for raw onboard audio.' : 'Raw mono onboard audio. Click for denoised voice.'}
          >
            {denoise ? 'CLEAN' : 'RAW'}
          </button>
          <button
            type="button"
            style={toggleButtonStyle(effectiveMuted)}
            onClick={onToggleMute}
            title={effectiveMuted ? 'Unmute this driver radio' : 'Mute this driver radio'}
          >
            {effectiveMuted ? 'MUTED' : 'MUTE'}
          </button>
        </div>
      </div>

      <div style={METER_WRAP_STYLE}>
        <div style={METER_ROW_STYLE} aria-label="Voice level meter" data-testid="team-radio-meter">
          {SEGMENTS.map((idx) => (
            <div
              key={idx}
              style={{
                flex: 1,
                background: idx < lit ? activeLitColor : 'var(--color-quiet)',
              }}
            />
          ))}
        </div>
        <div style={METER_META_STYLE}>
          <span>{radio.speaking || radio.playing ? 'VOICE' : 'SILENT'}</span>
          <span>{radio.status === 'idle' || radio.status === 'no_onboard' || radio.status === 'over_limit' ? '—' : `${probPct}%`}</span>
        </div>
      </div>

      <div
        style={{
          ...FOOTER_STYLE,
          color: footer.tone === 'error' ? 'var(--color-accent)' : footer.tone === 'ink' ? 'var(--color-ink)' : 'var(--color-dim)',
        }}
        title={footer.text}
        data-testid="team-radio-footer"
      >
        {footer.holderDriver != null ? (
          <>
            {footer.prefix}
            <DriverCode number={footer.holderDriver} variant="bar" strong tone="inherit" />
            {footer.suffix}
          </>
        ) : (
          footer.text
        )}
      </div>
    </div>
  );
}

export default defineComponent({
  name: 'team_radio',
  title: 'Team radio',
  description:
    "Monitors one driver's onboard audio and plays only their team radio (silencing engine noise). Multiple team_radio tiles coordinate on the shared team_radio channel and wait for each other to finish instead of talking over each other.",
  args: Type.Object({
    driver: Driver('Driver whose team radio to monitor and play'),
    channel: Type.Optional(Type.String({ description: 'Audio output channel name for coordination (default: team_radio)' })),
  }),
  size: { aspect: 2.0, min: { width: 300, height: 150 } },
  fit: { width: 420, height: 180 },
  spec: ({ driver, channel }) => {
    const ch = channel?.trim();
    return {
      key: `team_radio:${keyPart(driver)}${ch && ch !== TEAM_RADIO_CHANNEL ? `:${ch}` : ''}`,
      label: 'Team radio',
      drivers: [driver],
    };
  },
  View: TeamRadio,
});
