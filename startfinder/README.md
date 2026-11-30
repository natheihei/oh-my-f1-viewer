# OMFV startfinder (`startfinder/`)

Finds the start of a session in its F1 TV replay by looking at it: the video frame of **lights out** for a race or a sprint
(or of the green light, when it is started behind the safety car), and of the pit exit light's **green light** for
qualifying, sprint qualifying and practice. That frame is what places a replay's timing data on its video,
and the viewer marks it by hand, once per replay ([ARCHITECTURE.md](../docs/ARCHITECTURE.md), "Aligning data to video").

It is a fixed procedure, in code. [Jev](https://docs.typesafe.ai), TypeSafe's judgment model, is only its eyes: it is shown
frames and asked closed questions about them.

Nothing reads what startfinder finds yet. It writes a file per replay, and the app does not use it.

## Run it

```bash
npm run startfinder:login             # once: sign in to F1 TV, in a browser window
mkdir -p ~/.config/omfv-startfinder
cat <<'EOF' > ~/.config/omfv-startfinder/config.env
TYPESAFE_API_KEY=<jev-api-key>
EOF
chmod 600 ~/.config/omfv-startfinder/config.env

npm run startfinder -- --year 2026 --event "las vegas" --session race
npm run startfinder -- --year 2026 --event chinese --session sprint
npm run startfinder -- --year 2026 --event "las vegas" --session qualifying
npm run startfinder -- --year 2026 --event chinese --session sprint-qualifying
npm run startfinder -- --year 2026 --event mexico --session fp2
npm run startfinder -- --content-id 1000010442
```

A window opens with the video on the left and the steps on the right, each with the frames it read. A run takes about 17
seconds and costs about a third of a cent. `--session` is `race`, `sprint`, `qualifying`, `sprint-qualifying`, `practice1`, `practice2` or `practice3`.
`--keep-open` leaves the window up at the end, and `--help` lists the rest.

It exits 0 with a start, and 1 without one.

## What it writes

Under `startfinder/dist/` (or `--out`):

```text
starts/{contentId}.json             # the start of one replay: written only when one was found
runs/{contentId}_{time}/trace.json  # the whole run, found or not: the same, with every step and every request
runs/{contentId}_{time}/frames/     # every frame it looked at: the whole frame, and each picture cut from it
```

`StartFile` in [lib/run.ts](lib/run.ts) is the shape of a start:

```jsonc
{
  "contentId": 1000009065, "sessionKey": 9947, "type": "race",
  "found": true,
  "start": { "name": "lights out", "ms": 531360, "frame": 26568, "fps": 50, "precisionMs": 20 },
  "by": "light",                       // or "session clock", when qualifying's green light wasn't seen
  "confidence": { "before": 0.89, "after": 0.84 },     // Jev's yes to the two halves of the last check
  "clock": null,                       // qualifying: the start as the session clock gives it
  "counter": { "what": "lap counter", "ms": 536400, "shows": "lap 1", "notBeforeMs": 535800 },   // when it appears
  "between": null,                     // without a start: where the signal was last seen to change, if it was
  "reason": null,                      // without a start: why
  "metadata": {
    "detectedAt": "2026-11-30T20:57:27.194Z",          // when the run ended
    "tookMs": 11970,                                   // from the first look to the answer
    "model": "jev-1.14.0",
    "cost": { "requests": 9, "inputTokens": 84244, "usd": 0.0035 },
    "run": "1000009065_2026-11-30T20-57-14-315Z"       // its folder under runs/
  }
}
```

**The trace** is enough to go through a run again without the video or Jev. `trace.json` is the start file with two
lists added (`TraceFile` in [lib/run.ts](lib/run.ts)):

- `steps`: each look in order, with what was made of it, the request it was read in, and each frame's video time,
  what was read in it, whether it was picked out, the picture sent (`sent`) and the whole frame (`full`).
- `requests`: each request to Jev as it was sent, the state and every question in full, the pictures by the reference
  that stands for each in the state, and every answer whole, with its probabilities, the tokens and the time it took.

In `frames/`, a file is named by its video second. `308.16_full_1920x1080.jpg` is the whole frame as captured, at the
video's own size, kept once however often the frame was read. `308.16_whole_0045.jpg`, `…_corner_…` and `…_clock_…` are
what was sent to Jev, cut from it and made smaller, numbered in the order they were taken. Paths in the trace are from
the run's folder, so the folder can be moved. A run is about 30 MB, nearly all of it the whole frames.

The window is 2400 × 1160, because the video is shown at its own 1920 × 1080 for those captures: on a smaller screen it
needs to be a floating window that may run off the screen's edge.

`start.name` is `green light` for qualifying, sprint qualifying, practice and a race started behind the safety car. `start.ms` is when the first frame after the start
begins. A hand mark in the app is `currentTime` at the frame on screen, which can be one frame later for the same frame: the
known Las Vegas race start is 533.62 by hand and 533.60 here.

## How it works

```text
main.ts ── signs in to F1 TV, finds the replay, opens the window
  ├─ renderer/        the window: one paused Shaka video at its own size, seeked on request, and the list of steps
  ├─ lib/auth.ts      the F1 TV token: signing in, saving it, reading it back
  ├─ lib/frames.ts    a frame = seek to it, wait for it to be painted, capture the picture from the page
  ├─ lib/jev.ts       Jev, through TypeSafe's SDK, and the count of what a run has cost
  ├─ lib/scan.ts      the procedure: what is read, in what order, and what counts
  └─ lib/run.ts       one run: the scan, drawn in the window as it goes, the start file and the trace
```

**Frames come from the window.** Some of F1 TV's streams are Widevine-protected, and a protected frame can't be read
back from the video (a canvas copy is black). So the stream plays in a real player and the picture is captured from the page,
which works protected or not. The video stays paused: a frame is shown by seeking to its middle.

**Jev answers closed questions and writes nothing.** Two kinds are asked: yes/no (`noul`), which comes back as a number
from 0 to 1, and a pick from options (`choice`), which comes back with a probability for each. One request holds up to 8
frames and a question or two about each. The same frame can read a little differently from one request to the next, so
the same race can take a strip more or less from run to run. The procedure itself never varies.

**The procedure**, in [lib/scan.ts](lib/scan.ts):

1. *Where a race usually starts, first.* A race's replay begins eight or nine minutes before its start: of ten races
   measured, the eight that started on time did so between 7:56 and 8:54. So the first strip is a frame every half minute
   from 6:30 to 10:00, which has the start between two neighbours in one read. A race with no lap counter by 10:00 started
   late, and the scan goes on from there *a frame every 5 minutes*, 8 to a strip (15:00 to 50:00, then 55:00 on).
2. *One question of each frame: the lap counter.* Only the top left corner is sent, a square a fifth of the picture wide
   at 280 pixels, and Jev says what the lap counter in it shows: lap 1, a later lap, or no lap counter. That is all the
   scan goes by. A frame that shows a lap (0.8 sure) is after the start, so the start is before the first frame that does.
   A frame with no counter says nothing either way: the counter is out of the picture for a replay or under a banner
   often enough, and the timing tower is up before the start too, with the championship standings in it. One frame can
   be misread, so the next frame of the strip must show a lap as well when it is within a minute, and otherwise the half
   minute after is read again.
3. *Closing in on the counter.* The frames between the last one with no lap and the first with one are read, then between
   the two that differ: half a minute, 4.3 s, under a second, or from the 5 minute strips 5 minutes, 43 s, 6 s, under a
   second. That is when `LAP 1 / 44` appears, which was 3.4 s to 10.1 s after the start on the races tried. If the counter
   is found already on a later lap there, or showing from the first frame on, it was out of the picture when the scan
   passed lap 1, and the step of the scan before is closed in on instead.
4. *Following the start signal back.* The 10.5 s before the counter appears are read as a strip of 8 whole frames, with two
   questions of each: are red lights lit on the start gantry, and is a green start signal lit. The start is where the red
   lights are lit in one frame and out in a later one, or failing that where a green light comes on. The frames between are
   read the same way until they are consecutive. If the strip shows no change, the one before it is read, up to 31.5 s
   back. If none does, the counter may only have come back there, still on lap 1, and it is looked for up to three steps
   of the scan earlier.
5. *The last check.* The first frame after the change and the one before it are sent alone and asked the same two
   questions. Lights out is lit before (0.6) and out after (0.4 or less). If Jev was unsure of a frame between the two the
   change lies between, that frame is checked first and the one after it next.

An ordinary race is 8 requests: 1 strip of the scan, 2 closing in, 4 of lights, and the check.

**Qualifying, sprint qualifying and practice** find the counter the same way, and then go by the clock first:

1. *The session clock for the lap counter.* The same corner is read for the clock that counts a part of the session
   down, such as `Q1 17:57`: Q1 or SQ1, a later part, or no clock. A "STARTS IN" countdown is not one. The scan closes in
   on the frame the clock first appears in, which was 0.5 s to 4.2 s after the green light. A scan that first meets the
   clock in Q2 goes back for Q1 as a race's does for lap 1. A practice session has one part, and its clock is any session
   clock, such as `P1 59:51`. The first strip is 3:30 to 7:00 for qualifying and 17:30 to 21:00 for sprint qualifying
   and practice.
2. *The clock, counted back.* The clock counts down from 18:00 in Q1 and from 12:00 in SQ1, as both have since 2023, and
   from 60:00 in practice, and starts at the green light. Its digits are read in the second after it comes up, 8 frames across it and then every frame
   between the two it changes between. The frame a new second comes up in, less what the clock has counted off by then,
   is the start: `17:56` coming up is 3 s after it. For the digits a larger picture of the corner is sent, because in the small
   corner picture they were misread (17:55 as 11:55). A red flag stops the clock, so it is only counted back from within
   10 s of the start, which assumes no red flag in those seconds.
3. *The pit exit light, around there.* The clock is good to about a second: against the light it was 0.04 s and 0.08 s
   early on two sessions and 0.60 s and 0.70 s late on two more. So the light at the end of the pit lane is looked for from 1.5 s
   before where the clock puts the start to 1 s after, and nowhere else: 8 whole frames across it, asked whether the
   light shows red and whether it shows green, then closer until the frames are consecutive. The light is small in the
   picture, among other red lamps, and Jev's readings of it are not clean, so in a strip a frame counts as red when it
   reads 0.3 more red than green, and as turned when green has risen 0.3 above what it read while red.
4. *The last check decides which it is.* The two frames are asked about alone. If the light is plainly red before and
   plainly green after, each reading 0.4 above the other, the light is the start, to the frame, and the clock is
   written beside it (`clock`). Anything less, or no light turning in those seconds at all, and the clock is the start:
   `"by": "session clock"`, `precisionMs: 1000`.

An ordinary qualifying is 9 requests: 1 strip of the scan, 2 closing in, 2 of the clock, 3 of the light and the check.
A practice session's green light is often not in the picture, the broadcast being on something else: then it is 6
requests, the last of them the one strip that shows no light turning.
If the start can't be counted back from the clock, because no tick could be read or the clock is first seen more than
10 s into the session, the run ends without a start. The light is not looked for without the clock to say where.

Nothing looks past the first frame with the clock, so a red flag later in Q1, and the green lights of Q2 and Q3, never
come into it.

A race *started behind the safety car* has no lights going out: the cars follow the safety car away when a light turns green,
at the grid or, as at Spa in 2025, at the end of the pit lane. That green light is the start, `"name": "green light"`. A green
light only counts within 30 s before the lap counter appears, because the formation lap of an ordinary start sets off on
green lights too.

Going forward, and never looking past the first frame with a lap counter, what a race's scan finds is the first start and
not a restart after a red flag. Nothing checks for that separately. It reads only what has already been broadcast, so its shape
would suit a stream that is still running.

**When it finds nothing** it says why, in `reason` and in the window, and exits 1: the lap counter never showed a lap, or it
first showed a later lap and lap 1 was never seen, or the start signal was not seen to change before the counter because
the broadcast wasn't showing it or Jev couldn't tell. Nothing takes over from there.

## Measured

Every time in this section is 30 s too long. Until 30 November 2026 the player waited out a 30 s timeout on a seek to
the beginning, where the video already was, before the first frame. With that gone the 2026 Las Vegas qualifying takes
17 s where it took 47: 4.5 s to sign in, find the replay and load the stream, and 12.5 s for its 9 looks, about 1.3 s
each. Nothing else here was timed again.

On real replays, on 29 November 2026. Every one was found in one run. "Reads" are the strips read: forward, closing in on
the counter, then the lights. "Before" is the same race when the scan went a frame every 5 minutes from 0:00 and read the
corner as wide as a whole frame.

These ten were run when the scan sent two pictures of each frame, the corner and the whole picture at 640 wide, and also
took a frame for in the race when the timing tower's rows were showing and cars were racing. It goes by the lap counter
alone now, and three of them were run again that way: the table after this one.

| Replay | Found at | By | Lap counter appears | Reads | Time | Jev | Before |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 2026 Las Vegas Grand Prix | 533.60 s | lights | 3.4 s after | 1 + 2 + 4 | 47 s | $0.0036 | 51 s, $0.0060 |
| 2026 Mexico City Grand Prix | 513.00 s | lights | 7.5 s after | 1 + 2 + 4 | 44 s | $0.0036 | 49 s, $0.0060 |
| 2026 Australian Grand Prix | 513.92 s | lights | 6.5 s after | 1 + 2 + 4 | 46 s | $0.0036 | 49 s, $0.0060 |
| 2026 Chinese sprint | 483.58 s | lights | 5.0 s after | 1 + 2 + 4 | 48 s | $0.0036 | 54 s, $0.0060 |
| 2025 British Grand Prix | 531.36 s | lights: lit at 531.34 and out at 531.36, by eye | 5.0 s after | 1 + 2 + 4 | 47 s | $0.0038 | 53 s, $0.0060 |
| 2025 Belgian Grand Prix | 5107.44 s | green light: the pit exit light is red at 5107.42 and green at 5107.44, by eye | 6.6 s after | 3 + 3 + 4 | 53 s | $0.0049 | 54 s, $0.0074 |
| 2025 Belgian sprint | 476.04 s | lights | 5.8 s after | 1 + 2 + 4 | 46 s | $0.0036 | 62 s, $0.0081 |
| 2025 Monaco Grand Prix | 496.66 s | lights | 4.3 s after | 1 + 2 + 4 | 47 s | $0.0036 | 54 s, $0.0061 |
| 2024 São Paulo Grand Prix | 1504.10 s | lights | 3.8 s after | 2 + 3 + 5 | 84 s | $0.0053 | 85 s, $0.0068 |
| 2024 Bahrain Grand Prix | 530.56 s | lights | 10.1 s after | 1 + 2 + 4 | 46 s | $0.0036 | 50 s, $0.0060 |

Every one came out on the frame it did before. Three are known another way: Las Vegas is 533.62 marked by hand in the app
(the same frame), and at Monaco and Silverstone the lights are lit in the frame before and out in this one, by eye.

By the lap counter alone, with only the corner sent, later the same day:

| Replay | Found at | Lap counter appears | Reads | Jev | With two pictures |
| --- | --- | --- | --- | --- | --- |
| 2025 Belgian Grand Prix | 5107.44 s, the same frame | 6.6 s after | 3 + 1 + 3 + 4 | $0.0039 | $0.0049 |
| 2025 British Grand Prix | 531.36 s, the same frame | 5.0 s after | 1 + 2 + 4 | $0.0036 | $0.0038 |
| 2026 Las Vegas Grand Prix | 533.60 s, the same frame | 3.4 s after | 1 + 2 + 4 | $0.0034 | $0.0036 |

The other seven have not been run this way. Each of these took about 50 s. Those three runs still spent one request on
an agent choosing to scan, which is gone now: the British Grand Prix alone, as the code stands, is 9 requests, 84,000
tokens, $0.0035 and 49 s for the same frame.

Notes on the races:

- *The 2025 Belgian Grand Prix* was delayed 80 minutes and started behind the safety car from the pit lane. The scan found
  nothing where a race usually starts, took two 5 minute strips to reach the lap counter, and the start is the pit exit
  light going green. Whether the timing feed's clock starts at that moment has not been checked:
  [SESSION_DATA.md](../docs/SESSION_DATA.md) lists it as not known for such a start. By the lap counter alone, the frame at
  1:25:00 says nothing (the start is seven seconds later), 1:30:00 shows a later lap, the three frames after it bear that
  out (the 1 in "Reads"), and closing in between the two finds lap 1 from 1:25:14.04.
- *The 2025 British Grand Prix* shows the drivers' championship standings at 6:30, during the formation lap, in the
  tower's place and in its layout. Asked whether the corner showed rows of the timing tower, Jev said yes at 0.97, and
  only a low reading for cars racing kept the frame from counting. Asked for the lap counter alone, it reads none at 0.99:
  the standings have no lap counter. Its last frame with the lights lit read 0.71 to 0.83 from run to run, against the 0.8
  that counts as lit, so the frame before the start was given as the answer and turned down, and the next one given and
  accepted.
- *The 2025 Belgian sprint* has its lap counter out of the picture at 10:00. The half-minute strip has the start between
  8:00 and 8:30, so that no longer matters: it took six closing-in reads before, and two now.
- *The 2024 São Paulo Grand Prix* starts 25 minutes into its replay, so it takes the first 5 minute strip as well.

The lap counter appears 3.4 s to 10.1 s after the start, so it says where to look and is no measure of the start itself.

Two things went wrong on the way and are guarded against. Jev read lap 1, at 0.63, in a corner that held only the F1 logo,
so the scan wants 0.8 and a lap shown again in the next frame or the half minute after. And a rule that the next frame of
the scan must show a lap too failed on Silverstone and Bahrain, where the counter was out of the picture five minutes later.

### Small pictures

What the scan sends was chosen on 28 frames of the 2025 Belgian Grand Prix, from the build-up to the podium, with the truth
read off each by eye. Tokens are per frame, questions included.

| Picture | Tokens | Lap counter misread, of 28 |
| --- | --- | --- |
| Whole, 1120 wide | 2,182 | 2 |
| Whole, 800 wide | 1,328 | 1 |
| Whole, 640 wide | 940 | 0, but less sure: some right answers at 0.45 to 0.6 |
| Whole, 560 wide | 822 | 3 |
| Whole, 512 wide | 760 | 2 |
| Corner, 22% of the picture at 1120 wide: what the scan sent before | 2,088 | 1 |
| Corner, the same at 560 wide | 728 | 1 |
| Corner, a square 20% of the width at 280 a side | 447 | 0, none below 0.83 |

- *Jev takes no picture under about 280 pixels a side.* 280 × 280 is accepted, and 256 × 256, 480 × 270 and 448 × 256 are
  refused as "Invalid image dimensions". So a whole 16:9 picture can't go below about 500 wide, and at that width the lap
  counter is no longer read reliably.
- *The corner square reads the counter best*, at a fifth of what the old corner crop cost. It is all the scan sends.

A whole picture at 640 wide was sent beside the corner for a while, to tell a race that is under way with its lap counter
out of the picture. It was dropped, because nothing asked of it or of the timing tower separates the race from what comes
before it:

- *"Is the race under way" can't be told from one small whole picture.* Frames in the race read 0.55 to 0.94. But an
  onboard lap from before the start read 0.56 to 0.81, and the safety car waiting in the pit lane 0.53.
- *The timing tower is up before the start.* The "STARTS IN" box under the F1 logo read 0.63 to 0.71 as a tower in the
  whole picture. Asked of the corner instead, as rows of drivers, the championship standings shown during a formation lap
  read 0.97 and 0.98, at Silverstone and Monaco.
- *The two together decided little.* Over the 120 frames of the ten runs above they changed what a frame counted as on
  two, both of them those standings, which the lap counter reads as none at 0.99 by itself.
- *Asked together, the lap counter is read a little less surely* than alone: `LAP 2 / 44` above a safety car banner came back
  at 0.49 to 0.95 from one request to the next.

So a frame with no lap counter says nothing, and the scan carries on to one that has it. What that costs is a covered
counter: a banner over it at the frame the scan lands on sends the scan on to the next frame, and closing in then comes
back for lap 1.

Jev answers a request with 8 pictures in about 0.2 s. Eight whole frames at 1120 wide, as the lights are read in, are about
18,000 input tokens ($0.0008), and eight of the scan's corners about 3,600. Each frame takes about 0.3 s to seek and
capture. Of the 84,000 tokens an ordinary race takes, about 70,000 are the lights.

### Qualifying, sprint qualifying and practice

Five sessions, on 29 November 2026, each where it was known to be:

| Replay | Found at, by the light | Known | By the clock | Last check: red before, green after |
| --- | --- | --- | --- | --- |
| 2026 Las Vegas qualifying | 308.16 s | 308.16 marked by hand | 308.12 s: 0.04 s earlier | 0.55, 0.72 |
| 2026 Mexico City qualifying | 307.50 s | red at 307.48 and green at 307.50, by eye | 308.20 s: 0.70 s later | 0.98, 0.98 |
| 2026 Chinese sprint qualifying | 1163.42 s | 1163.42, found by an earlier version | 1163.34 s: 0.08 s earlier | 0.71, 0.98 |
| 2026 Mexico City practice 2 | 1165.86 s | 1165.86, found by an earlier version | 1166.46 s: 0.60 s later | 0.69, 0.92 |
| 2026 Las Vegas practice 1 | not shown | | 1163.74 s, the answer: an earlier version's clock gave 1163.72 to 1163.74 | |

Each took 9 requests, about 46 s and $0.0033, but for Las Vegas practice 1: 6 requests, 44 s and $0.0018.

- *Las Vegas practice 1 never shows the light turning.* In the 2.5 s around where the clock puts the start the pit exit
  light reads green throughout (0.59 to 0.73), so nothing changes and the clock is the answer, to about a second. It is
  the only real session the clock has decided.

- *The clock is not lined up with the light the same way each time.* At Mexico City it was already up, showing 18:00,
  half a second after the green light, and ticked to 17:59 0.70 s after it. At Las Vegas and in China it came up 3 to 4 s
  after and was a few frames early. No fixed correction makes the three agree.
- *Las Vegas is the thin one.* Its pit exit light is small and sits among red garage lamps. With the thresholds a race's
  lights use (0.8 for lit) it was never seen to turn, though it is plain to the eye. Its last check passes with red 0.48
  above green before, against the 0.4 asked for, and has read 0.55 to 0.64 for red from run to run.
- In the last second before the start Las Vegas also shows "STARTS IN 00:01" in the corner, which nothing reads.

## What it needs

- **Electron with Widevine**: the castlabs build already in the root `node_modules`. startfinder is built by
  `tsconfig.startfinder.json` into `dist-startfinder/`, and uses the app's own F1 TV modules (`electron/vendor/f1ov`,
  `electron/f1tv/catalog.ts`), and nothing of the ingestor's or refdata's.
- **A profile of its own**, `~/.config/omfv-startfinder/profile`, never the app's. Only the DRM module is copied from the app's
  profile, once, to save downloading it.
- **Its own F1 TV sign-in**, `~/.config/omfv-startfinder/f1tv-token.json` (or `OMFV_F1TV_TOKEN`), apart from the app's,
  the ingestor's and refdata's. `npm run startfinder:login` signs in in a browser window and saves it. `-- --paste` takes
  a `login-session` cookie or token on stdin instead, `-- --status` says whether it is signed in and until when, and
  `-- --logout` forgets it. A run only reads the token, and says to sign in again once it has expired.
- **A Jev key** in `~/.config/omfv-startfinder/config.env`. Each run says what it cost, in the window and in its result.

A plain browser would do instead of Electron. Checked on a live session (the 2026 Qatar Grand Prix, Widevine-protected): Google
Chrome, headed or headless through Playwright's `channel: 'chrome'`, got its license through the same proxy, played 1080p and
gave real screenshots of seeked frames in about 0.3 s. It needs `--disable-web-security`, since F1's CDN only allows its own
origin. Playwright's bundled Chromium has no Widevine. What stands in the way is that the F1 TV modules startfinder borrows
from the app are written for Electron's main process.

## Checks

```bash
npm run build:startfinder
mkdir -p "$HOME/.cache/omfv-test-tmp" && TMPDIR="$HOME/.cache/omfv-test-tmp" npx vitest run startfinder
```

[lib/startfinder.test.ts](lib/startfinder.test.ts) does whole runs against a made-up video and a made-up Jev: a race, a
sprint, a qualifying and a sprint qualifying whose clock is first met in SQ2, a qualifying whose pit exit light isn't shown
turning and goes by the clock, one whose clock is first seen a minute in and is not counted back from, a practice session
with the light shown and one without, a race delayed past the scan's first strip and later started again, a race whose lap counter is out of the picture or
behind a banner when the scan reaches it, one where it comes back with no start signal before it, a race whose last lit
frame Jev is unsure of, a race started behind the safety car, a race whose start signal isn't shown, a video the race never
starts in, and a show, which is refused.

`--frames 100,533.6` writes those video seconds as JPEGs and asks Jev nothing: for looking at a frame by eye.

## What's next

- **Nothing uses a start yet.** Publishing the starts for every client, and having the app place a replay by one when the
  viewer hasn't marked it, were both tried and taken out again.
- **More qualifying and practice sessions.** Five were run. The rules for the pit exit light were set on one of them, and where a
  qualifying replay usually has its start comes from two replays, a sprint qualifying's from one.
- **A start by the clock is only good to about a second**, and one real session has been decided that way. The "STARTS
  IN" countdown reaching zero would be another signal, and isn't read.
- **The other seven races by the lap counter alone.** Three of the ten were run again after the scan stopped reading the
  whole picture.
- **A lap counter that is covered from the start.** If it is out of the picture from before it would appear until more than
  half a minute after the start, the lights are not within reach of where it comes back, and nothing earlier shows lap 1.
  The run then ends without a start. No race tried was like that.
- **Starts that are never shown.** A race whose lights aren't in the picture when they go out can't be found: the lap counter
  appears 3.4 s to 10.1 s after, too loosely to count back from. None of the races tried was like that.
- **A safety car start against the timing feed.** The green light is found, but not checked against where the feed's clock
  starts running.
- **Smaller pictures for the lights.** The lights are what a run costs: four strips of whole frames at 1120 wide. Whether
  Jev still sees the gantry's lamps go out at 640 or 800 wide has not been measured.
- **Run it for every replay.** Each replay is a run by hand. Nothing walks a season, or notices a new replay.
- **Live sessions.** The scan reads forward from the beginning and nothing past the start, so it could follow a stream as
  it grows. Waiting at the live edge isn't built.
- **Older seasons.** The lap counter's place and look are those of the current graphics. 2024 and 2025 races were found, and
  no race before 2024 was tried.
- **A plain browser instead of Electron**, as above, which would make this a build of its own like `ingest/`.
