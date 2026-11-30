/** What the team radio hooks return, and the title bar slots made from it. Kept free of the stream code so it loads anywhere. */
import type { TileHeader } from './tile';

/** What listening to a driver says. */
export interface DriverRadio {
  driver: number | null;
  /**
   * `idle` in a preview or with no session, `no_onboard` when the session has no onboard for the driver,
   * `no_resources` when as many drivers are listened to already as this machine can take,
   * `loading` while the stream connects or the speech models download, then `listening`.
   */
  status: 'idle' | 'no_onboard' | 'no_resources' | 'loading' | 'listening' | 'error';
  /** True while the driver or their engineer is talking. */
  speaking: boolean;
  /** The message in progress, by its id in `radio_utterances`. Null between messages. */
  utterance: string | null;
  error: string | null;
  /** While `loading`: what is loading, and how far a download has got from 0 to 1, when known. */
  loadingDetail: string | null;
  downloadProgress: number | null;
}

/** What playing a driver's radio says. */
export interface RadioPlayback {
  channel: string;
  /** `queued` while another driver holds the channel. */
  state: 'idle' | 'queued' | 'playing';
  /** 1 and up while queued, else null. */
  queuePosition: number | null;
  /** How many seconds behind the picture the message being played started. Null when nothing is playing. */
  delaySec: number | null;
  /** This driver's messages that have yet to play, by their ids, in order: the one waiting for the channel and any said since. */
  waiting: readonly string[];
  /** The master volume is 0, or the channel is muted or at 0. */
  muted: boolean;
}

/**
 * Turns what `useDriverRadio` and `useRadioPlayback` return into the title bar's slots: the status while
 * loading or failed, and whether this tile's radio is heard, waiting or muted. Spread it into
 * `useTileHeader`, as `streamSlots` is for videos.
 */
export function audioChannelSlots(radio?: DriverRadio | null, playback?: RadioPlayback | null): Pick<TileHeader, 'status' | 'audio'> {
  const out: Pick<TileHeader, 'status' | 'audio'> = {};
  if (radio?.status === 'error') out.status = 'error';
  else if (radio?.status === 'loading') out.status = 'load';
  if (playback?.state === 'playing') out.audio = playback.muted ? 'muted' : 'on';
  else if (playback?.state === 'queued') out.audio = playback.muted ? 'muted' : 'queued';
  return out;
}
