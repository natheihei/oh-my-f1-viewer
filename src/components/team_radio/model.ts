/**
 * Pure formatting and view-model helpers for the `team_radio` component.
 * Kept pure and side-effect-free so they are easy to unit-test and fork.
 */
import type { AudioChannelView, DriverRadio, DriverStyle, RadioPlayback } from 'omfv';

/** What the tile shows, put together from listening (`useDriverRadio`) and playing (`useRadioPlayback`). */
export interface DriverRadioState {
  status: 'idle' | 'no_onboard' | 'downloading' | 'connecting' | 'listening' | 'over_limit' | 'error';
  downloadProgress: number | null;
  statusDetail: string | null;
  error: string | null;
  speaking: boolean;
  playing: boolean;
  queued: boolean;
  queuePosition: number | null;
  muted: boolean;
}

export function tileState(radio: DriverRadio, playback: RadioPlayback): DriverRadioState {
  const downloading = radio.loadingDetail != null || radio.downloadProgress != null;
  return {
    status: radio.status === 'loading' ? (downloading ? 'downloading' : 'connecting') : radio.status,
    downloadProgress: radio.downloadProgress,
    statusDetail: radio.loadingDetail,
    error: radio.error,
    speaking: radio.speaking,
    playing: playback.state === 'playing',
    queued: playback.state === 'queued',
    queuePosition: playback.queuePosition,
    muted: playback.muted,
  };
}

export interface LastSpeech {
  lap: number | null;
  clockSec: number;
}

export type RadioBadgeTone = 'active' | 'emphasis' | 'muted' | 'error';

export interface RadioStatusBadge {
  text: string;
  tone: RadioBadgeTone;
}

export interface RadioFooterInfo {
  text: string;
  /** Optional driver car number when naming who holds the channel. */
  holderDriver: number | null;
  /** Text prefix before the driver code (e.g. "Waiting for "). */
  prefix?: string;
  /** Text suffix after the driver code (e.g. " · #2 in queue"). */
  suffix?: string;
  tone: 'ink' | 'dim' | 'error';
}

/** Formats a session clock time in seconds as HH:MM:SS (or MM:SS under an hour). */
export function formatClockSec(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${String(h).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Formats download progress (0..1) as an integer percentage, or null if unknown. */
export function formatProgressPct(progress: number | null): number | null {
  if (progress == null || !Number.isFinite(progress)) return null;
  return Math.max(0, Math.min(100, Math.round(progress * 100)));
}

/** Status badge for the top strip of a `team_radio` tile. */
export function statusBadge(state: DriverRadioState, localMuted: boolean): RadioStatusBadge {
  const muted = localMuted || state.muted;
  if (state.status === 'error') return { text: 'ERROR', tone: 'error' };
  if (state.status === 'no_onboard') return { text: 'NO ONBOARD', tone: 'muted' };
  if (state.status === 'over_limit') return { text: 'OVER LIMIT', tone: 'muted' };
  if (state.status === 'idle') return { text: 'IDLE', tone: 'muted' };
  if (state.status === 'downloading') {
    const pct = formatProgressPct(state.downloadProgress);
    return { text: pct != null ? `DOWNLOADING ${pct}%` : 'DOWNLOADING', tone: 'muted' };
  }
  if (state.status === 'connecting') return { text: 'CONNECTING', tone: 'muted' };
  if (state.playing) return muted ? { text: 'MUTED', tone: 'emphasis' } : { text: 'ON AIR', tone: 'active' };
  if (state.queued) {
    const pos = state.queuePosition != null && state.queuePosition > 0 ? state.queuePosition : 1;
    return { text: `QUEUED #${pos}`, tone: 'emphasis' };
  }
  if (state.speaking) return { text: 'SPEAKING', tone: muted ? 'emphasis' : 'active' };
  return { text: 'LISTENING', tone: 'muted' };
}

/**
 * Computes how many of `count` meter segments should be lit (0..count).
 * Keeps engine noise flat/quiet while giving crisp voice response when the driver talks.
 */
export function litSegments(
  voiceRms: number,
  speechProb: number,
  speaking: boolean,
  playing: boolean,
  count = 24,
): number {
  if (count <= 0) return 0;
  const rms = Number.isFinite(voiceRms) ? Math.max(0, voiceRms) : 0;
  const prob = Number.isFinite(speechProb) ? Math.max(0, Math.min(1, speechProb)) : 0;

  if (!speaking && !playing) {
    // Stay completely flat on background engine noise; only show a 1–2 bar hint on rising speech prob.
    if (prob < 0.35) return 0;
    const hint = ((prob - 0.35) / 0.65) * 0.15;
    return Math.min(count, Math.round(hint * count));
  }

  // Perceptual curve: denoised speech RMS usually sits in 0.02..0.30.
  const rmsLevel = Math.min(1, Math.pow(rms / 0.25, 0.55));
  const combined = Math.max(rmsLevel, prob * 0.35);
  return Math.max(1, Math.min(count, Math.round(combined * count)));
}

/** Finds a driver's car number from a channel lease label (e.g. "HAM" -> 44) if present in roster styles. */
export function driverNumberForLabel(label: string | undefined, styles: Map<number, DriverStyle>): number | null {
  if (!label) return null;
  const trimmed = label.trim();
  if (!trimmed) return null;
  const upper = trimmed.toUpperCase();
  for (const style of styles.values()) {
    if (style.code.toUpperCase() === upper) return style.number;
  }
  const asNum = Number(trimmed);
  if (Number.isInteger(asNum) && styles.has(asNum)) return asNum;
  return null;
}

/** Footer status line describing channel state, queue holder, or last transmission. */
export function radioFooter(
  state: DriverRadioState,
  channelName: string,
  channelView: AudioChannelView | undefined,
  lastSpeech: LastSpeech | null,
  localMuted: boolean,
  styles: Map<number, DriverStyle>,
): RadioFooterInfo {
  const muted = localMuted || state.muted;

  if (state.status === 'error') {
    return { text: state.error || 'Radio monitor error', holderDriver: null, tone: 'error' };
  }
  if (state.status === 'no_onboard') {
    return { text: 'No onboard audio feed for this driver', holderDriver: null, tone: 'dim' };
  }
  if (state.status === 'over_limit') {
    return { text: 'Too many drivers listened to · close another radio tile', holderDriver: null, tone: 'dim' };
  }
  if (state.status === 'idle') {
    return { text: 'Monitors team radio · silences engine noise', holderDriver: null, tone: 'dim' };
  }
  if (state.status === 'downloading') {
    const pct = formatProgressPct(state.downloadProgress);
    const detail = state.statusDetail || (pct != null ? `Downloading radio model (${pct}%)` : 'Downloading radio model…');
    return { text: detail, holderDriver: null, tone: 'dim' };
  }
  if (state.status === 'connecting') {
    return { text: 'Connecting onboard audio stream…', holderDriver: null, tone: 'dim' };
  }

  if (state.queued) {
    const pos = state.queuePosition != null && state.queuePosition > 0 ? state.queuePosition : 1;
    const holderLabel = channelView?.active?.label;
    const holderDriver = channelView?.active?.drivers?.[0] ?? driverNumberForLabel(holderLabel, styles);
    if (holderDriver != null) {
      return {
        text: `Waiting for ${holderLabel} · #${pos} in queue`,
        holderDriver,
        prefix: 'Waiting for ',
        suffix: ` · #${pos} in queue`,
        tone: 'ink',
      };
    }
    return {
      text: `Waiting for ${holderLabel || 'another driver'} · #${pos} in queue`,
      holderDriver: null,
      tone: 'ink',
    };
  }

  if (state.playing) {
    const waiting = channelView?.queue.length ?? 0;
    const parts = [`Playing on ${channelName}`];
    if (waiting > 0) parts.push(`${waiting} waiting`);
    if (muted) parts.push('muted');
    return { text: parts.join(' · '), holderDriver: null, tone: muted ? 'dim' : 'ink' };
  }

  if (state.speaking) {
    return {
      text: muted ? 'Speech detected · muted' : 'Speech detected…',
      holderDriver: null,
      tone: muted ? 'dim' : 'ink',
    };
  }

  if (lastSpeech) {
    const when = lastSpeech.lap != null ? `L${lastSpeech.lap}` : formatClockSec(lastSpeech.clockSec);
    return {
      text: muted ? `Last radio · ${when} · muted` : `Last radio · ${when}`,
      holderDriver: null,
      tone: 'dim',
    };
  }

  return {
    text: muted ? 'Listening for speech · muted' : 'Listening for speech…',
    holderDriver: null,
    tone: 'dim',
  };
}
