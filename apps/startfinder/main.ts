/**
 * startfinder: opens an F1 TV replay of a race or a sprint in a window and looks at its frames until it has found
 * the start: lights out, or the green light behind a safety car. It runs in Electron because the streams are
 * protected: only the player can show a frame. See startfinder/README.md.
 */
import { app, BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, USAGE, type Args } from './lib/args';
import { createR2Client, type R2Client } from '@omfv/r2';
import { formatReplayLabel, planBatch, reconcileStarts, runBatch } from './lib/batch';
import { configDir, defaultOutDir, resolveEnv } from './lib/config';
import { findReplay, listReplays, play, resolveReplayChannel, signIn, startDrm, type CatalogReplay, type Replay } from './lib/f1tv';
import { clock, FrameSource } from './lib/frames';
import { publishStarts, startsBuckets, startsR2Config } from './lib/publish';
import { findStart } from './lib/run';

/* eslint-disable @typescript-eslint/no-require-imports */
const widevine = require('@omfv/f1tv/f1ov/widevine');

/** Every line says how long the run has been going: most of a run is waiting, and this says for what. */
const T0 = Date.now();
const elapsed = () => `+${((Date.now() - T0) / 1000).toFixed(1)}s`;
const log = (...parts: unknown[]) => console.log(`[startfinder ${elapsed()}]`, ...parts);

let args: Args;
try {
  // Electron's own argv: the binary, then the script, then ours.
  args = parseArgs(process.argv.slice(2));
} catch (e) {
  console.error((e as Error).message);
  console.error(USAGE);
  process.exit(2);
}
if (args.help) {
  console.log(USAGE);
  process.exit(0);
}

const config = configDir(args.configDir ?? undefined);
const env = resolveEnv(config);

// With --publish, missing credentials stop the run before it spends anything, not after.
let r2: R2Client | null = null;
if (args.publish) {
  try {
    r2 = createR2Client(startsR2Config(env, config));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
}

/** The starts this run found, which --publish publishes when it ends. */
const found: number[] = [];

async function publishFound(outRoot: string): Promise<boolean> {
  if (!r2) return true;
  if (found.length === 0) {
    log('publish: this run found no start to publish.');
    return true;
  }
  try {
    await publishStarts({ outRoot, contentIds: found, dryRun: false, client: r2, config: startsBuckets(env), log: (...parts) => log('publish:', ...parts) });
    return true;
  } catch (e) {
    console.error('[startfinder] publish failed:', (e as Error).message);
    return false;
  }
}

app.setName('omfv-startfinder');
// A profile of its own, never the app's: only the DRM module is copied from there, to save downloading it again.
if (!app.commandLine.hasSwitch('user-data-dir')) app.setPath('userData', path.join(config, 'profile'));
const userData = app.getPath('userData');
try {
  const ours = path.join(userData, 'WidevineCdm');
  const theirs = path.join(app.getPath('appData'), 'oh-my-f1-viewer', 'WidevineCdm');
  if (!fs.existsSync(ours) && fs.existsSync(theirs)) {
    fs.mkdirSync(userData, { recursive: true });
    fs.cpSync(theirs, ours, { recursive: true });
  }
} catch (e) {
  console.warn('[startfinder] copying the DRM module:', (e as Error).message);
}

process.on('uncaughtException', (e) => console.error('[startfinder] uncaught exception:', e?.stack ?? e));
process.on('unhandledRejection', (e) => console.error('[startfinder] unhandled rejection:', e));

widevine.configureWidevineFromEnv();
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// nvidia-vaapi-driver: zero-copy import of NVDEC frames garbles the picture.
if (process.env.LIBVA_DRIVER_NAME === 'nvidia') app.commandLine.appendSwitch('disable-features', 'AcceleratedVideoDecodeLinuxZeroCopyGL');
if (process.platform === 'linux' && !app.commandLine.hasSwitch('password-store')) app.commandLine.appendSwitch('password-store', 'gnome-libsecret');

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    // The view is the size of a 1080p frame, with the steps beside it and the status under it.
    width: 2400,
    height: 1160,
    useContentSize: true,
    backgroundColor: '#0b0d10',
    title: 'OMFV startfinder',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false, // a capture must not wait for the window to be looked at
      plugins: true, // required for the CDM
      webSecurity: false, // F1 TV's manifests, segments and licenses aren't served for this origin
    },
  });
  // A window nobody is looking at, on another workspace say, stops drawing, and a frame is only ever captured
  // once drawn. Telling the page it has focus keeps it drawing, as an automated browser does.
  try {
    win.webContents.debugger.attach('1.3');
    void win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }).catch((e: Error) => console.warn('[startfinder] focus emulation:', e.message));
  } catch (e) {
    console.warn('[startfinder] focus emulation:', (e as Error).message);
  }
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.on('console-message', (event) => {
    if (event.level === 'warning' || event.level === 'error' || process.env.OMFV_STARTFINDER_DEBUG) console.log(`[window ${elapsed()}] ${event.message}`);
  });
  return win;
}

const page = (win: BrowserWindow, code: string) => win.webContents.executeJavaScript(code, true);
const say = (win: BrowserWindow, text: string) => {
  log(text);
  return page(win, `window.sf.status(${JSON.stringify(text)})`).catch(() => {});
};

/** Debug: writes the frames asked for and says where. */
async function dumpFrames(frames: FrameSource, seconds: number[]): Promise<void> {
  for (const s of seconds) {
    const started = Date.now();
    const frame = await frames.capture(frames.indexAt(s));
    log(`frame ${clock(frame.time)} (${frame.time}s) ${frame.width}x${frame.height} ${frame.jpeg.length} bytes in ${Date.now() - started}ms -> ${frame.file}`);
  }
}

async function createReadyWindow(): Promise<BrowserWindow> {
  const win = createWindow();
  await win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  return win;
}

async function destroyWindow(win: BrowserWindow): Promise<void> {
  if (win.isDestroyed()) return;
  try {
    if (win.webContents.debugger.isAttached()) win.webContents.debugger.detach();
  } catch {
    // ignore detach errors on teardown
  }
  win.destroy();
}

/** Simple async mutex to serialize brief `activate + capturePage` calls across concurrent slots in one window. */
function createMutex(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.catch(() => null).then(fn);
    tail = next;
    return next;
  };
}

async function runSingle(win: BrowserWindow, outRoot: string): Promise<number> {
  await win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  await say(win, 'Signing in to F1 TV…');
  await signIn(config, env);
  await say(win, 'Finding the replay…');
  const replay: Replay = await findReplay(args);
  await page(win, `window.sf.title(${JSON.stringify(replay.title)})`);
  log(`replay ${replay.contentId}: ${replay.title} (${replay.type}), session key ${replay.sessionKey ?? 'unknown'}, feed ${replay.channel.label}`);

  const runDir = path.join(outRoot, 'runs', `${replay.contentId}_${new Date().toISOString().replace(/[:.]/g, '-')}`);
  const frames = new FrameSource(win, path.join(runDir, 'frames'));
  await say(win, 'Loading the stream…');
  await frames.load(await play(replay.channel));
  log(`stream: ${clock(frames.duration, 0)} long, ${frames.fps} fps, ${frames.sourceWidth}x${frames.sourceHeight}`);

  if (args.frames) {
    await dumpFrames(frames, args.frames);
    return 0;
  }
  const result = await findStart({ args, env, config, replay, frames, win, outRoot, runDir, log });
  if (result.found) found.push(result.contentId);
  return result.found ? 0 : 1;
}

async function runBatchMode(outRoot: string): Promise<number> {
  log('Signing in to F1 TV…');
  await signIn(config, env);
  log('Listing matching F1 TV replays…');
  const catalog = await listReplays({ years: args.years, events: args.events, sessions: args.sessions }, { log });
  const existing = reconcileStarts(outRoot, log);
  const plan = planBatch(catalog, existing, { retryNotFound: args.retryNotFound, force: args.force, limit: args.limit });
  log(
    `batch plan: ${plan.total} matched (${plan.skippedFound.length} already found, ${plan.skippedNotFound.length} already not_found, ${plan.pending.length} pending)`,
  );

  if (args.dryRun) {
    for (const item of plan.pending) log(`  pending: ${formatReplayLabel(item)} (${item.type})`);
    return 0;
  }
  if (plan.pending.length === 0) {
    log('batch: nothing to run.');
    return 0;
  }
  if (!env.TYPESAFE_API_KEY) {
    throw new Error(`No Jev key. Put TYPESAFE_API_KEY=… in ${path.join(config, 'config.env')}.`);
  }

  let stopping = false;
  const onSignal = (sig: NodeJS.Signals) => {
    if (stopping) {
      log(`received ${sig} again; exiting immediately`);
      app.exit(130);
      return;
    }
    stopping = true;
    log(`received ${sig}; finishing in-flight replay(s) then stopping (send ${sig} again to exit immediately)`);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  // Reuse one single 2400x1160 BrowserWindow across all concurrent workers: each worker owns its own
  // `<video>` slot inside `#view` so streams load, seek, decode, and query Jev in parallel without
  // spawning extra OS windows (or getting tiled/clipped by a WM).
  const sharedWin: { promise: Promise<BrowserWindow> | null } = { promise: null };
  const getSharedWindow = (): Promise<BrowserWindow> => {
    if (!sharedWin.promise) sharedWin.promise = createReadyWindow();
    return sharedWin.promise;
  };
  const captureLock = args.concurrency > 1 ? createMutex() : undefined;

  interface WorkerSlot {
    win: BrowserWindow;
    slotId: string;
  }

  try {
    const summary = await runBatch<WorkerSlot>({
      pending: plan.pending,
      concurrency: args.concurrency,
      keepOpen: args.keepOpen,
      shouldStop: () => stopping,
      log,
      hooks: {
        createWindow: async (workerId: number) => {
          const win = await getSharedWindow();
          return { win, slotId: String(workerId - 1) };
        },
        resetWindow: async ({ win, slotId }) => {
          if (win.isDestroyed()) throw new Error('Window was destroyed.');
          await page(win, `window.sf.reset(${JSON.stringify(slotId)})`);
        },
        destroyWindow: async ({ win, slotId }) => {
          if (!win.isDestroyed()) {
            await page(win, `window.sf.removeSlot(${JSON.stringify(slotId)})`).catch(() => {});
          }
        },
        runReplay: async (item: CatalogReplay, { win, slotId }: WorkerSlot, workerId: number) => {
          const wlog = (...parts: unknown[]) => (args.concurrency > 1 ? log(`[w${workerId}]`, ...parts) : log(...parts));
          if (args.concurrency === 1) {
            await page(win, `window.sf.title(${JSON.stringify(`${item.year} ${item.event} — ${item.title}`)})`).catch(() => {});
            await page(win, `window.sf.status("Resolving stream…")`).catch(() => {});
          } else {
            await page(win, `window.sf.title(${JSON.stringify(`batch (${args.concurrency} slots)`)})`).catch(() => {});
          }
          const replay = await resolveReplayChannel(item);
          const runDir = path.join(outRoot, 'runs', `${replay.contentId}_${new Date().toISOString().replace(/[:.]/g, '-')}`);
          const frames = new FrameSource(win, path.join(runDir, 'frames'), { slotId, captureLock });
          if (args.concurrency === 1) await page(win, `window.sf.status("Loading the stream…")`).catch(() => {});
          await frames.load(await play(replay.channel));
          wlog(`stream ${replay.contentId}: ${clock(frames.duration, 0)} long, ${frames.fps} fps, ${frames.sourceWidth}x${frames.sourceHeight}`);
          const result = await findStart({ args, env, config, replay, frames, win, outRoot, runDir, log: wlog });
          if (result.found) found.push(result.contentId);
          return result;
        },
      },
    });

    if (sharedWin.promise && !args.keepOpen) {
      const win = await sharedWin.promise.catch(() => null);
      if (win) await destroyWindow(win);
    }

    log(
      `batch done in ${(summary.tookMs / 1000).toFixed(1)}s: attempted=${summary.attempted}, found=${summary.found}, not_found=${summary.notFound}, errors=${summary.errors}, Jev $${summary.cost.usd.toFixed(4)} (${summary.cost.requests} reqs)`,
    );
    if (summary.aborted) log(`batch aborted: ${summary.abortReason}`);
    for (const f of summary.failedItems) log(`  failed: ${f.year} ${f.event} — ${f.title} [${f.contentId}]: ${f.error}`);
    return summary.errors === 0 && !summary.aborted && !stopping ? 0 : 1;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

app
  .whenReady()
  .then(async () => {
    startDrm();
    const outRoot = defaultOutDir(args.out, env);
    let code = 1;
    if (args.batch) {
      try {
        code = await runBatchMode(outRoot);
      } catch (e) {
        console.error('[startfinder] batch failed:', (e as Error)?.stack ?? e);
      }
      // What was found is published even when the batch stopped early: each start stands on its own.
      if (!(await publishFound(outRoot)) && code === 0) code = 1;
      log(`done, exit code ${code}`);
      const open = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
      if (args.keepOpen && open.length > 0) {
        let remaining = open.length;
        for (const w of open) {
          w.on('closed', () => {
            remaining -= 1;
            if (remaining <= 0) app.exit(code);
          });
        }
        return;
      }
      app.exit(code);
      return;
    }

    const win = createWindow();
    try {
      code = await runSingle(win, outRoot);
    } catch (e) {
      const message = (e as Error)?.message ?? String(e);
      console.error('[startfinder] failed:', (e as Error)?.stack ?? e);
      await page(win, `window.sf.result(${JSON.stringify(message)}, true)`).catch(() => {});
    }
    if (!(await publishFound(outRoot)) && code === 0) code = 1;
    log(`done, exit code ${code}`);
    if (args.keepOpen && !win.isDestroyed()) {
      win.on('closed', () => app.exit(code));
      return;
    }
    app.exit(code);
  })
  .catch((e) => {
    console.error('[startfinder] failed to start:', e);
    app.exit(1);
  });

// Keep Electron alive when batch workers destroy and recreate windows or run with 0 windows (e.g. --dry-run).
app.on('window-all-closed', () => {});
