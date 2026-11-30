// Checks team radio in the real app over a real replay race, with the volume at 0: a team_radio tile listening
// to the front of the field, the limit on listened drivers, its switches, the chip and slider for the main sound under radio, a message being detected and stored in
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

  // The grid before lights out, where every car gets a radio check. One more driver than the machine has slots for.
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
      host.layout.add({ items: [{ type: 'team_radio', props: { drivers } }] });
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
  check(`${setup.cap} drivers are listened to and the next has no slot`, !!listening && Object.values(listening).filter((r) => r.status === 'no_resources').length === 1, statuses);

  // The tile itself: a cell per driver, and a switch that stops one playing without stopping the listening.
  const cells = page.locator('[data-testid="team-radio-cell"]');
  check('the tiles draw a cell per driver', (await cells.count()) === setup.drivers.length, String(await cells.count()));
  const summary = page.locator('[data-testid="team-radio-summary"]').first();
  const startText = await summary.innerText();
  check('every driver starts on', startText.startsWith(`${setup.drivers.length} OF ${setup.drivers.length} ON`), startText);
  await cells.first().locator('button').first().click();
  const offText = await summary.innerText();
  check('a click on a driver turns it off', offText.startsWith(`${setup.drivers.length - 1} OF ${setup.drivers.length} ON`), offText);
  const still = Object.values((await radioNow()).radio).filter((r) => r.status === 'listening').length;
  check('and it is still listened to', still === setup.cap, String(still));
  await cells.first().locator('button').first().click();
  const onText = await summary.innerText();
  check('a second click turns it on again', onText.startsWith(`${setup.drivers.length} OF ${setup.drivers.length} ON`), onText);
  // The switch on top mutes everyone and brings back only those that were on.
  await cells.first().locator('button').first().click();
  await summary.click();
  const mutedText = await summary.innerText();
  await summary.click();
  const backText = await summary.innerText();
  check('the switch on top mutes every driver', mutedText.startsWith(`0 OF ${setup.drivers.length} ON`), mutedText);
  check('and brings back the ones that were on', backText.startsWith(`${setup.drivers.length - 1} OF ${setup.drivers.length} ON`), backText);
  await cells.first().locator('button').first().click();
  await shoot('1-listening');

  // The chip that says what the main sound is turned down to under team radio, and its slider.
  const duckNow = () => page.evaluate(async () => (await import('/src/host/index.ts')).read().audioChannels.team_radio.duck);
  const chip = page.locator('[data-testid="team-radio-duck"]');
  check('the chip says what the main sound is turned down to', (await chip.innerText()) === 'MAIN 35%', await chip.innerText());
  const clockBefore = await page.evaluate(async () => (await import('/src/host/index.ts')).read().clock.timeSec);
  await chip.click();
  const slider = page.locator('[data-testid="team-radio-duck-slider"]');
  await slider.waitFor({ timeout: 5000 });
  await shoot('1b-duck-slider');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Shift+ArrowLeft');
  check('the arrow keys move it, by one and by ten', (await duckNow()) === 0.27, String(await duckNow()));
  const box = await slider.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  check('a click on the slider sets it there', Math.abs((await duckNow()) - 0.5) <= 0.01, String(await duckNow()));
  await page.keyboard.press('Escape');
  const chipAfter = await chip.innerText();
  check('Esc closes it, and the chip says the new level', /^MAIN (49|50|51)%$/.test(chipAfter), chipAfter);
  const clockAfter = await page.evaluate(async () => (await import('/src/host/index.ts')).read().clock.timeSec);
  check('its arrow keys did not seek the session', Math.abs(clockAfter - clockBefore) < 8, `${clockBefore} -> ${clockAfter}`);
  await chip.hover();
  await page.mouse.wheel(0, -100);
  await page.waitForTimeout(200);
  check('the wheel over the chip moves it by five', Math.abs((await duckNow()) - 0.55) <= 0.011, String(await duckNow()));
  await page.evaluate(async () => void (await import('/src/host/index.ts')).host.audio.setChannel({ channel: 'team_radio', duck: 0.35 }));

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
  // The tile shows it as a dot, and a click on the dot plays it again.
  const pastDot = page.locator(`[data-testid="team-radio-cell"][data-driver="${row.driver}"] button[data-dot="past"]`).first();
  await pastDot.hover({ timeout: 15_000 }).catch(() => {});
  const dotTitle = await pastDot.getAttribute('title', { timeout: 15_000 }).catch(() => null);
  check('the message has a dot that says its lap and how long ago', /ago/.test(dotTitle ?? ''), String(dotTitle));
  await pastDot.click().catch(() => {});
  const greened = await until('a green dot', async () => (await page.locator(`[data-testid="team-radio-cell"][data-driver="${row.driver}"] [data-dot="playing"]`).count()) > 0, 5_000);
  check('a click on the dot plays it again, and the dot says so', !!greened);
  await until('the dot replay ends', async () => !(await radioNow()).channel?.active?.owner?.startsWith('replay:'), 30_000);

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
