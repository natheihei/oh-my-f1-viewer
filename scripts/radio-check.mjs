// Checks team radio in the real app over a real replay race, with the volume at 0: team_radio tiles listening
// to the front of the field, the cap on listened drivers, a message being detected and stored in
// radio_utterances, playing it again, the same message keeping its row when the stretch is played a second
// time, and the row staying hidden before its time. Prints what it finds and saves a screenshot of each step.
// Runs its own isolated OMFV: see scripts/isolated.mjs. It waits for someone to speak, which can take minutes.
// Usage: node scripts/radio-check.mjs <screenshot-dir> [seconds before lights out to start at] [session key]
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { openRace, startIsolatedApp } from './isolated.mjs';

const outDir = process.argv[2];
if (!outDir) throw new Error('Usage: node scripts/radio-check.mjs <screenshot-dir> [seconds before lights out] [session key]');
const BEFORE = Number(process.argv[3] ?? 150);
const SESSION = process.argv[4] ? Number(process.argv[4]) : null;
mkdirSync(outDir, { recursive: true });

const { page, log, stop } = await startIsolatedApp(outDir, { name: 'radio' });
let failed = 0;
const check = (what, ok, detail = '') => {
  if (!ok) failed += 1;
  log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? `: ${detail}` : ''}`);
};
const shoot = (name) => page.screenshot({ path: path.join(outDir, `${name}.png`) }).catch((e) => log(`no screenshot ${name}: ${e.message}`));
const host = (fn, arg) => page.evaluate(fn, arg);
const rowsNow = () =>
  host(async () => {
    const { host } = await import('/src/host/index.ts');
    return host.radio.utterances({}).catch((e) => ({ error: e.message }));
  });
const radioNow = () =>
  host(async () => {
    const { read } = await import('/src/host/index.ts');
    const live = read();
    return { radio: live.radio, channel: live.audioChannels.team_radio ?? null, playhead: live.sessionData.playheadMs ?? null, time: live.clock.timeSec };
  });
const until = async (what, ok, ms) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await ok();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await page.waitForTimeout(500);
  }
};

try {
  const race = await openRace(page, { sessionKey: SESSION });
  log(`opened ${race.title}`);

  // The grid before lights out, where every car gets a radio check. One more driver than the cap allows.
  const setup = await host(
    async ({ time }) => {
      const { host, read, MAX_LISTENED_DRIVERS } = await import('/src/host/index.ts');
      const main = read().feeds.find((f) => f.kind === 'main')?.id;
      host.layout.add({ items: [{ type: 'video', props: { feed: main } }] });
      const ready = Date.now() + 60_000;
      while (Date.now() < ready && !Object.values(read().streams).some((s) => s.status === 'ready')) await new Promise((r) => setTimeout(r, 500));
      host.playback.play();
      await host.playback.seek({ time });
      const drivers = read()
        .feeds.filter((f) => f.kind === 'onboard' && f.number != null)
        .slice(0, MAX_LISTENED_DRIVERS + 1)
        .map((f) => f.number);
      host.layout.add({ items: drivers.map((driver) => ({ type: 'team_radio', props: { driver } })) });
      return { drivers, cap: MAX_LISTENED_DRIVERS };
    },
    { time: Math.max(0, (race.start ?? 600) - BEFORE) },
  );
  log(`listening to ${setup.drivers.join(', ')}`);

  const listening = await until(
    'listening',
    async () => {
      const { radio } = await radioNow();
      const all = Object.values(radio);
      return all.length === setup.drivers.length && all.filter((r) => r.status === 'listening').length === setup.cap ? radio : null;
    },
    180_000,
  );
  const statuses = Object.values((await radioNow()).radio).map((r) => `${r.driver}:${r.status}`).join(' ');
  check(`${setup.cap} drivers are listened to and the one past the cap is refused`, !!listening && Object.values(listening).filter((r) => r.status === 'over_limit').length === 1, statuses);
  await shoot('1-listening');

  // Someone speaks, and it's seen in live.radio and on the channel while it happens.
  let onAir = null;
  let speaking = null;
  const first = await until(
    'a stored message',
    async () => {
      const now = await radioNow();
      speaking ??= Object.values(now.radio).find((r) => r.speaking && r.utterance) ?? null;
      onAir ??= now.channel?.active?.utterance ? now.channel.active : null;
      const rows = await rowsNow();
      return Array.isArray(rows) && rows.find((r) => !r.partial) ? rows : null;
    },
    480_000,
  );
  check('a message is detected and stored', !!first, first ? JSON.stringify(first.slice(0, 3)) : JSON.stringify(await rowsNow()));
  if (!first) throw new Error('Nobody spoke in eight minutes: try another stretch of the race.');
  check('live.radio named the message while it was spoken', !!speaking, JSON.stringify(speaking));
  check('the channel named who was on air', !!onAir && Array.isArray(onAir.drivers) && typeof onAir.utterance === 'string', JSON.stringify(onAir));
  await shoot('2-heard');

  const row = first.find((r) => !r.partial);
  log(`message ${row.id}: driver ${row.driver}, ${row.durationMs} ms, lap ${row.lap}`);
  check('its recording is kept', row.hasAudio === true);
  const viaSql = await host(async (id) => {
    const { host } = await import('/src/host/index.ts');
    return (await host.data.sql({ sql: 'SELECT utterance_id, driver_number, date_start, date_end, partial, has_audio FROM radio_utterances WHERE utterance_id = ?', params: [id] })).rows;
  }, row.id);
  check('SQL reads the same row from radio_utterances', viaSql.length === 1 && Number(viaSql[0].date_start) === row.startDateMs, JSON.stringify(viaSql));

  // Played again: it takes the channel, names the row, and gives the channel back.
  await host(() => import('/src/host/index.ts').then(({ host }) => host.playback.pause()));
  await page.waitForTimeout(1500);
  await host(() => import('/src/host/index.ts').then(({ host }) => host.playback.play()));
  const replayed = await host(async (id) => {
    const { host } = await import('/src/host/index.ts');
    try {
      await host.radio.replay({ utterance: id });
      return null;
    } catch (e) {
      return e.message;
    }
  }, row.id);
  check('replay starts', replayed === null, replayed ?? '');
  const taken = await until('replay on air', async () => ((await radioNow()).channel?.active?.utterance === row.id ? true : null), 5_000);
  check('the replay is on the channel under the row id', !!taken, JSON.stringify((await radioNow()).channel));
  await shoot('3-replay');
  const given = await until('replay over', async () => ((await radioNow()).channel?.active?.owner !== `replay:${row.id}` ? true : null), row.durationMs + 15_000);
  check('the replay gives the channel back when it has played', !!given);

  // The same stretch a second time: the message keeps its row, and is named by its id as it starts.
  const before = (await rowsNow()).filter((r) => r.driver === row.driver).length;
  await host(async (dateMs) => (await import('/src/host/index.ts')).host.playback.seekToDate({ dateMs }), row.startDateMs - 6000);
  await host(() => import('/src/host/index.ts').then(({ host }) => host.playback.play()));
  await page.waitForTimeout(2500);
  const hidden = await rowsNow();
  check('before its time, the row is not listed', Array.isArray(hidden) && !hidden.some((r) => r.id === row.id), JSON.stringify(hidden));
  const early = await host(async (id) => {
    const { host } = await import('/src/host/index.ts');
    return host.radio.replay({ utterance: id }).then(
      () => 'played',
      (e) => e.message,
    );
  }, row.id);
  check('and it cannot be played', early !== 'played', early);

  let named = null;
  const again = await until(
    'the playhead past the message',
    async () => {
      const now = await radioNow();
      const mine = now.radio[row.driver];
      if (mine?.speaking && mine.utterance) named ??= mine.utterance;
      return now.playhead != null && now.playhead > row.endDateMs + 4000 ? now : null;
    },
    row.durationMs + 60_000,
  );
  check('the playhead ran through the message again', !!again);
  check('heard again, it was named by the same id from its start', named === row.id, String(named));
  const after = await rowsNow();
  const mine = after.filter((r) => r.driver === row.driver);
  check('and it is still one row, with the same id and edges', mine.length === before && mine.some((r) => r.id === row.id && r.startDateMs === row.startDateMs && r.endDateMs === row.endDateMs), JSON.stringify(mine));
  await shoot('4-again');
} catch (e) {
  check('the run', false, e.stack ?? e.message);
} finally {
  await stop();
}
log(failed ? `${failed} failed` : 'all ok');
process.exit(failed ? 1 : 0);
