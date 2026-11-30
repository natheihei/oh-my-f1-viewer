/**
 * Shared F1 TV catalog & playback domain types used by `@omfv/f1tv`, `apps/desktop`, and `apps/startfinder`.
 */

export type SessionType =
  | 'race'
  | 'qualifying'
  | 'sprint'
  | 'sprint-qualifying'
  | 'practice'
  | 'show'
  | 'other';

export type ChannelKind = 'main' | 'onboard' | 'data' | 'tracker' | 'other';

export interface SeasonInfo {
  year: number;
  pageId: number;
}

export interface EventInfo {
  /** F1 TV page id, used to list the event's sessions. */
  pageId: number;
  name: string;
  /** Short, human name such as "Mexico City Grand Prix" when F1 TV provides one. */
  shortName: string;
  round: number;
  startMs: number;
  endMs: number;
  isTest: boolean;
}

export interface SessionInfo {
  contentId: number;
  title: string;
  type: SessionType;
  year: number;
  startMs: number | null;
  endMs: number | null;
  meetingKey: string | null;
  sessionKey: string | null;
  hasOnboards: boolean;
  series: string;
  /** 'replay' is watchable from the start, 'live' is on air now, 'upcoming' can't be played yet. */
  status: 'replay' | 'live' | 'upcoming';
}

export interface LiveItem {
  contentId: number;
  title: string;
  /** From the title, as for a listed session. */
  type?: SessionType;
  meetingKey?: string;
  sessionKey?: string;
}

export interface Channel {
  /** Stable within a session: `${contentId}:${channelId ?? 0}`. */
  id: string;
  contentId: number;
  channelId?: number;
  kind: ChannelKind;
  /** Display label: driver code for onboards (HAM), otherwise the channel name. */
  label: string;
  title: string;
  driverName?: string;
  driverCode?: string;
  team?: string;
  number?: number;
}

export interface PlaybackInfo {
  manifestUrl: string;
  licenseUrl: string;
  drmToken?: string;
  streamType?: string;
  fallbackManifestUrl?: string;
  fallbackLicenseUrl?: string;
  fallbackDrmToken?: string;
  fallbackStreamType?: string;
  contentId?: number;
  channelId?: number;
}
