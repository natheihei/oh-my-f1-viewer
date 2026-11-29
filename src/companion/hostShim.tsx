/**
 * WebSocket-backed implementation of the `omfv` host API (`src/host/index.ts`) for the Phone Companion.
 *
 * `vite.companion.config.ts` aliases both `omfv` and `src/host` -> `src/companion/hostShim.ts`.
 * Every installed chart component (`src/components/*`), the shared Canvas 2D chart kit (`src/kit/*`),
 * and dynamically imported user mods (`/mods/<name>/main.js`) run natively on the phone against this shim.
 *
 * Security & spoiler invariants:
 * - `useSql`, `useSqlWindow`, and `host.data.sql` default strictly to `asOf: 'playhead'`.
 * - Components declaring `looksAhead: true` are gated behind an explicit `! spoiler` confirmation
 *   before their view mounts (synced with desktop via `tileLookAhead.approve`).
 * - `useStream` + `<Video />` never open F1 TV media streams; they render live `<FeedCard />` cards.
 */
import {
  Component,
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type CSSProperties,
  type ReactNode,
} from 'react';
import type { Static, TObject, TSchema } from 'typebox';
import Value from 'typebox/value';
import { create } from 'zustand';
import type { Channel, SessionInfo, SessionType } from '../../shared/api';
import type { CompanionComponentInfo, CompanionComponentSpec, CompanionLayoutState, CompanionTileHeader } from '../../shared/companion';
import type { BuildChange, ModLogLine, ModStatus } from '../../shared/mods';
import { rosterOf, type Circuit, type CircuitView, type Dataset, type DriverEntry, type SessionDataView, type SqlRows } from '../../shared/sessionData';
import {
  CODE_BAR,
  CODE_WEIGHT,
  driverStyles,
  labelText as plainLabel,
  partsText as plainParts,
  styleOf,
  type CodeLook,
  type CodeTone,
  type CodeVariant,
  type DriverStyle,
  type Part,
} from '../host/codes';
import { useHiddenPast } from '../host/overflow';
import { Displayed, Driver, DriverList, Highlighted, isDriverList, isDriverProp, keyPart } from '../host/props';
import { FeedCard } from './FeedCard';
import { approveLookAheadScope, callRpc, useCompanionStore } from './wsClient';

export {
  CODE_BAR,
  CODE_WEIGHT,
  Displayed,
  Driver,
  DriverList,
  driverStyles,
  Highlighted,
  isDriverList,
  isDriverProp,
  keyPart,
  styleOf,
  type BuildChange,
  type Channel,
  type Circuit,
  type CircuitView,
  type CodeLook,
  type CodeTone,
  type CodeVariant,
  type Dataset,
  type DriverEntry,
  type DriverStyle,
  type ModLogLine,
  type ModStatus,
  type Part,
  type SessionDataView,
  type SessionInfo,
  type SessionType,
};

export type ComponentOrigin = 'installed' | 'local';
export type ComponentInfo = CompanionComponentInfo;
export type ComponentSpec = CompanionComponentSpec;
export type LayoutState = CompanionLayoutState;
export type TileHeader = CompanionTileHeader;
export type Occasion = Pick<SessionInfo, 'type' | 'status'>;
export type ChaseAid = { label: string; within: number };
export type Spec = { chaseAid: ChaseAid };

export interface Labelled {
  key: string;
  label: string;
  drivers?: number[];
}

interface Declared {
  name: string;
  title: string;
  description: string;
  sessions?: SessionType[];
  needs?: Dataset[];
  replayOnly?: boolean;
  size?: { aspect: number; min: { width: number; height: number } };
  fit?: { width?: number; height?: number; aspect?: number };
  looksAhead?: boolean;
}

export interface ComponentDefinition extends Declared {
  args: TObject;
  spec(props: Record<string, unknown>): Labelled;
  View: ComponentType<{ props: Record<string, unknown>; label: string }>;
}

export function defineComponent<S extends TObject>(
  definition: Declared & {
    args: S;
    spec(props: Static<S>): Labelled;
    View: ComponentType<{ props: Static<S>; label: string }>;
  },
): ComponentDefinition {
  return definition as unknown as ComponentDefinition;
}

// ---------------------------------------------------------------------------
// Live Read Surface (`read`, `useLive`)
// ---------------------------------------------------------------------------

export type Live = ReturnType<typeof read>;

function buildLive() {
  const s = useCompanionStore.getState().snapshot;
  return {
    session: s.session,
    feeds: s.feeds,
    streams: s.streams,
    audio: s.audio,
    volume: s.volume,
    clock: s.clock,
    layout: s.layout,
    pointed: s.pointed,
    headers: s.headers,
    countdown: s.countdown,
    suggestions: s.suggestions,
    events: s.events,
    schedule: s.schedule,
    sessionData: s.sessionData,
    circuit: s.circuit,
    sync: { open: false, kind: 'replay' as const, blocked: null, needed: false, mark: null, fallback: false },
    syncStrip: { step: null as 'find' | 'adjust' | null, returnTo: null, startSec: null as number | null, nudgedSec: 0 },
    components: s.components,
    spec: s.spec,
    background: { style: 'none', settings: {} },
    backgrounds: [],
    mods: s.mods,
    build: s.build,
    health: s.health,
    attached: s.attached,
    agentBusy: s.agentBusy,
  };
}

let cachedSnapshotRef: unknown = null;
let cachedLive = buildLive();

export function read() {
  const snap = useCompanionStore.getState().snapshot;
  if (snap !== cachedSnapshotRef) {
    cachedSnapshotRef = snap;
    cachedLive = buildLive();
  }
  return cachedLive;
}

function subscribeLive(onChange: () => void): () => void {
  return useCompanionStore.subscribe((next, prev) => {
    if (next.snapshot !== prev.snapshot) onChange();
  });
}

export function useLive<T>(select: (live: Live) => T): T {
  const get = () => select(read());
  return useSyncExternalStore(subscribeLive, get, get);
}

export const tilesOf = (layout: LayoutState) => layout.tiles;

// ---------------------------------------------------------------------------
// Local Component Registry (installed components + dynamically imported mods)
// ---------------------------------------------------------------------------

const definitions = new Map<string, ComponentDefinition>();
const origins = new Map<string, ComponentOrigin>();
const useRegistryVersion = create<{ version: number }>(() => ({ version: 0 }));

export function registerComponent(definition: ComponentDefinition, origin: ComponentOrigin = 'local'): void {
  definitions.set(definition.name, definition);
  origins.set(definition.name, origin);
  useRegistryVersion.setState((s) => ({ version: s.version + 1 }));
}

export function registerComponents(components: ComponentDefinition[], origin: ComponentOrigin = 'installed'): void {
  for (const c of components) {
    definitions.set(c.name, c);
    origins.set(c.name, origin);
  }
  useRegistryVersion.setState((s) => ({ version: s.version + 1 }));
}

export function unregisterComponents(names: string[]): string[] {
  const gone = names.filter((n) => definitions.delete(n));
  for (const n of gone) origins.delete(n);
  if (gone.length) useRegistryVersion.setState((s) => ({ version: s.version + 1 }));
  return gone;
}

export const componentOf = (type: string): ComponentDefinition | undefined => definitions.get(type);

// ---------------------------------------------------------------------------
// Places (`P1`, `P2`, ...) — resolved at the playhead via `data.sql`
// ---------------------------------------------------------------------------

export type Place = `P${number}`;
export type DriverRef = number | Place;
export const MAX_PLACE = 30;

export function placeOf(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const m = /^P([1-9]\d?)$/.exec(value);
  return m && Number(m[1]) <= MAX_PLACE ? Number(m[1]) : null;
}

export const isPlace = (value: unknown): value is Place => placeOf(value) !== null;
export const placeName = (position: number): Place => `P${position}`;

const ORDER_SQL = `
WITH pos AS (SELECT driver_number, position, MAX(date) FROM position GROUP BY driver_number),
out AS (SELECT DISTINCT driver_number FROM laps WHERE is_out)
SELECT pos.driver_number FROM pos LEFT JOIN out USING (driver_number)
WHERE out.driver_number IS NULL AND pos.position IS NOT NULL
ORDER BY pos.position`;

export const usePlaces = create<{ order: readonly number[] }>(() => ({ order: [] }));

const sameOrder = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((n, i) => n === b[i]);

let placeWatchers = 0;
let stopPlaces: (() => void) | null = null;

function startPlaces(): () => void {
  let asked: number | null = null;
  let cancelled = false;
  const refresh = () => {
    const data = useCompanionStore.getState().snapshot.sessionData;
    if (data.state !== 'ready') {
      asked = null;
      if (usePlaces.getState().order.length) usePlaces.setState({ order: [] });
      return;
    }
    if (data.revision === asked) return;
    asked = data.revision;
    void callRpc('data.sql', { sql: ORDER_SQL, asOf: 'playhead' }).then(
      ({ rows }) => {
        if (cancelled || asked !== data.revision) return;
        const order = rows.map((r) => Number(r.driver_number)).filter((n) => Number.isInteger(n));
        if (!sameOrder(order, usePlaces.getState().order)) usePlaces.setState({ order });
      },
      () => {},
    );
  };
  refresh();
  const unsub = useCompanionStore.subscribe(refresh);
  return () => {
    cancelled = true;
    unsub();
  };
}

function watchPlaces(): () => void {
  placeWatchers += 1;
  if (placeWatchers === 1) stopPlaces = startPlaces();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    placeWatchers -= 1;
    if (placeWatchers === 0) {
      stopPlaces?.();
      stopPlaces = null;
    }
  };
}

const NO_ORDER: readonly number[] = [];

export function useRunningOrder(active: boolean): readonly number[] {
  useEffect(() => (active ? watchPlaces() : undefined), [active]);
  const order = usePlaces((s) => s.order);
  return active ? order : NO_ORDER;
}

export const carIn = (place: Place, order: readonly number[] = usePlaces.getState().order): number | null =>
  order[placeOf(place)! - 1] ?? null;

function followsPlaces(props: Record<string, unknown>): boolean {
  return Object.entries(props).some(([name, value]) => isDriverProp(name) && (Array.isArray(value) ? value.some(isPlace) : isPlace(value)));
}

function resolvePlaces(props: Record<string, unknown>, order: readonly number[]): { props: Record<string, unknown>; waiting: Place[] } {
  if (!followsPlaces(props)) return { props, waiting: [] };
  const out: Record<string, unknown> = {};
  const waiting: Place[] = [];
  for (const [name, value] of Object.entries(props)) {
    if (!isDriverProp(name)) {
      out[name] = value;
      continue;
    }
    if (Array.isArray(value)) {
      const cars: unknown[] = [];
      const empty: Place[] = [];
      for (const v of value) {
        const car = isPlace(v) ? carIn(v, order) : v;
        if (car === null) empty.push(v as Place);
        else if (!cars.includes(car)) cars.push(car);
      }
      if (cars.length) out[name] = cars;
      else waiting.push(...empty);
      continue;
    }
    if (!isPlace(value)) {
      out[name] = value;
      continue;
    }
    const car = carIn(value, order);
    if (car === null) waiting.push(value);
    else out[name] = car;
  }
  return { props: out, waiting };
}

const STAND_IN = 1_000_000;
const standInOf = (place: number) => STAND_IN + place;
const placeOfStandIn = (n: unknown): Place | null =>
  typeof n === 'number' && n > STAND_IN && n <= STAND_IN + MAX_PLACE ? placeName(n - STAND_IN) : null;

function standIns(props: Record<string, unknown>) {
  if (!followsPlaces(props)) return { props, text: (t: string) => t, drivers: (d: readonly number[] | undefined) => (d ? [...d] : undefined) };
  const used = new Set<number>();
  const swap = (v: unknown) => {
    const p = placeOf(v);
    if (p === null) return v;
    used.add(p);
    return standInOf(p);
  };
  const out = Object.fromEntries(
    Object.entries(props).map(([name, value]) => [name, isDriverProp(name) ? (Array.isArray(value) ? value.map(swap) : swap(value)) : value]),
  );
  return {
    props: out,
    text: (text: string) => [...used].reduce((t, p) => t.replace(new RegExp(`(?<!\\d)${standInOf(p)}(?!\\d)`, 'g'), placeName(p)), text),
    drivers: (drivers: readonly number[] | undefined) => drivers?.map((d) => placeOfStandIn(d) ?? d),
  };
}

export function specOf({ type, props }: { type: string; props: Record<string, unknown> }): ComponentSpec {
  const definition = definitions.get(type);
  if (!definition) throw new Error(`Unknown component: ${type}`);
  const standIn = standIns(props);
  if (!Value.Check(definition.args, standIn.props)) {
    const error = Value.Errors(definition.args, standIn.props)[0];
    throw new Error(`Invalid props for ${type}: ${error ? `${error.instancePath || '/'} ${error.message}` : 'they do not match its args'}`);
  }
  const made = definition.spec(standIn.props);
  const [key, label, drivers] = [standIn.text(made.key), standIn.text(made.label), standIn.drivers(made.drivers)];
  const named = drivers?.length ? { label: labelText(label, drivers), title: { name: label, drivers } } : { label };
  return { type, key, ...named, props, ...(definition.size ? { size: definition.size } : {}), ...(definition.fit ? { fit: definition.fit } : {}) };
}

export function misfit(c: ComponentInfo, on: Occasion | null | undefined): string | null {
  if (!on) return null;
  if (c.sessions && !c.sessions.includes(on.type)) return c.sessions.length ? `is for ${c.sessions.join(', ')} sessions` : 'is for no session';
  if (c.replayOnly && on.status === 'live') return 'works in replays only, and this session is live';
  return null;
}

export const fitting = (list: ComponentInfo[], on: Occasion | null | undefined): ComponentInfo[] => list.filter((c) => !misfit(c, on));

// ---------------------------------------------------------------------------
// Driver Codes & Titles (`DriverCode`, `Parts`, `useDriverStyles`, `codeOf`, ...)
// ---------------------------------------------------------------------------

export function useDriverStyles(): Map<number, DriverStyle> {
  const drivers = useLive((s) => rosterOf(s.sessionData));
  return useMemo(() => driverStyles(drivers), [drivers]);
}

export function codeOf(number: number): string {
  const { sessionData, feeds } = read();
  const entry = rosterOf(sessionData).find((d) => d.driver_number === number);
  return entry?.name_acronym ?? feeds.find((f) => f.number === number)?.label ?? String(number);
}

export const partsText = (parts: readonly Part[], code: (number: number) => string = codeOf): string => plainParts(parts, code);

export function placeText(place: Place, code: (number: number) => string = codeOf, order: readonly number[] = usePlaces.getState().order): string {
  const car = carIn(place, order);
  return car === null ? place : `${place} ${code(car)}`;
}

export function labelText(name: string, drivers: readonly DriverRef[], code: (number: number) => string = codeOf, { now = false } = {}): string {
  if (drivers.every((d) => typeof d === 'number')) return plainLabel(name, drivers as number[], code);
  return [name, drivers.map((d) => (typeof d === 'number' ? code(d) : now ? placeText(d, code) : d)).join(' · ')].filter(Boolean).join(' ');
}

let lastStyles: { drivers: readonly DriverEntry[]; styles: Map<number, DriverStyle> } | null = null;
function currentStyles(): Map<number, DriverStyle> {
  const drivers = rosterOf(read().sessionData);
  if (lastStyles?.drivers !== drivers) lastStyles = { drivers, styles: driverStyles(drivers) };
  return lastStyles.styles;
}

function domLook(style: DriverStyle, look: CodeLook): { className: string; colour: string } {
  const { variant = 'bar', strong = false, tone = 'ink' } = look;
  return {
    className: ['driver-code', `driver-code-${variant}`, `driver-code-${tone}`, strong ? 'driver-code-strong' : ''].filter(Boolean).join(' '),
    colour: style.colour,
  };
}

export function driverCodeElement(number: number, look: CodeLook = {}, styles: Map<number, DriverStyle> = currentStyles()): HTMLSpanElement {
  const style = styleOf(styles, number);
  const { className, colour } = domLook(style, look);
  const el = document.createElement('span');
  el.className = className;
  el.style.setProperty('--team', colour);
  el.dataset.driver = String(number);
  el.textContent = style.code;
  return el;
}

export function DriverCode({ number, ...look }: { number: number } & CodeLook) {
  const styles = useDriverStyles();
  const style = styleOf(styles, number);
  const { className, colour } = domLook(style, look);
  return (
    <span className={className} style={{ '--team': colour } as CSSProperties} data-driver={number}>
      {style.code}
    </span>
  );
}

export function Parts({ parts, look }: { parts: readonly Part[]; look?: CodeLook }): ReactNode {
  return parts.map((p, i) => (typeof p === 'string' ? p : <DriverCode key={i} number={p.driver} {...look} />));
}

export function fillTitle(
  el: HTMLElement,
  spec: { label: string; title?: { name: string; drivers: DriverRef[] } },
  styles: Map<number, DriverStyle> = currentStyles(),
  order: readonly number[] = usePlaces.getState().order,
): void {
  if (!spec.title) {
    el.textContent = spec.label;
    return;
  }
  el.replaceChildren();
  if (spec.title.name) el.append(`${spec.title.name} `);
  spec.title.drivers.forEach((d, i) => {
    if (i) el.append(' · ');
    if (typeof d === 'number') {
      el.append(driverCodeElement(d, { strong: true }, styles));
      return;
    }
    const span = document.createElement('span');
    span.className = 'driver-place';
    span.dataset.place = d;
    span.textContent = d;
    el.append(span);
    const car = carIn(d, order);
    if (car !== null) el.append(' ', driverCodeElement(car, { strong: true }, styles));
  });
}

export function TitleDriver({ driver }: { driver: DriverRef }) {
  const order = useRunningOrder(typeof driver !== 'number');
  if (typeof driver === 'number') return <DriverCode number={driver} strong />;
  const car = carIn(driver, order);
  return (
    <>
      <span className="driver-place" data-place={driver}>
        {driver}
      </span>
      {car !== null ? (
        <>
          {' '}
          <DriverCode number={car} strong />
        </>
      ) : null}
    </>
  );
}

export function tileTitle(spec: ComponentSpec, header: TileHeader | undefined): Pick<ComponentSpec, 'label' | 'title'> {
  if (header?.drivers) return { label: labelText(header.label ?? '', header.drivers), title: { name: header.label ?? '', drivers: header.drivers } };
  if (header?.label != null) return { label: header.label, title: undefined };
  return { label: spec.label, title: spec.title };
}

// ---------------------------------------------------------------------------
// Tile Place, Header & Local State (`useTilePlace`, `useTileHeader`, `useTileState`)
// ---------------------------------------------------------------------------

export interface TilePlace {
  scope: string;
  where: 'tile' | 'strip';
}

const TilePlaceContext = createContext<TilePlace | null>(null);
export const useTilePlace = (): TilePlace | null => useContext(TilePlaceContext);

export function useTileHeader(_header: TileHeader): void {
  // Desktop owns tile headers on the TV; on the phone preview this is a safe no-op.
}

const useTileStates = create<{ states: Record<string, Record<string, unknown>> }>(() => ({ states: {} }));
const NONE = Symbol('none');

export function useTileState<T>(key: string, initial: T): [T, (next: T | ((previous: T) => T)) => void] {
  const scope = useTilePlace()?.scope ?? null;
  const initialRef = useRef(initial);
  const [local, setLocal] = useState(initial);
  const stored = useTileStates((s) => {
    const own = scope != null ? s.states[scope] : undefined;
    return own && key in own ? own[key] : NONE;
  });
  const set = useCallback(
    (next: T | ((previous: T) => T)) => {
      if (scope == null) {
        setLocal(next);
        return;
      }
      useTileStates.setState((s) => {
        const own = s.states[scope] ?? {};
        const previous = (key in own ? own[key] : initialRef.current) as T;
        const value = typeof next === 'function' ? (next as (p: T) => T)(previous) : next;
        if (Object.is(value, previous) && key in own) return s;
        return { states: { ...s.states, [scope]: { ...own, [key]: value } } };
      });
    },
    [scope, key],
  );
  if (scope == null) return [local, set];
  return [stored === NONE ? initialRef.current : (stored as T), set];
}

// ---------------------------------------------------------------------------
// SQL Hooks (`useSql`, `useSqlWindow`) — backed by `data.sql` RPC, default `playhead`
// ---------------------------------------------------------------------------

export type SqlView = { state: 'loading' } | { state: 'failed'; reason: string } | ({ state: 'ready' } & SqlRows);

const LOADING: SqlView = { state: 'loading' };
const NONE_ROWS: SqlRows = { columns: [], rows: [] };

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  return typeof a === 'object' && typeof b === 'object' && a !== null && b !== null && JSON.stringify(a) === JSON.stringify(b);
}

function sameRows(a: SqlRows, b: SqlRows): boolean {
  if (a.columns.length !== b.columns.length || a.rows.length !== b.rows.length) return false;
  if (a.columns.some((c, i) => c !== b.columns[i])) return false;
  return a.rows.every((row, i) => a.columns.every((c) => sameValue(row[c], b.rows[i][c])));
}

function nextView(previous: SqlView, next: SqlView): SqlView {
  if (previous.state !== next.state) return next;
  if (previous.state === 'loading') return previous;
  if (previous.state === 'failed') return previous.reason === (next as { reason: string }).reason ? previous : next;
  return sameRows(previous as SqlRows, next as SqlRows) ? previous : next;
}

function normalizeSqlParams(params: unknown[]): Array<string | number | null> {
  return params.map((p) => {
    if (p == null) return null;
    if (typeof p === 'number' || typeof p === 'string') return p;
    return String(p);
  });
}

/**
 * Runs `sql` over the WebSocket `data.sql` RPC on every `sessionData.revision`.
 * Strictly defaults to `asOf: 'playhead'` so phone components never accidentally look ahead.
 */
export function useSql(sql: string, params: unknown[] = [], options: { asOf?: 'playhead' | 'session' } = {}): SqlView {
  const asOf = options.asOf ?? 'playhead';
  const revision = useLive((live) => (live.sessionData.state === 'ready' ? live.sessionData.revision : null));
  const connected = useCompanionStore((s) => s.status === 'connected');
  const [view, setView] = useState<SqlView>(LOADING);
  const key = JSON.stringify(params);

  useEffect(() => {
    if (revision === null || !connected) {
      setView((previous) => nextView(previous, LOADING));
      return;
    }
    let cancelled = false;
    const parsedParams = normalizeSqlParams(JSON.parse(key) as unknown[]);
    callRpc('data.sql', { sql, params: parsedParams, asOf }).then(
      (rows) => {
        if (!cancelled) setView((previous) => nextView(previous, { state: 'ready', ...rows }));
      },
      (e: Error) => {
        if (!cancelled) setView((previous) => nextView(previous, { state: 'failed', reason: e.message }));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [sql, key, revision, asOf, connected]);

  return view;
}

type Row = Record<string, unknown>;
interface HeldWindow {
  sql: string;
  key: string;
  revision: string;
  from: number;
  to: number;
  columns: string[];
  rows: Row[];
}

function mergeWindowRows(rows: Row[], added: readonly Row[], from: number): Row[] {
  let keep = 0;
  while (keep < rows.length && Number(rows[keep].date) <= from) keep++;
  if (keep === 0 && added.length === 0) return rows;
  return Object.freeze([...rows.slice(keep), ...added]) as Row[];
}

export function useSqlWindow(sql: string, params: unknown[], range: { from: number; to: number }): SqlView {
  const revision = useLive((live) =>
    live.sessionData.state === 'ready' ? `${live.sessionData.sessionKey}:${live.sessionData.revision}` : null,
  );
  const connected = useCompanionStore((s) => s.status === 'connected');
  const [view, setView] = useState<SqlView>(LOADING);
  const shown = useRef<SqlView>(LOADING);
  const held = useRef<HeldWindow | null>(null);
  const key = JSON.stringify(params);
  const { from, to } = range;

  useEffect(() => {
    const show = (next: SqlView) => {
      shown.current = next;
      setView(next);
    };
    if (revision === null || !connected) {
      held.current = null;
      show(nextView(shown.current, LOADING));
      return;
    }
    const prev = held.current;
    const same = prev && prev.sql === sql && prev.key === key && prev.revision === revision;
    const incremental = same && from >= prev.from && to >= prev.to && from < prev.to;
    const lo = incremental ? prev.to : from;
    const hi = to;
    const base = incremental ? prev : null;

    let cancelled = false;
    const extra = normalizeSqlParams(JSON.parse(key) as unknown[]);
    const req = base && lo === hi ? Promise.resolve(NONE_ROWS) : callRpc('data.sql', { sql, params: [lo, hi, ...extra], asOf: 'playhead' });
    req.then(
      (result) => {
        if (cancelled) return;
        if (base) {
          const merged = mergeWindowRows(base.rows, result.rows, from);
          held.current = { sql, key, revision, from, to, columns: base.columns, rows: merged };
          if (merged !== base.rows) show({ state: 'ready', columns: base.columns, rows: merged });
          return;
        }
        const next = nextView(shown.current, { state: 'ready', ...result }) as { state: 'ready' } & SqlRows;
        held.current = { sql, key, revision, from, to, columns: next.columns, rows: next.rows };
        show(next);
      },
      (e: Error) => {
        if (cancelled) return;
        held.current = null;
        show(nextView(shown.current, { state: 'failed', reason: e.message }));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [sql, key, revision, from, to, connected]);

  return view;
}

// ---------------------------------------------------------------------------
// Video & Streams Shim (`useStream`, `Video`, `PreviewScope`, `streamSlots`)
// ---------------------------------------------------------------------------

const Preview = createContext(false);

export function PreviewScope({ children }: { children: ReactNode }) {
  return <Preview.Provider value={true}>{children}</Preview.Provider>;
}

export interface Stream {
  id: string | null;
  feed: string;
  label: string;
  status: 'resolving' | 'loading' | 'syncing' | 'ready' | 'error';
  error: string | null;
  heard: 'on' | 'muted' | null;
  quiet: boolean;
}

/**
 * Companion shim for `useStream`: never opens a DRM stream on the phone.
 * Reflects feed metadata and desktop stream status from `live.feeds` + `live.streams`.
 */
export function useStream(feed: string | null | undefined, _opts: { slot?: string } = {}): Stream | null {
  const quiet = useContext(Preview);
  const feeds = useLive((s) => s.feeds);
  const streams = useLive((s) => s.streams);
  const audio = useLive((s) => s.audio);
  const volume = useLive((s) => s.volume);

  return useMemo(() => {
    if (!feed) return null;
    const channel = feeds.find((c) => c.id === feed);
    const activeStream = Object.values(streams).find((sv) => sv.feed === feed && !sv.quiet) ?? Object.values(streams).find((sv) => sv.feed === feed);
    const id = activeStream?.id ?? null;
    const isHeard = id != null && audio === id;
    return {
      id,
      feed,
      label: channel?.label ?? feed,
      status: activeStream?.status ?? 'ready',
      error: activeStream?.error ?? null,
      heard: isHeard ? (volume === 0 ? 'muted' : 'on') : null,
      quiet,
    };
  }, [feed, feeds, streams, audio, volume, quiet]);
}

function OwnFeedCard({ feed, slot, className }: { feed: string; slot?: string; className?: string }) {
  const stream = useStream(feed, { slot });
  return <FeedCard stream={stream} className={className} />;
}

export function Video(props: { stream: Stream | null; className?: string } | { feed: string; slot?: string; className?: string }) {
  if ('feed' in props) return <OwnFeedCard feed={props.feed} slot={props.slot} className={props.className} />;
  return <FeedCard stream={props.stream} className={props.className} />;
}

export function streamSlots(...streams: (Stream | null | undefined)[]): Pick<TileHeader, 'status' | 'audio'> {
  const shown = streams.filter((s): s is Stream => s != null);
  const out: Pick<TileHeader, 'status' | 'audio'> = {};
  if (shown.some((s) => s.status === 'error')) out.status = 'error';
  else if (shown.some((s) => s.status === 'resolving' || s.status === 'loading')) out.status = 'load';
  else if (shown.some((s) => s.status === 'syncing')) out.status = 'sync';
  const heard = shown.find((s) => s.heard != null);
  if (heard?.heard) out.audio = heard.heard;
  return out;
}

// ---------------------------------------------------------------------------
// ComponentView (renders installed charts, user mods, and looksAhead gating)
// ---------------------------------------------------------------------------

export const previewScope = (key: string) => `preview:${key}`;

function fitProps(args: TObject, props: Record<string, unknown>): { props: Record<string, unknown>; message: string | null } {
  if (Value.Check(args, props)) return { props, message: null };
  const { properties = {}, required = [] } = args as unknown as { properties?: Record<string, TSchema>; required?: string[] };
  const kept: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(props)) {
    if (properties[name] && Value.Check(properties[name], value)) kept[name] = value;
  }
  const missing = required.filter((name) => !(name in kept));
  if (missing.length) return { props: kept, message: `Needs ${missing.join(', ')}` };
  if (Value.Check(args, kept)) return { props: kept, message: null };
  const error = Value.Errors(args, kept)[0];
  return { props: kept, message: `Props don't fit: ${error ? `${error.instancePath || '/'} ${error.message}` : 'invalid props'}` };
}

class CompanionTileBoundary extends Component<{ version: unknown; children: ReactNode }, { error: string | null }> {
  state = { error: null as string | null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  componentDidUpdate(prev: { version: unknown }) {
    if (this.state.error !== null && prev.version !== this.props.version) this.setState({ error: null });
  }

  render() {
    if (this.state.error !== null) {
      return (
        <div className="tile-warning tile-problem" data-testid="tile-problem">
          <div className="tile-warning-title">! error</div>
          <div>This tile stopped: {this.state.error}</div>
        </div>
      );
    }
    return this.props.children;
  }
}

function ViewFrame({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const { below, right } = useHiddenPast(ref);
  return (
    <>
      <div ref={ref} className="view-frame">
        {children}
      </div>
      {below || right ? (
        <div className="overflow-mark" aria-hidden>
          <span className="overflow-mark-label">
            more {below ? '▾' : ''}
            {right ? '▸' : ''}
          </span>
        </div>
      ) : null}
    </>
  );
}

function LookAheadWarning({ scope }: { scope: string }) {
  return (
    <div
      className="tile-warning"
      data-testid="look-ahead-warning"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div>
        <div className="tile-warning-title">! spoiler</div>
        <div>This tile looks ahead of where you are.</div>
      </div>
      <button
        type="button"
        className="tile-warning-allow"
        data-testid="look-ahead-allow"
        onClick={(e) => {
          e.stopPropagation();
          approveLookAheadScope(scope);
        }}
      >
        Allow
      </button>
    </div>
  );
}

function useLookAheadApproved(scope: string | null): boolean {
  const get = () => {
    if (scope == null) return false;
    const s = useCompanionStore.getState();
    return s.snapshot.tileLookAheadApproved[scope] === true || s.localApprovedScopes[scope] === true;
  };
  return useSyncExternalStore(useCompanionStore.subscribe, get, get);
}

export function ComponentView({ spec, scope = null, fallback = null }: { spec: ComponentSpec; scope?: string | null; fallback?: ReactNode }) {
  useSyncExternalStore(
    useRegistryVersion.subscribe,
    () => useRegistryVersion.getState().version,
    () => useRegistryVersion.getState().version,
  );
  const definition = componentOf(spec.type);
  const follows = useMemo(() => followsPlaces(spec.props), [spec.props]);
  const order = useRunningOrder(follows);
  const placed = useMemo(() => resolvePlaces(spec.props, order), [spec.props, order]);
  const waiting = placed.waiting.length
    ? order.length
      ? `Nobody is in ${placed.waiting.join(' or ')}`
      : `Waiting for running order (${placed.waiting.join(', ')})`
    : null;
  const fit = useMemo(() => (definition ? fitProps(definition.args, placed.props) : null), [definition, placed.props]);

  const allowed = useLookAheadApproved(scope);

  const View = definition?.View;
  const tilePlace = useMemo<TilePlace | null>(
    () => (scope != null ? { scope, where: scope === previewScope(spec.key) ? 'strip' : 'tile' } : null),
    [scope, spec.key],
  );

  if (!View || !fit) return <>{fallback}</>;
  if (waiting) return <div className="chart-message">{waiting}</div>;
  if (fit.message) {
    return (
      <div className="tile-warning tile-problem" data-testid="tile-problem">
        <div className="tile-warning-title">! error</div>
        <div>{fit.message}</div>
      </div>
    );
  }
  if (definition.looksAhead === true && !allowed) {
    return scope != null ? <LookAheadWarning scope={scope} /> : null;
  }

  return (
    <ViewFrame>
      <CompanionTileBoundary version={View}>
        <TilePlaceContext.Provider value={tilePlace}>
          <View props={fit.props} label={spec.label} />
        </TilePlaceContext.Provider>
      </CompanionTileBoundary>
    </ViewFrame>
  );
}

// ---------------------------------------------------------------------------
// Host Write/Query Surface (`host.*`) backed by Companion WebSocket RPCs
// ---------------------------------------------------------------------------

export const host = {
  session: {
    open: (args: { contentId: number; title?: string; fromStart?: boolean }) => callRpc('session.open', args),
    close: () => callRpc('session.close'),
    feeds: () => read().feeds,
  },
  playback: {
    play: () => void callRpc('playback.play'),
    pause: () => void callRpc('playback.pause'),
    toggle: () => void callRpc('playback.toggle'),
    seek: ({ time }: { time: number }) => void callRpc('playback.seek', { time }),
    seekBy: ({ seconds }: { seconds: number }) => callRpc('playback.seekBy', { seconds }),
    seekToDate: ({ dateMs, offsetSec }: { dateMs: number; offsetSec?: number }) => callRpc('playback.seekToDate', { dateMs, offsetSec }),
    seekToStart: () => void callRpc('playback.seekToStart'),
    goLive: () => void callRpc('playback.goLive'),
  },
  audio: {
    set: ({ video }: { video: string | null }) => void callRpc('audio.set', { video }),
    setVolume: ({ volume }: { volume: number }) => void callRpc('audio.setVolume', { volume }),
    changeVolumeBy: ({ amount }: { amount: number }) => void callRpc('audio.changeVolumeBy', { amount }),
    toggleMute: () => void callRpc('audio.toggleMute'),
  },
  layout: {
    add: ({ items }: { items: Array<{ type: string; props?: Record<string, unknown> }> }) => callRpc('layout.add', { items }),
    remove: ({ tiles }: { tiles: string[] }) => callRpc('layout.remove', { tiles }),
    setProps: ({ tile, props }: { tile: string; props: Record<string, unknown> }) => callRpc('layout.setProps', { tile, props }),
    autoLayout: () => void callRpc('layout.autoLayout'),
    setMain: ({ tile }: { tile: string | null }) => callRpc('layout.setMain', { tile }),
    move: ({ tile, rect }: { tile: string; rect: { x: number; y: number; w: number; h: number } }) => callRpc('layout.move', { tile, rect }),
    swap: ({ a, b }: { a: string; b: string }) => callRpc('layout.swap', { a, b }),
    point: ({ tile }: { tile: string | null }) => callRpc('layout.point', { tile }),
  },
  components: {
    register: ({ components, origin = 'local' }: { components: ComponentDefinition[]; origin?: ComponentOrigin }) =>
      registerComponents(components, origin),
    unregister: ({ names }: { names: string[] }) => unregisterComponents(names),
  },
  suggestions: {
    add: ({ key }: { key: string }) => callRpc('suggestions.add', { key }),
    place: ({ key, targetTileId, mode }: { key: string; targetTileId: string; mode: 'swap' | 'replace' }) =>
      callRpc('suggestions.place', { key, targetTileId, mode }),
    dismiss: () => callRpc('suggestions.dismiss'),
    highlight: ({ key }: { key: string | null }) => callRpc('suggestions.highlight', { key }),
  },
  build: {
    begin: () => callRpc('build.enter', {}),
    save: () => callRpc('build.save'),
    undo: () => callRpc('build.undo'),
    dismissOffer: () => callRpc('build.declineOffer'),
  },
  health: {
    attach: ({ scope }: { scope: string }) => callRpc('health.attach', { scope }),
    detach: ({ scope }: { scope: string }) => callRpc('health.detach', { scope }),
  },
  catalog: {
    seasons: () => callRpc('catalog.seasons'),
    events: ({ year }: { year: number }) => callRpc('catalog.events', { year }),
    sessions: ({ pageId, year }: { pageId: number; year: number }) => callRpc('catalog.sessions', { pageId, year }),
    live: () => callRpc('catalog.live'),
    upcoming: () => callRpc('catalog.upcoming'),
  },
  data: {
    sql: ({ sql, params, asOf = 'playhead' }: { sql: string; params?: Array<string | number | null>; asOf?: 'playhead' | 'session' }) =>
      callRpc('data.sql', { sql, params, asOf }),
  },
  sync: {
    begin: () => {},
    mark: async () => {},
    nudge: async (_args: { seconds: number }) => {},
    done: () => {},
    cancel: () => {},
    remove: async () => {},
  },
};

export const FIRST_SEASON = 2023;
export const NO_BACKGROUND = 'none';
export function defineBackground<T>(bg: T): T {
  return bg;
}
export function Backdrop() {
  return null;
}
export function Grid() {
  return null;
}
export function startBuild() {}
export function startHealth() {}
export function startMods() {}
export function startPictures() {}

// Ensure Fragment is kept in bundle when JSX runtime uses it.
void Fragment;
