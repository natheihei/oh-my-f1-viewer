# Architecture

```
┌ Renderer ─────────────────────────────────────────────────────┐
│ Components  what a tile can show, from the app or from mods   │
│ Shell       palette · timeline · countdown · / commands       │
│ Agent       tools built on the host · gates                   │
│ ── Host ──  the only thing the three above may use            │
│ Data        session · clock · synced streams · session data   │
│ Layout      layout tree → solver → GridStack placeholders     │
└─────────────┬─────────────────────────────────────────────────┘
              │ typed IPC (shared/api.ts). Tokens never cross it.
┌ Main ───────┴─────────────────────────────────────────────────┐
│ F1 TV sign-in, catalog, playback · license proxy · Widevine   │
│ session database + live socket · circuit · agent (pi)         │
│ mods: watch, compile, serve                                   │
└───────────────────────────────────────────────────────────────┘
```

`tests/layers.test.ts` fails if anything reaches around the host, or if anything but the data layer talks to the main process. The layout knows
nothing about video: a tile just names a component, so charts can be added by defining one and listing it in `src/components/registry.ts`,
or from outside the app in a [mod](MODS.md). The app's own components are installed: each is a folder shaped like a mod's, which can be
read and forked into a mod but not changed (see [MODS.md](MODS.md#installed-and-local)).

[DESIGN.md](DESIGN.md) has the direction this is heading in, and why.

## Host (`src/host`)

Everything a component, the shell or the agent can do goes through here. [HOST.md](HOST.md) lists every read and write:

- **Reads:** `useLive(selector)` re-renders only when the selected value changes, and `read()` gives the same state once, outside React. `useSql` and `host.data.sql` read the session's
  time series, and can't write.
- **Writes and queries:** typed functions such as `host.playback.seekBy({ seconds: -10 })`. Each declares its description and argument schema, and
  none of them checks who's calling. Policy, such as spoiler approval, belongs to the caller.
- **Primitives:** `useStream(feed)` holds a video of a feed and `<Video stream />` draws it, and `<Grid>` draws the layout. Holding a video
  is what asks for the stream, the one thing that isn't a write function, because a video's life follows what shows it. Any component can
  hold videos, as many as it likes: `video` is one component among the rest, and `battle` holds two. A component says what its title bar
  shows with `useTileHeader`, and keeps what the viewer picks in it with `useTileState`.

## Charts (`src/components/<name>`, `src/kit`)

A component is a spec that takes props and draws in a tile; nothing about charts is special. Charts are the components drawn on a
canvas with the kit. Each component is a folder named for it, shaped like a mod's: `main.tsx` holds the `defineComponent` declaration
(the description the agent reads, `args`, `sessions`, `needs`, `size`), its SQL, a pure function from rows to a drawable model, and the
drawing. They draw on Canvas 2D by hand, with no chart library. Like a mod, a component
imports only `omfv` (the host, `src/host`), `omfv/kit` (the kit, `src/kit`), React, TypeBox and files in its own folder: the names
resolve through an alias in `vite.config.ts` and `tsconfig.json`. That is what lets its folder be copied into a mod as it is, to fork
it. What two components share goes in the kit: the running order and fights (`kit/fights.ts`), race control's messages
(`kit/race-control.ts`) and the pit window's model (`kit/pit-window.ts`). The kit:

- **`kit/chart-frame`** wraps every chart. It shows a short message instead of the chart while session data isn't ready, a dataset in
  `needs` is absent or failed, something else in `waits` isn't there (such as the circuit, through `circuitMessage`), the query
  failed, or there are no rows yet, and it holds the chart's error boundary. Messages say what's missing, never anything about the race.
  While the data waits only for the viewer to mark the start (`sync.needed`), the message offers "Mark the start", which opens the sync
  strip (see "Aligning data to video").
- **`kit/chart-canvas`** sizes a canvas to its tile at the screen's pixel ratio and calls the chart's `draw(ctx, model, box)` only when the
  model or size changes. Below 300 × 150 the box is `compact`, and charts drop axes and labels, so the suggestion strip's preview reads as
  a thumbnail. `extent` lets a chart draw past its tile, and `onPointer` hands it the pointer, to name what's under it.
- **Helpers:** linear scales and ticks, axis labels with grid lines only where a value is labelled, polylines, end labels pushed apart,
  text, gap and lap time parsing, tyre age, driver colours from the roster (a team's second driver dashed) and tyre colours from the theme.
  For lap-based charts (`kit/laps.ts`): neutralised laps, the clean-lap rule, tyre age, medians, and where the lap axis ends.
  The accent red is never used inside a chart: it would read as a team or a soft tyre.

**Telemetry charts** (`track-map`, `car-telemetry`, `pedal-barcode`, `speed-ribbon`) read `location` and `car_data`, about 1.5 million rows a race,
and need `telemetry`, which a live session doesn't have. Their geometry is in `kit/track.ts`: the outline turned and fitted to a tile,
its length, and a position projected onto it as distance along the lap.
- **Bound every telemetry query by `date` on both sides.** The key is `(session_key, date, driver_number)`, so a `date` range is an
  index range and a driver filter alone is a scan. Pass `sessionData.playheadMs` as a parameter and use `date > ? - window AND date <= ?`:
  a row is never revealed before its `date`, and without the upper bound the range runs on through every row after the playhead (13ms
  instead of 0.3ms at lap 20).
- **Telemetry goes by its own `date`.** The feed sends it in a batch about once a second, each holding the last second's four samples, so
  gated on when it was sent the charts jumped once a second. `car_data` and `location` are `shownAtDate` in `shared/session-tables.ts`:
  each sample shows once the playhead reaches its `date`, so they play out one by one, about every 260ms, in step with the picture.
- **Re-query only when the answer can change.** `useSql` runs again on every revision, about once a second, and whenever its parameters
  change. `playheadMs` moves every 100ms without a revision (`PLAYHEAD_MS` in `session.ts`, apart from the 200ms sync tick), so a query
  passed it runs ten times a second. That's right for the map and the live telemetry, which move with every sample. `pedal-barcode` keys its
  completed laps on their starts, so those parameters only change when a lap is completed.
- **Read only the new samples.** `car-telemetry`, `speed-ribbon` and `pedal-barcode`'s lap in progress hold up to 700 rows. Read whole
  ten times a second, they cost 3ms a tick in the database thread and moved 1,400 rows a tick to the renderer. `useSqlWindow` reads
  the window whole once a revision, then only the rows after its last read, under 1 a tick, and drops what fell out. The map and the
  backdrop's trail read about 20 rows, so they still use `useSql`.
- **Don't redo work for rows that didn't change.** `pedal-barcode` placed every position of its six laps on the outline on every
  redraw, half the renderer's script time. `cachedProjector` in `kit/track.ts` remembers each point's place, so the laps done are
  placed once.

To add one: make its folder with a `main.tsx`, keep the rows-to-model function pure and test it, and list the component in
`src/components/registry.ts`. `electron/mods/installed.test.ts` forks every one into a mod and compiles it, which fails if one reaches
outside its folder.
Keep the model's reference until its rows change (`useSql` already does for its result), so the canvas redraws only then.
`scripts/charts-check.mjs` puts the charts on screen over a real replay and saves screenshots.

## Data layer (`src/data`)

`session.ts` is the only source of "now". Upper layers acquire streams, read the clock, and issue play, pause and seek. They
never touch a stream's time.

- **Streams** (`stream.ts`) own their `<video>` and Shaka player outside React, so nothing in the UI can restart one. There's one per
  holder, named by a video id, so a feed shown in two tiles is two streams, synced to the clock on their own: two of a feed can sit up
  to the sync threshold apart. One let go is kept for a moment, and a new holder of the same feed in that moment takes it over, so a
  preview becoming its tile, or a component drawn again, carries on playing.
- **Sound** belongs to one video, not a feed, so moving it between two videos of a feed never jumps. Clicking a picture makes it the
  one heard. When the heard video stops, the sound moves as `HOST.md` says under `host.audio`.
- **Clock.** A reference stream drives it: the main feed when available, otherwise another stream. With no streams at all an
  internal timer takes over, so closing the main feed doesn't stop time. A seek made while no stream shows is kept: a stream
  starting meanwhile loads there, and the next reference is moved there once its metadata is in and it isn't seeking. Before
  that, the player would put it back at the start it loaded with.
- **Startup.** Streams start one at a time and wait out CDN hangs (see STATUS.md).
- **Sync** (`sync-engine.ts`) runs every 200ms: seek on 0.5s of drift or more, nudge playback rate on smaller drift, and hold
  everyone while the reference stalls. The decisions are pure and unit-tested.
- **Reveal.** A new stream reports `resolving`, `loading` and `syncing` before `ready`, and its tile shows that status instead
  of the picture until it is within 0.25s of the clock.
- **Session data** (`session-data.ts`) is the session database from this side: the calendar, the roster and lap count, and SQL over the rest, all as of the frame on screen, never later. Its `state`
  says whether there's data and, if not, why. The database itself lives in `electron/timingdb`, on a worker thread. See [SESSION_DATA.md](../../../../docs/SESSION_DATA.md).

### Aligning data to video

Neither timeline starts at the race start: replay video has a lead-in (lights out at 512.9s for the 2026 Mexico race), and the
feed starts 13-60 minutes before lights out. The video always plays. The data is only shown once the frame on screen can be placed on it to
within a second or so (`time-map.ts`):

- **A replay** needs the video second of lights out or green, anchored to where the feed's session clock starts running. The viewer's mark
  (below) gives it, else the start OMFV publishes for the video (`v1/starts/` in `omfv-refdata`, found by `apps/startfinder`), else nothing
  and the data waits. MultiViewer's `session_start` used to, until its API began refusing anonymous requests.
- **Live**, the stream's wall clock says what time each frame shows, but it runs ahead of the picture: 7.6-8.0s at Las Vegas FP2 2026, by the
  countdown on screen. The playhead is the wall clock less the session's lead: the viewer's mark, else a published lead (reserved: none is
  published yet), else 7.6s.

**The published start.** `electron/timingdb/published-start.ts` fetches `v1/starts/{contentId}.json` when a video opens, sends the cached
copy at once and revalidates it with its ETag, and looks again every 10 minutes while the video has neither a published start nor a mark.
It's kept in the session database's `t_kv` apart from the viewer's marks, so removing a mark goes back to it. A wrong start is published again
as withdrawn, never deleted, so a 404 or a failed fetch keeps the cached copy and a withdrawal drops it. A start published for another
session key is ignored. Each status carries it as `published`, and `sessionData` applies the viewer's mark of the video's kind first, then it.
The contract is in [docs/REFDATA.md](../../../../docs/REFDATA.md).

Until then, `sessionData` is `waiting`, with a short `reason` and a longer `detail`: charts show the reason, with the detail on hover, and the
agent's reads at the playhead fail with both.

**Marking the start by hand.** SYNC ± beside the timeline opens a menu: "Mark the start manually", or "Mark the start again" over a mark,
and, over a mark, "Remove manual mark" when there is something to go back to: the start OMFV publishes for the video, or, on a video with a
frame time (live or DVR), the default lead. A replay with nothing published has nothing to go back to. The items alone tell the viewer
whether their mark is in use, so the menu doesn't say what lines the video up (`live.sync.source` does, for the host). A chart waiting
only for the mark offers it too. The sync strip then docks over the timeline, hiding the palette: the video pauses (at the start in use, if there is one), its
buttons step it 30 s, 10 s, 1 s, 0.1 s or 0.02 s (a frame) either way, Enter marks the frame on screen, and Esc goes back to where the viewer was. Once
marked, the video plays on and the same buttons move the mark, until Done. The arrows stay the timeline's 10 s skip throughout. The start's name follows the session: lights out for a race or sprint, the green
light otherwise. The mark's kind follows how the video is placed: a `replay` mark is the video millisecond of the start, and a `live` mark,
for a stream with a frame time, is that time at the mark less when the feed's clock started. The main process keeps both in the session
database's `video_marks` table, per session, F1 TV content id and kind, and sends them with every status. Only a published start also places a replay.
The ops are `host.sync` (`src/host/sync.ts`), and the state is `live.sync` and `live.syncStrip`. The agent gets no tool for it, since it
can't see the picture: the waiting `detail` tells it to point the viewer at SYNC ±. The scheduled start, good to about a minute, and a replay's wall clock, which F1 OpenViewer puts first
and which ran about 15s ahead of curated lights-out, aren't used.

Live data is held until the video reaches it, because F1 TV's live video runs tens of seconds behind the feed (about 45s
when measured). F1 OpenViewer applies records on arrival, and lists this as a known limitation. Each row stores when it arrived, so rewinding
the video just changes which rows show. Until the video reaches when the capture began, `sessionData` is `waiting` too, and says how long.
Waiting, it still has the roster, so driver codes and `@` mentions work from the moment a live session opens.

Live streams sit 8s behind the edge. Closer than that starves their buffers: at 2.2s back, onboards drifted over a second and stayed
at low quality.

## Layout layer (`src/layout`)

`model.ts` holds the layout and all changes to it as pure functions: a flat list of tiles, each with an id, a component and a grid
rect. The id names the tile while it's on screen, through moves and new props. (Groups of tiles were taken out in #101: nothing used
them.)

Components don't live in the grid. `stage.tsx` keeps a flat list of hosts, one per tile, under transparent GridStack placeholders,
and each host follows its placeholder every frame. This is what makes GridStack safe: rebuilding its items removes and re-adds them
in the DOM, which would stop a `<video>`, but placeholders hold nothing, so `grid-surface.tsx` just rebuilds them when the layout
changes.

- Auto-layout is broadcast-first: the main tile is top left, and the rest go in a rail beside it or a band below it. The main
  tile is assigned with `host.layout.setMain`, which opening a session does for the main feed. With none assigned, tiles share the grid. Which goes where follows each component's declared shape and least size, and `src/layout/solve.ts` picks the arrangement that
  keeps tiles at their least size with the main tile as large as that allows. Tiles about one driver, or added from one batch of
  suggestions, are placed as one block. See [COMPONENTS.md](COMPONENTS.md) for the rules and [AUTO_LAYOUT.md](AUTO_LAYOUT.md) for the solver.
- Each tile has a title bar drawn by the grid, with its label, state slots and a close button. A label that names drivers draws
  each as a driver code, from the roster, and is drawn again when the roster changes. A component may replace the label and drivers
  with its own, from `useTileHeader`. The slots say which tile carries the sound and when a stream is loading or catching up, both as
  the component reports them, and when a tile may look ahead, so nothing floats over the content. Only the title bar drags
  and only the edges resize: everything else on the grid lets the mouse through to the component underneath. Holding Alt
  (Option on a Mac) makes the whole tile drag as its title bar does, and the component gets no mouse until it's let go.
- A tile draws a hairline on its right and bottom edges only, so neighbours share one seam. Tiles are black on a slightly lifted
  ground, which is what separates them where there's no neighbour.
- A full grid has no empty cells to drag into, so dropping a tile on another swaps them.
- After a mouse edit the layout stays as arranged, and new tiles go in the largest free space, or re-tile if there is none. A tile
  that would leave some tile under 3 cells either way is refused instead: see [COMPONENTS.md](COMPONENTS.md).

## When the palette hides, and what's unread

The palette hides itself in one case: 3s after the viewer moves elsewhere in the app (`AWAY_HIDE_MS` in `src/shell/palette.ts`), whatever
the agent is doing — or at once on another click outside once it has already lost focus. Moving away is focus leaving the palette, or a press outside it where nothing takes focus, such as on a video. The
window losing focus isn't, and nor is a press in the palette that leaves focus on nothing, as on the history's text. Otherwise it stays,
however a turn or a `/` command ends, until the viewer presses Esc or its key. While something of the viewer's holds it open (nothing else
on screen, build mode, a panel, errors they attached), it stays, and the hold ending while the viewer is away starts the 3s. Nothing else on
screen is no session and no landing page, as during onboarding or the countdown: the landing page doesn't hold it, and picking a row there
unfolds it with the session in the input.

What comes while the viewer is away or the palette is hidden is unread: a reply, an error or fix, or a question for them (suggestions, the
spoiler check, an offer of build mode). Unread, the frame goes white and twice as thick. Focus, a click or typing in the palette reads it.

The agent's questions don't hold the palette open. With the viewer in it, one shows and takes focus there. From elsewhere it never
unfolds the palette or takes focus: it waits folded, unread, and an open palette with one folds 3s after the viewer moves away like any
other. Folded, the palette says what waits in place of a tip, first what the agent can't go on without: the spoiler check, then the offer,
then what was suggested. With none, it says the start of an unread reply. The palette's key from elsewhere brings the viewer to it, on the
question waiting if there is one, even while it's still showing; from in it, the key hides it. Folded, the suggestions' previews are let go,
and their streams start again when the palette opens.

## Commands and agent tools are separate

- **`/` commands** (`src/shell/commands.ts`) are for the user: account actions.
- **Agent tools** (`src/agent/tools.ts`) are for the model. Users never invoke them.

Both use the host, but neither can call the other.

## Settings and UI state across restarts

The app's settings are one JSON file in the profile, `<userData>/omfv-settings.json`, which main owns (`electron/settings.ts`). The
agent's are under `agent`, and the renderer's small UI state under `ui`. Being in the profile, they're the same for every build that
runs on it, whatever origin its page is served from. Edit the file by hand only while the app is closed. One that doesn't parse, or
holds no JSON object, is read as empty and kept: the first change moves it aside to `omfv-settings.json.bad` (or `.bad.1`, …, never over
an earlier one), says where in main's log, and then writes the new file.

The UI state, the master volume, the background and the palette's history cap, is kept by the shell, above the host. The host holds
it while the app runs. Before the first render, `src/main.tsx` reads what was saved through `host.savedState` (`src/data/saved-state.ts`),
and the shell gives it back to the host through the host's ordinary writes (`src/shell/persist-volume.ts` and beside it). Each change
the shell saves through `src/shell/ui-state.ts` goes to main, which writes the file a moment later, and at once on quit. The host
doesn't know any of this happens.

## Agent

`electron/agent/agent.ts` runs a conversation on [pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable), pi's
harness without its terminal agent, on the provider, model and thinking level chosen in `/settings-agent`. Models and sign-ins are
pi-ai's. It lives in main because it holds the credentials. Tools run in the renderer because it owns layout and playback, so their
definitions come with each message and each call goes over IPC.

Messages go to one of three agents, each with its own prompt and conversation, and the renderer says which (`src/agent/bridge.ts`):

- **Picking**, with no session open: `PICK_PROMPT` (`shared/view-prompt.ts`), the event list for reference, and only the tools that
  find and open a session, `list_sessions`, `list_live`, `list_upcoming` and `load_session`.
- **Viewing**, once one is: `VIEW_PROMPT`, then the events, the components and the tables, and every viewing tool. It keeps the
  picking tools, to switch sessions, and `close_session` leaves the session for the picking agent's screen.
- **Building**, in build mode: see [BUILD_MODE.md](BUILD_MODE.md).

A message also carries its scope: `pick`, or one opening of a session, which the renderer tells apart by the session object the data
layer makes on each open. A message whose mode or scope differs from the conversation's closes it and starts a new one, so opening a
session, even the same one again, or closing it starts afresh. When a call opens a session part way through a turn, its result
carries a hand-off: the new scope, app state, reference and tools. That run ends there, with every call left in its round answered
without running, and the same message is answered again in a new viewing conversation, so "2025 Mexico race with Norris" opens the
race and then suggests his onboard in one turn. A message is handed on at most twice. A call that closes a session, as a failed switch
does, carries only the picking tools, and the turn goes on in the same conversation.

Each conversation is a Harness of its own with three extensions: the prompt, as one section holding the app's words and then the
reference; the renderer's tools, replaced by installing the extension again; and the rules, which are hooks. The cap on tool rounds
per message is the conversation's `maxTurns`. Nothing of pi's own is in the prompt, and the model can only call what the app defines.

What the agent keeps:

- **Its settings** are under `agent` in the app's settings file (`shared/agent-settings.ts`): the provider, model and thinking level
  `/settings-agent` chose, and the compaction and retry policy, which is changed by hand. The agent reads them from main at each use,
  and writes them when a provider is connected or a model chosen.
- **The provider's credential** is in `<userData>/omfv-credentials.json`, beside F1 TV's sign-in and like it encrypted with the OS
  keystore (`credentials.ts`), in the shape pi-ai gives it. A file that decrypts but doesn't parse reads as signed out, with a
  warning, and the next write moves it to `omfv-credentials.json.bad` first instead of writing over it.
- **Each conversation** is a SQLite database of its own in `<userData>/conversations`, `<time>_pick.sqlite`, `<time>_view.sqlite`,
  or `<time>_build.sqlite` for build mode's agent ([BUILD_MODE.md](BUILD_MODE.md)): pi-durable's own storage, holding every entry as the model saw it, the
  prompt and each change to it, `app_state`, tool calls and results, summaries, the edits that cut down a read-ahead turn, and token
  use. It's for review, and so a crash loses nothing: it's never resumed, so a new conversation or a restart starts empty.
  `node devscripts/conversation.mjs [pick|view|build|<file>]` prints one. They hold whatever the agent read, including race data, stay on
  this machine. Starting one deletes all but the newest 100 of its kind (`KEPT_CONVERSATIONS` in `agent.ts`).
- The build agent's file tools reach only the mods folder. Nothing in that folder is loaded as configuration or run in main.

`src/agent/tools.ts` builds each tool from the host function it calls, with one `expose` entry. A tool with no arguments of its own takes the
function's schema, and one with its own must type-check against the function's through `adapt`, so a host change that breaks a tool fails
to compile. Only what's specific to the agent lives there: names, model-facing wording, matching names like "Hamilton" to feeds, and gates
that refuse a call.

- **Why not `codex app-server`.** It keeps built-in tools even with every feature flag off. In testing it still offered
  `apply_patch`, sub-agents and image generation, and tried to read `/etc/hostname` with `view_image`. With pi, no tool exists
  turned off, the model can only call what we define.
- **Spoilers.** The agent can seek to a moment (`seek_to`) and query the session's SQL (`query_session`). Reading past the playhead and
  seeking forward ask `spoilerGate` (`src/agent/spoiler-gate.ts`) first, on every call, in the agent's tools, not the host. The gate shows the
  viewer a spoiler check. With approval the agent may answer from what it read, for that turn only. Other tool results, the `seek_to` result
  and `app_state` hold nothing about how a session turned out: `app_state` adds only the playhead and the roster. There is still no race-state
  tool. See [SPOILER_PREVENTION.md](SPOILER_PREVENTION.md).
- **Providers and models.** `/settings-agent` pulls every built-in provider (with chat models and interactive sign-in), every chat
  model, and every connection way straight from the installed `pi-ai` (`builtinProviders()`), listed in alphabetical order with no
  extra provider or model allowlist. `electron/agent/supported.ts` holds only optional `recommended` defaults (`openai` for now:
  GPT-6.1 Terra at medium): connecting a provider with a recommended default starts on it, while connecting any other provider
  leaves the viewer to choose a model from its list. Opening the panel scrolls to the active (or recommended) provider and model in
  place rather than re-ordering them. GPT-6 Luna and GPT-6.1 Terra have run the app's tools on a ChatGPT plan. Nothing has run on an
  API key yet.
- **Models set up by hand.** For power users, a file: `models.json` in the app's user data folder, for a local model on Ollama,
  LM Studio, llama.cpp or vLLM, or any OpenAI- or Anthropic-compatible server. It's edited in the viewer's own editor, never in the
  app: `/settings-agent` → Advanced shows where it is, opens it (making it the first time from an example, named "Ollama (example)") and says what's wrong
  with it, if anything. It also copies a prompt for the viewer's own coding agent to write the file (`customModelsPrompt`), which
  names the file, its schema and an example, `models.example.json`, and has the agent settle which model to connect before it writes;
  and it copies the list of what's wrong, to paste back to that agent. The app writes a JSON Schema beside it, `models.schema.json`
  (`electron/agent/models-schema.ts`), and the file names it in `$schema`, so an editor completes the fields, describes them and
  marks mistakes. A model's own objects in that schema, such as `compat` and `cost`, are the installed pi-ai's schemas for them.
  The file is what pi-ai's `createProvider()` takes, as far as JSON can say it (`shared/custom-models.ts`): each entry of `providers`
  is one call, with its key as the `id` and `name`, `baseUrl`, `headers` and `models` as that call's options, and each model a
  pi-ai `Model` with its fields passed on as written. So pi-ai's own
  [documentation of custom providers](https://github.com/earendil-works/pi/blob/v1.6.1/packages/ai/README.md#custom-providers) is the
  documentation of a model's fields, and Advanced links to it as of the pi release the app is built on (`PI_VERSION`). The app fills in what a `Model` needs and nobody should have to type:
  `provider`, `api` and `baseUrl` from the provider's unless the model has its own, and a default for the rest but `id`. Two of
  `createProvider()`'s options are code, so the file names them instead: `api` is `openai-completions`, `openai-responses` or
  `anthropic-messages`, the pi-ai APIs wired in (`electron/agent/custom.ts`), and the auth is the provider's `apiKey`, for a server
  that needs one. It isn't the `models.json` of pi's coding agent, which has fields of its own, such as a key read from the
  environment or from a command. The file is read by the main process only, at each use, and the folder is watched so a save is
  taken up at once: a conversation on one of its providers starts over, and the panel is told. The renderer, where mods run, is
  never given the file's text and can't write it, so a mod can neither read the key, which is in plain text in the file, nor point
  the agent at another server. A file with anything wrong in it is used not at all. Unknown fields are errors, so a typo isn't
  silently ignored. Each provider is listed in the panel after the supported ones, with its models and pi's thinking levels for
  each. None of its models is recommended: the app only recommends among the ones it ships with. When the provider or model in use
  is gone from the file, nothing is chosen in its place: the agent isn't set up, and the next message says what went. It needs no
  connecting: choosing one of its models uses it, and the supported provider's sign-in stays.
- **One provider at a time.** Connecting another provider removes the first only once the new one succeeds, so a cancelled or failed
  connection changes nothing. Switching provider starts a new conversation. A new model or thinking level applies from the next
  message, in the same conversation.
- **Only credentials stored through the panel count.** Keys in the environment, like `ANTHROPIC_API_KEY`, are never used. A provider from `models.json` uses its own `apiKey` and nothing else.
- **History.** Compaction summarizes old turns when the context nears the model's limit. A turn that read past the playhead is cut
  down to the viewer's message and the agent's words as soon as it ends: one more entry says how each of the turn's entries reads
  from then on, so later requests and summaries see the cut-down turn, and the stored entries stay as they were. A summary made
  while a turn is still using what it read ahead is made by the app, from the turn cut down the same way.

## Sign-in

- **F1 TV** uses an in-app window on F1's real page and reads its `login-session` cookie, as F1 OpenViewer does. An external browser
  can't hand that session back.
- **The agent's provider** is connected in `/settings-agent`. A ChatGPT sign-in uses your real browser, with pi running the local
  callback on port 1455. An API key is typed into its own small sandboxed window (`electron/agent/key-window.ts`), not the app's
  renderer, because mods run there with no sandbox and could read it. The key goes straight to main, and the renderer never sees it.
- Both sign-ins are encrypted with the OS keyring: F1 TV's in `omfv-session.json` and `omfv-cookies.json`, the agent provider's in
  `omfv-credentials.json`. Chromium doesn't detect a keyring outside GNOME and KDE, so `main.ts` sets
  `--password-store=gnome-libsecret`. Without it, tokens would silently be stored in plain text on Hyprland.
- **The keyring keeps the key under the app's name**, `oh-my-f1-viewer` from `package.json`, so a copy of these files works in
  another profile of the same app on the same machine, and renaming the app loses them. The app was called f1a until
  2026-11-16. On the first start with the default profile, `electron/old-profile.ts` copies the mods (with their `'f1a'` imports
  renamed), settings, conversations, the timing database and the caches from `~/.config/f1a`, but not the sign-ins, so both are
  signed in again. The old profile is left as it was.
- **Onboarding** (`src/shell/onboarding.tsx`) leads a first launch through both, over the empty screen. It shows until both
  are done or it's skipped, and not at all for a profile already set up; `/reset-onboarding` shows it again. When the second
  step finishes it gives way to the landing page. The `onboarded` flag is kept with the UI state
  (`src/shell/onboarding-state.ts`). Its numbered steps keep one height as they open, and a finished step hands on to the
  next one not done. A device code from a model's sign-in shows set apart, with Copy.
- **The landing page** (`src/shell/landing.tsx`) is the empty screen once onboarding is over: every session in the calendar
  (`live.schedule`) as one column of time, with a line at now, what's coming above it and what's finished below, so scrolling
  up shows the rest of the season and down the archive. F1 TV's shows aren't listed. A row clicked writes its session into
  the palette's input (`palette.draft`) and opens to its suffixes, such as "jump to 30 seconds before lights out" or "with
  onboards of the top 3 on the grid", which add to the prompt; nothing is sent until Enter, so it teaches what can be typed.
  Only a live session's row starts open. The arrow keys in the input walk the sessions while it holds nothing of the
  viewer's own. Rows, suffixes and the prompt are worked out in `src/shell/landing-model.ts`, from the calendar alone, which
  says when a session is and never how it went; a suffix names only what's known before the start, the grid or the standings.
- **Fixes.** After onboarding, anything that needs signing in or setting up again comes to the palette as a fix block
  (`src/shell/fixes.ts`): the error, what fixing it does, a button and the `/` command that does the same. That covers F1 TV
  ending its sign-in, F1 TV's events failing to load, the agent not set up, and a turn failing because the provider rejected
  the connection, its plan isn't eligible, or a usage limit was reached. Main says which fix a failed turn needs (`fix` on the
  agent's error event). The message that failed is sent again once the fix works. F1 TV ending its sign-in still closes the
  session, so it has to be opened again.

## What sessions exist

F1 TV is the only source for what exists and when, past, live and future (`electron/f1tv/catalog.ts`). It keeps sessions in two
places on an event page, and the catalog combines them:

- An `interactive_schedule` section, on events from 2024 on, holds the whole weekend, including sessions that haven't happened. Each
  has a `contentId` ahead of time, and its state in `contentSubtype`: `LIVE_EVENT` for upcoming, `LIVE` and `REPLAY`.
- Replay trays exist back to 2018, and also carry support series and earlier years of the same Grand Prix.

Countdowns wait for their `contentId` to appear in F1 TV's live list. Matching on the event would also fire for a pre-race show going
on air first, and the live list's `sessionKey` can be empty.
