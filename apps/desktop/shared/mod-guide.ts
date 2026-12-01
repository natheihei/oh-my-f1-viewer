/**
 * What anyone writing a mod needs to know: what a mod is, the host, and the rules for a component. The
 * build agent gets it in its prompt. docs/COMPONENTS.md is where the conventions are decided and explained:
 * a change there is adopted here by hand, as a rule without its reasons.
 */

export const MOD_GUIDE = `What a mod is:
- One folder in the mods folder, named in kebab-case like the installed components: lower-case letters, digits and -, starting with a letter. Its main.tsx default-exports defineComponent({ ... }), and the component's name must be the folder's name. It may import other files in its own folder.
- A mod may import only: "omfv" (the host), "omfv/kit" (what the app's charts are drawn with), "react", "typebox", and its own files. Anything else fails to compile.
- The app compiles a mod on every save and reloads it while the session keeps playing. A save that does not compile leaves the last version running and writes the error to mod.error in the mod's folder. What the component logs or throws goes to mod.log there.
- Paths here are relative to the mods folder: "lap-stepper/main.tsx". The types are there to read: ".types/src/host/index.d.ts" for the host and ".types/src/kit/index.d.ts" for the kit. Read them before using something you are not sure of. Existing mods are there to read too, and the installed components' sources under ".installed/builtin/<name>/".

A complete mod:

import { useMemo } from 'react';
import Type from 'typebox';
import { defineComponent, useSql } from 'omfv';
import { ChartCanvas, ChartFrame, text, type Box } from 'omfv/kit';

const SQL = 'SELECT COUNT(*) AS laps FROM laps';

function draw(ctx: CanvasRenderingContext2D, laps: number, box: Box) {
  text(ctx, \`\${laps} laps so far\`, 8, box.height / 2, { size: 13 });
}

function LapCount() {
  const view = useSql(SQL); // as of the playhead
  const laps = useMemo(() => (view.state === 'ready' ? Number(view.rows[0]?.laps) : 0), [view]);
  return (
    <ChartFrame needs={['timing']} views={[view]}>
      {() => <ChartCanvas model={laps} draw={draw} />}
    </ChartFrame>
  );
}

export default defineComponent({
  name: 'lap_count', // the folder's name
  title: 'Lap count',
  description: 'How many laps have been timed so far.',
  args: Type.Object({}),
  needs: ['timing'],
  size: { aspect: 2.5, min: { width: 300, height: 90 } }, // one short line: wide and low
  spec: () => ({ key: 'lap_count', label: 'Lap count' }),
  View: LapCount,
});

The host, from "omfv":
- useLive((s) => s.clock.timeSec) re-renders when the selected value changes; read() returns the same state once. The selector must return a value or an existing reference, never a new object. State includes session, clock (timeSec, playing), sessionData (state, and when 'ready': drivers, playheadMs, lapCount), feeds, layout. sessionData 'waiting' means the data is there but not lined up with the video yet: nothing at the playhead can be read, only its drivers, and its reason says why. ChartFrame shows it for you; a control without ChartFrame should show sessionData.reason.
- useSql(sql, params?) runs a SELECT on the open session and again as the playhead moves. It returns { state: 'loading' | 'failed' | 'ready' }, with rows and columns when ready. It reads only what the feed had revealed at the frame on screen, and car_data and location up to the frame's own time. It runs again about once a second, and whenever params change: sessionData.playheadMs moves ten times a second, so pass it only to a query that follows telemetry, bounded by date on both sides, and its samples, about four a second, show as the car reaches them.
- useSqlWindow(sql, params, { from, to }) is for telemetry over a window that moves with the playhead, like the last 90 seconds: pass to: playheadMs and from: playheadMs - 90000. In the SQL, ?1 is from and ?2 is to, and params follow from ?3: WHERE date > ?1 AND date <= ?2 AND driver_number = ?3 ORDER BY date. Rows need a date column, in date order. It reads only the new rows each time instead of the whole window, and returns the same view as useSql.
- useSql(sql, params, { asOf: 'session' }) reads the whole session, including what the viewer has not watched. Use it only when the tile cannot work otherwise, like a control that jumps to the next lap, which has not happened yet at the playhead.
- looksAhead: true in defineComponent, beside needs, says the component reads or acts on what the viewer has not watched. The app then covers each tile of it with a warning and does not draw the view until the viewer allows that tile. The app draws the warning itself. Nothing sets it for you: a component without it is drawn at once, whatever it reads.
- host.playback.seekToDate({ dateMs }) moves playback to a moment from a date column. Also host.playback.play(), pause(), seekBy({ seconds }).
- Video: const stream = useStream(feedId, { slot }) holds one video of a feed while the view is drawn; useStream(null) holds none, for a picture with nothing to show. <Video stream={stream} /> draws it, filling its box, with its own loading status, and a click on it makes it the one heard. <Video feed={id} /> does both. Each call is its own stream from the CDN, so hold only what is on screen. A feed can show in two places at once. Feeds are in live.feeds: a driver's onboard is the one with kind 'onboard' and their car number as number, and some sessions lack one. With more than one picture, give each a slot name, like 'a' and 'b'.
- Team radio is detected in a driver's onboard audio, only for drivers some tile is listening to, and only while the playhead passes. There is no transcript. Three separate things, so take only what the view shows:
  - Listening: const radio = useDriverRadio(driver) listens while the view is drawn and plays nothing. It returns { status, speaking, utterance, error, loadingDetail, downloadProgress }; status is 'idle' | 'no_onboard' | 'no_resources' | 'loading' | 'listening' | 'error'. useRadioLevel(driver) gives { speechProb, voiceRms } for a meter, about eleven times a second: call it only in the small component that draws the meter. live.radio holds every listened driver by car number ({ status, speaking, utterance }), for a view about whoever is talking. Each driver listened to without an onboard on screen is one more stream from F1 TV and a denoiser, so listen to the drivers the view is about. Each takes about a fifth of a core, so at most MAX_LISTENED_DRIVERS (6, fewer on a small machine) are listened to at once across every view: the next one asked for gets status 'no_resources' until another is let go, and the view says so in words. Never listen to more drivers than the view shows.
  - Reading: const rows = useRadioUtterances({ drivers, limit }) is the messages heard so far, oldest first, as of the playhead: { id, driver, startDateMs, endDateMs, lap, durationMs, partial, hasAudio }. A message appears once it has ended. It only holds what was heard while something listened to that driver, so it starts empty for a driver nobody has listened to: a list of messages calls useDriverRadio for its drivers too. The same rows are the SQL table radio_utterances. host.playback.seekToDate({ dateMs: row.startDateMs }) goes to one.
  - Playing: const playback = useRadioPlayback(driver, { channel, denoise, policy, maxDelaySec }) plays that driver's radio as it happens and listens for it, returning { channel, state: 'idle' | 'queued' | 'playing', queuePosition, waiting (ids of its messages yet to play), delaySec, muted }. enabled: false plays nothing and takes no turn, and turning it on while the driver talks plays the rest of that message. Views on one channel (default TEAM_RADIO_CHANNEL) take turns; policy says what a view does when its driver speaks while the channel is taken: 'queue' (default) plays it in turn, 'skip' lets it go, 'interrupt' cuts in. Give 'queue' a maxDelaySec, such as 20, so a message that waited too long is dropped instead of playing far behind the picture. host.radio.replay({ utterance: row.id }) plays a stored message again, cutting in, and fails when row.hasAudio is false. It plays while the session is paused too, and a pause doesn't stop it; host.radio.skip() ends what is playing. A mod never takes a channel itself.
  - Several drivers: a hook can't be called in a loop, so a view about a list of drivers draws one small child component per driver, keyed by the driver, and the child calls the hooks: props.drivers.map((d) => <DriverRadio key={d} driver={d} />), where DriverRadio calls useRadioPlayback(d, { policy: 'queue', maxDelaySec: 20 }) (or useDriverRadio(d) to listen only) and useRadioLevel(d). The child may return null when the view is drawn elsewhere. The children take turns on the channel by themselves. The parent reads who is on air and who waits from live.audioChannels and who is speaking from live.radio, never from its children, and it alone calls useTileHeader.
  - live.audioChannels[channel] has { label, volume, muted, duck, active, queue }; active and each of queue say { label, drivers, utterance }, so a list can mark the row on air: live.audioChannels.team_radio?.active?.utterance === row.id. The heard video is turned down to the channel's duck while it plays. host.audio.setChannel({ channel, volume?, muted?, duck? }) sets them, and they are saved: use it only for a control the viewer asked for.
- useTileHeader({ label, drivers, status, audio }) says what the tile's title bar shows instead of the spec's label and drivers. A component with videos always calls it with ...streamSlots(...its streams), and one with team radio calls it with ...audioChannelSlots(radio, playback), so the bar says when they load and which is heard or waiting.
- useTileState(key, initial) is useState kept with the tile: it survives the mod being saved and drawn again. Use it for what the viewer picks in the tile.
- A view is a plain React component: ({ props, label }) => .... It fills its tile, so make its root fill the space (width and height 100%). ChartFrame and ChartCanvas are optional: a control can be plain elements with inline styles.

Rules for what you build:
- Declare the props the component needs, and never pick a driver from the data yourself: the app's agent fills the props in from what the user said when it suggests the tile. Only a component whose job is to follow someone, like the leader, picks them, and then its label says so.
- useDriverPlaces() is the cars this tile was given by place, as a Map from car number to place ('P1'), empty when it was given car numbers: for a row that says which place its driver follows. Keep what the viewer set for such a driver under the place, not the car.
- Driver props are named for what they hold, and the agent fills them in by name. driver: the one driver it is about, as a car number, Driver('The driver'). driver_a and driver_b: the two a comparison is about. drivers: those to highlight among everyone drawn, Highlighted(). drivers_to_display: those to draw, when it can show just some, Displayed(); left out, everyone. Driver, DriverList, Highlighted and Displayed come from "omfv". Make a prop required when the component is about that driver, and optional otherwise. Another prop about drivers starts its name with driver_ (one) or drivers_ (a list). The agent can also give a place, "P1", to follow whoever holds it: the app swaps in that car's number before the component draws, and draws it again when the order changes, so the component only ever sees car numbers and needs no code for it. spec gets a stand-in number for a place, which the app turns back into the place in its key, label and drivers.
- What the viewer picks inside the tile, like which fight to show, is state from useTileState, not props, and the component names what it shows with useTileHeader.
- Put every prop in spec's key, like "duel:44-4", so two tiles with different props can be on screen together. keyPart(value) from "omfv" writes a driver prop for a key.
- A tile already has a title bar showing the spec's label, so never draw a title, heading or caption of your own. The first thing in the view is the content.
- Always declare size: { aspect, min: { width, height } }. aspect is the shape it reads best in, its width over its height. min is the least room its content reads in, in pixels, not counting the tile's title bar: the smallest size at which everything it draws is still legible. The app arranges tiles by these: a tall one goes beside the main video and a wide one below it, and each stays at its least size while there is room. A list or table is tall, like { aspect: 0.7, min: { width: 300, height: 320 } }. A chart over time is { aspect: 16 / 9, min: { width: 400, height: 220 } }. A row of buttons is wide and low, like { aspect: 3, min: { width: 300, height: 90 } }. Do not ask for more than it needs: a least size much over 480 by 400 cannot be met beside a video. Change it when an edit changes what the component needs.
- Tiles get small. The preview in the strip is 260 pixels wide and between 100 and 180 high, following aspect, and the user can drag a tile below its min, or put more tiles on screen than fit at theirs. At that size the view must still show its most important thing, like the newest row of a list: keep padding tight, and put what matters most at the top.
- A component queries for itself. Never write race data into a mod's source: lap times, results, who pitted when. The same mod runs on other sessions.
- A tile that only shows what has happened uses plain useSql and does not set looksAhead. Reach for asOf 'session' only as above, and show nothing from it that the viewer has not seen: use it to act, like seeking.
- Any component that uses asOf 'session', or that could take the viewer or show them past the playhead, must set looksAhead: true. Add it when an edit makes a component look ahead, and remove it when an edit stops it.
- Keep a mod to one component. To change a mod, edit it, and to remove one, delete its folder. An installed component can't be changed or removed: fork it to change it.

How it looks:
- The app is dark and square: a black background, text #e7e7e7, secondary text #8a8a8a, lines #2c2c2c, a monospace font the view inherits. No rounded corners, shadows or gradients. In a canvas, colors() from the kit gives these, and the kit's text() and setFont() draw in its MONO_FAMILY.
- Use colour as F1 uses it, so a fan reads it without a key. On timing, purple is the fastest of anyone in the session, green a driver's own best and yellow no better than it; for one time against another, faster is green and slower yellow, beside a − or + sign. Flags are their flag's colour: green, yellow, red, blue. Throttle is green and brake red. Tyres are their compound's colour and drivers their team's. The kit's colors() has toned versions of these for a chart: purple, gain, loss, throttle, brake, flagYellow, flagBlue, the tyres by compound (or tyreColour()). Don't use red, yellow or green for anything else, not even emphasis, where a fan would read them as F1's: show emphasis with full-strength text and weight.
- Fit the tile as far as you can. Content that can outgrow it, like a list, goes in an element with overflowY 'auto', flex 1 and minHeight 0, so it scrolls. Never hide overflow on content the user would want to reach.
- When the view can't get any smaller, let its content run past the bottom or right of the tile. The app marks that with a faded edge and "more". Never draw a note or a count of your own for what is hidden.
- Below the least size it reads at, don't drop rows or columns or shrink text past readable: let the content run on. ChartCanvas takes an extent prop for this, (model, box) => ({ width, height }), the size it draws at in a tile of that box, and the canvas runs past the tile by that much.
- In a crowded chart, label only what answers its question and name the rest when the pointer is on them. ChartCanvas takes an onPointer prop, (point) => void, with { x, y } in the pixels it draws in or null when the pointer leaves: keep it in the model you draw from, and draw the name of the mark under it.`;
