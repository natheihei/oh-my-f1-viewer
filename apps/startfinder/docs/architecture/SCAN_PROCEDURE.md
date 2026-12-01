# Startfinder scan architecture

High-level design decisions for `@omfv/startfinder`. For exact types (`StartFile`, `TraceFile`) and thresholds, read `lib/run.ts`, `lib/scan.ts`, `lib/frames.ts`, and `lib/jev.ts`. For real-replay measurements and crop-size experiments, see [../logs/DETECTION_RESULTS.md](../logs/DETECTION_RESULTS.md).

## Core architectural choices

### 1. Page capture in Electron (Widevine compatibility)
Some F1 TV replays and all live streams are Widevine-protected, and a protected `<video>` cannot be read back via a `<canvas>` copy (it returns black). Startfinder plays the stream paused in a real Electron window sized so the video renders at its native 1920×1080 (`2400×1160` window), seeks to the midpoint of each target frame, waits for paint, and captures the frame from the page — which works identically whether protected or clear.

- Uses its own Electron profile (`~/.config/omfv-startfinder/profile`), copying only `WidevineCdm` once from `~/.config/oh-my-f1-viewer` to avoid re-downloading.
- **Why Electron instead of plain Chrome (for now):** Headed/headless Chrome via Playwright `channel: 'chrome'` with `--disable-web-security` was verified to play Widevine 1080p streams and capture seeked frames in ~0.3 s, but `@omfv/f1tv`'s vendored `f1ov` playback/session modules currently depend on Electron's main process.

### 2. Fixed procedure in code, Jev as closed-question eyes
The search strategy never delegates planning to an LLM. Code drives every step deterministically, and [Jev](https://docs.typesafe.ai) only answers closed questions (`noul` yes/no probabilities, `choice` distributions, and occasional `box` localization for small/distant lights) on batches of up to 8 frames per request.

### 3. Self-contained run traces
Every run writes `trace.json` alongside `frames/` (using paths relative to the run folder so runs are portable) recording every step, every Jev request/response with probabilities and token/USD cost, full 1920×1080 captures, the exact crops sent (with normalized `box` coordinates), and `events` (control-flow decisions such as zoom selection, neighbor back-off, and check verdicts). Runs can be audited or visualized without re-fetching video or calling Jev.

## Scan strategy

### Races and sprints
1. **Locate the lap counter first (corner-only crop):** Replays normally start 8–9 minutes before lights out, so the first strip probes every 30 s from 6:30 to 10:00, falling back to 5-minute strips if delayed. Only the top-left corner square (20% width, 280×280 px) is sent and asked whether the lap counter shows lap 1, a later lap, or none. A frame with no counter is inconclusive (banners/replays cover it; championship standings also appear in the tower before the start), so a hit must be confirmed by a second frame.
2. **Close in on lap 1:** Binary/8-way refinement narrows to the frame where `LAP 1 / N` first appears (historically 3.4–10.1 s after the start). If the scan first saw a later lap, it backs up into the previous interval for lap 1.
3. **Trace the start signal backward (whole frames, zooming in when small):** Reads 10.5 s strips before the lap counter (overlapping by 2 frames so seam transitions keep dark context) asking two pairs of atomic Jev questions per frame (bundled in one request): whether the **F1 race start lights (gantry)** are visible (`noul`) and their state (`choice`: `red | green | off`), and whether the **F1 pit exit light** is visible (`noul`) and its state (`choice`: `red | green | off`). Frames where the target light is not visible are ignored as cutaways rather than mistaken for unlit lights. When a coarse transition has low visibility or low state confidence (e.g., a small or edge-of-frame pit-exit light), startfinder asks Jev (`box`) to localize the light and zooms refinement and confirmation onto a square 560×560 crop around it (falling back to whole frames if the camera moves). Refines until consecutive frames straddle lights-out (or green light for a safety-car start — restricted to within 30 s of the lap counter so formation-lap green lights never false-trigger).
4. **State-driven final confirmation:** Re-checks the boundary frames alone with the same atomic visibility + state questions, applying a deterministic truth table over the two frames' `(before, after)` states: clean transitions accept immediately, mid-exposure dimming frames fetch one neighboring frame on demand (accepting up to a 2-frame / 40 ms straddle and always recording the first clearly dark/green frame), and cutaways or non-transitions reject. Going forward and never looking past the first lap counter guarantees finding the initial start, not a red-flag restart.

### Qualifying, sprint qualifying, and practice
1. **Locate the session countdown clock (`Q1`, `SQ1`, `P1`…):** Same corner scan (excluding `STARTS IN` countdowns), starting at 3:30–7:00 for qualifying and 17:30–21:00 for sprint qualifying and practice (supporting both `MM:SS` and `H:MM:SS` for 90-minute practice sessions and pre-start `1:00:00`).
2. **Count back from the clock tick:** Reads the seconds tick over up to ~6.7 s in a `560×560` top-left square crop (`CLOCK_VIEW`, covering F1 TV Live PiP split-screen layouts), identifies the exact boundary timestamp via a concrete `choice` over valid session times, refines the exact tick frame with a 3-way `choice` (`before | after | other`), and subtracts elapsed countdown time from 18:00 (Q1), 12:00 (SQ1), or 1:00:00 / 1:30:00 (practice). Counted back within 90 s for qualifying/sprint qualifying (avoiding red-flag clock pauses while tolerating delayed timing towers) and 600 s for practice (where FIA rules do not stop the clock for red flags).
3. **Refine with the green light:** Searches `[clockStart - 1.5s, clockStart + 1.0s]` for either the pit-exit light or the overhead start gantry turning `not-green` (red or off) → `green`, proactively attempting one Jev `box` zoom when wide-shot visibility is borderline (`>= 0.25`). If the state-driven confirmation check is clean, the light wins (`precisionMs: 20`); otherwise (e.g., broadcast wasn't showing either light), the clock answer is kept (`by: "session clock"`, `precisionMs: 1000`).

### Timing convention
`start.ms` is the start of the first frame *after* the transition. A hand mark in the desktop app records `video.currentTime` at the displayed frame, which can differ by one frame (20 ms at 50 fps).

## Known limits & open work

- **Live streams:** Only replays are scanned. A live stream is placed by its frame time less a lead, which a replay's start can't give; measuring that lead live is natheihei/oh-my-f1-viewer#266.
- **Small qualifying/practice sample size:** Thresholds and initial windows come from 5 measured sessions.
- **Unobserved starts:** Races where the start lights are never broadcast or where the lap counter stays hidden >30 s past the start cannot be recovered from the lap counter alone.
- **Safety-car start alignment:** The green light is detected visually, but whether F1's timing feed `ExtrapolatedClock` starts at that exact moment hasn't been cross-checked yet (see [../../../../docs/SESSION_DATA.md](../../../../docs/SESSION_DATA.md)).
- **Cost optimization:** Whole-frame gantry light reads account for ~70k of the ~84k input tokens per race; whether 640–800 px wide frames still read gantry lamps reliably is unmeasured.
- **Future scope:** Live-edge following, pre-2024 graphics verification, and decoupling `@omfv/f1tv` from Electron so startfinder can run on plain Chrome.
