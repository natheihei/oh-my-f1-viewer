# Driver team radio

How OMFV extracts team radio speech from F1 TV onboard streams, suppresses V6 engine noise in real time, coordinates multi-driver audio playback over named audio channels, keeps each message it hears, and exposes listening, reading and playing as separate host building blocks for built-in tiles and agent-built mods.

This document covers the pre-transcription pipeline: stream acquisition and multiplexing, real-time stereo DSP, neural denoising (`DPDFNet2`), neural speech detection (`TEN VAD`), FIFO channel leasing with automatic stream ducking, buffered low-latency playback, stored messages and their recordings, and the built-in `team_radio` component. There is no transcription yet.

## Where it lives

| File | What it holds |
| --- | --- |
| `shared/radio.ts` | IPC contract (`RadioApi`, `RadioModelStatus`, `RadioStartStreamArgs`, `RadioPushAudioArgs`, `RadioWorkerEvent`) |
| `public/radio-worklets.js` | AudioWorklets loaded from `'self'`: `omfv-radio-tap` (capture + stereo DSP + resample) and `omfv-radio-player` (65 s circular FIFO playback + upsample + click-free fades) |
| `electron/radio/models.ts` | On-demand model downloader and shared read-through cache for `dpdfnet2.onnx` (~9.8 MB) and `ten-vad.onnx` (~325 KB) |
| `electron/radio/pipeline.ts` | Pure, dependency-injected per-driver DSP/ML pipeline: causal denoiser alignment FIFO, 350 ms pre-roll ring buffers, TEN VAD, hysteresis FSM, and `sherpa-onnx-node` factories |
| `electron/radio/worker.ts` | Isolated Electron `utilityProcess` entry point hosting `RadioPipeline` |
| `electron/radio/index.ts` | `RadioService` supervisor in main process: spawns/restarts worker, forwards events, handles shutdown |
| `electron/radio/utterances.ts` | `UtteranceRecorder`: matches each detected message to its row in `radio_utterances`, writes its recording to `<userData>/radio-cache/`, and caps the cache |
| `electron/ipc.ts`, `electron/preload.ts` | `radio:*` IPC handlers and `window.omfv.radio` preload bridge |
| `src/data/audio-channels.ts` | Named audio output channel store (`'stream'`, `'team_radio'`, custom mod channels), FIFO lease queue, and stream ducking (`STREAM_DUCK_FACTOR`) |
| `src/data/radio-audio-graph.ts` | Shared Web Audio `AudioContext`, master/channel gain routing, `<video>`/`<audio>` tap multiplexer, and `omfv-radio-player` playback sinks |
| `src/data/stream.ts`, `src/data/session.ts` | Onboard team-radio audio track pinning (`tea` / `teamradio`), audio-only Shaka fallback (`disableVideo: true`), and seamless video ↔ audio-only handoff |
| `src/data/radio-monitor.ts` | Reference-counted per-driver monitor: utterance buffering while queued, queue policies, fair turn-taking, pause/resume/seek hygiene, drain watchdog, and replaying a stored message |
| `src/host/radio.ts`, `src/host/radio-slots.ts`, `src/host/audio-channels.ts` | The host's surface: `useDriverRadio`, `useRadioLevel`, `useRadioPlayback`, `useRadioUtterances`, `host.radio`, `audioChannelSlots`, channel volume and mute, and `<PreviewScope>` gating |
| `src/components/team-radio/` | Built-in `team-radio` tile component: a cell per driver with a switch and a dot for every message (click to hear it again; yellow waits, green is heard), and one `DE-NOISE` toggle for the tile |
| `shared/session-tables.ts`, `electron/timingdb/store.ts` | The `radio_utterances` table and its reads and writes. [SESSION_DATA.md](../../../../docs/SESSION_DATA.md) has its columns and rules |

---

## End-to-end signal flow

```mermaid
flowchart TD
    F1["F1 TV Onboard DASH / HLS<br/>(AAC-LC 48 kHz Stereo, 192 kbps, lang=tea)"] --> SHAKA["Shaka Player<br/>(Video tile OR audio-only disableVideo:true)"]
    SHAKA --> EL["Media Element<br/>(muted=false, volume=1)"]
    EL --> SRC["Web Audio MediaElementAudioSourceNode"]

    subgraph RENDERER_DSP["Renderer Audio Thread (public/radio-worklets.js)"]
        direction TB
        SRC -->|"If video tile"| SGAIN["streamGain<br/>(heard ? duckFactor : 0)"]
        SGAIN --> MGAIN["masterGain (live.volume)"]
        SRC --> TAP["omfv-radio-tap Worklet<br/>(L+R)*0.5 mono + Pearson corr(L,R)<br/>7.2 kHz Butterworth LP + 48k→16k resample"]
        TAP --> SILENT["silentGain (0.0) → destination<br/>(keeps Web Audio pull active, zero speaker leak)"]
    end

    TAP -->|"512-sample (32 ms) Float32 @ 16 kHz + stereoCorr<br/>(fire-and-forget IPC)"| WORKER

    subgraph ML_WORKER["Electron utilityProcess (electron/radio/pipeline.ts)"]
        direction TB
        WORKER["Per-Driver Pipeline"] --> DPDF["OnlineSpeechDenoiser<br/>DPDFNet2 ONNX (9.8 MB, 1 thread)"]
        WORKER --> ALIGN["Sample-Exact Raw Alignment FIFO"]
        DPDF --> PREROLL["350 ms Pre-Roll Ring Buffers<br/>(denoised + aligned raw)"]
        ALIGN --> PREROLL
        DPDF --> VAD["TEN VAD ONNX (325 KB, 1 thread)<br/>+ Hysteresis FSM"]
    end

    VAD -->|"speechStart + pre-roll + live speechAudio<br/>(denoised pcm + aligned rawPcm)"| LEASE

    subgraph PLAYBACK["Renderer Playback Graph (src/data/radio-audio-graph.ts)"]
        direction TB
        LEASE["Channel Lease Gate<br/>(FIFO on 'team_radio')"]
        LEASE -->|"Active: stream immediately<br/>Queued: buffer up to 60 s"| PLY["omfv-radio-player Worklet<br/>(65 s FIFO, 16k→48k lerp, 5 ms fade ramps)"]
        PLY --> LGAIN["localGain → channelGain → masterGain → Speakers"]
    end
```

---

## Stage 1: Onboard audio acquisition & Widevine DRM

F1 TV onboard feeds carry multiple audio tracks: the driver's team radio mix (`lang="tea"` on 2025–2026 DASH; `LANGUAGE="teamradio"` on 2024 HLS) alongside world-feed commentary tracks (`eng`, `deu`, `fra`, etc.).

- **Track pinning**: `src/data/stream.ts` configures Shaka with `preferredAudio: [{ language: 'tea' }, { language: 'teamradio' }]` on every onboard stream so system locale never selects commentary instead of team radio.
- **Audio-only fallback**: When no onboard `<Video>` tile is open for a driver, `SessionRuntime` (`src/data/session.ts`) opens an `<audio>` element with Shaka `manifest: { disableVideo: true }`. This downloads zero video segments (~192 kbps / ~24 KB/s instead of ~2.3 Mbps — >95% bandwidth reduction, zero GPU video decode) and works on both clear replays and Widevine L3 live streams.
- **Widevine L3 & Web Audio rule**: On castLabs Electron 45 (`Chromium 156`), Widevine software CDM (L3) delivers 100% non-zero decrypted PCM to `AudioContext.createMediaElementSource` only while `el.muted === false` and `el.volume === 1`. Setting `el.muted = true` or `el.volume = 0` zeroes the Web Audio source. Therefore `src/data/radio-audio-graph.ts` keeps tapped elements unmuted at volume `1.0` and enforces silence, muting, and ducking strictly via downstream Web Audio `GainNode`s (`setAudioOutputGate`).

---

## Stage 2: Real-time stereo DSP (`omfv-radio-tap`)

Empirical measurements on real 2026 Las Vegas GP onboard streams (`VER #3`, `HAD #6`, `HAM #44`) revealed an acoustic cue exploited directly in `public/radio-worklets.js`:

| Acoustic property | Pure engine noise | Active team radio |
| --- | --- | --- |
| Level (dBFS) | `-26` to `-31 dBFS` (continuous) | `-21` to `-28 dBFS` (`0` to `+6 dB` SNR) |
| Stereo L/R Pearson `corr(L, R)` | `-0.23` to `+0.17` (uncorrelated stereo mics) | `+0.65` to `+0.998` (center-panned mono radio) |

Inside `omfv-radio-tap` (served from `public/radio-worklets.js` over `'self'` to comply with Electron's packaged CSP without `blob:` workers):

1. **Mono downmix `(L + R) * 0.5`**: Because stereo engine mics are uncorrelated while radio voice is identical across left and right, averaging provides a free ~+3 dB SNR gain before any neural model runs.
2. **Running stereo correlation `stereoCorr`**: Computes Pearson $r(L, R)$ per output chunk as an auxiliary fast-onset confidence hint.
3. **Anti-alias lowpass + resampling**: Applies a 2nd-order Butterworth lowpass filter at **7.2 kHz** (below the 8 kHz Nyquist of 16 kHz) and resamples `48 kHz → 16 kHz`.
4. **Zero-copy transfer**: Posts 512-sample (**32 ms**) `Float32Array` chunks as `Transferable` buffers to the renderer main thread, which forwards them over fire-and-forget `ipcRenderer.send` (`radio:pushAudio`).

---

## Stage 3: Neural denoising, VAD & utterance state machine

Raw VAD misses F1 radio at `0 dB` SNR or false-triggers on downshifts and kerbs. All native ONNX inference runs inside an isolated Electron **`utilityProcess`** (`electron/radio/worker.ts` + `electron/radio/pipeline.ts`) via `sherpa-onnx-node` (`enableExternalBuffer: false` to stay inside Electron 45's V8 memory cage), keeping UI rendering and video playback unaffected:

1. **Streaming neural denoiser (`DPDFNet2`, 9.8 MB ONNX, 1 CPU thread)**: Suppresses stationary and sweeping V6 engine harmonics, turbo whine, and wind in real time (~7.9% of one CPU core per monitored driver).
2. **Sample-exact raw alignment (`Float32Fifo`)**: Because `OnlineSpeechDenoiser` introduces causal frame lookahead/buffering, a parallel FIFO keeps original 16 kHz mono samples aligned sample-for-sample with denoised output. Every `speechAudio` event carries both `pcm` (denoised) and `rawPcm` (aligned raw), so tiles can toggle `CLEAN` vs `RAW` with zero timing offset.
3. **350 ms pre-roll ring buffers (`PRE_ROLL_SAMPLES = 5600`)**: Continuously retain the last 350 ms of both denoised and aligned raw audio. The instant onset triggers, the pre-roll is emitted first (`isPreRoll: true`) so opening syllables (*"Box, box!"*) are never clipped.
4. **Neural VAD (`TEN VAD`, 325 KB ONNX, 1 CPU thread) + hysteresis FSM**: Achieved 0% false positives across 80 s of real racing engine noise (`VER`, `HAD`, `HAM`).

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Onset: "VAD speech frame"
    Onset --> Idle: "Silence before onset count"
    Onset --> Speaking: "3 frames (~96 ms) OR<br/>2 frames (~64 ms) if stereoCorr > 0.65"
    Speaking --> Speaking: "Emit speechStart + 350 ms pre-roll<br/>then live 32 ms speechAudio chunks"
    Speaking --> Hangover: "VAD silence frame"
    Hangover --> Speaking: "Speech resumes within 1.1 s"
    Hangover --> Idle: "1.1 s continuous silence (or 45 s cap)<br/>Emit speechEnd"
```

### Key pipeline constants (`electron/radio/pipeline.ts`)

| Constant | Value | Rationale |
| --- | --- | --- |
| `SAMPLE_RATE` | `16_000` Hz | Native rate for `DPDFNet2` and `TEN VAD` |
| `FRAME_SAMPLES` | `512` (32 ms) | Matches `omfv-radio-tap` chunk size |
| `PRE_ROLL_MS` | `350` ms (`5600` samples) | Preserves opening consonants before VAD triggers |
| `ONSET_FRAMES_NORMAL` | `3` (~96 ms) | Rejects 1–2 frame kerb/shift transients |
| `ONSET_FRAMES_CORR` | `2` (~64 ms) | Faster trigger when `stereoCorr > 0.65` confirms center-panned radio |
| `HANGOVER_MS` | `1100` ms | Bridges natural 300–500 ms mid-sentence pauses without fragmenting utterances or dropping the channel lease |
| `MAX_UTTERANCE_SEC` | `45` s | Hard safety cap against runaway utterances |
| `LEVEL_EMIT_INTERVAL_MS` | `90` ms (~11 Hz) | Smooth UI meter updates without flooding IPC |

### Model download & caching (`electron/radio/models.ts`)

Models are downloaded lazily the first time a consumer monitors a driver — never at app startup and never inside `<PreviewScope>`:

- **Active profile directory**: `OMFV_MODELS_DIR` or `<userData>/models/radio/`
- **Shared read-through cache**: `OMFV_MODELS_CACHE_DIR` or `~/.cache/omfv-models/radio/` (isolated profiles and tests copy locally without re-downloading ~10 MB)
- **Packaging**: `electron-builder.yml` unpacks `node_modules/sherpa-onnx-*/**` out of `app.asar` so native ONNX binaries load in packaged builds.

---

## Stage 4: Local stream multiplexing & dynamic handoff

Opening duplicate F1 TV streams wastes CDN bandwidth and DRM license slots. `SessionRuntime` (`src/data/session.ts`) and `radio-monitor.ts` deduplicate at two levels:

1. **Consumer ref-counting**: Multiple components calling `useDriverRadio(44)` or `useRadioPlayback(44)` share one `DriverMonitor`, one audio source, and one `utilityProcess` pipeline. Resources tear down automatically when the last enabled consumer releases.
2. **Video ↔ audio-only multiplexing**: Whenever a non-quiet onboard `<Video>` tile for driver 44 is open, the monitor taps that `<video>` element locally instead of opening a second stream, handing off cleanly in either direction:

```mermaid
sequenceDiagram
    participant Tile as "team-radio (HAM)"
    participant SR as "SessionRuntime"
    participant RG as "radioAudioGraph"
    participant CDN as "F1 TV / Shaka"

    Note over Tile,CDN: Case A: No onboard video tile open
    Tile->>SR: acquireAudioMonitor(HAM)
    SR->>CDN: Open 1 audio-only StreamHandle (disableVideo: true)
    SR->>RG: attachStreamTap(audioOnly) → silentGain(0)

    Note over Tile,CDN: Case B: User opens HAM onboard <Video> tile
    SR->>CDN: Open <Video> StreamHandle (v3)
    CDN-->>SR: v3 reaches status='ready'
    SR->>RG: Move tap to v3 (source → streamGain + tap → silentGain(0))
    SR->>CDN: Destroy audio-only fallback (total HAM streams = 1)

    Note over Tile,CDN: Case C: User closes HAM onboard <Video> tile
    SR->>RG: v3.destroy() disconnects streamGain/source cleanly
    SR->>CDN: Spawn audio-only fallback (a4)
    SR->>RG: Re-attach tap to a4 (worker stream uninterrupted)
```

At most `MAX_LISTENED_DRIVERS` drivers hold a source and a pipeline at once: `listenLimit(cores)` in `shared/radio.ts`, which is 6, or what the machine's workers keep up with when that is fewer. The next one asked for reports `no_resources` and gets a slot when another is let go. Each listened driver is a stream from F1 TV unless its onboard is on screen (audio only, about 192 kbps), a DRM licence, and a denoiser measured at about a fifth of a core. The main process spreads the drivers over a pool of worker processes (`electron/radio/index.ts`): `STREAMS_PER_WORKER` (3) to a worker, and at most 8 workers or one fewer than the machine's cores. A single worker was tried with 22 drivers and fell behind the picture: messages came too late to play, so cells said `TALK` with nobody on air, and they kept coming after a pause. The whole field over a pool kept up but took about five cores, and one channel can't play that many in time, so 6 is the most on any machine (8 was tried first, 2026-11-25).

During same-tick video release → re-adopt (`letGo` grace window in `SessionRuntime`), no duplicate audio-only fallback is spawned.

---

## Stage 5: Named audio output channels, FIFO queuing & buffered playback

Prior to this change, OMFV had only a single heard video (`live.audio`). `src/data/audio-channels.ts` generalizes audio output into named channels:

- **`'stream'` (`STREAM_CHANNEL`)**: Mirrors the single heard video (`live.audio`), preserving full compatibility with `<Video>` clicks, `host.audio.set`, and agent tools.
- **Named channels (`'team_radio'` / `TEAM_RADIO_CHANNEL`, or any custom mod channel)**: Enforce strict exclusive FIFO leasing. While any non-`'stream'` channel holds an active, unmuted lease with positive volume, `'stream'` automatically ducks to that channel's `duck` (**35%** unless set, `STREAM_DUCK_FACTOR = 0.35`) and restores to 100% once idle. Master volume and mute in `src/shell/timeline.tsx` scale all channels together. A channel's volume, mute and duck are set with `host.audio.setChannel` and saved (`src/shell/persist-channels.ts`). `'team_radio'` is registered from the start, so its duck can be read and set before any radio has played.

When `speechStart` fires, playback begins immediately without waiting for `speechEnd`:

- **Channel free**: The consumer acquires the active lease (`position: 0`) and streams the 350 ms pre-roll followed by live 32 ms chunks into `omfv-radio-player` (a 65 s circular FIFO AudioWorklet with linear `16 kHz → 48 kHz` upsampling and 5 ms fade-in/fade-out ramps to prevent clicks). Typical onset-to-audio latency is **~110–140 ms**.
- **Channel busy**: Incoming `speechAudio` chunks buffer in memory (capped at 60 s per utterance). The instant the active speaker's `omfv-radio-player` posts `drained` and releases its lease, the next queued driver promotes (~6 ms handoff) and plays from sample 0 of its buffered utterance straight into any still-arriving live chunks.
- **Queue policy, per consumer**: `queue` (the default) is the above. `skip` lets a message go when the channel is taken. `interrupt` takes the channel at once, and whoever held it stops. With `maxDelaySec`, a message whose turn comes after it would start that far behind the picture is dropped; the built-in tile uses 20 s. Each consumer reports `delaySec`, how far behind the one it's playing started.
- **Fair turn-taking**: Every consumer releases its lease at the end of each utterance (`speechEnd` + `drained`), then re-queues at the back if another utterance arrived while playing — so one chatty car cannot starve queued drivers.
- **Drain watchdog**: A bounded timer (4 s–75 s based on buffered duration, paused whenever playback is paused) auto-releases a lease if an `AudioContext` stalls or a `drained` message is missed.

```mermaid
sequenceDiagram
    participant VER as "team-radio (VER)"
    participant CH as "Channel 'team_radio' (FIFO)"
    participant HAM as "team-radio (HAM)"
    participant STR as "Channel 'stream' (F1 LIVE)"

    VER->>CH: takes a turn on 'team-radio' on speechStart
    CH-->>VER: state = 'active' (position 0)
    CH->>STR: Duck stream volume to 35%
    Note over VER: Streams pre-roll + live audio immediately (ON AIR / AUD)

    HAM->>CH: asks for a turn while VER is talking
    CH-->>HAM: state = 'queued' (position 1)
    Note over HAM: HAM's dot turns yellow, WAIT in the title bar<br/>Buffers incoming speechAudio chunks in memory

    Note over VER: speechEnd + omfv-radio-player posts 'drained'
    VER->>CH: gives its turn back
    CH-->>HAM: Promoted to state = 'active' (~6 ms)
    Note over HAM: Plays buffered utterance from sample 0 → live → drained

    HAM->>CH: gives its turn back
    CH->>STR: Restore stream volume to 100%
```

---

## Layering & composable host building blocks

`tests/layers.test.ts` enforces that components, mods, shell, and agent import only `'omfv'` (`src/host/index.ts`) and `'omfv/kit'`, and only `src/data/*` touches `window.omfv`.

```mermaid
flowchart TD
    subgraph CONSUMERS["Consumers (import ONLY 'omfv' & 'omfv/kit')"]
        C1["Built-in: team-radio<br/>(src/components/team-radio)"]
        MOD["Agent-built Mods (/build)<br/>(.types/src/host/index.d.ts + mod-guide.ts)"]
        SHELL["Shell: Timeline & GridSurface<br/>(master volume, mute, AUD/WAIT titlebar)"]
    end

    subgraph HOST["Host Layer (src/host/index.ts = 'omfv')"]
        H1["useDriverRadio, useRadioLevel, useRadioPlayback"]
        H2["useRadioUtterances & host.radio"]
        H3["live.radio, live.audioChannels & host.audio.setChannel*"]
    end

    subgraph CORE["Renderer Core (src/data)"]
        AC["audio-channels.ts<br/>(FIFO leases, ducking, channel gains)"]
        RM["radio-monitor.ts<br/>(ref-counted per-driver monitors, utterance buffers)"]
        RG["radio-audio-graph.ts<br/>(shared AudioContext, tap multiplexer, player sinks)"]
        SR["session.ts & stream.ts<br/>(clock sync, video↔audioOnly handoff)"]
    end

    subgraph MAIN["Electron Main & Utility Process"]
        IPC["shared/api.ts · preload.ts · ipc.ts<br/>(window.omfv.radio)"]
        SVC["electron/radio/index.ts<br/>(RadioService supervisor)"]
        WRK["electron/radio/worker.ts<br/>(utilityProcess: DPDFNet2 + TEN VAD)"]
    end

    C1 --> H1
    MOD --> H1
    MOD --> H2
    SHELL --> H3
    H1 --> RM
    H2 --> RM
    H3 --> AC
    RM --> AC
    RM --> RG
    RM --> SR
    RM --> IPC
    RG --> AC
    RG --> SR
    IPC --> SVC
    SVC --> WRK
```

Everything is re-exported from `src/host/index.ts`, emitted into `.types/src/host/index.d.ts` by `npm run build:types`, and documented in `docs/HOST.md`, `docs/COMPONENTS.md`, and `shared/mod-guide.ts`:

Listening, reading and playing are separate, so a tile takes only what it shows:

- **Listening.** `useDriverRadio(driver)` holds the driver's monitor and returns `status`, `speaking` and the message in progress. `useRadioLevel(driver)` is the meter. `live.radio` has every listened driver, for the agent and for a view about whoever is talking.
- **Reading.** `useRadioUtterances({ drivers?, limit? })` and `host.radio.utterances` are the stored messages as of the playhead, and `radio_utterances` is the same rows in SQL.
- **Playing.** `useRadioPlayback(driver, { channel?, denoise?, policy?, maxDelaySec? })` plays a driver's radio as it happens. `host.radio.replay({ utterance })` plays a stored one again, and `host.radio.skip()` ends what's playing.
- **Channels.** `live.audioChannels` says who is on each channel and who waits, with `drivers` and `utterance` on each. `host.audio.setChannel` changes one's volume, mute or duck. Nothing public takes a channel: the two ways of playing do, and give it back themselves, so a mod that throws can't leave one held and the video turned down.
- **`audioChannelSlots(radio, playback)`** maps what the hooks return into `useTileHeader` slots (`AUD`, `WAIT`, `MUTE`, `LOAD`, `ERR`).

A list of one driver's messages, each playable:

```tsx
function RadioLog({ props }: { props: { driver: number } }) {
  useDriverRadio(props.driver); // listen, so messages are detected; plays nothing
  const rows = useRadioUtterances({ drivers: [props.driver], limit: 30 });
  const onAir = useLive((s) => s.audioChannels.team_radio?.active?.utterance);
  return rows.map((row) => (
    <button key={row.id} disabled={!row.hasAudio} onClick={() => host.radio.replay({ utterance: row.id })}>
      L{row.lap} · {Math.round(row.durationMs / 1000)}s {onAir === row.id ? '▶' : ''}
    </button>
  ));
}
```

---

## Stored messages

`RadioService` passes each worker event to `UtteranceRecorder` (`electron/radio/utterances.ts`) on its way to the renderer.

- **At `speechStart`** the recorder gives the message a row id, which the renderer gets as `rowId`: the id of the row for that driver the start falls in, if the message was heard before, else a new one made from the driver and the start time. So a message played a second time shows as the same row going on air, not as a new one.
- **At `speechEnd`** it is matched again with its whole length (`reconcile`) and written: a new row, or over a `partial` row, or dropped because a whole row already holds it. The existing id always survives. [SESSION_DATA.md](../../../../docs/SESSION_DATA.md) has the rules.
- **`partial`** comes from the pipeline: a message that begins within half a second of the pre-roll filling after a start or a reset (`COLD_START_SAMPLES`) is missing its opening, and one ended by a reset or a stop (`cut`) is missing its end. Those are what a seek into or out of a message leaves.
- **The recording** is both versions, denoised and raw, as 16-bit 16 kHz mono in `<userData>/radio-cache/<session_key>/`: about 2 MB a minute each. `radio:utteranceAudio` reads one back for `host.radio.replay`. This is decrypted F1 TV audio kept on disk, in short clips, never exported.
- **It needs a session key and a real playhead.** Until the session data is ready, messages play but aren't stored, and `rowId` is null.

---

## Seek, pause, preview & spoiler safety

- **No future data**: Audio is tapped strictly from the playing stream at the current playhead.
- **Seek hygiene**: Seeking resets `omfv-radio-tap`, flushes `omfv-radio-player` buffers, releases active/queued leases, calls `resetStream` in the `utilityProcess` (resetting `DPDFNet2`, `TEN VAD`, alignment/pre-roll buffers, and closing any in-progress utterance), and suppresses `pushAudio` while `handle.status !== 'ready' || handle.video?.seeking` so staggered seeks never bleed pre-seek audio.
- **Pause/resume**: Pausing pauses the sinks of live playback and their drain watchdogs, and resuming resumes both. A pause also ends the message in progress there and then (`resetStream`, so it is stored as cut, at once), and the detector is fed nothing while paused: a paused stream is silence. Before, the detector heard that silence, ended the message 1.1 s later with the silence on its tail, and stored the half as a whole message, which a later clean pass could then not replace. What is waiting to play stays, since the picture hasn't moved.
- **After a pause, the rest joins the half**: a message that starts where a cut row ends, or up to a second after (`CONTINUE_GAP_MS`), is added to that row and its recording, under the same id (`continuedBy` and `append` in `electron/radio/utterances.ts`), so a pause in the middle of a message leaves one row with all of it. The row stays partial, so the message heard whole later replaces it. Only a cut row is carried on like this: two whole messages close together stay two, and joining anything within 2 s was considered and left out (2026-11-25).
- **A replay plays whatever the session is doing**: a stored recording needs no picture, so `host.radio.replay` plays while paused and isn't stopped by a pause. A seek still ends it, and `host.radio.skip` ends it by hand.
- **Stored messages stay behind the playhead**: a row in `radio_utterances` is visible from the message's end, and `host.radio.replay` looks it up as of the playhead, so what an earlier viewing heard can't be listed or played early.
- **A seek ends a replay**, as it ends live radio.
- **Silent previews (`<PreviewScope>`)**: `useDriverRadio` and `useRadioPlayback` detect preview context and stay `idle` in the suggestion strip — zero streams, zero model downloads, and no sound until the viewer adds the tile.

---

## Extending downstream (e.g., speech-to-text)

`RadioPipeline` in `electron/radio/pipeline.ts` cleanly delineates utterances (`speechStart` → `speechAudio` carrying denoised `pcm` + aligned `rawPcm` → `speechEnd`) with session timing metadata (`clockSec`, `playheadMs`, `lap`). Transcription has a place to land: `UtteranceRecorder` already holds each message's denoised audio and its row, so a transcript is a column on `radio_utterances` written where the row is, and every reader of the table gets it.

---

## Verification

- **Unit tests**: `npm run check` covers `electron/radio/models.test.ts`, `electron/radio/pipeline.test.ts`, `electron/radio/utterances.test.ts`, `src/host/radio.test.ts`, `src/data/audio-channels.test.ts`, `src/data/radio-monitor.test.ts`, `src/components/team-radio/model.test.ts`, `electron/mods/installed.test.ts`, `src/components/charts.test.ts`, and `tests/layers.test.ts`.
- **Optional real-audio integration tests**: Set `OMFV_RADIO_TEST_AUDIO_DIR` to a folder containing 48 kHz stereo `sample_engine_only.wav` and `sample_onboard_jargon.wav` (with `dpdfnet2.onnx` and `ten-vad.onnx` in `OMFV_MODELS_DIR` or `~/.cache/omfv-models/radio`) and run `npx vitest run electron/radio/pipeline.test.ts` to verify 0 false positives on pure engine noise and real onboard speech detection.
