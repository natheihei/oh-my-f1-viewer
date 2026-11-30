/**
 * F1 TV for startfinder, on the modules the app uses (electron/vendor/f1ov): sign in with startfinder's own
 * saved token (auth.ts), find the replay, and get what the player needs to play it. Main process only.
 */
import { session as electronSession } from 'electron';
import { classifySessionType, listChannels, listEvents, listSessions } from '../../electron/f1tv/catalog';
import { resolveToken } from './auth';
import type { Channel, PlaybackInfo, SeasonInfo, SessionInfo } from '../../shared/api';
import type { Args, SessionChoice } from './args';

/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-explicit-any */
const f1tv = require('../../electron/vendor/f1ov/f1tv-bridge');
const widevine = require('../../electron/vendor/f1ov/widevine');
const licenseProxy = require('../../electron/vendor/f1ov/licenseProxy');
const sessionState = require('../../electron/vendor/f1ov/session');
const vendorCatalog = require('../../electron/vendor/f1ov/f1tvCatalog');
const { hasFormula1Host, rendererPlayback } = require('../../electron/vendor/f1ov/util');

/** The replay a run is about. */
export interface Replay {
  contentId: number;
  title: string;
  /** What kind of session it is. Only a race or a sprint has a start that is looked for. */
  type: SessionInfo['type'];
  year: number | null;
  event: string | null;
  meetingKey: string | null;
  sessionKey: string | null;
  /** The feed that's watched: the international one. */
  channel: Channel;
}

/**
 * Signs in with the F1 TV token `npm run startfinder:login` saved (or OMFV_F1TV_TOKEN). Nothing is written back:
 * the token lives in this process only.
 */
export async function signIn(config: string, env: NodeJS.ProcessEnv): Promise<void> {
  const auth = resolveToken(config, env);
  if (!auth.token) throw new Error(`Not signed in to F1 TV. Run "npm run startfinder:login" first (looked in ${auth.tokenPath}).`);
  if (auth.expired) throw new Error('The F1 TV sign-in has expired. Run "npm run startfinder:login" again.');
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

function matches(choice: SessionChoice, s: SessionInfo): boolean {
  const practice = choice.match(/^practice(\d)$/);
  if (practice) return s.type === 'practice' && new RegExp(`(practice|fp)\\s*${practice[1]}\\b`, 'i').test(s.title);
  return s.type === choice;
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
    // Formula 1's own, not a support race's, unless the listing names no series at all.
    const f1 = sessions.some((s) => s.series === 'FORMULA 1') ? sessions.filter((s) => s.series === 'FORMULA 1') : sessions;
    found = f1.find((s) => matches(args.session, s)) ?? null;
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

/** What the player needs to play a channel, with its license requests going through the app's own proxy. */
export async function play(channel: Channel): Promise<PlaybackInfo> {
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
