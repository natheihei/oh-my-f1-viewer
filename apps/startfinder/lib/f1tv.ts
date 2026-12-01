/**
 * F1 TV for startfinder, on the modules the app uses (electron/vendor/f1ov): sign in with startfinder's own
 * saved token (auth.ts), find the replay, and get what the player needs to play it. Main process only.
 */
import { session as electronSession } from 'electron';
import { classifySessionType, listChannels, listEvents, listSessions } from '@omfv/f1tv/catalog';
import { resolveToken } from './auth';
import {
  enumerateReplays,
  formula1Sessions,
  matchesSessionFilter,
  type CatalogClient,
  type CatalogReplay,
  type ReplayFilter,
} from './batch';
import type { Channel, PlaybackInfo, SeasonInfo, SessionInfo } from '@omfv/contracts/f1tv';
import type { Args } from './args';

export type { CatalogClient, CatalogReplay, ReplayFilter } from './batch';
export { isSupportedSessionType, matchesEventFilter, matchesSessionFilter, SUPPORTED_SESSION_TYPES } from './batch';

/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-explicit-any */
const f1tv = require('@omfv/f1tv/f1ov/f1tv-bridge');
const widevine = require('@omfv/f1tv/f1ov/widevine');
const licenseProxy = require('@omfv/f1tv/f1ov/licenseProxy');
const sessionState = require('@omfv/f1tv/f1ov/session');
const vendorCatalog = require('@omfv/f1tv/f1ov/f1tvCatalog');
const { hasFormula1Host, rendererPlayback } = require('@omfv/f1tv/f1ov/util');

/** The replay a run is about. */
export interface Replay {
  contentId: number;
  title: string;
  /** What kind of session it is. */
  type: SessionInfo['type'];
  year: number | null;
  event: string | null;
  meetingKey: string | null;
  sessionKey: string | null;
  /** The feed that's watched: the international one. */
  channel: Channel;
}

/**
 * Signs in with the F1 TV token `npm run login` saved (or OMFV_F1TV_TOKEN). Nothing is written back:
 * the token lives in this process only.
 */
export async function signIn(config: string, env: NodeJS.ProcessEnv): Promise<void> {
  const auth = resolveToken(config, env);
  if (!auth.token) throw new Error(`Not signed in to F1 TV. Run "npm run login" first (looked in ${auth.tokenPath}).`);
  if (auth.expired) throw new Error('The F1 TV sign-in has expired. Run "npm run login" again.');
  const { subscriptionToken } = f1tv.loginWithToken(auth.token);
  await sessionState.initClientWithRetry(subscriptionToken);
  sessionState.memSession.accessToken = subscriptionToken;
}

/** Starts what playing a protected stream needs. Call once the app is ready. */
export function startDrm(): void {
  void widevine.whenCdmReady();
  licenseProxy.startLicenseProxy();
  licenseProxy.installWebRequestHooks();
}

/**
 * Enumerates F1 TV replay sessions matching the given filters (defaults to all supported Formula 1 sessions
 * from FIRST_SUPPORTED_YEAR onward, excluding pre-season tests, shows, live, and upcoming sessions).
 */
export async function listReplays(
  filter: ReplayFilter = {},
  deps: { client?: CatalogClient; log?: (...parts: unknown[]) => void } = {},
): Promise<CatalogReplay[]> {
  const client: CatalogClient = deps.client ?? {
    getVodSeasons: () => f1tv.getVodSeasons(),
    listEvents: (pageId) => listEvents(pageId),
    listSessions: (pageId, year) => listSessions(pageId, year),
  };
  return enumerateReplays(client, filter, deps.log);
}

/** Resolves the main feed channel for a catalog replay right before loading its stream. */
export async function resolveReplayChannel(item: CatalogReplay): Promise<Replay> {
  const channels = await listChannels(item.contentId);
  const channel = channels.find((c) => c.kind === 'main');
  if (!channel) throw new Error(`${item.title} (${item.contentId}) has no main feed.`);
  return {
    contentId: item.contentId,
    title: item.title,
    type: item.type,
    year: item.year,
    event: item.event,
    meetingKey: item.meetingKey,
    sessionKey: item.sessionKey,
    channel,
  };
}

/** Finds the replay the arguments name: a content id, or a season, part of an event's name and a session. */
export async function findReplay(args: Args): Promise<Replay> {
  let found: SessionInfo | null = null;
  let eventName: string | null = null;
  const year = args.year ?? new Date().getUTCFullYear();
  if (args.event) {
    const seasons: SeasonInfo[] = await f1tv.getVodSeasons();
    const season = seasons.find((s) => s.year === year);
    if (!season) throw new Error(`F1 TV lists no ${year} season.`);
    const events = await listEvents(season.pageId);
    const wanted = args.event.toLowerCase();
    // By the short name first: the full one carries the title sponsor, and "qatar" is an airline too.
    const real = events.filter((e) => !e.isTest);
    const event = real.find((e) => e.shortName.toLowerCase().includes(wanted)) ?? real.find((e) => e.name.toLowerCase().includes(wanted));
    if (!event) throw new Error(`No ${year} event matches "${args.event}". There are: ${events.map((e) => e.shortName).join(', ')}.`);
    eventName = event.shortName;
    const sessions = await listSessions(event.pageId, year);
    const f1 = formula1Sessions(sessions);
    found = f1.find((s) => matchesSessionFilter(args.session, s)) ?? null;
    if (!found) throw new Error(`${event.shortName} ${year} has no ${args.session}. It has: ${f1.map((s) => s.title).join(', ')}.`);
    if (found.status === 'upcoming') throw new Error(`${found.title} hasn't been run yet.`);
  }
  const contentId = found?.contentId ?? args.contentId;
  if (contentId == null) throw new Error('Say which replay: --event with --year and --session, or --content-id.');
  let title = found?.title ?? `Replay ${contentId}`;
  let type: SessionInfo['type'] = found?.type ?? 'other';
  if (!found) {
    // A bare content id: its own page says what it is.
    const { container } = await vendorCatalog.getContentVideo(contentId);
    const meta = container?.metadata ?? {};
    title = String(meta.title ?? meta.titleBrief ?? title);
    type = classifySessionType(title);
    eventName = String(meta.emfAttributes?.Meeting_Name ?? meta.emfAttributes?.Global_Meeting_Name ?? '') || null;
  }
  const channels = await listChannels(contentId);
  const channel = channels.find((c) => c.kind === 'main');
  if (!channel) throw new Error(`${title} has no main feed.`);
  return {
    contentId,
    title,
    type,
    year: found?.year ?? args.year,
    event: eventName,
    meetingKey: found?.meetingKey ?? null,
    sessionKey: found?.sessionKey ?? null,
    channel,
  };
}

/** Spacing between CONTENT/PLAY calls: bursts trigger CloudFront "too much traffic" blocks. */
const CONTENT_PLAY_DELAY_MS = 450;
let playQueue: Promise<unknown> = Promise.resolve();

async function playOnce(channel: Channel): Promise<PlaybackInfo> {
  await widevine.whenCdmReady();
  const result: any = await f1tv.contentPlay(channel.contentId, channel.channelId);
  f1tv.setPlaybackEntitlementOverride(result?.licenseEntitlementToken || null);
  if (result?.playToken) {
    for (const url of ['https://f1tv.formula1.com', 'https://ott-video-fer-cf.formula1.com', 'https://ott-video-cf.formula1.com']) {
      await electronSession.defaultSession.cookies.set({ url, name: 'playToken', value: result.playToken, path: '/' }).catch(() => {});
    }
  }
  let proxied = false;
  if (result?.licenseUrl?.startsWith('https://') && hasFormula1Host(result.licenseUrl)) {
    const key = licenseProxy.buildStreamKey(result.contentId ?? channel.contentId, result.channelId ?? channel.channelId);
    const proxyUrl = licenseProxy.registerLicenseStream(key, result);
    if (proxyUrl) {
      result.licenseUrl = proxyUrl;
      proxied = true;
    }
  }
  return rendererPlayback(result, proxied) as PlaybackInfo;
}

/** What the player needs to play a channel, with its license requests going through the app's own proxy. */
export function play(channel: Channel): Promise<PlaybackInfo> {
  const job = playQueue.catch(() => null).then(() => playOnce(channel));
  const wait = () => new Promise<void>((r) => setTimeout(r, CONTENT_PLAY_DELAY_MS));
  playQueue = job.then(wait, wait);
  return job;
}
