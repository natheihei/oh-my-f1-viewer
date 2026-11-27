// End-to-end verification for OMFV Remote TV Mode + LAN Phone Companion.
// Runs an isolated OMFV desktop instance (via scripts/isolated.mjs, never touching ~/.config/oh-my-f1-viewer
// or /tmp) paired with a separate Playwright mobile Chromium context (390x844, touch enabled).
//
// Usage:
//   TMPDIR="$HOME/.cache/omfv-test-tmp" node scripts/companion-check.mjs [--shots <dir>]
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { openRace, seekToLap, startIsolatedApp } from './isolated.mjs';

function parseArgs(argv) {
  let shotsDir = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--shots' && argv[i + 1]) {
      shotsDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (!argv[i].startsWith('-') && !shotsDir) {
      shotsDir = path.resolve(argv[i]);
    }
  }
  return { shotsDir };
}

const { shotsDir: givenShots } = parseArgs(process.argv.slice(2));
const tmpBase = process.env.TMPDIR && !process.env.TMPDIR.startsWith('/tmp')
  ? process.env.TMPDIR
  : path.join(os.homedir(), '.cache', 'omfv-test-tmp');
mkdirSync(tmpBase, { recursive: true });

const workDir = mkdtempSync(path.join(tmpBase, 'omfv-companion-e2e-'));
const shotsDir = givenShots ?? path.join(workDir, 'shots');
mkdirSync(shotsDir, { recursive: true });

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
  if (!ok) failures += 1;
}

const waitUntil = async (fn, timeoutMs = 15_000, stepMs = 150) => {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn().catch(() => false);
    if (last) return last;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return last;
};

const savedShots = [];
async function saveShot(targetPage, filename, label) {
  const fullPath = path.join(shotsDir, filename);
  await targetPage.screenshot({ path: fullPath });
  savedShots.push({ path: fullPath, label });
  console.log(`shot ${fullPath} (${label})`);
  return fullPath;
}

let app = null;
let mobileBrowser = null;

try {
  console.log(`[companion-check] workDir=${workDir} shotsDir=${shotsDir}`);
  app = await startIsolatedApp(workDir, { name: 'companion-e2e', scale: 1 });
  const { page, userData } = app;

  const consoleErrors = [];
  page.on('pageerror', (e) => consoleErrors.push(`desktop pageerror: ${e.message}`));

  await page.evaluate(async () => {
    const [{ host, read }, { palette, usePalette }, { agentFix }, { useLookAhead, askViewer }, { useSession }, { takePicture }] = await Promise.all([
      import('/src/host/index.ts'),
      import('/src/shell/palette.ts'),
      import('/src/shell/fixes.ts'),
      import('/src/shell/lookAhead.ts'),
      import('/src/data/session.ts'),
      import('/src/host/picture.ts'),
    ]);
    Object.assign(window, { __e2e: { host, read, palette, usePalette, agentFix, useLookAhead, askViewer, useSession, takePicture } });
  });

  // -------------------------------------------------------------------------
  // 1. Desktop `/tv` pairing panel, QR code SVG, and LAN URL
  // -------------------------------------------------------------------------
  await page.locator('[data-testid=palette-input]').fill('/tv');
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-testid=tv-panel]', { timeout: 10_000 });

  const serverReady = await waitUntil(() =>
    page.evaluate(() => {
      const s = window.__e2e.read().companion.server;
      return s.running && s.port != null && s.url && s.qrSvg ? s : null;
    }),
  );
  check('companion server starts and reports status', Boolean(serverReady?.running && serverReady?.port), `port=${serverReady?.port}`);

  const qrSvgBox = await page.locator('[data-testid=tv-qr] svg').boundingBox();
  check('desktop /tv panel renders inline QR SVG', Boolean(qrSvgBox && qrSvgBox.width >= 100 && qrSvgBox.height >= 100), JSON.stringify(qrSvgBox));

  const displayedUrl = (await page.locator('[data-testid=tv-url]').textContent())?.trim() ?? '';
  check('desktop /tv panel displays pairing URL with token', /^http:\/\/.+:\d+\/\?token=[a-f0-9]{64}$/i.test(displayedUrl), displayedUrl.replace(/token=[a-f0-9]+/i, 'token=<redacted>'));
  check('desktop /tv starts with 0 phones connected', /0 phones connected/.test((await page.locator('[data-testid=tv-connected-count]').textContent()) ?? ''));

  const initialWindowState = await waitUntil(() =>
    page.evaluate(() => {
      const w = window.__e2e.read().companion.window;
      return w && w.displays.length > 0 ? w : null;
    }),
  );
  check('desktop /tv panel renders TV Display controls & fullscreen toggle', Boolean(
    initialWindowState &&
      (await page.locator('[data-testid=tv-display-section]').isVisible()) &&
      (await page.locator('[data-testid=tv-fullscreen-toggle]').isVisible()) &&
      (await page.locator('[data-testid=tv-display-list]').isVisible()),
  ), `displays=${initialWindowState?.displays.length ?? 0}`);
  check('keep-awake starts released (awakeHeld: false) before TV Mode', initialWindowState?.awakeHeld === false, `awakeHeld=${initialWindowState?.awakeHeld}`);

  await saveShot(page, '01-desktop-tv-qr-panel.png', 'Desktop /tv panel with QR code and TV Display controls');

  const parsedPairing = new URL(displayedUrl);
  const token = parsedPairing.searchParams.get('token');
  const localOrigin = `http://127.0.0.1:${parsedPairing.port}`;

  // -------------------------------------------------------------------------
  // 2. Security, Public PWA Assets & Auth audit over HTTP + unauthenticated mobile browser
  // -------------------------------------------------------------------------
  const unauthRoot = await fetch(`${localOrigin}/`);
  check('unauthenticated GET / returns 401', unauthRoot.status === 401, `status=${unauthRoot.status}`);
  const unauthApi = await fetch(`${localOrigin}/api/auth`);
  check('unauthenticated GET /api/auth returns 401', unauthApi.status === 401, `status=${unauthApi.status}`);
  const badTokenApi = await fetch(`${localOrigin}/api/auth?token=${'0'.repeat(64)}`);
  check('invalid token GET /api/auth returns 401', badTokenApi.status === 401, `status=${badTokenApi.status}`);
  const unauthMod = await fetch(`${localOrigin}/mods/lap_form/main.js`);
  check('unauthenticated GET /mods/<name>/main.js returns 401', unauthMod.status === 401, `status=${unauthMod.status}`);
  const traversal = await fetch(`${localOrigin}/assets/..%2f..%2fpackage.json`);
  check('path traversal attempt rejected', traversal.status === 401 || traversal.status === 404, `status=${traversal.status}`);

  // Public PWA manifest & icons must be reachable without auth and return valid JSON/PNG/SVG
  const manifestRes = await fetch(`${localOrigin}/manifest.webmanifest`);
  let manifestJson = null;
  if (manifestRes.status === 200) {
    try {
      manifestJson = await manifestRes.json();
    } catch {
      manifestJson = null;
    }
  }
  check(
    'public GET /manifest.webmanifest returns 200 valid JSON without auth',
    manifestRes.status === 200 && Boolean(manifestJson?.name && manifestJson?.display === 'standalone' && Array.isArray(manifestJson?.icons)),
    `status=${manifestRes.status}, name=${manifestJson?.name}`,
  );

  const touchIconRes = await fetch(`${localOrigin}/apple-touch-icon.png`);
  const touchIconBytes = new Uint8Array(await touchIconRes.arrayBuffer());
  const isTouchIconPng =
    touchIconBytes.length > 500 &&
    touchIconBytes[0] === 0x89 &&
    touchIconBytes[1] === 0x50 &&
    touchIconBytes[2] === 0x4e &&
    touchIconBytes[3] === 0x47;
  check(
    'public GET /apple-touch-icon.png returns 200 valid PNG without auth',
    touchIconRes.status === 200 && isTouchIconPng,
    `status=${touchIconRes.status}, bytes=${touchIconBytes.length}`,
  );

  const icon192Res = await fetch(`${localOrigin}/icon-192.png`);
  const icon192Bytes = new Uint8Array(await icon192Res.arrayBuffer());
  const isIcon192Png =
    icon192Bytes.length > 500 &&
    icon192Bytes[0] === 0x89 &&
    icon192Bytes[1] === 0x50 &&
    icon192Bytes[2] === 0x4e &&
    icon192Bytes[3] === 0x47;
  check(
    'public GET /icon-192.png returns 200 valid PNG without auth',
    icon192Res.status === 200 && isIcon192Png,
    `status=${icon192Res.status}, bytes=${icon192Bytes.length}`,
  );

  const iconSvgRes = await fetch(`${localOrigin}/icon.svg`);
  const iconSvgText = await iconSvgRes.text();
  check(
    'public GET /icon.svg returns 200 valid SVG without auth',
    iconSvgRes.status === 200 && /<svg[\s>]/i.test(iconSvgText),
    `status=${iconSvgRes.status}, bytes=${iconSvgText.length}`,
  );

  // Launch separate mobile Playwright Chromium context (390x844, touch enabled).
  const systemBrowser = ['/usr/bin/chromium', '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => existsSync(p));
  try {
    mobileBrowser = await chromium.launch({ headless: true });
  } catch {
    if (!systemBrowser) throw new Error('No Playwright Chromium or system Chromium/Chrome binary found.');
    mobileBrowser = await chromium.launch({ headless: true, executablePath: systemBrowser });
  }
  const mobileCtx = await mobileBrowser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 2,
  });
  const phone = await mobileCtx.newPage();
  phone.on('pageerror', (e) => consoleErrors.push(`phone pageerror: ${e.message}`));

  // Unauthenticated visit -> renders AuthScreen cleanly
  await phone.goto(`${localOrigin}/`, { waitUntil: 'domcontentloaded' });
  await phone.waitForSelector('[data-testid=companion-auth-error]', { timeout: 10_000 });
  check('unauthenticated phone browser renders Pairing / AuthScreen', await phone.locator('[data-testid=companion-auth-error]').isVisible());

  // Invalid token visit -> renders AuthScreen cleanly
  await phone.goto(`${localOrigin}/?token=${'f'.repeat(64)}`, { waitUntil: 'domcontentloaded' });
  await phone.waitForSelector('[data-testid=companion-auth-error]', { timeout: 10_000 });
  check('invalid token phone visit renders AuthScreen', await phone.locator('[data-testid=companion-auth-error]').isVisible());

  // -------------------------------------------------------------------------
  // 3. Pair phone -> Desktop auto-enters Remote TV Mode + zero cred leaks
  // -------------------------------------------------------------------------
  await phone.goto(`${localOrigin}/?token=${encodeURIComponent(token)}`, { waitUntil: 'domcontentloaded' });
  await phone.waitForSelector('[data-testid=companion-app][data-connection=connected]', { timeout: 15_000 });
  check('paired phone connects over WebSocket', true);
  check('phone strips ?token= from address bar after auth', !new URL(phone.url()).searchParams.has('token'), phone.url());

  const tvEntered = await waitUntil(() =>
    page.evaluate(() => ({
      tvMode: document.documentElement.dataset.tvMode,
      paletteCount: document.querySelectorAll('[data-testid=palette]').length,
      connected: window.__e2e.read().companion.server.connectedCount,
      awakeHeld: window.__e2e.read().companion.window.awakeHeld,
      textM: getComputedStyle(document.documentElement).getPropertyValue('--text-m').trim(),
      row: getComputedStyle(document.documentElement).getPropertyValue('--row').trim(),
    })).then((s) => (s.tvMode === 'true' && s.paletteCount === 0 && s.connected === 1 && s.awakeHeld === true ? s : null)),
  );
  check('desktop auto-enters TV Mode and auto-closes /tv panel on phone pair', Boolean(tvEntered), JSON.stringify(tvEntered));
  check('entering TV Mode engages keep-awake (awakeHeld: true)', tvEntered?.awakeHeld === true, `awakeHeld=${tvEntered?.awakeHeld}`);
  check('desktop TV Mode boosts CSS typography scale', tvEntered?.textM === '18px' && tvEntered?.row === '30px', JSON.stringify(tvEntered));

  // Verify zero credential / pairing token leakage over WebSocket
  const wsLeakCheck = await page.evaluate(async (secretToken) => {
    const { buildCompanionSnapshot } = await import('/src/shell/companionBridge.ts');
    const serialized = JSON.stringify(buildCompanionSnapshot());
    return {
      hasCompanionToken: serialized.includes(secretToken),
      hasAccessTokenKey: /"accessToken"|"refreshToken"|"apiKey"|"entitlementToken"|"cookie"|"password"/i.test(serialized),
      lookAheadKeys: Object.keys(buildCompanionSnapshot().lookAhead).sort(),
    };
  }, token);
  check('snapshot contains zero companion token or F1TV/AI credential fields', !wsLeakCheck.hasCompanionToken && !wsLeakCheck.hasAccessTokenKey, JSON.stringify(wsLeakCheck));
  check('lookAhead snapshot exposes only booleans (asking, sessionAllowed)', JSON.stringify(wsLeakCheck.lookAheadKeys) === '["asking","sessionAllowed"]', JSON.stringify(wsLeakCheck.lookAheadKeys));

  // Landing state on phone shows SessionPicker
  check('phone shows SessionPicker before session opens', (await phone.locator('[data-testid=companion-session-picker]').count()) > 0 || (await phone.locator('.c-picker').count()) > 0);

  // -------------------------------------------------------------------------
  // 3b. Desktop 10-foot Remote TV Mode Landing screen verification
  // -------------------------------------------------------------------------
  await page.waitForSelector('[data-testid=landing-tv-header]', { timeout: 30_000 });
  await page.waitForSelector('[data-testid=landing-row]', { timeout: 30_000 });
  await page.waitForTimeout(300);

  const tvLandingAudit = await page.evaluate(() => {
    const header = document.querySelector('[data-testid=landing-tv-header]');
    const headerRect = header?.getBoundingClientRect();
    const headerText = header?.textContent?.trim() ?? '';
    const jumpNowCount = document.querySelectorAll('[data-testid=landing-jump-now]').length;
    const dates = [...document.querySelectorAll('.landing-date')];
    const dateHeights = dates.map((el) => Math.round(el.getBoundingClientRect().height));
    const maxDateHeight = dateHeights.length ? Math.max(...dateHeights) : 0;
    const minDateHeight = dateHeights.length ? Math.min(...dateHeights) : 0;
    const allNowrap = dates.every((el) => getComputedStyle(el).whiteSpace === 'nowrap');
    const wrappedSamples = dates
      .filter((el) => el.getBoundingClientRect().height > 36)
      .slice(0, 3)
      .map((el) => ({ text: el.textContent?.trim(), height: Math.round(el.getBoundingClientRect().height) }));
    return {
      headerVisible: Boolean(headerRect && headerRect.width > 0 && headerRect.height > 0),
      headerText,
      jumpNowCount,
      dateCount: dates.length,
      minDateHeight,
      maxDateHeight,
      allNowrap,
      wrappedSamples,
    };
  });
  check(
    'desktop TV Mode Landing renders 10-foot header without desktop click instructions',
    tvLandingAudit.headerVisible &&
      /REMOTE TV MODE/.test(tvLandingAudit.headerText) &&
      /Pick a session on your phone/i.test(tvLandingAudit.headerText) &&
      !tvLandingAudit.headerText.includes('click a session to write it below') &&
      tvLandingAudit.jumpNowCount === 0,
    JSON.stringify({ headerText: tvLandingAudit.headerText, jumpNowCount: tvLandingAudit.jumpNowCount }),
  );
  check(
    'desktop TV Mode Landing .landing-date cells stay single-line (height <= 36px, nowrap)',
    tvLandingAudit.dateCount > 0 && tvLandingAudit.minDateHeight > 0 && tvLandingAudit.maxDateHeight <= 36 && tvLandingAudit.allNowrap,
    JSON.stringify({
      count: tvLandingAudit.dateCount,
      minH: tvLandingAudit.minDateHeight,
      maxH: tvLandingAudit.maxDateHeight,
      allNowrap: tvLandingAudit.allNowrap,
      wrapped: tvLandingAudit.wrappedSamples,
    }),
  );

  await saveShot(page, '01b-desktop-tv-landing.png', 'Desktop 10-foot Remote TV Mode Landing screen');

  // -------------------------------------------------------------------------
  // 4. Open a real replay race (fallback to synthetic session if unsigned)
  // -------------------------------------------------------------------------
  const signedIn = await page.evaluate(async () => (await window.__e2e.host.account.status()).f1tv.signedIn);
  let realSession = false;
  let extraOnboardFeed = null;

  if (signedIn) {
    console.log('[companion-check] F1 TV signed in — opening latest replay race...');
    const race = await openRace(page);
    realSession = true;
    console.log(`[companion-check] opened "${race.title}" (key=${race.sessionKey}, start=${race.start})`);
    if (race.start != null) {
      await seekToLap(page, race.start, 10);
    }
    const added = await page.evaluate(() => {
      const { host, read } = window.__e2e;
      const onboards = read().feeds.filter((f) => f.kind === 'onboard');
      const items = [
        ...(onboards[0] ? [{ type: 'video', props: { feed: onboards[0].id } }] : []),
        { type: 'timing_tower', props: {} },
        { type: 'tyre_strategy', props: {} },
      ];
      host.layout.add({ items });
      return {
        tileCount: read().layout.tiles.length,
        extraOnboard: onboards[1]?.id ?? onboards[0]?.id ?? null,
      };
    });
    extraOnboardFeed = added.extraOnboard;
    await page.waitForTimeout(2500);
    check('real replay race opens with multi-tile TV layout', added.tileCount >= 3, `tiles=${added.tileCount}`);
  } else {
    console.log('[companion-check] F1 TV not signed in — using synthetic session with channels');
    await page.evaluate(() => {
      const { host, useSession } = window.__e2e;
      const ch = (id, kind, label) => ({ id, contentId: 1, channelId: Number(id.split(':')[1]), kind, label, title: label });
      useSession.setState({
        session: { contentId: 1, title: 'Test Grand Prix — Race', status: 'replay', type: 'race' },
        channels: [ch('1:101', 'main', 'F1 LIVE'), ch('1:44', 'onboard', 'HAM'), ch('1:4', 'onboard', 'NOR'), ch('1:1', 'onboard', 'VER')],
      });
      host.layout.add({
        items: [
          { type: 'video', props: { feed: '1:101' } },
          { type: 'video', props: { feed: '1:44' } },
          { type: 'timing_tower', props: {} },
        ],
      });
    });
    extraOnboardFeed = '1:4';
    await page.waitForTimeout(800);
  }

  // Verify Canvas 2D charts on desktop apply 1.35x TV scale while in TV Mode
  const desktopCanvasScales = await page.evaluate(() =>
    [...document.querySelectorAll('.stage-host canvas[data-tv-scale]')].map((c) => Number(c.getAttribute('data-tv-scale'))),
  );
  if (desktopCanvasScales.length > 0) {
    check('desktop grid ChartCanvas scales to 1.35x in TV Mode', desktopCanvasScales.every((s) => Math.abs(s - 1.35) < 0.01), JSON.stringify(desktopCanvasScales));
  }

  // Verify tile close buttons fade out cleanly in TV Mode unless hovered
  const tileCloseAudit = await page.evaluate(() => {
    const btns = [...document.querySelectorAll('.tile-titlebar .tile-close')];
    return {
      count: btns.length,
      opacities: btns.map((el) => Number(getComputedStyle(el).opacity)),
    };
  });
  check(
    'desktop TV Mode hides tile close × buttons unless hovered (opacity 0)',
    tileCloseAudit.count > 0 && tileCloseAudit.opacities.every((o) => o === 0),
    JSON.stringify(tileCloseAudit),
  );

  await saveShot(page, '02-desktop-tv-mode.png', 'Desktop unobstructed 10-foot Remote TV Mode multi-tile canvas');

  // -------------------------------------------------------------------------
  // 5. Phone TV Grid Mini-Map + Playback + Audio + Auto-Layout controls
  // -------------------------------------------------------------------------
  await phone.waitForSelector('[data-testid=companion-minimap]', { timeout: 10_000 });
  const desktopTileCount = await page.evaluate(() => window.__e2e.read().layout.tiles.length);
  const miniMapTileCount = await waitUntil(async () => {
    const n = await phone.locator('[data-testid=companion-minimap] [data-testid=companion-minimap-tile], [data-testid=companion-minimap] button[data-tile-id]').count();
    return n === desktopTileCount ? n : 0;
  }, 10_000);
  check('phone TV Grid Mini-Map mirrors all desktop tiles', miniMapTileCount === desktopTileCount, `phone=${miniMapTileCount}, desktop=${desktopTileCount}`);

  // Test volume mute toggle & playback controls from phone
  const volBefore = await page.evaluate(() => window.__e2e.read().volume);
  await page.evaluate(() => window.__e2e.host.audio.setVolume({ volume: 0.4 }));
  await page.waitForTimeout(300);
  const muteBtn = phone.locator('[data-testid=companion-mute-btn], button[aria-label*="Mute"], button[aria-label*="Unmute"]').first();
  if (await muteBtn.count()) {
    await muteBtn.click();
    const volMuted = await waitUntil(() => page.evaluate(() => window.__e2e.read().volume === 0), 5_000);
    check('phone mute toggle silences desktop master volume', Boolean(volMuted));
  }
  await page.evaluate((v) => window.__e2e.host.audio.setVolume({ volume: v }), volBefore);

  // Test +10s seek from phone
  const timeBefore = await page.evaluate(() => window.__e2e.read().clock.timeSec);
  const fwdBtn = phone.locator('[data-testid=companion-seek-fwd], button:has-text("+10")').first();
  if (realSession && (await fwdBtn.count())) {
    await fwdBtn.click();
    const moved = await waitUntil(() => page.evaluate((t) => Math.abs(window.__e2e.read().clock.timeSec - t) >= 4, timeBefore), 8_000);
    check('phone +10s button seeks desktop playback', Boolean(moved));
  }

  // Test Auto-layout button on Mini-Map
  await page.evaluate(() => {
    const tiles = window.__e2e.read().layout.tiles;
    if (tiles.length >= 2) window.__e2e.host.layout.swap({ a: tiles[0].id, b: tiles[1].id });
  });
  await page.waitForTimeout(300);
  const manualBefore = await page.evaluate(() => window.__e2e.read().layout.manual);
  const autoLayoutBtn = phone.locator('[data-testid=companion-auto-layout], button:has-text("AUTO")').first();
  if (await autoLayoutBtn.count()) {
    await autoLayoutBtn.click();
    const manualCleared = await waitUntil(() => page.evaluate(() => window.__e2e.read().layout.manual === false), 6_000);
    check('phone Auto-layout button re-tiles desktop layout', manualBefore === true && Boolean(manualCleared));
  }

  // Seed realistic chat history lines so normal & keyboard-open views demonstrate spacing cleanly
  await page.evaluate(() => {
    window.__e2e.palette.push('user', 'Show me the timing tower and tyre strategy for the leaders');
    window.__e2e.palette.push('agent', 'Added Timing Tower and Tyre Strategy to your TV grid. Top 3 are on mediums with pit windows opening soon.');
  });
  await waitUntil(async () => (await phone.locator('.c-line').count()) >= 2, 6_000);

  // Verify single-row TopBar height (<= 56px), dark Safari chrome, and decluttered TopBar
  const topBarAudit = await phone.evaluate(() => {
    const bar = document.querySelector('[data-testid=companion-topbar]');
    const rect = bar?.getBoundingClientRect();
    const themeMeta = document.querySelector('meta[name="theme-color"]')?.getAttribute('content');
    const colorScheme = getComputedStyle(document.documentElement).colorScheme;
    const vvHeight = document.querySelector('[data-testid=companion-app]')?.style.getPropertyValue('--vv-height').trim();
    return {
      height: rect ? Math.round(rect.height) : 0,
      hasDisplayBtn: Boolean(bar?.querySelector('[data-testid=companion-display-btn]')),
      hasOldTopBarToggles: Boolean(
        bar?.querySelector('[data-testid=companion-tv-toggle], [data-testid=companion-strip-toggle], [data-testid=companion-fullscreen-btn]'),
      ),
      themeMeta,
      colorScheme,
      vvHeight,
    };
  });
  check(
    'phone TopBar is a crisp single row (<= 56px) with unified TV & Display pill',
    topBarAudit.height > 0 && topBarAudit.height <= 56 && topBarAudit.hasDisplayBtn && !topBarAudit.hasOldTopBarToggles,
    JSON.stringify(topBarAudit),
  );
  check(
    'phone sets dark Safari chrome (theme-color #000000, color-scheme dark) and --vv-height',
    topBarAudit.themeMeta === '#000000' && /dark/i.test(topBarAudit.colorScheme) && /^\d+px$/.test(topBarAudit.vvHeight ?? ''),
    JSON.stringify({ themeMeta: topBarAudit.themeMeta, colorScheme: topBarAudit.colorScheme, vvHeight: topBarAudit.vvHeight }),
  );

  await saveShot(phone, '03-phone-companion-main.png', 'Phone Companion normal view (390x844, single-row TopBar)');

  // -------------------------------------------------------------------------
  // 5b. Unified TV & Display Sheet + AWAKE badge + Fullscreen RPC end-to-end
  // -------------------------------------------------------------------------
  const desktopWinBefore = await page.evaluate(() => window.__e2e.read().companion.window);
  const activeDisplay = desktopWinBefore.displays.find((d) => d.current) ?? desktopWinBefore.displays[0];
  await phone.locator('[data-testid=companion-display-btn]').click();
  await phone.waitForSelector('[data-testid=companion-display-sheet]', { timeout: 8_000 });

  const sheetText = (await phone.locator('[data-testid=companion-display-sheet]').textContent()) ?? '';
  const awakeBadgeVisible = await phone.locator('[data-testid=companion-awake-badge]').isVisible();
  const sheetHasUnifiedToggles =
    (await phone.locator('[data-testid=companion-display-sheet] [data-testid=companion-tv-toggle]').isVisible()) &&
    (await phone.locator('[data-testid=companion-display-sheet] [data-testid=companion-strip-toggle]').isVisible()) &&
    (await phone.locator('[data-testid=companion-display-sheet] [data-testid=companion-fullscreen-btn]').isVisible());
  const expectedRes = activeDisplay ? `${activeDisplay.width}×${activeDisplay.height}` : '';
  check(
    'phone unified TV & Display Sheet houses TV/Strip/Fullscreen toggles, active display, and AWAKE badge',
    Boolean(activeDisplay) && sheetHasUnifiedToggles && /ACTIVE/.test(sheetText) && sheetText.includes(expectedRes) && awakeBadgeVisible,
    `res=${expectedRes}, unifiedToggles=${sheetHasUnifiedToggles}, awakeBadge=${awakeBadgeVisible}`,
  );

  await saveShot(phone, '06-phone-display-sheet.png', 'Unified TV & Display bottom sheet open (390x844)');

  // Toggle Fullscreen ON and back OFF end-to-end via unified Display Sheet RPC
  const fsBefore = desktopWinBefore.fullscreen;
  await phone.locator('[data-testid=companion-fullscreen-btn]').click();
  const fsToggledOn = await waitUntil(
    () => page.evaluate((prev) => window.__e2e.read().companion.window.fullscreen === !prev, fsBefore),
    8_000,
  );
  const phoneFsPressed = await waitUntil(
    async () => (await phone.locator('[data-testid=companion-fullscreen-btn]').getAttribute('aria-pressed')) === String(!fsBefore),
    6_000,
  );
  check('phone Fullscreen toggle RPC enters desktop fullscreen end-to-end', Boolean(fsToggledOn && phoneFsPressed), `before=${fsBefore}, toggled=${fsToggledOn}, phonePressed=${phoneFsPressed}`);

  // Restore original fullscreen state
  await phone.locator('[data-testid=companion-fullscreen-btn]').click();
  const fsRestored = await waitUntil(
    () => page.evaluate((prev) => window.__e2e.read().companion.window.fullscreen === prev, fsBefore),
    8_000,
  );
  check('phone Fullscreen toggle RPC restores desktop windowed state cleanly', Boolean(fsRestored), `restored=${fsRestored}`);

  await phone.locator('[data-testid=companion-display-sheet-close]').click();
  await waitUntil(async () => (await phone.locator('[data-testid=companion-display-sheet]').count()) === 0, 5_000);

  // -------------------------------------------------------------------------
  // 5c. iOS Composer AutoFill Suppression & Keyboard-Focus Mode (390x420)
  // -------------------------------------------------------------------------
  const composerAudit = await phone.evaluate(() => {
    const el = document.querySelector('[data-testid=companion-chat-input]');
    if (!el) return null;
    return {
      tagName: el.tagName,
      rows: el.getAttribute('rows'),
      insideForm: Boolean(el.closest('form')),
      autocomplete: el.getAttribute('autocomplete'),
      enterkeyhint: el.getAttribute('enterkeyhint'),
      onePassIgnore: el.getAttribute('data-1p-ignore'),
      lpIgnore: el.getAttribute('data-lpignore'),
      formType: el.getAttribute('data-form-type'),
      fontSize: parseFloat(getComputedStyle(el).fontSize),
    };
  });
  check(
    'phone composer is <textarea rows=1> outside <form> with iOS AutoFill suppression attrs',
    Boolean(
      composerAudit &&
        composerAudit.tagName === 'TEXTAREA' &&
        composerAudit.rows === '1' &&
        !composerAudit.insideForm &&
        composerAudit.autocomplete === 'off' &&
        composerAudit.enterkeyhint === 'send' &&
        composerAudit.onePassIgnore === 'true' &&
        composerAudit.lpIgnore === 'true' &&
        composerAudit.formType === 'other' &&
        composerAudit.fontSize >= 15,
    ),
    JSON.stringify(composerAudit),
  );

  // Verify `/` command picker & `@` mention picker still work on the <textarea> composer
  const chatInput = phone.locator('[data-testid=companion-chat-input]');
  await chatInput.click();
  await chatInput.fill('/');
  await phone.waitForSelector('[data-testid=companion-command-picker]', { timeout: 5_000 });
  const cmdPickerVisible = await phone.locator('[data-testid=companion-command-picker]').isVisible();
  await chatInput.fill('@');
  await phone.waitForSelector('[data-testid=companion-mention-picker]', { timeout: 5_000 });
  const mentionPickerVisible = await phone.locator('[data-testid=companion-mention-picker]').isVisible();
  check('textarea composer preserves / command and @ mention pickers', cmdPickerVisible && mentionPickerVisible, `cmd=${cmdPickerVisible}, mention=${mentionPickerVisible}`);

  // Simulate iOS keyboard-open viewport (390x420) while composer is focused
  await chatInput.fill('Compare pit windows for the top 3');
  await phone.setViewportSize({ width: 390, height: 420 });
  await chatInput.focus();

  const kbOpenState = await waitUntil(
    () =>
      phone.evaluate(() => {
        const appEl = document.querySelector('[data-testid=companion-app]');
        const topBar = document.querySelector('[data-testid=companion-topbar]')?.getBoundingClientRect();
        const miniMap = document.querySelector('[data-testid=companion-minimap]');
        const miniMapCanvas = document.querySelector('.c-minimap-canvas');
        const playback = document.querySelector('[data-testid=companion-playback]');
        const dismissBtn = document.querySelector('[data-testid=companion-keyboard-dismiss]');
        const historyRect = document.querySelector('.c-history')?.getBoundingClientRect();
        const vvHeight = appEl?.style.getPropertyValue('--vv-height').trim();
        const ok =
          appEl?.getAttribute('data-keyboard') === 'open' &&
          vvHeight === '420px' &&
          miniMap?.getAttribute('data-collapsed') === 'true' &&
          !miniMapCanvas &&
          !playback &&
          Boolean(dismissBtn);
        return ok
          ? {
              keyboard: appEl?.getAttribute('data-keyboard'),
              vvHeight,
              topBarTop: topBar ? Math.round(topBar.top) : -1,
              topBarHeight: topBar ? Math.round(topBar.height) : 0,
              historyHeight: historyRect ? Math.round(historyRect.height) : 0,
            }
          : null;
      }),
    6_000,
  );
  check(
    'keyboard-focus mode collapses MiniMap, hides PlaybackBar, and keeps chat history spacious in 390x420 viewport',
    Boolean(kbOpenState && kbOpenState.vvHeight === '420px' && kbOpenState.historyHeight >= 130 && kbOpenState.topBarTop === 0 && kbOpenState.topBarHeight <= 56),
    JSON.stringify(kbOpenState),
  );

  await saveShot(phone, '06b-phone-keyboard-open.png', 'Simulated iOS keyboard-open view (390x420, spacious chat)');

  // Tapping Done (`companion-keyboard-dismiss`) drops keyboard focus and restores MiniMap & PlaybackBar
  await chatInput.fill('');
  await phone.locator('[data-testid=companion-keyboard-dismiss]').click();
  await phone.setViewportSize({ width: 390, height: 844 });

  const kbRestored = await waitUntil(
    () =>
      phone.evaluate(() => {
        const appEl = document.querySelector('[data-testid=companion-app]');
        const miniMap = document.querySelector('[data-testid=companion-minimap]');
        const miniMapCanvas = document.querySelector('.c-minimap-canvas');
        const playback = document.querySelector('[data-testid=companion-playback]');
        const dismissBtn = document.querySelector('[data-testid=companion-keyboard-dismiss]');
        return (
          appEl?.getAttribute('data-keyboard') === 'closed' &&
          miniMap?.getAttribute('data-collapsed') === 'false' &&
          Boolean(miniMapCanvas) &&
          Boolean(playback) &&
          !dismissBtn
        );
      }),
    6_000,
  );
  check('tapping Done restores MiniMap, PlaybackBar, and data-keyboard=closed cleanly', Boolean(kbRestored));

  // -------------------------------------------------------------------------
  // 6. Hybrid Suggestion Strip (Native Chart + Live Feed Card) + TV Toggles + Spoiler Check
  // -------------------------------------------------------------------------
  await page.evaluate((feed) => {
    const { host } = window.__e2e;
    host.suggestions.newTurn();
    const items = [{ type: 'pit_windows', props: {} }];
    if (feed) items.push({ type: 'video', props: { feed } });
    host.suggestions.offer({ items });
  }, extraOnboardFeed);

  await phone.waitForSelector('[data-testid=companion-suggestions]', { timeout: 10_000 });
  const cardCount = await phone.locator('[data-testid=companion-suggestion-card]').count();
  check('phone Hybrid Suggestion Strip shows chart + video cards', cardCount >= 2, `cards=${cardCount}`);

  const feedCardVisible = await phone.locator('[data-testid=companion-feed-card]').first().isVisible();
  const phoneVideoTags = await phone.locator('video').count();
  check('phone renders live Feed Card for video suggestion with zero <video> streams', feedCardVisible && phoneVideoTags === 0, `feedCard=${feedCardVisible}, videoTags=${phoneVideoTags}`);

  const phoneChartCanvas = await waitUntil(() => phone.locator('[data-testid=companion-suggestions] canvas').count().then((n) => n > 0), 8_000);
  check('phone renders native Canvas 2D chart in Hybrid Suggestion Strip', Boolean(phoneChartCanvas));

  // Verify phone chart stays at 1x scale (never 1.35x TV scale)
  const phoneCanvasScale = await phone.evaluate(() =>
    [...document.querySelectorAll('[data-testid=companion-suggestions] canvas[data-tv-scale]')].map((c) => Number(c.getAttribute('data-tv-scale'))),
  );
  if (phoneCanvasScale.length > 0) {
    check('phone native Canvas 2D chart stays at 1x scale', phoneCanvasScale.every((s) => s === 1), JSON.stringify(phoneCanvasScale));
  }

  await saveShot(phone, '04-phone-hybrid-strip.png', 'Phone Hybrid Suggestion Strip: native chart and live Feed Card');

  // Open unified DisplaySheet to verify Strip-on-TV and TV Mode toggles end-to-end
  await phone.locator('[data-testid=companion-display-btn]').click();
  await phone.waitForSelector('[data-testid=companion-display-sheet]', { timeout: 8_000 });

  // Toggle "Show strip on TV" from DisplaySheet -> verify desktop shows translucent strip & TopBar shows indicator dot
  await phone.locator('[data-testid=companion-strip-toggle]').click();
  const tvStripVisible = await waitUntil(() => page.locator('[data-testid=tv-strip]').isVisible(), 6_000);
  const topBarIndicatorOn = await waitUntil(() => phone.locator('[data-testid=companion-tv-indicator]').isVisible(), 4_000);
  check('phone "Show strip on TV" toggle in DisplaySheet shows translucent strip on TV & TopBar indicator', Boolean(tvStripVisible && topBarIndicatorOn));
  // Turn it back off so desktop is unobstructed again
  await phone.locator('[data-testid=companion-strip-toggle]').click();
  await waitUntil(async () => (await page.locator('[data-testid=tv-strip]').count()) === 0, 6_000);

  // Toggle TV Mode OFF and back ON from DisplaySheet (verifying keep-awake releases and re-engages)
  await phone.locator('[data-testid=companion-tv-toggle]').click();
  const tvOff = await waitUntil(() =>
    page.evaluate(() => ({
      tvMode: document.documentElement.dataset.tvMode,
      paletteVisible: document.querySelectorAll('[data-testid=palette], [data-testid=palette-folded]').length > 0,
      awakeHeld: window.__e2e.read().companion.window.awakeHeld,
    })).then((s) => (s.tvMode === 'false' && s.paletteVisible && s.awakeHeld === false ? s : null)),
    6_000,
  );
  const pillOffText = (await phone.locator('[data-testid=companion-display-btn]').textContent())?.trim() ?? '';
  check('phone TV Mode toggle in DisplaySheet turns desktop TV Mode off cleanly', Boolean(tvOff) && /TV OFF/.test(pillOffText), pillOffText);
  check('exiting TV Mode releases keep-awake (awakeHeld: false)', tvOff?.awakeHeld === false, `awakeHeld=${tvOff?.awakeHeld}`);

  await phone.locator('[data-testid=companion-tv-toggle]').click();
  const tvBackOn = await waitUntil(() =>
    page.evaluate(() => ({
      tvMode: document.documentElement.dataset.tvMode,
      paletteHidden: document.querySelectorAll('[data-testid=palette]').length === 0,
      awakeHeld: window.__e2e.read().companion.window.awakeHeld,
    })).then((s) => (s.tvMode === 'true' && s.paletteHidden && s.awakeHeld === true ? s : null)),
    6_000,
  );
  const pillOnText = (await phone.locator('[data-testid=companion-display-btn]').textContent())?.trim() ?? '';
  check('phone TV Mode toggle in DisplaySheet turns desktop TV Mode back on cleanly', Boolean(tvBackOn) && /TV ON/.test(pillOnText), pillOnText);
  check('re-entering TV Mode re-engages keep-awake (awakeHeld: true)', tvBackOn?.awakeHeld === true, `awakeHeld=${tvBackOn?.awakeHeld}`);

  await phone.locator('[data-testid=companion-display-sheet-close]').click();
  await waitUntil(async () => (await phone.locator('[data-testid=companion-display-sheet]').count()) === 0, 5_000);

  // Spoiler protection check: direct `data.sql` RPC with `asOf: 'session'` must be rejected when unapproved
  const sqlSpoilerAudit = await page.evaluate(async () => {
    const { executeCompanionRpc } = await import('/src/shell/companionBridge.ts');
    let rejected = false;
    let errMsg = '';
    try {
      await executeCompanionRpc({ id: 'e2e-spoiler-sql', method: 'data.sql', args: { sql: 'SELECT 1', asOf: 'session' } });
    } catch (e) {
      rejected = true;
      errMsg = e instanceof Error ? e.message : String(e);
    }
    return { rejected, errMsg };
  });
  check('companion data.sql rejects unapproved asOf:"session"', sqlSpoilerAudit.rejected, sqlSpoilerAudit.errMsg);

  // Pending spoiler check prompt on phone (boolean-only, never leaks SQL/target time)
  await page.evaluate(() => {
    const ac = new AbortController();
    window.__e2eSpoilerDecision = window.__e2e.askViewer({ kind: 'sql', sql: 'SELECT secret_winner FROM session_result' }, ac.signal);
  });
  await phone.waitForSelector('[data-testid=companion-spoiler-check]', { timeout: 8_000 });
  const spoilerCardText = (await phone.locator('[data-testid=companion-spoiler-check]').textContent()) ?? '';
  check('phone spoiler check renders without leaking SQL or target time', !spoilerCardText.includes('secret_winner') && /Allow once/i.test(spoilerCardText) && /Don't allow/i.test(spoilerCardText));
  await phone.locator('[data-testid=companion-spoiler-check] button:has-text("Don\'t allow")').click();
  const spoilerResolved = await page.evaluate(async () => await window.__e2eSpoilerDecision);
  check('answering spoiler check from phone resolves desktop gate', spoilerResolved?.approved === false, JSON.stringify(spoilerResolved));

  // Start a fresh turn before build-mode test (clears previous suggestions without locking the strip closed)
  await page.evaluate(() => window.__e2e.host.suggestions.newTurn());

  // -------------------------------------------------------------------------
  // 7. `/build` mode + draft mod served over HTTP + `look_at` (`takePicture`) in TV Mode
  // -------------------------------------------------------------------------
  await page.evaluate(async () => {
    const { executeCompanionRpc } = await import('/src/shell/companionBridge.ts');
    await executeCompanionRpc({ id: 'e2e-build-enter', method: 'build.enter', args: {} });
  });
  await phone.waitForSelector('[data-testid=companion-build-bar]', { timeout: 10_000 });
  check('phone shows Build Mode bar while desktop palette remains hidden in TV Mode', (await phone.locator('[data-testid=companion-build-bar]').isVisible()) && (await page.locator('[data-testid=palette]').count()) === 0);

  // Write example mod `lap_form` into isolated profile's mods folder
  const modDir = path.join(userData, 'mods', 'lap_form');
  mkdirSync(modDir, { recursive: true });
  const modSource = readFileSync(path.resolve('examples/mods/lap_form/main.tsx'), 'utf8');
  writeFileSync(path.join(modDir, 'main.tsx'), modSource);

  const modLoaded = await waitUntil(
    () => page.evaluate(() => window.__e2e.read().mods.find((m) => m.name === 'lap_form' && m.state === 'ready')),
    20_000,
  );
  check('draft mod compiles cleanly in /build mode', Boolean(modLoaded), JSON.stringify(modLoaded));

  // Verify HTTP `/mods/lap_form/main.js` is auth-gated (401 without token, 200 with token)
  const modUnauth = await fetch(`${localOrigin}/mods/lap_form/main.js?v=${modLoaded.version}`);
  const modAuth = await fetch(`${localOrigin}/mods/lap_form/main.js?v=${modLoaded.version}&token=${encodeURIComponent(token)}`);
  check('HTTP /mods/lap_form/main.js requires auth (401 unauth, 200 auth)', modUnauth.status === 401 && modAuth.status === 200, `unauth=${modUnauth.status}, auth=${modAuth.status}`);

  // Verify phone dynamically imports and renders the draft mod in Hybrid Suggestion Strip!
  const phoneDraftCard = phone.locator('[data-testid=companion-suggestion-card][data-type="lap_form"]');
  await phoneDraftCard.waitFor({ state: 'visible', timeout: 15_000 });
  const phoneDraftCanvas = await waitUntil(() => phoneDraftCard.locator('canvas').count().then((n) => n > 0), 10_000);
  check('phone dynamically imports /mods/lap_form/main.js and renders live draft', Boolean(phoneDraftCanvas));

  await saveShot(phone, '05-phone-build-draft.png', 'Phone /build mode with live HTTP draft mod');

  // CRITICAL: Verify desktop TvDraftStage mounts the draft in-viewport while TV Mode hides palette,
  // AND `takePicture('lap_form')` (Element Capture for build agent's `look_at`) produces a real PNG!
  const stagedBox = await waitUntil(async () => {
    const el = page.locator('[data-testid=tv-draft-stage] [data-draft-type="lap_form"]');
    if ((await el.count()) === 0) return null;
    const box = await el.boundingBox();
    return box && box.width > 0 && box.height > 0 ? box : null;
  }, 10_000);
  check('desktop TvDraftStage mounts draft in-viewport for look_at while TV Mode hides palette', Boolean(stagedBox), JSON.stringify(stagedBox));

  const picResult = await page.evaluate(async () => {
    const res = await window.__e2e.takePicture('lap_form');
    if (res.error) return { ok: false, error: res.error };
    if (!res.png) return { ok: false, error: 'png was null' };
    const isPng = res.png.length > 500 && res.png[0] === 0x89 && res.png[1] === 0x50 && res.png[2] === 0x4e && res.png[3] === 0x47;
    return { ok: isPng, bytes: res.png.length };
  });
  check('look_at / takePicture captures real PNG of staged draft in TV Mode', picResult.ok, JSON.stringify(picResult));

  // Undo build from phone
  await phone.locator('[data-testid=companion-build-bar] button:has-text("Undo")').click();
  const buildExited = await waitUntil(() => page.evaluate(() => !window.__e2e.read().build.active), 10_000);
  check('phone Build Mode Undo all restores mods and exits build mode', Boolean(buildExited) && !existsSync(modDir));

  // -------------------------------------------------------------------------
  // 7b. Companion Surface Policy & PC Handoff Flow end-to-end
  // -------------------------------------------------------------------------
  const phoneCommandsAudit = await page.evaluate(async () => {
    const { buildCompanionSnapshot } = await import('/src/shell/companionBridge.ts');
    const names = buildCompanionSnapshot().commands.map((c) => c.name);
    return {
      names,
      hasMirrored: ['/build', '/auto-layout', '/reload-events', '/tv'].every((c) => names.includes(c)),
      excludesDesktop: ['/login-f1tv', '/settings-agent', '/settings-background', '/settings-usage', '/logout-f1tv', '/reset-onboarding', '/whats-new', '/about'].every(
        (c) => !names.includes(c),
      ),
    };
  });
  check(
    'companion mirrored commands include /build,/auto-layout,/reload-events,/tv and exclude desktop-only/handoff commands',
    phoneCommandsAudit.hasMirrored && phoneCommandsAudit.excludesDesktop,
    JSON.stringify(phoneCommandsAudit.names),
  );

  // Trigger a simulated desktop-handoff fix (`agentFix('connect')`) while desktop is in TV Mode
  await page.evaluate(() => {
    window.__e2e.palette.pushFix('OpenAI sign-in expired.', window.__e2e.agentFix('connect'));
  });

  const handoffBtn = phone.locator('[data-testid=companion-fix-handoff]').first();
  await handoffBtn.waitFor({ state: 'visible', timeout: 10_000 });
  const handoffBtnText = (await handoffBtn.textContent())?.trim() ?? '';
  check(
    'phone renders desktop-handoff fix button with Exit TV Mode label',
    /Exit TV Mode & Connect again/i.test(handoffBtnText),
    handoffBtnText,
  );
  await saveShot(phone, '07-phone-pc-handoff-fix.png', 'Phone PC handoff fix card in TV Mode');

  // Tapping the handoff fix exits TV Mode on desktop, opens `/settings-agent` visibly, and shows active banner on phone
  await handoffBtn.click();

  const handoffOpened = await waitUntil(async () => {
    const tvOffNow = await page.evaluate(() => document.documentElement.dataset.tvMode === 'false');
    const panelEl = page.locator('[data-testid=agent-panel]');
    const visible = (await panelEl.count()) > 0 && (await panelEl.isVisible());
    const box = visible ? await panelEl.boundingBox() : null;
    return tvOffNow && box && box.width > 200 && box.height > 150 ? { tvOffNow, box } : null;
  }, 10_000);
  check(
    'PC handoff exits TV Mode and opens desktop /settings-agent panel visibly on screen',
    Boolean(handoffOpened),
    JSON.stringify(handoffOpened),
  );

  const handoffBanner = phone.locator('[data-testid=companion-handoff-banner]');
  await handoffBanner.waitFor({ state: 'visible', timeout: 10_000 });
  const activeBannerState = await handoffBanner.getAttribute('data-state');
  const activeBannerText = (await handoffBanner.textContent()) ?? '';
  const activeHandoffDismissBtn = phone.locator('[data-testid=companion-handoff-dismiss]');
  const activeHandoffDismissText = (await activeHandoffDismissBtn.textContent())?.trim() ?? '';
  check(
    'phone displays active Finish on your PC handoff banner with Cancel & Close on PC',
    activeBannerState === 'active' &&
      /Finish on your PC/i.test(activeBannerText) &&
      /Agent settings are open on your PC/i.test(activeBannerText) &&
      /Cancel & Close on PC/i.test(activeHandoffDismissText) &&
      !/Waiting for agent settings to close/i.test(activeBannerText),
    `state=${activeBannerState}, btn=${activeHandoffDismissText}`,
  );

  const runningFixBtnText = (await phone.locator('[data-testid=companion-fix-handoff]').first().textContent())?.trim() ?? '';
  const runningFixCancelBtn = phone.locator('[data-testid=companion-fix-dismiss]').first();
  const runningFixCancelText = (await runningFixCancelBtn.textContent())?.trim() ?? '';
  const runningFixCancelEnabled = await runningFixCancelBtn.isEnabled();
  check(
    'phone active PC-handoff fix shows PC-facing busy label and enabled Cancel button',
    /Open on PC — finish there…/.test(runningFixBtnText) &&
      !/Waiting for agent settings to close/i.test(runningFixBtnText) &&
      runningFixCancelText === 'Cancel' &&
      runningFixCancelEnabled,
    `primary="${runningFixBtnText}", secondary="${runningFixCancelText}", enabled=${runningFixCancelEnabled}`,
  );

  // Wait for agent settings content & 180ms palette-unfold animation to settle before screenshot
  await page.locator('[data-testid=agent-panel] .agent-settings button').first().waitFor({ state: 'visible', timeout: 5_000 }).catch(() => {});
  await page.waitForTimeout(300);
  await saveShot(page, '08-desktop-agent-panel-handoff.png', 'Desktop agent settings panel visible after phone handoff');
  await saveShot(phone, '09-phone-handoff-active.png', 'Phone Finish on your PC handoff screen');

  // Closing desktop agent panel transitions phone handoff banner to 'done' with one-tap "Resume TV Mode" and "Dismiss"
  await page.locator('[data-testid=agent-panel] button[aria-label="Close agent settings"]').click();
  const resumeBtn = phone.locator('[data-testid=companion-resume-tv]');
  await resumeBtn.waitFor({ state: 'visible', timeout: 10_000 });
  const doneBannerState = await handoffBanner.getAttribute('data-state');
  const doneDismissText = (await phone.locator('[data-testid=companion-handoff-dismiss]').textContent())?.trim() ?? '';
  check(
    'closing desktop panel transitions phone banner to Done with Resume TV Mode and Dismiss buttons',
    doneBannerState === 'done' && (await resumeBtn.isVisible()) && doneDismissText === 'Dismiss',
    `state=${doneBannerState}, dismiss="${doneDismissText}"`,
  );
  await saveShot(phone, '10-phone-handoff-resume-tv.png', 'Phone Done on PC banner with Resume TV Mode');

  // Tapping "Resume TV Mode" re-enters TV Mode on desktop and clears the phone banner
  await resumeBtn.click();
  const tvResumed = await waitUntil(() =>
    page.evaluate(() => ({
      tvMode: document.documentElement.dataset.tvMode,
      paletteHidden: document.querySelectorAll('[data-testid=palette]').length === 0,
      awakeHeld: window.__e2e.read().companion.window.awakeHeld,
    })).then((s) => (s.tvMode === 'true' && s.paletteHidden && s.awakeHeld === true ? s : null)),
    8_000,
  );
  const bannerCleared = await waitUntil(async () => (await handoffBanner.count()) === 0, 8_000);
  check('phone Resume TV Mode re-enters TV Mode cleanly and clears handoff banner', Boolean(tvResumed && bannerCleared), JSON.stringify(tvResumed));

  // Verify Dismiss on an IDLE fix from phone clears the fix card cleanly
  const idleFixId = await page.evaluate(() =>
    window.__e2e.palette.pushFix('Agent connection needed.', window.__e2e.agentFix('connect')),
  );
  const idleDismissBtn = phone.locator('[data-testid=companion-fix-dismiss]').first();
  await idleDismissBtn.waitFor({ state: 'visible', timeout: 8_000 });
  const idleDismissText = (await idleDismissBtn.textContent())?.trim() ?? '';
  const idleDismissEnabled = await idleDismissBtn.isEnabled();
  await idleDismissBtn.click();
  const idleDismissed = await waitUntil(async () => {
    const phoneFixGone = (await phone.locator('[data-testid=companion-fix-handoff]').count()) === 0;
    const desktopCleared = await page.evaluate((id) => {
      const e = window.__e2e.usePalette.getState().entries.find((x) => x.id === id);
      return Boolean(e && !e.fix && e.text.includes('/settings-agent fixes it.'));
    }, idleFixId);
    return phoneFixGone && desktopCleared;
  }, 8_000);
  check(
    'phone Dismiss on idle fix removes fix card and converts entry cleanly',
    idleDismissText === 'Dismiss' && idleDismissEnabled && Boolean(idleDismissed),
    `label="${idleDismissText}", enabled=${idleDismissEnabled}, dismissed=${idleDismissed}`,
  );

  // Verify Cancel on an ACTIVE PC-handoff fix card closes desktop panel, clears banner & fix card, and never resurfaces error/done
  const cancelCardFixId = await page.evaluate(() =>
    window.__e2e.palette.pushFix('OpenAI sign-in expired (cancel-card test).', window.__e2e.agentFix('connect')),
  );
  await phone.locator('[data-testid=companion-fix-handoff]').first().waitFor({ state: 'visible', timeout: 8_000 });
  await phone.locator('[data-testid=companion-fix-handoff]').first().click();
  await waitUntil(async () => (await page.locator('[data-testid=agent-panel]').isVisible()) && (await handoffBanner.getAttribute('data-state')) === 'active', 10_000);
  const cancelCardBtn = phone.locator('[data-testid=companion-fix-dismiss]').first();
  await waitUntil(async () => (await cancelCardBtn.textContent())?.trim() === 'Cancel' && (await cancelCardBtn.isEnabled()), 8_000);
  await cancelCardBtn.click();

  const cancelCardCleared = await waitUntil(async () => {
    const panelGone = (await page.locator('[data-testid=agent-panel]').count()) === 0;
    const bannerGone = (await handoffBanner.count()) === 0;
    const fixGone = (await phone.locator('[data-testid=companion-fix-handoff]').count()) === 0;
    return panelGone && bannerGone && fixGone;
  }, 8_000);
  await page.waitForTimeout(500);
  const cancelCardNoRace = await page.evaluate((id) => {
    const e = window.__e2e.usePalette.getState().entries.find((x) => x.id === id);
    return Boolean(e && !e.fix && e.text.includes('/settings-agent fixes it.'));
  }, cancelCardFixId);
  const cancelCardStillClear =
    (await page.locator('[data-testid=agent-panel]').count()) === 0 &&
    (await handoffBanner.count()) === 0 &&
    (await phone.locator('[data-testid=companion-fix-handoff]').count()) === 0;
  check(
    'phone Cancel on active PC-handoff fix card closes desktop panel cleanly with no resurfaced error or stale done banner',
    Boolean(cancelCardCleared && cancelCardNoRace && cancelCardStillClear),
    `cleared=${cancelCardCleared}, noRace=${cancelCardNoRace}, stillClear=${cancelCardStillClear}`,
  );

  // Verify "Cancel & Close on PC" on the active handoff banner also cancels & closes desktop panel cleanly
  await page.evaluate(() => window.__e2e.host.companion.setMode({ tvMode: true }));
  await waitUntil(() => page.evaluate(() => document.documentElement.dataset.tvMode === 'true'), 6_000);
  const cancelBannerFixId = await page.evaluate(() =>
    window.__e2e.palette.pushFix('OpenAI sign-in expired (cancel-banner test).', window.__e2e.agentFix('connect')),
  );
  await phone.locator('[data-testid=companion-fix-handoff]').first().waitFor({ state: 'visible', timeout: 8_000 });
  await phone.locator('[data-testid=companion-fix-handoff]').first().click();
  await waitUntil(async () => (await page.locator('[data-testid=agent-panel]').isVisible()) && (await handoffBanner.getAttribute('data-state')) === 'active', 10_000);
  await phone.locator('[data-testid=companion-handoff-dismiss]').click();

  const cancelBannerCleared = await waitUntil(async () => {
    const panelGone = (await page.locator('[data-testid=agent-panel]').count()) === 0;
    const bannerGone = (await handoffBanner.count()) === 0;
    const fixGone = (await phone.locator('[data-testid=companion-fix-handoff]').count()) === 0;
    return panelGone && bannerGone && fixGone;
  }, 8_000);
  await page.waitForTimeout(500);
  const cancelBannerNoRace = await page.evaluate((id) => {
    const e = window.__e2e.usePalette.getState().entries.find((x) => x.id === id);
    return Boolean(e && !e.fix && e.text.includes('/settings-agent fixes it.'));
  }, cancelBannerFixId);
  const cancelBannerStillClear =
    (await page.locator('[data-testid=agent-panel]').count()) === 0 &&
    (await handoffBanner.count()) === 0 &&
    (await phone.locator('[data-testid=companion-fix-handoff]').count()) === 0;
  check(
    'phone Cancel & Close on PC banner button closes desktop panel cleanly with no resurfaced error or stale done banner',
    Boolean(cancelBannerCleared && cancelBannerNoRace && cancelBannerStillClear),
    `cleared=${cancelBannerCleared}, noRace=${cancelBannerNoRace}, stillClear=${cancelBannerStillClear}`,
  );

  // Re-enter TV Mode before testing the open-panel-in-TV-Mode safety invariant
  await page.evaluate(() => window.__e2e.host.companion.setMode({ tvMode: true }));
  await waitUntil(() => page.evaluate(() => document.documentElement.dataset.tvMode === 'true'), 6_000);

  // Verify panel-visibility safety invariant: an open desktop panel never hides even while TV Mode is on
  await page.evaluate(() => window.__e2e.palette.openPanel('agent'));
  const panelVisibleInTv = await waitUntil(async () => {
    const el = page.locator('[data-testid=agent-panel]');
    if ((await el.count()) === 0 || !(await el.isVisible())) return null;
    const box = await el.boundingBox();
    return box && box.width > 200 && box.height > 150 ? box : null;
  }, 6_000);
  check('open desktop panel stays visible even if TV Mode is still on', Boolean(panelVisibleInTv), JSON.stringify(panelVisibleInTv));
  await page.evaluate(() => window.__e2e.palette.closePanel());
  await waitUntil(async () => (await page.locator('[data-testid=agent-panel]').count()) === 0, 5_000);

  // -------------------------------------------------------------------------
  // 8. Token rotation immediately disconnects active phone & invalidates old token
  // -------------------------------------------------------------------------
  const rotatedInfo = await page.evaluate(() => window.__e2e.host.companion.regenerateToken());
  const newToken = new URL(rotatedInfo.url).searchParams.get('token');
  check('token rotation produces a fresh 256-bit token', Boolean(newToken && newToken !== token));

  await phone.waitForSelector('[data-testid=companion-auth-error]', { timeout: 10_000 });
  check('token rotation immediately disconnects phone to AuthScreen (WS 4001)', await phone.locator('[data-testid=companion-auth-error]').isVisible());

  const oldTokenAfterRotate = await fetch(`${localOrigin}/api/auth?token=${encodeURIComponent(token)}`);
  const newTokenAfterRotate = await fetch(`${localOrigin}/api/auth?token=${encodeURIComponent(newToken)}`);
  check('old token rejected (401) and new token accepted (200) after rotation', oldTokenAfterRotate.status === 401 && newTokenAfterRotate.status === 200);

  check('zero uncaught desktop or phone pageerrors', consoleErrors.length === 0, consoleErrors.join(' | '));
} finally {
  if (mobileBrowser) await mobileBrowser.close().catch(() => {});
  if (app) {
    await app.page.evaluate(() => window.__e2e?.host?.session?.close?.()).catch(() => {});
    await app.stop().catch(() => {});
  }
  rmSync(workDir, { recursive: true, force: true });
}

console.log(`\n[companion-check] ${failures ? `${failures} check(s) FAILED` : 'ALL CHECKS PASSED'}`);
for (const s of savedShots) {
  console.log(`Screenshot: ${s.path} | ${s.label}`);
}
process.exit(failures ? 1 : 0);
