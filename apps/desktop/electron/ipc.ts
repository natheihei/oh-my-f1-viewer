/** Wires every ipcMain handler `window.omfv` talks to. Glue over the other main-process modules. */
import { app, ipcMain, session, shell, type IpcMainInvokeEvent } from 'electron';
import { randomUUID } from 'node:crypto';
import type { AgentMode, F1TvStatus, LiveItem } from '../shared/api';
import type { PlaceHealth } from '../shared/health';
import { getMainAppUrl, getMainWindow, sendToRenderer } from './windows';
import { classifySessionType, listChannels, listEvents, listSessions, listUpcoming } from '@omfv/f1tv/catalog';
import { agent } from './agent/agent';
import { appSettings, setUiState, uiState } from './settings';
import type { Mods } from './mods';
import { TimingDb } from './timingdb';
import { fetchLiveManifest, fetchLiveStreamBackfill, resolveLiveServerUrl } from './timingdb/live-backfill';
import type { PictureResult } from '../shared/mods';
import { circuitUrl } from './timingdb/circuit';
import { startUrl } from './timingdb/published-start';
import { localToUtc } from '@omfv/timingdb';
import { HELP_LINKS, releaseName, RELEASES_URL, SITE_URL, type AppVersion } from '../shared/release';
import { installUpdate, updateState } from './updates';
import { telemetry, track } from './telemetry';
import type { RadioService } from './radio';
import type { RadioPushAudioArgs, RadioStartStreamArgs } from '../shared/radio';

/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-explicit-any */
const f1tv = require('@omfv/f1tv/f1ov/f1tv-bridge');
const livetiming = require('@omfv/f1tv/f1ov/livetiming');
const sessionState = require('@omfv/f1tv/f1ov/session');
const widevine = require('@omfv/f1tv/f1ov/widevine');
const licenseProxy = require('@omfv/f1tv/f1ov/licenseProxy');
const { openLoginWindow } = require('@omfv/f1tv/f1ov/loginWindow');
const { hasFormula1Host, toPositiveInt, rendererPlayback } = require('@omfv/f1tv/f1ov/util');
const { isAppNavigation } = require('@omfv/f1tv/f1ov/navigationPolicy');

const { memSession } = sessionState;

/** Only the app's own document may use the bridge. */
function isTrusted(evt: { senderFrame?: { url?: string } | null }): boolean {
  const url = evt?.senderFrame?.url;
  return !!url && isAppNavigation(url, getMainAppUrl());
}

function handle(channel: string, fn: (evt: IpcMainInvokeEvent, ...args: any[]) => unknown): void {
  ipcMain.handle(channel, (evt, ...args) => {
    if (!isTrusted(evt)) {
      console.warn('[ipc] rejected', channel, 'from untrusted sender');
      throw new Error('Untrusted sender');
    }
    return fn(evt, ...args);
  });
}

const agentMode = (mode: unknown): AgentMode => (mode === 'build' || mode === 'pick' ? mode : 'view');

/** Answers the renderer owes the main process, by the id they were asked with. */
const waiting = new Map<string, (answer: unknown) => void>();

/**
 * Asks the renderer something and waits for its answer, sent back with the id. `fallback` when there's no
 * window, or it doesn't answer within `ms`.
 */
function askRenderer<T>(channel: string, payload: (id: string) => unknown, ms: number, fallback: T): Promise<T> {
  const win = getMainWindow();
  if (!win || win.isDestroyed()) return Promise.resolve(fallback);
  return new Promise((resolve) => {
    const id = randomUUID();
    const timer = setTimeout(() => {
      waiting.delete(id);
      resolve(fallback);
    }, ms);
    waiting.set(id, (answer) => {
      clearTimeout(timer);
      waiting.delete(id);
      resolve(answer as T);
    });
    sendToRenderer(channel, payload(id));
  });
}

/** A renderer's answer to askRenderer. */
function answered(id: unknown, answer: unknown): void {
  waiting.get(String(id))?.(answer);
}

/**
 * How every tile and draft is drawing, as the renderer reports it once each has drawn with its latest
 * code. For the build agent. Null when there's no window, or it didn't answer.
 */
const healthOfScreen = (): Promise<PlaceHealth[] | null> => askRenderer('mods:healthAsk', (id) => id, 3000, null);

/**
 * A PNG of a component as it shows now: its tile if it has one, else its draft in the strip. For the build
 * agent, which may see the session anyway. Null when it's on neither. The renderer takes it with Element
 * Capture (src/host/picture.ts), so the palette floating over a tile isn't in it. Throws when it couldn't.
 */
async function pictureOf(type: string): Promise<Buffer | null> {
  const result = await askRenderer<PictureResult>('mods:pictureAsk', (id) => ({ id, type }), 10_000, { error: "The window didn't answer." });
  if ('error' in result) throw new Error(`Couldn't take a picture of ${type}: ${result.error}`);
  return result.png ? Buffer.from(result.png) : null;
}

function f1Status(): F1TvStatus {
  return { signedIn: !!memSession.accessToken, ready: !!f1tv.isClientReady };
}

/** The saved session restores in the background at startup, so a request can arrive before it's done. */
async function ensureF1Client(): Promise<void> {
  if (f1tv.isClientReady) return;
  if (!memSession.accessToken) throw new Error('Not signed in to F1 TV. Run /login-f1tv.');
  await sessionState.refreshSessionBeforePlayback();
}

/** Spacing between CONTENT/PLAY calls: bursts trigger CloudFront "too much traffic" blocks. */
const CONTENT_PLAY_DELAY_MS = 450;
let contentPlayQueue: Promise<unknown> = Promise.resolve();

function queueContentPlay(contentId: number, channelId?: number): Promise<unknown> {
  const job = contentPlayQueue
    .catch(() => null)
    .then(async () => {
      await widevine.whenCdmReady();
      if (!f1tv.isClientReady) await sessionState.refreshSessionBeforePlayback();
      return f1tv.contentPlay(contentId, channelId);
    })
    .then((result: any) => {
      f1tv.setPlaybackEntitlementOverride(result?.licenseEntitlementToken || null);
      if (result?.playToken) {
        const cdnOrigins = [
          'https://f1tv.formula1.com',
          'https://ott-video-fer-cf.formula1.com',
          'https://ott-video-cf.formula1.com',
        ];
        for (const url of cdnOrigins) {
          session.defaultSession.cookies.set({ url, name: 'playToken', value: result.playToken, path: '/' }).catch(() => {});
        }
      }
      let proxied = false;
      if (result?.licenseUrl?.startsWith('https://') && hasFormula1Host(result.licenseUrl)) {
        const key = licenseProxy.buildStreamKey(result.contentId ?? contentId, result.channelId ?? channelId);
        const proxyUrl = licenseProxy.registerLicenseStream(key, result);
        if (proxyUrl) {
          result.licenseUrl = proxyUrl;
          proxied = true;
        }
      }
      return rendererPlayback(result, proxied);
    });
  const spaced = <T,>(v: T) => new Promise<T>((resolve) => setTimeout(() => resolve(v), CONTENT_PLAY_DELAY_MS));
  contentPlayQueue = job.then(
    (result) => spaced(result),
    (err) => spaced(null).then(() => { throw err; }),
  );
  return contentPlayQueue;
}

function createTimingDb(file: string): TimingDb {
  return new TimingDb({
    file,
    fetchFeed: (sessionPath, feed) => livetiming.fetchSessionFeedText(sessionPath, feed),
    fetchSeasonIndex: (year) => livetiming.getIndex(year),
    fetchPage: async (url) => {
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(30_000) });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
      return res.text();
    },
    resolveSession: async (year, query) => {
      const found = await livetiming.resolveSessionPath(year, query);
      if (!found || found.meeting?.Key == null || found.session?.Key == null) return null;
      return {
        path: found.path,
        meetingKey: Number(found.meeting.Key),
        sessionKey: Number(found.session.Key),
        type: found.session.Type ?? null,
        name: found.session.Name ?? null,
        endMs: localToUtc(found.session.EndDate, found.session.GmtOffset),
      };
    },
    listUpcoming: async () => {
      await ensureF1Client();
      const seasons = await f1tv.getVodSeasons();
      const current = seasons.find((s: { year: number }) => s.year === new Date().getUTCFullYear());
      return { upcoming: await listUpcoming(seasons), events: current ? await listEvents(current.pageId) : [] };
    },
    // Our `omfv-refdata` R2 bucket: static circuit JSON, conditional GET with ETag.
    fetchCircuit: async (circuitKey, etag) => {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (etag) headers['If-None-Match'] = etag;
      const res = await fetch(circuitUrl(circuitKey), { headers, signal: AbortSignal.timeout(30_000) });
      if (res.status === 304) return { status: 'not-modified' };
      if (res.status === 404) return { status: 'not-found' };
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { status: 'ok', data: await res.json(), etag: res.headers.get('etag') };
    },
    // The same bucket's start of a video, found by startfinder: conditional GET with ETag.
    fetchStart: async (contentId, etag) => {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (etag) headers['If-None-Match'] = etag;
      const res = await fetch(startUrl(contentId), { headers, signal: AbortSignal.timeout(30_000) });
      if (res.status === 304) return { status: 'not-modified' };
      if (res.status === 404) return { status: 'not-found' };
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { status: 'ok', data: await res.json(), etag: res.headers.get('etag') };
    },
    connectLive: (feeds, onRecord, onStatus) => {
      livetiming
        .connectLiveSocket(
          feeds,
          (feed: string, data: unknown, record: { ts?: string; snapshot?: boolean }) =>
            onRecord({ topic: feed, data, ts: record?.ts, snapshot: record?.snapshot, receivedAt: Date.now() }),
          onStatus,
        )
        .catch((e: Error) => {
          console.warn('[timingdb] live feed:', e?.message);
          onStatus('error');
        });
    },
    disconnectLive: () => livetiming.disconnectLiveSocket(),
    hasLiveBackfill: () => resolveLiveServerUrl(process.env, appSettings()) !== null,
    fetchLiveManifest: (sessionKey, options) => {
      const baseUrl = resolveLiveServerUrl(process.env, appSettings());
      return baseUrl ? fetchLiveManifest(baseUrl, sessionKey, { ...options, clientVersion: app.getVersion() }) : Promise.resolve(null);
    },
    fetchLiveStreamBackfill: (manifest, options) => {
      const baseUrl = resolveLiveServerUrl(process.env, appSettings());
      return baseUrl ? fetchLiveStreamBackfill(baseUrl, manifest, { ...options, clientVersion: app.getVersion() }) : Promise.resolve(null);
    },
    send: sendToRenderer,
  });
}

export function setupIpc(databaseFile: string, mods: Mods, radio?: RadioService): { refreshSchedule(): Promise<void> } {
  const timingDb = createTimingDb(databaseFile);
  radio?.attachIndex(timingDb.radioIndex());

  // --- F1 TV account ---
  handle('f1tv:status', () => f1Status());
  handle('f1tv:login', async () => {
    const token = await openLoginWindow(async (raw: string) => {
      const { subscriptionToken } = f1tv.loginWithToken(raw);
      await sessionState.initClientWithRetry(subscriptionToken);
      return subscriptionToken;
    });
    memSession.accessToken = token;
    await sessionState.persistSession(token);
    void timingDb.refreshSchedule().catch((e: Error) => console.warn('[timingdb] schedule:', e.message));
    return f1Status();
  });
  handle('f1tv:logout', async () => {
    f1tv.clearCatalogCache();
    licenseProxy.clearStreams();
    await sessionState.clearSessionAndCookies();
  });
  sessionState.sessionEvents.on('expired', () => {
    licenseProxy.clearStreams();
    sendToRenderer('f1tv:expired');
  });

  // --- Catalog ---
  handle('f1tv:seasons', async () => {
    await ensureF1Client();
    f1tv.clearCatalogCache();
    return f1tv.getVodSeasons();
  });
  handle('f1tv:events', async (_e, pageId) => {
    await ensureF1Client();
    return listEvents(toPositiveInt(pageId, 'pageId'));
  });
  handle('f1tv:sessions', async (_e, pageId, year) => {
    await ensureF1Client();
    return listSessions(toPositiveInt(pageId, 'pageId'), year ? Number(year) : undefined);
  });
  handle('f1tv:channels', async (_e, contentId) => {
    await ensureF1Client();
    return listChannels(toPositiveInt(contentId, 'contentId'));
  });
  handle('f1tv:liveNow', async () => {
    await ensureF1Client();
    // Typed like a listed session, so a live race is a race to the charts and the capture.
    return (await f1tv.getLiveNow()).map((item: LiveItem) => ({ ...item, type: classifySessionType(item.title) }));
  });
  handle('f1tv:upcoming', async () => {
    await ensureF1Client();
    return listUpcoming(await f1tv.getVodSeasons());
  });

  // --- Playback ---
  handle('f1tv:play', (_e, rawContentId, rawChannelId) => {
    const contentId = toPositiveInt(rawContentId, 'contentId');
    const channelId = rawChannelId == null || rawChannelId === '' ? undefined : toPositiveInt(rawChannelId, 'channelId');
    return queueContentPlay(contentId, channelId);
  });
  handle('f1tv:lastLicenseError', (_e, key) => licenseProxy.getLastLicenseError(key));

  // --- Session database ---
  handle('data:schedule', () => timingDb.schedule());
  handle('data:open', (_e, query, live, contentId) => timingDb.open(query ?? {}, live === true, Number.isFinite(Number(contentId)) ? Number(contentId) : null));
  handle('data:mark', (_e, sessionKey, kind, ms) => timingDb.setMark(Number(sessionKey), kind, ms == null ? null : Number(ms)));
  handle('data:close', () => timingDb.close());
  handle('data:objects', (_e, sessionKey, playheadMs) => timingDb.objects(Number(sessionKey), Number(playheadMs)));
  handle('data:sql', (_e, sessionKey, playheadMs, sql, params) => timingDb.sql(Number(sessionKey), Number(playheadMs), String(sql), Array.isArray(params) ? params : []));

  // --- Which OMFV this is ---
  handle('app:version', (): AppVersion => ({ release: releaseName(app.getVersion()), packaged: app.isPackaged }));
  handle('app:update', () => updateState());
  handle('app:install-update', () => installUpdate());
  // This release's notes, or every release's for a build that isn't one.
  handle('app:whats-new', () => {
    const release = releaseName(app.getVersion());
    return shell.openExternal(release ? `${RELEASES_URL}/tag/app-${release}` : RELEASES_URL);
  });
  handle('app:about', () => shell.openExternal(SITE_URL));
  // Only the places /help names: the renderer says which, never the URL.
  handle('app:open-help', (_e, link) => {
    if (typeof link !== 'string' || !Object.hasOwn(HELP_LINKS, link)) throw new Error(`Unknown help link: ${String(link)}`);
    return shell.openExternal(HELP_LINKS[link as keyof typeof HELP_LINKS]);
  });

  // --- Settings: the renderer's small UI state, in the app's settings file ---
  handle('settings:ui', () => uiState());
  ipcMain.on('settings:setUi', (evt, key, value) => {
    if (isTrusted(evt) && typeof key === 'string') setUiState(key, value);
  });

  // --- Telemetry: anonymous usage counts. See electron/telemetry.ts ---
  handle('telemetry:status', () => telemetry().status());
  handle('telemetry:setEnabled', (_e, enabled) => telemetry().setEnabled(enabled === true));
  handle('telemetry:needsNotice', () => telemetry().needsNotice());
  ipcMain.on('telemetry:noticed', (evt) => {
    if (isTrusted(evt)) telemetry().noticed();
  });
  ipcMain.on('telemetry:track', (evt, event, props) => {
    if (isTrusted(evt)) telemetry().fromRenderer(event, props);
  });

  // --- Agent ---
  handle('ai:status', () => agent.status());
  handle('ai:providers', () => agent.providers());
  handle('ai:connect', (_e, provider, way) => agent.connect(String(provider), way === 'oauth' ? 'oauth' : 'api_key'));
  handle('ai:cancelConnect', () => agent.cancelConnect());
  handle('ai:disconnect', () => agent.disconnect());
  handle('ai:choose', (_e, model, thinking, provider) => agent.choose(String(model), thinking, typeof provider === 'string' ? provider : undefined));
  handle('ai:customModels', () => agent.customModels());
  handle('ai:customModelsDocs', () => agent.openCustomModelsDocs());
  handle('ai:openCustomModels', () => agent.openCustomModels());
  handle('ai:revealCustomModels', () => agent.revealCustomModels());
  agent.watchCustomModels();
  handle('ai:send', (_e, text, context, tools, reference, mode, scope) =>
    agent.send(String(text), String(context ?? ''), Array.isArray(tools) ? tools : [], String(reference ?? ''), agentMode(mode), String(scope ?? mode ?? 'view')),
  );
  handle('ai:endBuild', () => agent.endBuild());
  handle('ai:cancel', () => agent.cancel());
  handle('ai:reset', () => agent.reset());
  ipcMain.on('ai:toolResult', (evt, result) => {
    if (isTrusted(evt)) agent.onToolResult(result);
  });

  // --- Mods ---
  handle('mods:list', () => mods.list());
  ipcMain.on('mods:loaded', (evt, name, version, error) => {
    if (isTrusted(evt)) mods.loaded(String(name), Number(version), error == null ? null : String(error));
  });
  ipcMain.on('mods:log', (evt, name, line) => {
    if (isTrusted(evt) && line && typeof line === 'object') mods.log(String(name), line);
  });

  ipcMain.on('mods:health', (evt, id, places) => {
    if (isTrusted(evt)) answered(id, Array.isArray(places) ? (places as PlaceHealth[]) : null);
  });

  ipcMain.on('mods:picture', (evt, id, result) => {
    if (!isTrusted(evt)) return;
    const png = result?.png;
    answered(id, png instanceof Uint8Array || png === null ? { png } : { error: typeof result?.error === 'string' ? result.error : 'No picture came back.' });
  });

  // --- Build mode ---
  agent.attachMods({
    dir: mods.dir,
    settled: (name) => mods.settled(name),
    logs: (name) => mods.logs(name),
    picture: (name) => pictureOf(name),
    health: () => healthOfScreen(),
    fork: (component, name, title, label) => mods.fork(component, name, title, { label }),
  });
  handle('build:state', () => mods.buildState());
  handle('build:begin', async () => {
    const state = await mods.beginBuild();
    track('build_started');
    return state;
  });
  handle('build:save', async () => {
    const { changes } = await mods.buildState();
    const said = await mods.saveBuild();
    track('build_ended', { how: 'save', mods: changes.length });
    return said;
  });
  handle('build:undo', async () => {
    const undone = await mods.undoBuild();
    track('build_ended', { how: 'undo', mods: undone });
    return undone;
  });

  // --- Driver Team Radio ML ---
  if (radio) {
    handle('radio:status', () => radio.status());
    handle('radio:ensureModels', () => radio.ensureModels());
    handle('radio:startStream', (_e, args: RadioStartStreamArgs) => {
      if (!args || typeof args.key !== 'string') throw new Error('Invalid radio stream args');
      return radio.startStream({
        key: args.key,
        driver: Number(args.driver),
      });
    });
    handle('radio:stopStream', (_e, key) => radio.stopStream(String(key)));
    handle('radio:resetStream', (_e, key) => radio.resetStream(String(key)));
    handle('radio:utteranceAudio', (_e, args) =>
      radio.utteranceAudio({ sessionKey: Number(args?.sessionKey), id: String(args?.id ?? ''), denoise: args?.denoise !== false }),
    );
    ipcMain.on('radio:pushAudio', (evt, rawArgs: RadioPushAudioArgs) => {
      if (!isTrusted(evt) || !rawArgs || typeof rawArgs.key !== 'string' || !rawArgs.pcm) return;
      const pcm =
        rawArgs.pcm instanceof Float32Array
          ? rawArgs.pcm
          : ArrayBuffer.isView(rawArgs.pcm)
            ? new Float32Array(
                (rawArgs.pcm as ArrayBufferView).buffer,
                (rawArgs.pcm as ArrayBufferView).byteOffset,
                Math.floor((rawArgs.pcm as ArrayBufferView).byteLength / 4),
              )
            : null;
      if (!pcm || pcm.length === 0) return;
      radio.pushAudio({
        key: rawArgs.key,
        pcm,
        stereoCorr: typeof rawArgs.stereoCorr === 'number' && Number.isFinite(rawArgs.stereoCorr) ? rawArgs.stereoCorr : 0,
        clockSec: typeof rawArgs.clockSec === 'number' && Number.isFinite(rawArgs.clockSec) ? rawArgs.clockSec : 0,
        playheadMs: typeof rawArgs.playheadMs === 'number' && Number.isFinite(rawArgs.playheadMs) ? rawArgs.playheadMs : null,
        lap: typeof rawArgs.lap === 'number' && Number.isFinite(rawArgs.lap) ? rawArgs.lap : null,
        sessionKey: typeof rawArgs.sessionKey === 'number' && Number.isInteger(rawArgs.sessionKey) ? rawArgs.sessionKey : null,
      });
    });
  }

  return { refreshSchedule: () => timingDb.refreshSchedule() };
}
