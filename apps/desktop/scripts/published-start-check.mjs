// Checks that a replay is lined up by the start OMFV publishes for it, with no mark of the viewer's: the 2026 Las
// Vegas race, in a fresh profile whose seeded marks are cleared. A local copy of omfv-refdata serves its start from
// startfinder's result (`~/.cache/omfv-startfinder/starts/`) and passes everything else through to the real bucket.
// Then the viewer's mark overrides it, "Use OMFV's start" goes back to it, and once it's withdrawn, reopening the
// session waits for a mark again. Shots of the SYNC ± menu at each step go to the out dir.
// Runs in an OMFV of its own with the F1 TV login copied in (see scripts/isolated.mjs).
//
// Usage: node scripts/published-start-check.mjs <out-dir> [startfinder-out-dir]
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_REFDATA_BASE_URL } from '@omfv/contracts/refdata';
import { prepareProfile, startIsolatedApp } from './isolated.mjs';
import { DEFAULT_RACE } from './starts.mjs';

const outDir = process.argv[2];
if (!outDir) throw new Error('Usage: node scripts/published-start-check.mjs <out-dir> [startfinder-out-dir]');
mkdirSync(outDir, { recursive: true });
const startsDir = path.join(process.argv[3] ?? path.join(os.homedir(), '.cache', 'omfv-startfinder'), 'starts');

const CONTENT_ID = 1000010442; // 2026 Las Vegas Grand Prix, DEFAULT_RACE
const result = JSON.parse(readFileSync(path.join(startsDir, `${CONTENT_ID}.json`), 'utf8'));
if (!result.found) throw new Error(`startfinder found no start for ${CONTENT_ID}`);
/** As startfinder's lib/publish.ts publishes it. */
let doc = {
  schemaVersion: 1,
  contentId: CONTENT_ID,
  status: 'found',
  publishedAt: new Date().toISOString(),
  sessionKey: result.sessionKey,
  meetingKey: result.meetingKey,
  year: result.year,
  title: result.title,
  type: result.type,
  start: { name: result.start.name, ms: result.start.ms, precisionMs: result.start.precisionMs, frame: result.start.frame, fps: result.start.fps },
  by: result.by,
  confidence: result.confidence,
  detectedAt: result.metadata.detectedAt,
  model: result.metadata.model,
};

// The local bucket: the start from `doc`, with an ETag, and the rest from the real one.
const requests = [];
const server = http.createServer(async (req, res) => {
  if (req.url === `/v1/starts/${CONTENT_ID}.json`) {
    const body = JSON.stringify(doc);
    const etag = `"${createHash('sha256').update(body).digest('hex')}"`;
    const fresh = req.headers['if-none-match'] === etag;
    requests.push(`${req.url} if-none-match=${req.headers['if-none-match'] ?? '-'} -> ${fresh ? 304 : 200}`);
    if (fresh) return void res.writeHead(304, { etag }).end();
    return void res.writeHead(200, { 'content-type': 'application/json', etag }).end(body);
  }
  if (req.url.startsWith('/v1/starts/')) {
    requests.push(`${req.url} -> 404`);
    return void res.writeHead(404).end();
  }
  try {
    const upstream = await fetch(`${DEFAULT_REFDATA_BASE_URL}${req.url}`, { headers: req.headers['if-none-match'] ? { 'if-none-match': req.headers['if-none-match'] } : {} });
    res.writeHead(upstream.status, Object.fromEntries([...upstream.headers].filter(([k]) => ['content-type', 'etag'].includes(k))));
    res.end(Buffer.from(await upstream.arrayBuffer()));
  } catch (e) {
    res.writeHead(502).end(String(e));
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const refdataUrl = `http://127.0.0.1:${server.address().port}`;

// A fresh profile without the marks the checks seed: only the published start can line the race up.
const userData = prepareProfile(mkdtempSync(path.join(path.resolve(outDir), 'user-data-')));
const db = new DatabaseSync(path.join(userData, 'timing.sqlite'));
db.exec('DELETE FROM video_marks');
db.close();

const { page, stop } = await startIsolatedApp(path.resolve(outDir), { name: 'published-start', userData, env: { OMFV_REFDATA_URL: refdataUrl } });
let failed = false;
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failed = true;
};
const shot = (name) => page.screenshot({ path: path.join(outDir, `${name}.png`) });
const state = () =>
  page.evaluate(async () => {
    const { read } = await import('/src/host/index.ts');
    const { sessionData, sync, clock } = read();
    return { data: sessionData.state, reason: sessionData.reason ?? null, sync: { source: sync.source, mark: sync.mark, needed: sync.needed, published: sync.published }, timeSec: clock.timeSec };
  });
const until = async (what, ok, ms = 60_000) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const s = await state();
    if (ok(s)) return s;
    if (Date.now() > deadline) throw new Error(`${what}: ${JSON.stringify(s)}`);
    await page.waitForTimeout(500);
  }
};
const menu = async (name) => {
  await page.click('[data-testid="sync-slot"]');
  await page.waitForSelector('[data-testid="sync-menu"]');
  await page.waitForTimeout(300);
  await shot(name);
  const note = await page.textContent('[data-testid="sync-source"]').catch(() => null);
  const items = await page.$$eval('[data-testid="sync-menu"] [role="menuitem"]', (els) => els.map((e) => e.textContent.trim()));
  await page.keyboard.press('Escape');
  return { note, items };
};
const open = () =>
  page.evaluate(
    async ({ sessionKey, year }) => {
      const { host, read } = await import('/src/host/index.ts');
      if (!(await host.account.status()).f1tv.signedIn) throw new Error('F1 TV is not signed in in the main profile.');
      host.audio.setVolume({ volume: 0 });
      const events = (await host.catalog.events({ year })).filter((e) => e.endMs < Date.now() && !e.isTest).reverse();
      let race = null;
      for (const e of events) {
        race = (await host.catalog.sessions({ pageId: e.pageId, year })).find((s) => s.type === 'race' && String(s.sessionKey) === sessionKey);
        if (race) break;
      }
      if (!race) throw new Error(`No replay race ${sessionKey}`);
      await host.session.open({ contentId: race.contentId, title: race.title });
      return race.contentId;
    },
    { sessionKey: DEFAULT_RACE.sessionKey, year: DEFAULT_RACE.year },
  );
const seek = (time) =>
  page.evaluate(async (time) => {
    const { host, read } = await import('/src/host/index.ts');
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && !Object.values(read().streams).some((s) => s.status === 'ready')) await new Promise((r) => setTimeout(r, 500));
    host.playback.play();
    await host.playback.seek({ time });
    while (Date.now() < deadline && Math.abs(read().clock.timeSec - time) > 3) await new Promise((r) => setTimeout(r, 300));
    host.playback.pause();
  }, time);

try {
  const contentId = await open();
  check(contentId === CONTENT_ID, `opened ${contentId}`);
  const lined = await until('lined up by the published start', (s) => s.data === 'ready' && s.sync.source === 'published', 180_000);
  check(lined.sync.mark === null && lined.sync.published?.replayMs === result.start.ms, `lined up with no mark, by OMFV's start at ${result.start.ms / 1000}s`);
  await seek(result.start.ms / 1000 + 90);
  await page.waitForTimeout(4000);
  await shot('1-published');
  const first = await menu('2-menu-published');
  check(/^Lined up by OMFV's start: lights out, found by the light\.$/.test(first.note ?? ''), `menu says: ${first.note}`);
  check(first.items.join('|') === 'Mark the start manually', `menu offers: ${first.items.join(', ')}`);

  // The viewer's mark overrides it.
  await page.evaluate(async () => {
    const { host } = await import('/src/host/index.ts');
    host.sync.begin();
    await host.sync.mark();
    await host.sync.nudge({ seconds: 1 });
    host.sync.done();
  });
  const marked = await until('lined up by the mark', (s) => s.sync.source === 'mark');
  check(marked.sync.mark?.ms === result.start.ms + 1000, `marked a second later: ${marked.sync.mark?.ms}`);
  const second = await menu('3-menu-marked');
  check(second.note === 'Lined up by your mark.' && second.items.includes("Use OMFV's start"), `menu says: ${second.note} / offers: ${second.items.join(', ')}`);

  // "Use OMFV's start" goes back to it.
  await page.click('[data-testid="sync-slot"]');
  await page.click('[data-testid="sync-remove"]');
  const back = await until('back on the published start', (s) => s.sync.source === 'published');
  check(back.sync.mark === null && back.data === 'ready', 'removing the mark goes back to the published start');

  // Withdrawn: the next open drops it, and the replay waits for a mark.
  doc = { ...doc, status: 'withdrawn', start: null, publishedAt: new Date().toISOString(), reason: 'check: withdrawn' };
  await page.evaluate(async () => (await import('/src/host/index.ts')).host.session.close());
  await open();
  const waiting = await until('waiting once withdrawn', (s) => s.data === 'waiting' && s.sync.needed, 180_000);
  check(waiting.sync.source === null && waiting.sync.published === null, `withdrawn: ${waiting.reason}`);
  await page.waitForTimeout(3000);
  await shot('4-withdrawn');
  const third = await menu('5-menu-withdrawn');
  check(third.note === null, `menu says nothing lines it up: ${third.note}`);

  console.log('\nRequests for the start');
  for (const r of requests) console.log(`  ${r}`);
  check(requests.some((r) => /if-none-match="/.test(r)), 'revalidated with the cached ETag on reopening');
} catch (e) {
  console.error(e);
  failed = true;
} finally {
  await stop();
  server.close();
}
process.exit(failed ? 1 : 0);
