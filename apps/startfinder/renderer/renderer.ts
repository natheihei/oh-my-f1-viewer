/**
 * The window: one paused F1 TV video that the main process seeks and photographs, and the list of looks the scan
 * took. The main process drives it through `window.sf`, with `executeJavaScript`.
 */
import shaka from 'shaka-player/dist/shaka-player.compiled-es2021';

/* eslint-disable @typescript-eslint/no-explicit-any */

interface Playback {
  manifestUrl: string;
  licenseUrl: string;
  drmToken?: string;
  fallbackManifestUrl?: string;
  fallbackLicenseUrl?: string;
  fallbackDrmToken?: string;
}

interface StepView {
  n: number;
  call: string;
  why?: string;
  text?: string;
  frames?: { time: string; src: string; picked?: boolean }[];
}

const video = document.getElementById('video') as HTMLVideoElement;
const view = document.getElementById('view') as HTMLDivElement;
const $ = (id: string) => document.getElementById(id) as HTMLElement;

const RETRY = { maxAttempts: 6, baseDelay: 1000, backoffFactor: 2, fuzzFactor: 0.5, timeout: 45_000, stallTimeout: 20_000, connectionTimeout: 20_000 };
const SEEK_TIMEOUT_MS = 30_000;

let player: any = null;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Two animation frames on, or a moment later when the window isn't drawing any, as when it's on a hidden workspace. */
const nextPaint = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    setTimeout(resolve, 250);
  });

async function loadWith(manifestUrl: string, licenseUrl: string, drmToken: string | undefined): Promise<void> {
  player.configure({
    streaming: { bufferingGoal: 4, rebufferingGoal: 0.5, bufferBehind: 4, retryParameters: RETRY },
    manifest: { retryParameters: RETRY },
    // The best picture there is, always: a frame is looked at closely, and nothing is being watched live.
    abr: { enabled: false },
    drm: { retryParameters: RETRY, ...(licenseUrl.trim() ? { servers: { 'com.widevine.alpha': licenseUrl } } : {}) },
  });
  const net = player.getNetworkingEngine();
  net.clearAllRequestFilters();
  net.clearAllResponseFilters();
  const { MANIFEST, LICENSE } = shaka.net.NetworkingEngine.RequestType;
  const headers: Record<string, string> = drmToken ? { Authorization: `Bearer ${drmToken}`, drmtoken: drmToken } : {};
  net.registerRequestFilter((type: number, request: any) => {
    if (type === LICENSE) Object.assign(request.headers, headers);
  });
  if (!licenseUrl.trim()) {
    // Some replays are served in the clear yet still say they're protected.
    net.registerResponseFilter((type: number, response: any) => {
      if (type !== MANIFEST) return;
      const text = new TextDecoder().decode(response.data);
      response.data = new TextEncoder().encode(text.replace(/<ContentProtection[^>]*(?:\/>|>[\s\S]*?<\/ContentProtection>)/gi, '')).buffer;
    });
  }
  console.debug('[player] loading');
  await player.load(manifestUrl, 0);
  console.debug('[player] loaded');
}

/** Loads the stream, paused at the start, on its sharpest picture. */
async function load(playback: Playback): Promise<{ duration: number; fps: number; width: number; height: number }> {
  shaka.polyfill.installAll();
  if (!shaka.Player.isBrowserSupported()) throw new Error('This build cannot play F1 TV streams.');
  player = new shaka.Player();
  await player.attach(video);
  player.addEventListener('error', (evt: any) => console.error('[player]', evt?.detail?.code, evt?.detail?.message ?? ''));
  try {
    await loadWith(playback.manifestUrl, playback.licenseUrl, playback.drmToken);
  } catch (e: any) {
    if (e?.code !== 6001 || !playback.fallbackManifestUrl) throw e;
    await loadWith(playback.fallbackManifestUrl, playback.fallbackLicenseUrl ?? '', playback.fallbackDrmToken);
  }
  const tracks = player.getVariantTracks() as any[];
  const best = [...tracks].sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0))[0];
  if (best) player.selectVariantTrack(best, true);
  video.pause();
  // Wait for the first frame to be decoded: a seek made before that is answered with the frame at the beginning.
  // Not by seeking to the beginning, though: the video is already there, so no `seeked` ever comes, and the wait
  // for one ran its whole 30 s.
  if (video.readyState < 2) {
    await new Promise<void>((resolve) => {
      video.addEventListener('loadeddata', () => resolve(), { once: true });
      setTimeout(resolve, SEEK_TIMEOUT_MS);
    });
  }
  console.debug('[player] ready, readyState', video.readyState);
  const range = player.seekRange();
  return { duration: range.end, fps: best?.frameRate ?? 0, width: best?.width ?? video.videoWidth, height: best?.height ?? video.videoHeight };
}

/**
 * Shows the frame at `t`, and returns the time of the frame that's on screen once it has been painted: the
 * player's own account of it when it gives one (`exact`), else where the video says it is.
 */
async function seek(t: number): Promise<{ time: number; exact: boolean }> {
  const target = Math.max(0, t);
  if (Math.abs(video.currentTime - target) < 1e-4 && video.readyState >= 2 && !video.seeking) {
    await nextPaint();
    return { time: video.currentTime, exact: false };
  }
  let settled = false;
  const presented = new Promise<number | null>((resolve) => {
    const finish = (value: number | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const onFrame = (_now: number, meta: { mediaTime: number }) => {
      if (settled) return;
      // A frame from before the seek can still arrive: only one near the target is the answer.
      if (!video.seeking && Math.abs(meta.mediaTime - target) < 0.25) finish(meta.mediaTime);
      else (video as any).requestVideoFrameCallback(onFrame);
    };
    (video as any).requestVideoFrameCallback(onFrame);
    setTimeout(() => finish(null), SEEK_TIMEOUT_MS);
  });
  const seeked = new Promise<void>((resolve) => {
    const done = () => {
      video.removeEventListener('seeked', done);
      resolve();
    };
    video.addEventListener('seeked', done);
    setTimeout(done, SEEK_TIMEOUT_MS);
  });
  video.currentTime = target;
  await seeked;
  // Once the seek has landed the frame follows at once, or not at all when the same frame was already up.
  const mediaTime = await Promise.race([presented, sleep(1500).then(() => null)]);
  settled = true;
  await nextPaint();
  return { time: mediaTime ?? video.currentTime, exact: mediaTime != null };
}

function viewRect(): { x: number; y: number; width: number; height: number } {
  const r = view.getBoundingClientRect();
  return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
}

const stepEls = new Map<number, HTMLLIElement>();

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/** Adds a step to the list, or redraws the one with the same number. */
function step(s: StepView): void {
  let li = stepEls.get(s.n);
  if (!li) {
    li = document.createElement('li');
    stepEls.set(s.n, li);
    $('steps').append(li);
  }
  li.replaceChildren();
  const head = el('div', 'step-head');
  head.append(el('span', 'step-n', String(s.n)), el('span', 'step-call', s.call));
  li.append(head);
  if (s.why) li.append(el('p', 'step-why', s.why));
  if (s.text) li.append(el('p', 'step-text', s.text));
  if (s.frames?.length) {
    const thumbs = el('div', 'thumbs');
    for (const f of s.frames) {
      const figure = el('figure', f.picked ? 'picked' : '');
      const img = document.createElement('img');
      img.src = f.src;
      figure.append(img, el('figcaption', '', f.time));
      thumbs.append(figure);
    }
    li.append(thumbs);
  }
  li.scrollIntoView({ block: 'end' });
}

(window as any).sf = {
  load,
  seek,
  viewRect,
  step,
  title: (text: string) => {
    $('title').textContent = text;
    document.title = `startfinder: ${text}`;
  },
  status: (text: string) => {
    $('status').textContent = text;
  },
  spend: (text: string) => {
    $('spend').textContent = text;
  },
  result: (text: string, failed = false) => {
    const node = $('result');
    node.hidden = false;
    node.className = failed ? 'failed' : '';
    node.textContent = text;
  },
};
