/**
 * startfinder: opens an F1 TV replay of a race or a sprint in a window and looks at its frames until it has found
 * the start: lights out, or the green light behind a safety car. It runs in Electron because the streams are
 * protected: only the player can show a frame. See startfinder/README.md.
 */
import { app, BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, USAGE, type Args } from './lib/args';
import { configDir, resolveEnv } from './lib/config';
import { findReplay, play, signIn, startDrm, type Replay } from './lib/f1tv';
import { clock, FrameSource } from './lib/frames';
import { findStart } from './lib/run';

/* eslint-disable @typescript-eslint/no-require-imports */
const widevine = require('../electron/vendor/f1ov/widevine');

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

async function run(win: BrowserWindow): Promise<number> {
  await win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  await say(win, 'Signing in to F1 TV…');
  await signIn(config, env);
  await say(win, 'Finding the replay…');
  const replay: Replay = await findReplay(args);
  await page(win, `window.sf.title(${JSON.stringify(replay.title)})`);
  log(`replay ${replay.contentId}: ${replay.title} (${replay.type}), session key ${replay.sessionKey ?? 'unknown'}, feed ${replay.channel.label}`);

  const outRoot = path.resolve(args.out ?? path.join(__dirname, '..', '..', 'startfinder', 'dist'));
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
  return result.found ? 0 : 1;
}

app
  .whenReady()
  .then(async () => {
    startDrm();
    const win = createWindow();
    let code = 1;
    try {
      code = await run(win);
    } catch (e) {
      const message = (e as Error)?.message ?? String(e);
      console.error('[startfinder] failed:', (e as Error)?.stack ?? e);
      await page(win, `window.sf.result(${JSON.stringify(message)}, true)`).catch(() => {});
    }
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

app.on('window-all-closed', () => app.quit());
