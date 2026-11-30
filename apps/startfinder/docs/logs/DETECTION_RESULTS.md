# Startfinder detection results & experiments

Empirical run notebook for `@omfv/startfinder`: real replay detections, timing/cost measurements, and crop-size accuracy experiments that cannot be derived from code.

## Changelog

| Date | Summary |
| --- | --- |
| 2026-11-30 | Moved measured runs and crop experiments out of `README.md` into `docs/logs/DETECTION_RESULTS.md`. Noted 30 s seek-to-0 timeout fix (2026 Las Vegas qualifying dropped from 47 s to 17 s). |
| 2026-11-29 | Measured 10 race/sprint replays (100% first-run hit rate), re-ran 3 races with corner-only lap-counter scan, ran 28-frame crop-size benchmark on 2025 Belgian GP, and measured 5 qualifying/sprint-qualifying/practice sessions. |

## Timing note (30 Nov 2026 seek fix)

Every wall-clock time in the 29 Nov tables below is ~30 s too long: until 2026-11-30 the player waited out a 30 s timeout on a seek to `0:00` (where the video already was) before the first frame. With that removed, **2026 Las Vegas qualifying** runs in **17 s** (down from 47 s): 4.5 s to sign in, find the replay, and load the stream, plus 12.5 s for its 9 looks (~1.3 s each). The earlier runs below have not been re-timed.

## Races & sprints (2026-11-29)

Every replay was found on the first run. "Reads" are strips read: forward scan + closing in on the counter + lights. "Before" is the earlier version scanning every 5 minutes from 0:00 with a full-width corner crop.

### Dual-picture scan (corner + 640 px whole frame)

| Replay | Found at | By | Lap counter appears | Reads | Time | Jev | Before |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 2026 Las Vegas Grand Prix | 533.60 s | lights | 3.4 s after | 1 + 2 + 4 | 47 s | \$0.0036 | 51 s, \$0.0060 |
| 2026 Mexico City Grand Prix | 513.00 s | lights | 7.5 s after | 1 + 2 + 4 | 44 s | \$0.0036 | 49 s, \$0.0060 |
| 2026 Australian Grand Prix | 513.92 s | lights | 6.5 s after | 1 + 2 + 4 | 46 s | \$0.0036 | 49 s, \$0.0060 |
| 2026 Chinese sprint | 483.58 s | lights | 5.0 s after | 1 + 2 + 4 | 48 s | \$0.0036 | 54 s, \$0.0060 |
| 2025 British Grand Prix | 531.36 s | lights: lit at 531.34 and out at 531.36, by eye | 5.0 s after | 1 + 2 + 4 | 47 s | \$0.0038 | 53 s, \$0.0060 |
| 2025 Belgian Grand Prix | 5107.44 s | green light: pit exit light red at 5107.42, green at 5107.44, by eye | 6.6 s after | 3 + 3 + 4 | 53 s | \$0.0049 | 54 s, \$0.0074 |
| 2025 Belgian sprint | 476.04 s | lights | 5.8 s after | 1 + 2 + 4 | 46 s | \$0.0036 | 62 s, \$0.0081 |
| 2025 Monaco Grand Prix | 496.66 s | lights | 4.3 s after | 1 + 2 + 4 | 47 s | \$0.0036 | 54 s, \$0.0061 |
| 2024 São Paulo Grand Prix | 1504.10 s | lights | 3.8 s after | 2 + 3 + 5 | 84 s | \$0.0053 | 85 s, \$0.0068 |
| 2024 Bahrain Grand Prix | 530.56 s | lights | 10.1 s after | 1 + 2 + 4 | 46 s | \$0.0036 | 50 s, \$0.0060 |

Ground-truth cross-checks: Las Vegas is 533.62 s marked by hand in OMFV (same 50 fps frame); Monaco and Silverstone verified frame-by-frame by eye.

### Corner-only lap-counter scan (2026-11-29, later same day)

| Replay | Found at | Lap counter appears | Reads | Jev | With two pictures |
| --- | --- | --- | --- | --- | --- |
| 2025 Belgian Grand Prix | 5107.44 s (same frame) | 6.6 s after | 3 + 1 + 3 + 4 | \$0.0039 | \$0.0049 |
| 2025 British Grand Prix | 531.36 s (same frame) | 5.0 s after | 1 + 2 + 4 | \$0.0036 | \$0.0038 |
| 2026 Las Vegas Grand Prix | 533.60 s (same frame) | 3.4 s after | 1 + 2 + 4 | \$0.0034 | \$0.0036 |

The other seven races have not been re-run corner-only yet. Removing the initial agent-choice request brought the British GP alone to **9 requests, 84,000 input tokens, \$0.0035** for the same frame (~70k tokens are the 1120 px whole-frame light reads; Jev replies in ~0.2 s per 8-frame request, and each frame seek + capture takes ~0.3 s).

### Race notes

- **2025 Belgian GP:** Delayed 80 minutes, started behind the safety car from the pit lane. Corner-only scan hit `1:25:00` (none, 7 s before start) → `1:30:00` (later lap) → backed up and found lap 1 at `1:25:14.04`, then pit-exit green light at `5107.44 s`.
- **2025 British GP:** Shows drivers' championship standings in the timing tower at `6:30` during the formation lap. Asking for tower rows false-triggered at 0.97; asking for the lap counter alone cleanly read none at 0.99. Last lit frame read 0.71–0.83 across runs against the 0.8 threshold, recovering via boundary confirmation.
- **2025 Belgian sprint:** Lap counter hidden at `10:00`, but the 6:30–10:00 half-minute strip caught the start between 8:00 and 8:30 (2 closing-in reads instead of 6).
- **2024 São Paulo GP:** Started 25 minutes into the replay, requiring one 5-minute strip.
- **Observed failure modes guarded against:** Jev once read lap 1 at 0.63 on a bare F1 logo corner (fixed by requiring ≥0.8 plus confirmation); requiring the *next* 5-minute frame to also show a lap failed on Silverstone and Bahrain when the counter was covered 5 minutes later (fixed by confirming within 30 s instead).

## Crop & image-size experiment (2026-11-29)

Evaluated on 28 frames from the **2025 Belgian Grand Prix** (build-up to podium) with ground truth read by eye. Tokens are per frame including questions:

| Picture | Tokens | Lap counter misread (of 28) |
| --- | --- | --- |
| Whole, 1120 wide | 2,182 | 2 |
| Whole, 800 wide | 1,328 | 1 |
| Whole, 640 wide | 940 | 0 (lower confidence: some right answers at 0.45–0.60) |
| Whole, 560 wide | 822 | 3 |
| Whole, 512 wide | 760 | 2 |
| Corner, 22% width at 1120 wide (old scan) | 2,088 | 1 |
| Corner, 22% width at 560 wide | 728 | 1 |
| Corner, 20% square at 280×280 | 447 | 0 (none below 0.83) |

Key findings:
- **Jev minimum size:** Accepts `280×280`, rejects `256×256`, `480×270`, and `448×256` with `Invalid image dimensions`.
- **Why the 640 px whole picture was dropped:** Asking "is the race under way" could not separate an onboard formation lap (0.56–0.81) or waiting safety car (0.53) from racing (0.55–0.94); combining whole + corner also reduced lap-counter confidence (e.g. `LAP 2 / 44` above a safety-car banner fluctuated 0.49–0.95).

## Qualifying, sprint qualifying & practice (2026-11-29)

Five sessions, each landing where known:

| Replay | Found at (light) | Known | By clock | Last check (red before, green after) |
| --- | --- | --- | --- | --- |
| 2026 Las Vegas qualifying | 308.16 s | 308.16 s (hand mark) | 308.12 s (0.04 s early) | 0.55, 0.72 |
| 2026 Mexico City qualifying | 307.50 s | red 307.48, green 307.50 (by eye) | 308.20 s (0.70 s late) | 0.98, 0.98 |
| 2026 Chinese sprint qualifying | 1163.42 s | 1163.42 s (earlier run) | 1163.34 s (0.08 s early) | 0.71, 0.98 |
| 2026 Mexico City practice 2 | 1165.86 s | 1165.86 s (earlier run) | 1166.46 s (0.60 s late) | 0.69, 0.92 |
| 2026 Las Vegas practice 1 | not shown | — | 1163.74 s (answer; earlier clock 1163.72–1163.74) | — |

Cost/time: 9 requests, ~46 s (pre-seek-fix), \$0.0033 each — except Las Vegas FP1: 6 requests, 44 s, \$0.0018.

Notes:
- **2026 Las Vegas FP1:** Pit-exit light read green throughout the 2.5 s window (0.59–0.73) because the broadcast wasn't showing the change; cleanly fell back to `session clock` (only real session decided by clock so far).
- **Clock offset variance:** Clock vs. light ranged from 0.08 s early (China) to 0.70 s late (Mexico City); no fixed offset reconciles them.
- **2026 Las Vegas qualifying:** Small pit-exit light among red garage lamps failed the race 0.8 threshold; red-vs-green delta (0.4 margin) passed at 0.48 (red read 0.55–0.64 across runs).
