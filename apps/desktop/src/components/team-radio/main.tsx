/**
 * The one tile for hearing team radio: a cell per driver, each with a switch and a dot for every message,
 * so one that was missed is a click away. Every driver is listened to; the switch only says whether they
 * are played. The cells take turns on the `'team_radio'` channel, so nobody talks over anybody.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import Type from 'typebox';
import {
  defineComponent,
  DriverCode,
  DriverList,
  host,
  keyPart,
  read,
  STREAM_DUCK_FACTOR,
  TEAM_RADIO_CHANNEL,
  useDriverPlaces,
  useDriverRadio,
  useLive,
  useRadioLevel,
  useRadioPlayback,
  useRadioUtterances,
  useTileHeader,
  useTilePlace,
  useTileState,
  type AudioChannelView,
  type RadioLevel,
  type RadioUtterance,
} from 'omfv';
import { byDriver, cellNote, cellState, channelDots, channelMuted, dotAction, dotsOf, duckText, headerSlots, isOn, LEVEL_BARS, liveBrightness, MAX_DELAY_SEC, nudgeDuck, pushLevel, queueLine, slotKey, summaryText, toggleDriver, toggleEvery, type Dot, type Switches } from './model';

const ROW = 22;
/** A cell's least width: the grid draws as many columns of at least this as fit. */
const CELL = 184;

const ROOT: CSSProperties = {
  position: 'absolute',
  inset: 0,
  display: 'flex',
  flexDirection: 'column',
  background: '#000',
  color: 'var(--color-ink)',
  fontFamily: 'var(--font-mono)',
  fontSize: 'var(--text-s)',
  lineHeight: '16px',
};

const TOP: CSSProperties = {
  height: ROW,
  flexShrink: 0,
  boxSizing: 'border-box',
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '0 8px',
  borderBottom: '1px solid var(--color-line)',
  whiteSpace: 'nowrap',
};

const CELLS: CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflowY: 'auto',
  display: 'grid',
  gridTemplateColumns: `repeat(auto-fill, minmax(${CELL}px, 1fr))`,
  gridAutoRows: ROW,
  alignContent: 'start',
};

const BARE_BUTTON: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  padding: 0,
  background: 'none',
  border: 0,
  font: 'inherit',
  cursor: 'pointer',
};

function boxStyle(fill: 'all' | 'some' | 'none', colour = 'var(--color-ink)'): CSSProperties {
  return {
    width: 10,
    height: 10,
    flexShrink: 0,
    boxSizing: 'border-box',
    border: `1px solid ${colour}`,
    background: fill === 'none' ? 'transparent' : colour,
    boxShadow: fill === 'some' ? 'inset 0 0 0 2px #000' : 'none',
  };
}

function chipStyle(lit: boolean): CSSProperties {
  return {
    padding: '0 5px',
    lineHeight: '14px',
    font: 'inherit',
    letterSpacing: '0.06em',
    cursor: 'pointer',
    background: lit ? 'var(--color-select)' : 'transparent',
    border: `1px solid ${lit ? 'var(--color-ink)' : 'var(--color-line)'}`,
    color: lit ? 'var(--color-ink)' : 'var(--color-dim)',
    fontWeight: lit ? 700 : 400,
    position: 'relative',
    zIndex: lit ? 1 : 0,
  };
}

const DOT = 8;
/** Behind the row of the driver heard: the green of a playing dot, well down, so the dots still read on it. */
const HEARD = 'color-mix(in srgb, var(--color-gain) 34%, #000)';
const NONE: readonly RadioUtterance[] = [];

const BAR = 3;
const BAR_MOST = 14;

/** What a dot is drawn in. Yellow waits and green is heard, as on a timing screen. */
function dotColour(dot: Dot, on: boolean): string {
  if (dot.kind === 'playing') return 'var(--color-gain)';
  if (dot.kind === 'queued') return 'var(--color-flag-yellow)';
  if (dot.kind === 'live') return on ? 'var(--color-ink)' : 'var(--color-dim)';
  return 'var(--color-mute)';
}

/**
 * The message being said: the voice's last few levels as bars, newest on the right, in the dot's colour. It keeps
 * the levels itself, one for each the host reports.
 */
function LevelBars({ level, colour }: { level: RadioLevel; colour: string }) {
  const kept = useRef<{ last: RadioLevel | null; levels: number[] }>({ last: null, levels: [] });
  if (kept.current.last !== level) kept.current = { last: level, levels: pushLevel(kept.current.levels, liveBrightness(level.voiceRms, level.speechProb)) };
  const levels = kept.current.levels;
  return (
    <span data-testid="team-radio-bars" style={{ display: 'flex', alignItems: 'center', gap: 1, height: BAR_MOST }}>
      {Array.from({ length: LEVEL_BARS }, (_, i) => {
        const value = levels[i - (LEVEL_BARS - levels.length)] ?? 0;
        return <span key={i} style={{ width: BAR, height: Math.round(2 + (BAR_MOST - 2) * value), background: colour }} />;
      })}
    </span>
  );
}

interface CellProps {
  driver: number;
  place: string | undefined;
  /** Whether any cell shows a place, so every cell leaves the same room for one. */
  placeColumn: boolean;
  on: boolean;
  denoise: boolean;
  utterances: readonly RadioUtterance[];
  channel: AudioChannelView | undefined;
  scope: string | null;
  onToggle: () => void;
}

/** One driver: listens always, plays while `on`. The hooks live here, one cell per driver. */
function RadioCell({ driver, place, placeColumn, on, denoise, utterances, channel, scope, onToggle }: CellProps) {
  const radio = useDriverRadio(driver);
  const playback = useRadioPlayback(driver, { denoise, enabled: on, maxDelaySec: MAX_DELAY_SEC });
  const level = useRadioLevel(driver);
  const note = cellNote(radio);
  // The playhead when the pointer came over a dot, for how long ago each message was said. It is read then and
  // held: a hover note that counted the seconds would be drawn again every second, and blink.
  const [nowMs, setNowMs] = useState<number | null>(null);
  const stamp = () => {
    const data = read().sessionData;
    setNowMs(data.state === 'ready' ? (data.playheadMs ?? null) : null);
  };

  const { playingId, queuedIds } = channelDots(scope, driver, channel, radio.utterance);
  // Every message of the driver's that has yet to play waits, not only the one in line for the channel.
  if (on) for (const id of playback.waiting) queuedIds.add(id);
  const dots = note ? [] : dotsOf({ utterances, speaking: radio.speaking, liveId: radio.utterance, playingId, queuedIds, nowMs });
  // A recording of theirs played again is heard too, also for a driver that is off.
  const air = playingId != null || (on && playback.state === 'playing');
  const state = note ? 'note' : cellState(air, on && (playback.state === 'queued' || queuedIds.size > 0), radio.speaking);
  const quiet = on ? 'var(--color-dim)' : 'var(--color-mute)';
  // A live message held on the channel by a pause, not a recording being played.
  const paused = useLive((s) => !s.clock.playing);
  const frozen = paused && !(channel?.active?.owner.startsWith('replay:') ?? false);

  // The newest dot stays in view: with more than fit, the oldest run off the left.
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = strip.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [dots.length]);

  return (
    <div
      data-testid="team-radio-cell"
      data-driver={driver}
      data-state={state}
      style={{
        height: ROW,
        minWidth: 0,
        boxSizing: 'border-box',
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        padding: '0 8px',
        borderBottom: '1px solid var(--color-quiet)',
        borderRight: '1px solid var(--color-quiet)',
        background: air ? HEARD : 'transparent',
      }}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-pressed={on}
        title={on ? 'Playing this driver. Click to mute: they are still listened to' : 'Muted. Click to play this driver'}
        style={{ ...BARE_BUTTON, width: placeColumn ? 76 : 56, height: ROW - 1, flexShrink: 0, color: on ? 'var(--color-ink)' : 'var(--color-mute)' }}
      >
        <span style={boxStyle(on ? 'all' : 'none', on ? 'var(--color-ink)' : 'var(--color-mute)')} />
        {placeColumn && <span style={{ width: 20, textAlign: 'left', color: quiet }}>{place ?? ''}</span>}
        <DriverCode number={driver} variant="bar" strong={air} tone={on || air ? 'ink' : 'mute'} />
      </button>
      {note ? (
        <span
          title={note.title}
          style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', letterSpacing: '0.04em', color: note.error ? 'var(--color-accent)' : 'var(--color-dim)' }}
        >
          {note.text}
        </span>
      ) : (
        <div ref={strip} data-testid="team-radio-dots" style={{ flex: 1, minWidth: 0, height: ROW - 1, display: 'flex', alignItems: 'center', overflow: 'hidden' }}>
          {dots.map((dot) => {
            const colour = dotColour(dot, on);
            const mark = dot.spoken ? (
              <LevelBars level={level} colour={colour} />
            ) : (
              <span style={{ display: 'block', width: DOT, height: DOT, boxSizing: 'border-box', ...(dot.kind === 'past' && !dot.canReplay ? { boxShadow: 'inset 0 0 0 1px var(--color-faint)' } : { background: colour }) }} />
            );
            const box: CSSProperties = { flexShrink: 0, height: ROW - 1, padding: '0 1.5px', display: 'flex', alignItems: 'center', background: 'none', border: 0 };
            const action = dotAction(dot, frozen);
            return action ? (
              <button
                key={dot.id}
                type="button"
                data-dot={dot.kind}
                data-spoken={dot.spoken || undefined}
                title={action === 'replay' && dot.kind === 'playing' ? dot.title.replace('Click to stop', 'Click to play it from its start') : dot.title}
                onMouseEnter={stamp}
                onClick={() => (action === 'stop' ? void host.radio.skip({}) : void host.radio.replay({ utterance: dot.id, denoise }).catch(() => {}))}
                style={{ ...box, cursor: 'pointer' }}
              >
                {mark}
              </button>
            ) : (
              <span key={dot.id} data-dot={dot.kind} data-spoken={dot.spoken || undefined} title={dot.title} onMouseEnter={stamp} style={box}>
                {mark}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

const setDuck = (duck: number) => void host.audio.setChannel({ channel: TEAM_RADIO_CHANNEL, duck });

/**
 * The top line while the main sound's level under team radio is being set: a slider the width of the line. It is
 * drawn here, not a range input, so it is square like the rest. A click away, Esc or Enter closes it.
 */
function DuckSlider({ duck, onDone }: { duck: number; onDone: () => void }) {
  const track = useRef<HTMLDivElement>(null);
  useEffect(() => track.current?.focus(), []);
  const at = (clientX: number) => {
    const box = track.current?.getBoundingClientRect();
    if (box && box.width > 0) setDuck(nudgeDuck((clientX - box.left) / box.width, 0));
  };
  const pct = `${Math.round(duck * 100)}%`;
  return (
    <>
      <span style={{ color: 'var(--color-mute)', letterSpacing: '0.06em', flexShrink: 0 }}>MAIN UNDER RADIO</span>
      <div
        ref={track}
        role="slider"
        tabIndex={0}
        aria-label="What the main sound is turned down to while team radio plays"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(duck * 100)}
        data-testid="team-radio-duck-slider"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          at(e.clientX);
        }}
        onPointerMove={(e) => {
          if (e.buttons & 1) at(e.clientX);
        }}
        onKeyDown={(e) => {
          const step = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0;
          if (step === 0 && e.key !== 'Escape' && e.key !== 'Enter') return;
          // The app's own keys for these, seeking and the volume, are not meant while this is open.
          e.preventDefault();
          e.stopPropagation();
          if (step === 0) onDone();
          else setDuck(nudgeDuck(duck, step * (e.shiftKey ? 0.1 : 0.01)));
        }}
        onBlur={onDone}
        style={{ flex: 1, minWidth: 0, height: 14, position: 'relative', cursor: 'pointer', outline: 'none' }}
      >
        <span style={{ position: 'absolute', left: 0, right: 0, top: 5, height: 4, background: 'var(--color-line)' }} />
        <span style={{ position: 'absolute', left: 0, top: 5, height: 4, width: pct, background: 'var(--color-ink)' }} />
        <span style={{ position: 'absolute', left: `calc(${pct} - 1.5px)`, top: 0, width: 3, height: 14, background: 'var(--color-ink)' }} />
      </div>
      <span style={{ width: 30, textAlign: 'right', color: 'var(--color-ink)', flexShrink: 0 }}>{pct}</span>
      <button type="button" aria-label="Done" title="Done" onClick={onDone} style={{ ...chipStyle(false), flexShrink: 0 }}>
        ×
      </button>
    </>
  );
}

/** The chip that says the level, and opens the slider. The wheel over it moves the level five at a time. */
function DuckChip({ duck, onOpen }: { duck: number; onOpen: () => void }) {
  const chip = useRef<HTMLButtonElement>(null);
  const now = useRef(duck);
  now.current = duck;
  // Listened to directly: React's wheel listener can't stop the cells behind from scrolling.
  useEffect(() => {
    const el = chip.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      setDuck(nudgeDuck(now.current, e.deltaY < 0 ? 0.05 : -0.05));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);
  return (
    <button
      ref={chip}
      type="button"
      onClick={onOpen}
      title="What the main sound is turned down to while team radio plays. 100% leaves it alone. Click to change it, or turn the wheel here"
      style={{ ...chipStyle(false), flexShrink: 0 }}
      data-testid="team-radio-duck"
    >
      {duckText(duck)}
    </button>
  );
}

function TeamRadio({ props }: { props: { drivers: number[] } }) {
  const drivers = useMemo(() => [...new Set(props.drivers)], [props.drivers]);
  const places = useDriverPlaces();
  const scope = useTilePlace()?.scope ?? null;
  const [switches, setSwitches] = useTileState<Switches>('switches', { off: [], allOff: false });
  const [denoise, setDenoise] = useTileState('denoise', true);
  const [settingDuck, setSettingDuck] = useState(false);

  const channel = useLive((s) => s.audioChannels[TEAM_RADIO_CHANNEL]);
  const masterVolume = useLive((s) => s.volume);
  const listened = useLive((s) => s.radio);
  const utterances = useRadioUtterances({ drivers, limit: 200 });
  const messages = useMemo(() => byDriver(utterances), [utterances]);

  // The session time in tenths while anyone waits, so the seconds behind tick over on time, and still otherwise.
  const clockSec = useLive((s) => ((s.audioChannels[TEAM_RADIO_CHANNEL]?.queue.length ?? 0) > 0 ? Math.floor(s.clock.timeSec * 10) / 10 : null));
  const line = useMemo(() => queueLine(channel, clockSec), [channel, clockSec]);

  const duck = channel?.duck ?? STREAM_DUCK_FACTOR;
  const muted = channelMuted(masterVolume, channel);
  useTileHeader(headerSlots(scope, drivers, channel, listened, muted));

  const keys = drivers.map((d) => slotKey(d, places.get(d)));
  const onCount = keys.filter((k) => isOn(switches, k)).length;
  const onAfter = keys.filter((k) => isOn(toggleEvery(switches, keys), k)).length;
  const placeColumn = drivers.some((d) => places.has(d));

  const toggle = (key: string) => setSwitches((now) => toggleDriver(now, key, keys));
  const toggleAll = () => setSwitches((now) => toggleEvery(now, keys));
  return (
    <div style={ROOT} data-testid="team-radio">
      <div style={TOP}>
        {settingDuck ? (
          <DuckSlider duck={duck} onDone={() => setSettingDuck(false)} />
        ) : (
          <>
            <button
              type="button"
              onClick={toggleAll}
              title={onCount > 0 ? 'Mute every driver. A second click brings back the ones that were on' : switches.allOff && onAfter > 0 ? 'Unmute the drivers that were on' : 'Play every driver'}
              style={{ ...BARE_BUTTON, height: ROW - 1, color: 'var(--color-dim)', letterSpacing: '0.06em' }}
              data-testid="team-radio-summary"
            >
              <span style={boxStyle(onCount === 0 ? 'none' : onCount === drivers.length ? 'all' : 'some')} />
              <span>{summaryText(onCount, drivers.length, channel?.queue.filter((lease) => lease.owner === scope).length ?? 0)}</span>
            </button>
            <span style={{ flex: 1 }} />
            <DuckChip duck={duck} onOpen={() => setSettingDuck(true)} />
            <button
              type="button"
              aria-pressed={denoise}
              onClick={() => setDenoise((v) => !v)}
              title={
                denoise
                  ? 'The engine and wind are taken out of the onboard sound, on this computer, so only the voice is left. Click to hear it as broadcast.'
                  : 'The onboard sound as broadcast, engine and all. Click to take the engine out and leave the voice.'
              }
              style={{ ...chipStyle(denoise), flexShrink: 0 }}
              data-testid="team-radio-denoise"
            >
              DE-NOISE
            </button>
          </>
        )}
      </div>
      <div style={{ ...TOP, gap: 6, borderBottom: '1px solid var(--color-line)', color: 'var(--color-mute)', letterSpacing: '0.06em', overflow: 'hidden' }} data-testid="team-radio-queue">
        <span title="The driver heard now">ON AIR</span>
        {line.air != null ? (
          <>
            <DriverCode number={line.air} variant="bar" strong />
            {line.airBehindSec != null && line.airBehindSec > 0 && (
              <span data-testid="team-radio-air-behind" style={{ color: 'var(--color-dim)' }} title="What is heard was said this long ago: it waited its turn">
                {line.airBehindSec}s ago
              </span>
            )}
          </>
        ) : (
          <span style={{ color: 'var(--color-faint)' }}>–</span>
        )}
        <span style={{ marginLeft: 6 }} title={`Who plays next, in order, and how far behind the picture each message is. One more than ${MAX_DELAY_SEC} s behind is dropped`}>
          NEXT
        </span>
        {line.next.length === 0 && <span style={{ color: 'var(--color-faint)' }}>–</span>}
        {line.next.map((item, i) => (
          <span key={`${item.driver}:${i}`} data-testid="team-radio-next" style={{ display: 'inline-flex', gap: 4, flexShrink: 0, color: 'var(--color-flag-yellow)' }}>
            {i > 0 && <span style={{ color: 'var(--color-faint)' }}>›</span>}
            <DriverCode number={item.driver} variant="plain" strong tone="inherit" />
            {item.behindSec != null && <span style={{ color: 'var(--color-dim)' }}>{item.behindSec}s</span>}
          </span>
        ))}
      </div>
      <div style={CELLS}>
        {drivers.map((driver, i) => (
          <RadioCell
            key={driver}
            driver={driver}
            place={places.get(driver)}
            placeColumn={placeColumn}
            on={isOn(switches, keys[i])}
            denoise={denoise}
            utterances={messages.get(driver) ?? NONE}
            channel={channel}
            scope={scope}
            onToggle={() => toggle(keys[i])}
          />
        ))}
      </div>
    </div>
  );
}

export default defineComponent({
  name: 'team-radio',
  title: 'Team radio',
  description:
    "The one tile for hearing team radio without the engine: the drivers asked for, each with a switch and a dot for every message that plays it again on a click, taking turns so nobody talks over anybody. One is enough: to add or drop a driver, edit this tile's drivers instead of adding a second. Each driver costs about a fifth of a core and at most 6 are listened to at once across every tile, so pick the few the viewer cares about.",
  args: Type.Object({
    drivers: DriverList('Drivers whose team radio to listen to and play'),
  }),
  // Two cells across from 368 wide, and three from 552. In one column six drivers take 176, and more scroll.
  size: { aspect: 2.6, min: { width: 300, height: 150 } },
  fit: { width: 560, height: 220 },
  spec: ({ drivers }) => ({ key: `team-radio:${keyPart(drivers)}`, label: 'Team radio' }),
  View: TeamRadio,
});
