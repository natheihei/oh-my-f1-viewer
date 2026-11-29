/**
 * Unit tests for the Phone Companion SPA:
 * - WebSocket protocol state handling, patches, RPC resolution, auth URL helpers
 * - `@` mentions search/serialization & `/` command matching
 * - `hostShim` registry, `specOf`, `looksAhead` gating, `asOf: 'playhead'` default, and `<Video />` -> `<FeedCard />`
 * - `modLoader` shared runtime globals
 * - `SessionPicker` quick session derivation & `TopBar` clock formatting
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Type from 'typebox';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompanionSnapshot } from '../../shared/companion';
import {
  applySnapshotPatch,
  approveLookAheadScope,
  EMPTY_SNAPSHOT,
  extractTokenFromSearch,
  handleServerMessage,
  useCompanionStore,
  wsUrlForLocation,
} from './wsClient';
import {
  buildAgentPayload,
  matchCompanionCommands,
  mentionQueryAtCursor,
  searchCompanionMentions,
  serializeMention,
} from './mentions';
import {
  codeOf,
  ComponentView,
  defineComponent,
  host,
  PreviewScope,
  previewScope,
  read,
  registerComponent,
  specOf,
  streamSlots,
  tileTitle,
  unregisterComponents,
  Video,
} from './hostShim';
import { initCompanionModRuntime } from './modLoader';
import { AgentPanel } from './AgentPanel';
import { CompanionApp, isViewportShrunkForKeyboard } from './CompanionApp';
import { MiniMap } from './MiniMap';
import { buildQuickSessions } from './SessionPicker';
import { DisplaySheet } from './DisplaySheet';
import { formatClockSec, TopBar } from './TopBar';

function sampleSnapshot(overrides: Partial<CompanionSnapshot> = {}): CompanionSnapshot {
  return {
    ...EMPTY_SNAPSHOT,
    session: {
      contentId: 1001,
      title: '2025 Mexico Grand Prix - Race',
      type: 'race',
      status: 'replay',
      year: 2025,
      startMs: null,
      endMs: null,
      meetingKey: '1248',
      sessionKey: '9999',
      hasOnboards: true,
      series: 'Formula 1',
    },
    feeds: [
      { id: 'main', contentId: 1001, label: 'F1 Live', title: 'F1 Live', kind: 'main' },
      { id: 'onboard:4', contentId: 1001, label: 'NOR', title: 'Lando Norris', kind: 'onboard', number: 4 },
      { id: 'onboard:81', contentId: 1001, label: 'PIA', title: 'Oscar Piastri', kind: 'onboard', number: 81 },
    ],
    streams: {
      's-main': { id: 's-main', feed: 'main', tile: 'tile-1', quiet: false, status: 'ready', error: null },
      's-nor': { id: 's-nor', feed: 'onboard:4', tile: 'tile-2', quiet: false, status: 'ready', error: null },
    },
    audio: 's-main',
    volume: 0.8,
    layout: {
      tiles: [
        {
          id: 'tile-1',
          x: 0,
          y: 0,
          w: 16,
          h: 24,
          component: { type: 'video', key: 'main', label: 'F1 Live', props: { feed: 'main' } },
        },
        {
          id: 'tile-2',
          x: 16,
          y: 0,
          w: 8,
          h: 12,
          component: { type: 'video', key: 'onboard:4', label: 'NOR', title: { name: '', drivers: [4] }, props: { feed: 'onboard:4' } },
        },
      ],
      manual: false,
      cell: { w: 60, h: 40 },
      main: 'tile-1',
    },
    sessionData: {
      state: 'ready',
      sessionKey: 9999,
      datasets: {
        timing: { state: 'complete', reason: null },
        telemetry: { state: 'complete', reason: null },
        results: { state: 'complete', reason: null },
      },
      revision: 3,
      playheadMs: 1_730_000_000_000,
      tables: [],
      lapCount: { current: 22, total: 71 },
      drivers: [
        {
          driver_number: 4,
          broadcast_name: 'L NORRIS',
          full_name: 'Lando Norris',
          name_acronym: 'NOR',
          team_name: 'McLaren F1 Team',
          team_colour: 'FF8000',
          first_name: 'Lando',
          last_name: 'Norris',
          headshot_url: null,
          country_code: 'GBR',
        },
        {
          driver_number: 81,
          broadcast_name: 'O PIASTRI',
          full_name: 'Oscar Piastri',
          name_acronym: 'PIA',
          team_name: 'McLaren F1 Team',
          team_colour: 'FF8000',
          first_name: 'Oscar',
          last_name: 'Piastri',
          headshot_url: null,
          country_code: 'AUS',
        },
      ],
    },
    ...overrides,
  };
}

beforeEach(() => {
  useCompanionStore.setState({
    status: 'connected',
    authError: null,
    token: 'secret-token',
    seq: 0,
    hasSnapshot: false,
    snapshot: EMPTY_SNAPSHOT,
    localApprovedScopes: {},
  });
});

afterEach(() => {
  unregisterComponents(['test_ahead_mod', 'test_plain_mod']);
  vi.restoreAllMocks();
});

describe('wsClient helpers & protocol state', () => {
  it('extracts tokens cleanly from URL query strings', () => {
    expect(extractTokenFromSearch('?token=abc123')).toBe('abc123');
    expect(extractTokenFromSearch('?foo=1&token=xyz%20789')).toBe('xyz 789');
    expect(extractTokenFromSearch('?token=   ')).toBeNull();
    expect(extractTokenFromSearch('')).toBeNull();
  });

  it('builds ws/wss URLs with optional token', () => {
    expect(wsUrlForLocation({ protocol: 'http:', host: '192.168.1.50:18780' }, 'tok+1')).toBe(
      'ws://192.168.1.50:18780/ws?token=tok%2B1',
    );
    expect(wsUrlForLocation({ protocol: 'https:', host: 'omfv.local' }, null)).toBe('wss://omfv.local/ws');
  });

  it('merges hello, snapshot, and patch messages onto the store', () => {
    const snap = sampleSnapshot();
    handleServerMessage({ type: 'hello', protocolVersion: 1, seq: 1, snapshot: snap });
    expect(useCompanionStore.getState().hasSnapshot).toBe(true);
    expect(useCompanionStore.getState().seq).toBe(1);
    expect(read().session?.title).toBe('2025 Mexico Grand Prix - Race');

    handleServerMessage({
      type: 'patch',
      seq: 2,
      patch: { volume: 0.4, tv: { tvMode: true, autoTvMode: true, showStripOnTv: true, connectedCount: 1 } },
    });
    expect(useCompanionStore.getState().seq).toBe(2);
    expect(read().volume).toBe(0.4);
    expect(useCompanionStore.getState().snapshot.tv.tvMode).toBe(true);
    expect(useCompanionStore.getState().snapshot.tv.showStripOnTv).toBe(true);
  });

  it('applySnapshotPatch preserves untouched fields', () => {
    const base = sampleSnapshot();
    const next = applySnapshotPatch(base, { audio: 's-nor' });
    expect(next.audio).toBe('s-nor');
    expect(next.feeds).toBe(base.feeds);
    expect(next.layout).toBe(base.layout);
  });
});

describe('companion mentions & slash commands', () => {
  it('finds @ mention query at cursor while ignoring emails', () => {
    expect(mentionQueryAtCursor('compare @nor', 12)).toEqual({ query: 'nor', start: 8 });
    expect(mentionQueryAtCursor('compare @', 9)).toEqual({ query: '', start: 8 });
    expect(mentionQueryAtCursor('test@example.com', 16)).toBeNull();
    expect(mentionQueryAtCursor('hello @nor and more', 10)).toEqual({ query: 'nor', start: 6 });
  });

  it('searches tiles, drivers, and teams and serializes payloads identically to desktop', () => {
    const snap = sampleSnapshot();
    useCompanionStore.setState({ snapshot: snap, hasSnapshot: true });

    const driverHits = searchCompanionMentions(snap, 'nor');
    expect(driverHits.some((o) => o.kind === 'driver' && o.id === '4')).toBe(true);

    const teamHits = searchCompanionMentions(snap, 'mclaren');
    expect(teamHits.some((o) => o.kind === 'team' && o.id === 'McLaren F1 Team')).toBe(true);

    const tileHits = searchCompanionMentions(snap, 'f1');
    expect(tileHits.some((o) => o.kind === 'tile' && o.id === 'tile-1')).toBe(true);

    expect(serializeMention(snap, { kind: 'driver', id: '4' })).toBe('NOR (#4)');
    expect(serializeMention(snap, { kind: 'team', id: 'McLaren F1 Team' })).toBe('team McLaren F1 Team (NOR #4, PIA #81)');
    expect(serializeMention(snap, { kind: 'tile', id: 'tile-1' })).toBe('tile "F1 Live" (tile-1)');

    const payload = buildAgentPayload(snap, 'show gap for @NOR vs @McLaren', [
      { token: '@NOR', mention: { kind: 'driver', id: '4' } },
      { token: '@McLaren', mention: { kind: 'team', id: 'McLaren F1 Team' } },
    ]);
    expect(payload.text).toBe('show gap for NOR (#4) vs team McLaren F1 Team (NOR #4, PIA #81)');
    expect(payload.parts).toEqual([
      'show gap for ',
      { kind: 'driver', id: '4' },
      ' vs ',
      { kind: 'team', id: 'McLaren F1 Team' },
    ]);
  });

  it('matches slash commands including takesText and spoiler warnings', () => {
    const cmds = matchCompanionCommands('/b', [], true);
    expect(cmds).toHaveLength(1);
    expect(cmds[0].name).toBe('/build');
    expect(cmds[0].warning).toContain('looks ahead');

    const withArg = matchCompanionCommands('/build a lap stepper', [], true);
    expect(withArg).toHaveLength(1);
    expect(withArg[0].name).toBe('/build');

    const noSession = matchCompanionCommands('/', [], false);
    expect(noSession.map((c) => c.name)).toEqual(['/tv']);

    // Non-mirrored commands are always filtered out of the phone slash picker.
    const filtered = matchCompanionCommands(
      '/',
      [
        { name: '/tv', description: 'TV Mode', surface: 'mirrored' },
        { name: '/settings-agent', description: 'Agent settings', surface: 'desktop-handoff' },
        { name: '/logout-f1tv', description: 'Logout', surface: 'desktop-only' },
      ],
      true,
    );
    expect(filtered.map((c) => c.name)).toEqual(['/tv']);
  });
});

describe('hostShim & FeedCard & looksAhead gating', () => {
  it('resolves driver codes, tile titles, stream slots, and specOf with P1 stand-ins', () => {
    useCompanionStore.setState({ snapshot: sampleSnapshot(), hasSnapshot: true });

    expect(codeOf(4)).toBe('NOR');
    expect(codeOf(81)).toBe('PIA');
    expect(tileTitle({ type: 'video', key: 'main', label: 'F1 Live', props: {} }, { label: 'Main Feed' }).label).toBe('Main Feed');
    expect(streamSlots({ id: 's1', feed: 'main', label: 'F1 Live', status: 'syncing', error: null, heard: 'on', quiet: false })).toEqual({
      status: 'sync',
      audio: 'on',
    });

    const plainDef = defineComponent({
      name: 'test_plain_mod',
      title: 'Test Plain',
      description: 'Test component',
      args: Type.Object({ driver: Type.Integer() }),
      spec: ({ driver }) => ({ key: `plain:${driver}`, label: 'Plain', drivers: [driver] }),
      View: () => createElement('div', null, 'plain'),
    });
    registerComponent(plainDef, 'local');
    const spec = specOf({ type: 'test_plain_mod', props: { driver: 'P1' } });
    expect(spec.key).toBe('plain:P1');
    expect(spec.label).toBe('Plain P1');
  });

  it('enforces looksAhead gating before mounting a look-ahead component View', () => {
    useCompanionStore.setState({ snapshot: sampleSnapshot(), hasSnapshot: true });
    let viewMounted = 0;

    const aheadDef = defineComponent({
      name: 'test_ahead_mod',
      title: 'Spoiler Chart',
      description: 'Reads full session',
      looksAhead: true,
      args: Type.Object({}),
      spec: () => ({ key: 'ahead:1', label: 'Spoiler Chart' }),
      View: () => {
        viewMounted += 1;
        return createElement('div', { 'data-testid': 'ahead-rendered' }, 'FUTURE DATA');
      },
    });
    registerComponent(aheadDef, 'local');
    const spec = specOf({ type: 'test_ahead_mod', props: {} });
    const scope = previewScope(spec.key);

    // Before approval: MUST show spoiler warning and MUST NOT execute View.
    const gatedHtml = renderToStaticMarkup(createElement(ComponentView, { spec, scope }));
    expect(gatedHtml).toContain('data-testid="look-ahead-warning"');
    expect(gatedHtml).toContain('data-testid="look-ahead-allow"');
    expect(gatedHtml).not.toContain('FUTURE DATA');
    expect(viewMounted).toBe(0);

    // After approval: View mounts normally.
    approveLookAheadScope(scope);
    const allowedHtml = renderToStaticMarkup(createElement(ComponentView, { spec, scope }));
    expect(allowedHtml).toContain('FUTURE DATA');
    expect(viewMounted).toBe(1);
  });

  it('renders Video as a live FeedCard (no <video> element) with driver code and feed kind', () => {
    useCompanionStore.setState({ snapshot: sampleSnapshot(), hasSnapshot: true });

    const html = renderToStaticMarkup(
      createElement(PreviewScope, null, createElement(Video, { feed: 'onboard:4' })),
    );
    expect(html).toContain('data-testid="companion-feed-card"');
    expect(html).toContain('NOR');
    expect(html).toContain('#4');
    expect(html).toContain('ONBOARD');
    expect(html).not.toContain('<video');
  });

  it('rejects host.data.sql cleanly when disconnected and never exposes credentials', async () => {
    await expect(host.data.sql({ sql: 'SELECT 1' })).rejects.toThrow(/Not connected/);
  });
});

describe('modLoader, SessionPicker & TopBar utilities', () => {
  it('initializes __omfvShared and __omfvModConsole for dynamic mods', () => {
    initCompanionModRuntime({ omfv: { test: 1 }, 'omfv/kit': { kit: 2 } }, ['video']);
    expect(globalThis.__omfvShared).toBeDefined();
    expect((globalThis.__omfvShared?.omfv as Record<string, unknown>).__esModule).toBe(true);
    expect(typeof globalThis.__omfvModConsole).toBe('function');
    const modLog = globalThis.__omfvModConsole?.('my_draft');
    expect(typeof modLog?.log).toBe('function');
  });

  it('classifies live, upcoming, and past sessions cleanly from schedule', () => {
    const now = Date.UTC(2025, 9, 26, 20, 30, 0);
    const sessions = buildQuickSessions(
      {
        meetings: [
          {
            meeting_key: 1,
            meeting_name: 'Mexico City Grand Prix',
            meeting_official_name: null,
            year: 2025,
            round: 20,
            location: 'Mexico City',
            country_key: null,
            country_code: 'MEX',
            country_name: 'Mexico',
            circuit_key: 65,
            circuit_short_name: 'Mexico',
            gmt_offset: null,
            date_start: null,
            date_end: null,
          },
        ],
        sessions: [
          {
            session_key: 10,
            meeting_key: 1,
            session_name: 'Qualifying',
            session_type: 'Qualifying',
            year: 2025,
            date_start: Date.UTC(2025, 9, 25, 21, 0, 0),
            date_end: Date.UTC(2025, 9, 25, 22, 0, 0),
            gmt_offset: null,
            path: null,
          },
          {
            session_key: 11,
            meeting_key: 1,
            session_name: 'Race',
            session_type: 'Race',
            year: 2025,
            date_start: Date.UTC(2025, 9, 26, 20, 0, 0),
            date_end: Date.UTC(2025, 9, 26, 22, 0, 0),
            gmt_offset: null,
            path: null,
          },
          {
            session_key: 12,
            meeting_key: 1,
            session_name: 'Post-Race Show',
            session_type: 'Show',
            year: 2025,
            date_start: Date.UTC(2025, 9, 26, 22, 30, 0),
            date_end: Date.UTC(2025, 9, 26, 23, 0, 0),
            gmt_offset: null,
            path: null,
          },
        ],
      },
      now,
    );

    expect(sessions).toHaveLength(2);
    expect(sessions.find((s) => s.key === 10)?.status).toBe('past');
    expect(sessions.find((s) => s.key === 11)?.status).toBe('live');
    expect(sessions.find((s) => s.key === 11)?.prompt).toBe('2025 Mexico City race');
  });

  it('formats session clock seconds cleanly', () => {
    expect(formatClockSec(0)).toBe('00:00');
    expect(formatClockSec(65)).toBe('01:05');
    expect(formatClockSec(3669)).toBe('1:01:09');
  });

  it('renders single-row TV pill in TopBar and unified TV & Display controls in DisplaySheet', () => {
    const snap = sampleSnapshot({
      tv: { tvMode: true, autoTvMode: true, showStripOnTv: true, connectedCount: 1 },
      window: {
        fullscreen: true,
        displayId: 2,
        displays: [
          { id: 1, label: 'MacBook Pro', width: 1512, height: 982, primary: true, internal: true, current: false },
          { id: 2, label: 'Apple TV', width: 1920, height: 1080, primary: false, internal: false, current: true },
        ],
        platform: 'darwin',
        awakeHeld: true,
      },
    });
    useCompanionStore.setState({ snapshot: snap, hasSnapshot: true });

    const topBarHtml = renderToStaticMarkup(createElement(TopBar, { displaySheetOpen: true }));
    expect(topBarHtml).toContain('data-testid="companion-display-btn"');
    expect(topBarHtml).toContain('TV ON ▾');
    expect(topBarHtml).toContain('data-testid="companion-tv-indicator"');
    expect(topBarHtml).not.toContain('data-testid="companion-tv-toggle"');
    expect(topBarHtml).not.toContain('data-testid="companion-strip-toggle"');
    expect(topBarHtml).not.toContain('data-testid="companion-fullscreen-btn"');

    const sheetHtml = renderToStaticMarkup(createElement(DisplaySheet, { onClose: () => undefined }));
    expect(sheetHtml).toContain('data-testid="companion-display-sheet"');
    expect(sheetHtml).toContain('data-testid="companion-tv-toggle"');
    expect(sheetHtml).toContain('data-testid="companion-strip-toggle"');
    expect(sheetHtml).toContain('data-testid="companion-fullscreen-btn"');
    expect(sheetHtml).toContain('data-testid="companion-awake-badge"');
    expect(sheetHtml).toContain('AWAKE');
    expect(sheetHtml).toContain('Apple TV');
    expect(sheetHtml).toContain('1920×1080');
    expect(sheetHtml).toContain('ACTIVE');
    expect(sheetHtml).toContain('EXTERNAL');
    expect(sheetHtml).toContain('PRIMARY');
    expect(sheetHtml).toContain('data-testid="companion-display-move-2"');
    expect(sheetHtml).not.toContain('data-testid="companion-airplay-tip"');
  });

  it('renders textarea composer outside <form> with iOS AutoFill suppression attributes', () => {
    useCompanionStore.setState({ snapshot: sampleSnapshot(), hasSnapshot: true });
    const html = renderToStaticMarkup(
      createElement(AgentPanel, { draftPrompt: null, onDraftConsumed: () => undefined }),
    );
    const lower = html.toLowerCase();
    expect(lower).not.toContain('<form');
    expect(lower).toContain('<textarea');
    expect(lower).toContain('rows="1"');
    expect(lower).toContain('data-testid="companion-chat-input"');
    expect(lower).toContain('name="omfv-prompt"');
    expect(lower).toContain('autocomplete="off"');
    expect(lower).toContain('autocorrect="on"');
    expect(lower).toContain('autocapitalize="sentences"');
    expect(lower).toContain('spellcheck="true"');
    expect(lower).toContain('enterkeyhint="send"');
    expect(lower).toContain('inputmode="text"');
    expect(lower).toContain('data-1p-ignore="true"');
    expect(lower).toContain('data-lpignore="true"');
    expect(lower).toContain('data-form-type="other"');
  });

  it('tracks keyboard viewport shrink and auto-collapses MiniMap unless placing a suggestion', () => {
    expect(isViewportShrunkForKeyboard(420, 844)).toBe(true);
    expect(isViewportShrunkForKeyboard(650, 844)).toBe(true);
    expect(isViewportShrunkForKeyboard(700, 844)).toBe(false);
    expect(isViewportShrunkForKeyboard(844, 844)).toBe(false);

    const snap = sampleSnapshot();
    useCompanionStore.setState({ snapshot: snap, hasSnapshot: true });

    const appHtml = renderToStaticMarkup(createElement(CompanionApp));
    expect(appHtml).toContain('data-keyboard="closed"');
    expect(appHtml).toContain('data-testid="companion-playback"');

    const hiddenMiniMap = renderToStaticMarkup(
      createElement(MiniMap, {
        placement: null,
        compactHidden: true,
        onChangePlacementMode: () => undefined,
        onCancelPlacement: () => undefined,
      }),
    );
    expect(hiddenMiniMap).toContain('data-collapsed="true"');
    expect(hiddenMiniMap).not.toContain('c-minimap-canvas');

    const placingMiniMap = renderToStaticMarkup(
      createElement(MiniMap, {
        placement: {
          spec: { type: 'timing_tower', key: 'timing_tower', label: 'Timing Tower', props: {} },
          mode: 'replace',
        },
        compactHidden: true,
        onChangePlacementMode: () => undefined,
        onCancelPlacement: () => undefined,
      }),
    );
    expect(placingMiniMap).toContain('data-collapsed="false"');
    expect(placingMiniMap).toContain('c-minimap-canvas');
  });

  it('shows AirPlay living-room tip when only 1 display is connected and macOS Display Settings button only on darwin', () => {
    const singleDisplay = [{ id: 1, label: 'Built-in Display', width: 1512, height: 982, primary: true, internal: true, current: true }];

    useCompanionStore.setState({
      snapshot: sampleSnapshot({
        window: { fullscreen: false, displayId: 1, displays: singleDisplay, platform: 'darwin', awakeHeld: false },
      }),
      hasSnapshot: true,
    });
    const macHtml = renderToStaticMarkup(createElement(DisplaySheet, { onClose: () => undefined }));
    expect(macHtml).toContain('data-testid="companion-airplay-tip"');
    expect(macHtml).toContain('Screen Mirroring');
    expect(macHtml).toContain('data-testid="companion-open-display-settings"');
    expect(macHtml).not.toContain('data-testid="companion-awake-badge"');

    useCompanionStore.setState({
      snapshot: sampleSnapshot({
        window: { fullscreen: false, displayId: 1, displays: singleDisplay, platform: 'linux', awakeHeld: false },
      }),
      hasSnapshot: true,
    });
    const linuxHtml = renderToStaticMarkup(createElement(DisplaySheet, { onClose: () => undefined }));
    expect(linuxHtml).toContain('data-testid="companion-airplay-tip"');
    expect(linuxHtml).not.toContain('data-testid="companion-open-display-settings"');
  });

  it('renders PC handoff fix cards and active/done desktopHandoff banners in AgentPanel', () => {
    const handoffEntries = [
      {
        id: 1,
        role: 'error' as const,
        text: 'OpenAI sign-in expired.',
        fix: {
          detail: 'The sign-in may have expired or been revoked. Connect again.',
          label: 'Connect again',
          command: '/settings-agent',
          busy: 'Waiting for agent settings to close…',
          surface: 'desktop-handoff' as const,
          handoffReason: 'Agent sign-in, OAuth callbacks, and API keys stay on your PC.',
        },
      },
      {
        id: 2,
        role: 'error' as const,
        text: "Couldn't load events.",
        fix: {
          detail: 'The agent needs them to find a session by name.',
          label: 'Retry',
          command: '/reload-events',
          busy: "Loading F1 TV's events…",
          surface: 'mirrored' as const,
        },
      },
    ];

    // While TV Mode is on + idle handoff & mirrored fixes
    useCompanionStore.setState({
      snapshot: sampleSnapshot({
        tv: { tvMode: true, autoTvMode: true, showStripOnTv: false, connectedCount: 1 },
        palette: { busy: false, entries: handoffEntries },
        desktopHandoff: {
          state: 'active',
          command: '/settings-agent',
          label: 'Connect again',
          detail: 'Agent settings are open on your PC. Finish signing in or choosing a model on your PC to continue.',
          wasTvMode: true,
        },
      }),
      hasSnapshot: true,
    });
    const activeHtml = renderToStaticMarkup(
      createElement(AgentPanel, { draftPrompt: null, onDraftConsumed: () => undefined }),
    );
    expect(activeHtml).toContain('data-testid="companion-fix-handoff"');
    expect(activeHtml).toContain('Exit TV Mode &amp; Connect again');
    expect(activeHtml).toContain('Agent sign-in, OAuth callbacks, and API keys stay on your PC.');
    expect(activeHtml).toContain('data-testid="companion-fix-run"');
    expect(activeHtml).toContain('data-testid="companion-handoff-banner"');
    expect(activeHtml).toContain('Finish on your PC');
    expect(activeHtml).toContain(
      'Agent settings are open on your PC. Finish signing in or choosing a model on your PC to continue.',
    );
    expect(activeHtml).toContain('Cancel &amp; Close on PC');
    expect(activeHtml).not.toContain('Waiting for agent settings to close…');
    expect(activeHtml).not.toContain('data-testid="companion-resume-tv"');

    // While a desktop-handoff fix is running vs a mirrored fix running:
    // - desktop-handoff renders clear PC busy copy + enabled Cancel button (never "Waiting for agent settings to close…")
    // - mirrored fix keeps its busy label + disabled Dismiss button
    useCompanionStore.setState({
      snapshot: sampleSnapshot({
        tv: { tvMode: false, autoTvMode: true, showStripOnTv: false, connectedCount: 1 },
        palette: {
          busy: false,
          entries: [
            { ...handoffEntries[0], fix: { ...handoffEntries[0].fix, running: true } },
            { ...handoffEntries[1], fix: { ...handoffEntries[1].fix, running: true } },
          ],
        },
        desktopHandoff: {
          state: 'active',
          command: '/settings-agent',
          label: 'Connect again',
          detail: 'Agent settings are open on your PC. Finish signing in or choosing a model on your PC to continue.',
          wasTvMode: true,
        },
      }),
      hasSnapshot: true,
    });
    const runningHtml = renderToStaticMarkup(
      createElement(AgentPanel, { draftPrompt: null, onDraftConsumed: () => undefined }),
    );
    expect(runningHtml).toContain('Open on PC — finish there…');
    expect(runningHtml).not.toContain('Waiting for agent settings to close…');
    expect(runningHtml).toContain('data-testid="companion-fix-dismiss">Cancel</button>');
    expect(runningHtml).toContain('data-testid="companion-fix-dismiss" disabled="">Dismiss</button>');
    expect(runningHtml).toContain("Loading F1 TV&#x27;s events…");

    // When TV Mode is off + handoff finished
    useCompanionStore.setState({
      snapshot: sampleSnapshot({
        tv: { tvMode: false, autoTvMode: true, showStripOnTv: false, connectedCount: 1 },
        palette: { busy: false, entries: [handoffEntries[0]] },
        desktopHandoff: {
          state: 'done',
          command: '/settings-agent',
          label: 'Finished on PC — ready to resume TV Mode',
          detail: 'Connect again',
          wasTvMode: true,
        },
      }),
      hasSnapshot: true,
    });
    const doneHtml = renderToStaticMarkup(
      createElement(AgentPanel, { draftPrompt: null, onDraftConsumed: () => undefined }),
    );
    expect(doneHtml).toContain('Connect again on PC');
    expect(doneHtml).toContain('data-testid="companion-handoff-banner"');
    expect(doneHtml).toContain('Done on PC');
    expect(doneHtml).toContain('data-testid="companion-resume-tv"');
    expect(doneHtml).toContain('Resume TV Mode');
    expect(doneHtml).toContain('data-testid="companion-handoff-dismiss">Dismiss</button>');
  });
});
