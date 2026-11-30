// A replay's data is placed on its video by the viewer's mark of the start (lights out, or the green light), and
// a check script's fresh profile has none. These are the starts of the replays the scripts open, found by stepping
// the video to that frame in the app. `seedMarks` writes them into a fresh profile's session database before the
// app starts, as if the viewer had marked them, and `markStart` marks one the way the viewer would, through SYNC ±.
//
// To add one: open the replay in the app, mark the start with SYNC ±, and copy the video time the strip shows
// (or `read().sync.mark.ms / 1000` from the devtools) here, keyed by the replay's F1 TV content id, with its F1
// session key (`read().session.sessionKey`).
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** The F1 session key and the video second of the start, by F1 TV content id. */
export const KNOWN_STARTS = {
  1000010442: { sessionKey: 11420, start: 533.62 }, // 2026 Las Vegas Grand Prix: the five red lights go out between 533.60 and 533.62
  1000010439: { sessionKey: 11416, start: 308.16 }, // 2026 Las Vegas qualifying: the pit exit light turns green on 308.16, red to 308.14
};

/** The replay the checks open unless told otherwise: its start is known, so its data is placed on the video. */
export const DEFAULT_RACE = { year: 2026, name: 'las vegas', sessionKey: '11420' };

/**
 * Writes the known starts into the session database of a fresh profile, `userData`, before the app opens it. The
 * table is the one electron/timingdb/store.ts keeps the viewer's marks in, which survives the schema check.
 */
export function seedMarks(userData) {
  const db = new DatabaseSync(path.join(userData, 'timing.sqlite'));
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS video_marks (
        session_key INTEGER NOT NULL,
        content_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        ms REAL NOT NULL,
        marked_at INTEGER NOT NULL,
        PRIMARY KEY (session_key, content_id, kind)
      );
    `);
    const insert = db.prepare("INSERT OR IGNORE INTO video_marks (session_key, content_id, kind, ms, marked_at) VALUES (?, ?, 'replay', ?, ?)");
    for (const [contentId, { sessionKey, start }] of Object.entries(KNOWN_STARTS)) insert.run(sessionKey, Number(contentId), Math.round(start * 1000), Date.now());
  } finally {
    db.close();
  }
}

/**
 * Makes sure the open replay's start is marked, and waits for its data to be ready. Returns the video second of
 * the start, or null for a video placed by its own frame time (live or DVR). Throws for a replay whose start isn't
 * in KNOWN_STARTS, saying how to add it.
 */
export async function markStart(page, contentId, { timeoutMs = 120_000 } = {}) {
  const result = await page.evaluate(
    async ({ start, timeoutMs }) => {
      const { host, read } = await import('/src/host/index.ts');
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const deadline = Date.now() + timeoutMs;
      const settled = () => ['ready', 'waiting', 'failed', 'unsupported'].includes(read().sessionData.state);
      while (Date.now() < deadline && !settled()) await sleep(300);
      const marked = () => (read().sync.mark?.kind === 'replay' ? read().sync.mark.ms / 1000 : null);
      if (read().sessionData.state === 'ready') return { start: marked() };
      if (!read().sync.needed) return { error: `Session data is ${read().sessionData.state}: ${read().sessionData.reason ?? ''}` };
      if (start == null) return { error: 'unknown' };
      while (Date.now() < deadline && !Object.values(read().streams).some((s) => s.status === 'ready')) await sleep(300);
      host.sync.begin();
      await host.playback.seek({ time: start });
      while (Date.now() < deadline && Math.abs(read().clock.timeSec - start) > 0.01) await sleep(100);
      await host.sync.mark();
      host.sync.done();
      host.playback.pause();
      while (Date.now() < deadline && read().sessionData.state !== 'ready') await sleep(300);
      return read().sessionData.state === 'ready' ? { start: marked() } : { error: `Session data is ${read().sessionData.state} after marking the start` };
    },
    { start: KNOWN_STARTS[contentId]?.start ?? null, timeoutMs },
  );
  if (result.error === 'unknown') {
    throw new Error(`The start of replay ${contentId} isn't known: mark it with SYNC ± in the app, then add it to KNOWN_STARTS in scripts/starts.mjs.`);
  }
  if (result.error) throw new Error(result.error);
  return result.start;
}
