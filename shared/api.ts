/**
 * The contract between the main process and the renderer: everything `window.omfv` exposes.
 * Account tokens never cross this boundary; the renderer only learns whether a login exists.
 */

export type SessionType =
  | 'race'
  | 'qualifying'
  | 'sprint'
  | 'sprint-qualifying'
  | 'practice'
  | 'show'
  | 'other';

export type ChannelKind = 'main' | 'onboard' | 'data' | 'tracker' | 'other';

export interface SeasonInfo {
  year: number;
  pageId: number;
}

export interface EventInfo {
  /** F1 TV page id, used to list the event's sessions. */
  pageId: number;
  name: string;
  /** Short, human name such as "Mexico City Grand Prix" when F1 TV provides one. */
  shortName: string;
  round: number;
  startMs: number;
  endMs: number;
  isTest: boolean;
}

export interface SessionInfo {
  contentId: number;
  title: string;
  type: SessionType;
  year: number;
  startMs: number | null;
  endMs: number | null;
  meetingKey: string | null;
  sessionKey: string | null;
  hasOnboards: boolean;
  series: string;
  /** 'replay' is watchable from the start, 'live' is on air now, 'upcoming' can't be played yet. */
  status: 'replay' | 'live' | 'upcoming';
}

export interface LiveItem {
  contentId: number;
  title: string;
  /** From the title, as for a listed session. */
  type?: SessionType;
  meetingKey?: string;
  sessionKey?: string;
}

export interface Channel {
  /** Stable within a session: `${contentId}:${channelId ?? 0}`. */
  id: string;
  contentId: number;
  channelId?: number;
  kind: ChannelKind;
  /** Display label: driver code for onboards (HAM), otherwise the channel name. */
  label: string;
  title: string;
  driverName?: string;
  driverCode?: string;
  team?: string;
  number?: number;
}

export interface PlaybackInfo {
  manifestUrl: string;
  licenseUrl: string;
  drmToken?: string;
  streamType?: string;
  fallbackManifestUrl?: string;
  fallbackLicenseUrl?: string;
  fallbackDrmToken?: string;
  fallbackStreamType?: string;
  contentId?: number;
  channelId?: number;
}

export interface TimingQuery {
  year?: number;
  meetingKey?: string | number;
  meetingName?: string;
  sessionName?: string;
  /** The archive's session type: race (also sprints), qualifying, or practice. */
  sessionType?: string;
  sessionKey?: string | number;
}

export interface F1TvStatus {
  signedIn: boolean;
  ready: boolean;
}

export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** How a provider gets connected: signing in through the browser, or an API key typed into its own window. */
export type ConnectWay = 'oauth' | 'api_key';

/** What the agent is set up to use. `ready` means a supported provider is connected, so the agent can run. */
export interface AiStatus {
  ready: boolean;
  provider: string | null;
  model: string | null;
  modelName: string | null;
  thinking: ThinkingLevel | null;
}

/** One provider `/settings-agent` offers, from electron/agent/supported.ts and pi's catalog. */
export interface AgentProviderOption {
  id: string;
  label: string;
  ways: { way: ConnectWay; label: string; note: string }[];
  /** How it's connected, or null. At most one provider is connected at a time. */
  connected: { way: ConnectWay; label: string } | null;
  models: { id: string; name: string; thinking: ThinkingLevel[] }[];
  /** Absent for a provider from Advanced, whose models the app knows nothing about. */
  recommended?: { model: string; thinking: ThinkingLevel };
  /**
   * Set for a provider from Advanced (shared/customModels.ts). It needs no connecting: it's used once one of its
   * models is chosen, and `active` says whether it is. `hasKey` says whether its setup has an API key, never the key.
   */
  custom?: { baseUrl: string; api: string; hasKey: boolean; active: boolean };
}

/** What Advanced shows of models.json (shared/customModels.ts). Its text is never sent: it can hold a key. */
export interface CustomModelsFile {
  /** Where the file is, to show and copy. */
  path: string;
  exists: boolean;
  /** Where its JSON Schema and an example of it are, which the app writes beside it: the copied prompt names them. */
  schema: string;
  example: string;
  /** The providers read from it, by the names the panel lists them under. None when anything is wrong. */
  providers: string[];
  /** What's wrong with it, each naming where. */
  errors: string[];
}

/** What the browser side of a sign-in asks of the user, shown in the panel while it runs. */
export type AgentConnectEvent =
  | { type: 'browser'; message: string }
  | { type: 'device_code'; code: string; url: string }
  | { type: 'key_window'; message: string }
  | { type: 'progress'; message: string };

/** What the model is told about one tool. */
export interface AgentToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** One agent tool invocation the renderer must carry out, because it owns layout and playback. */
export interface AgentToolCall {
  callId: string;
  name: string;
  args: Record<string, unknown>;
}

export interface AgentToolResult {
  callId: string;
  ok: boolean;
  /** What the model sees: a short JSON or text result. */
  content: string;
  /** It read past the playhead, so the agent forgets it after this turn. See docs/SPOILER_PREVENTION.md. */
  pastPlayhead?: boolean;
  /** The tools the model has from the next request on, when the call changed them, as opening a session does. */
  tools?: AgentToolDefinition[];
  /** The conversation's reference from the next request on, when the call waited for data that brought the table list. */
  reference?: string;
  /** The call opened a session, so the message goes on in a conversation for it. See AgentHandoff. */
  handoff?: AgentHandoff;
}

/**
 * Which agent a message goes to: the one that picks a session while none is open, the one that drives viewing
 * once one is, or the one that builds mods. Each has its own prompt and conversation.
 */
export type AgentMode = 'pick' | 'view' | 'build';

/**
 * What a conversation is about: picking, or one opening of a session. A message whose scope differs from the
 * conversation's starts a new one, so opening a session, even the same one again, starts afresh.
 */
export type AgentScope = string;

/**
 * Opening a session mid-turn ends the turn's run where it is: the same message is then answered in a new
 * conversation for that session, from this state, reference and tools.
 */
export interface AgentHandoff {
  mode: AgentMode;
  scope: AgentScope;
  appState: string;
  reference: string;
  tools: AgentToolDefinition[];
}

export type AgentEvent =
  | { type: 'turn_start'; turnId: string }
  | { type: 'text_delta'; turnId: string; delta: string }
  | { type: 'tool_start'; turnId: string; name: string; args: Record<string, unknown> }
  | { type: 'tool_end'; turnId: string; name: string; ok: boolean; /** A line for the palette, such as a file the build agent wrote. */ note?: string }
  | { type: 'turn_end'; turnId: string; acted: boolean }
  | { type: 'error'; turnId: string; message: string; /** What fixes it, when the viewer can: the palette offers that. */ fix?: AgentErrorFix };

/**
 * What fixes a failed turn: `setup` connects a provider for the first time, `connect` connects it again (a sign-in
 * or key it no longer accepts), and `limit` picks another model or provider while a usage limit lasts.
 */
export type AgentErrorFix = 'setup' | 'connect' | 'limit';

export type {
  Circuit,
  CircuitView,
  DataStatus,
  Schedule,
  ScheduleView,
  SessionDataView,
  SessionObjects,
  SqlRows,
} from './sessionData';

export interface OmfvApi {
  f1tv: {
    status(): Promise<F1TvStatus>;
    login(): Promise<F1TvStatus>;
    logout(): Promise<void>;
    onExpired(cb: () => void): () => void;
    seasons(): Promise<SeasonInfo[]>;
    events(seasonPageId: number): Promise<EventInfo[]>;
    sessions(eventPageId: number, year?: number): Promise<SessionInfo[]>;
    channels(contentId: number): Promise<Channel[]>;
    liveNow(): Promise<LiveItem[]>;
    /** Sessions that haven't started, soonest first. */
    upcoming(): Promise<SessionInfo[]>;
    play(contentId: number, channelId?: number): Promise<PlaybackInfo>;
    lastLicenseError(streamKey?: string): Promise<string>;
  };
  /** The session database. It only ever answers as of the playhead it's given. */
  data: {
    schedule(): Promise<import('./sessionData').Schedule | null>;
    onSchedule(cb: (update: { schedule: import('./sessionData').Schedule; reason: string | null }) => void): () => void;
    /** Ingests what isn't there yet. Progress comes through `onStatus`. `contentId` is the video, which a mark of the start belongs to. */
    open(query: TimingQuery, live: boolean, contentId: number): Promise<void>;
    /** Saves the viewer's mark of the start on the open session's video, or removes that kind of mark with null. Sends the status again. */
    mark(sessionKey: number, kind: import('./sessionData').SyncMark['kind'], ms: number | null): Promise<void>;
    close(): Promise<void>;
    onStatus(cb: (status: import('./sessionData').DataStatus) => void): () => void;
    /**
     * The open session's circuit: the cached copy first if there is one, then a fresh one. `query` is the
     * one the session was opened with, so an update for a session since closed can be told apart.
     */
    onCircuit(cb: (update: { query: TimingQuery; circuit: import('./sessionData').CircuitView }) => void): () => void;
    objects(sessionKey: number, playheadMs: number): Promise<import('./sessionData').SessionObjects>;
    sql(sessionKey: number, playheadMs: number, sql: string, params: unknown[]): Promise<import('./sessionData').SqlRows>;
  };
  app: {
    /** Which OMFV this is: its release, if it is one. */
    version(): Promise<import('./release').AppVersion>;
    /** What the updater has to say. Only a release installed as an AppImage or a Mac app updates itself. */
    update(): Promise<import('./release').UpdateState>;
    /** Each change, such as a release becoming ready to install. */
    onUpdate(cb: (state: import('./release').UpdateState) => void): () => void;
    /** Installs the ready update and restarts the app. */
    installUpdate(): Promise<void>;
    /** Opens this release's notes in the browser. */
    whatsNew(): Promise<void>;
    /** Opens the OMFV site in the browser. */
    about(): Promise<void>;
    /** Opens one of the places `/help` offers in the browser. */
    openHelp(link: import('./release').HelpLink): Promise<void>;
  };
  /** The renderer's small UI state, such as the volume, kept by main in the app's settings file (electron/settings.ts). */
  settings: {
    ui(): Promise<Record<string, unknown>>;
    /** Undefined removes it. */
    setUi(key: string, value: unknown): void;
  };
  /** Anonymous usage counts, which main sends: see electron/telemetry.ts and docs/TELEMETRY.md. */
  telemetry: {
    status(): Promise<import('./telemetry').TelemetryStatus>;
    /** Off forgets the id. Resolves to how it stands then. */
    setEnabled(enabled: boolean): Promise<import('./telemetry').TelemetryStatus>;
    /** Whether the palette should say it's on: once, the first time it would send. */
    needsNotice(): Promise<boolean>;
    /** The palette has said so. Nothing is sent before. */
    noticed(): void;
    /** Main sends only the events the renderer may send, with only the properties each may carry. */
    track<E extends import('./telemetry').RendererEvent>(event: E, props?: import('./telemetry').TelemetryProps<E>): void;
  };
  ai: {
    status(): Promise<AiStatus>;
    /** The providers `/settings-agent` offers, each with its ways to connect and its models. */
    providers(): Promise<AgentProviderOption[]>;
    /**
     * Connects a provider. Any other connected provider is removed only once this one succeeds, so a
     * cancelled or failed connection changes nothing. API keys are asked for in their own window.
     */
    connect(provider: string, way: ConnectWay): Promise<AiStatus>;
    cancelConnect(): Promise<void>;
    onConnect(cb: (event: AgentConnectEvent) => void): () => void;
    /** Removes the connected provider's credential. The agent then needs setting up again. */
    disconnect(): Promise<void>;
    /**
     * Saves the model and thinking level. They apply from the next message, in the same conversation. `provider`
     * switches to another provider that's ready: a connected one, or one from Advanced.
     */
    choose(model: string, thinking: ThinkingLevel, provider?: string): Promise<AiStatus>;
    /** What Advanced shows of models.json, the file of models set up by hand. */
    customModels(): Promise<CustomModelsFile>;
    /** Opens models.json in the viewer's editor, making it with an example the first time. */
    openCustomModels(): Promise<void>;
    /** Shows models.json in its folder. */
    revealCustomModels(): Promise<void>;
    /** Opens pi-ai's documentation of custom providers, which models.json follows, in the browser. */
    customModelsDocs(): Promise<void>;
    /** Called when models.json has changed and been read again. */
    onCustomModels(cb: () => void): () => void;
    /** `reference` is appended to the system prompt: what the agent should know up front, like the event list. */
    send(text: string, context: string, tools: AgentToolDefinition[], reference: string, mode?: AgentMode, scope?: AgentScope): Promise<void>;
    /** Ends build mode's conversation. The viewing one is untouched. */
    endBuild(): Promise<void>;
    cancel(): Promise<void>;
    reset(): Promise<void>;
    onEvent(cb: (event: AgentEvent) => void): () => void;
    onToolCall(cb: (call: AgentToolCall) => void): () => void;
    toolResult(result: AgentToolResult): void;
  };
  /** Mods: main watches and compiles them, and the renderer loads them. See docs/MODS.md. */
  mods: {
    list(): Promise<import('./mods').ModStatus[]>;
    onChanged(cb: (list: import('./mods').ModStatus[]) => void): () => void;
    /** Reports whether a build loaded: `error` is null when it did. */
    loaded(name: string, version: number, error: string | null): void;
    log(name: string, line: import('./mods').ModLogLine): void;
    /** The main process asks how what's on screen is drawing, for the build agent. */
    onHealthAsked(cb: (id: string) => void): () => void;
    /** The answer to that: null if it couldn't be read. */
    health(id: string, places: import('./health').PlaceHealth[] | null): void;
    /** The main process asks for a picture of a component, for the build agent's look_at. */
    onPictureAsked(cb: (ask: { id: string; type: string }) => void): () => void;
    /** The answer to that. */
    picture(id: string, result: import('./mods').PictureResult): void;
  };
  /** Build mode's snapshot of the mods folder. See docs/BUILD_MODE.md. */
  build: {
    state(): Promise<import('./mods').BuildState>;
    onChanged(cb: (state: import('./mods').BuildState) => void): () => void;
    /** Takes the snapshot Undo all goes back to. */
    begin(): Promise<import('./mods').BuildState>;
    /** Keeps the changes. Resolves to what changed, in the app's words, or null for nothing. */
    save(): Promise<string | null>;
    /** Puts the mods folder back. Resolves to how many mods that undid. */
    undo(): Promise<number>;
  };
  /** LAN Phone Companion server bridge: pairing info, state snapshots, display routing, and phone RPCs. */
  companion: {
    status(): Promise<import('./companion').CompanionServerInfo>;
    onStatus(cb: (info: import('./companion').CompanionServerInfo) => void): () => void;
    regenerateToken(): Promise<import('./companion').CompanionServerInfo>;
    pushState(snapshot: import('./companion').CompanionSnapshot): void;
    pushPatch(patch: import('./companion').CompanionSnapshotPatch): void;
    onRpc(cb: (req: import('./companion').CompanionRpcRequest) => void): () => void;
    rpcResult(res: import('./companion').CompanionRpcResponse): void;
    windowState(): Promise<import('./companion').CompanionWindowState>;
    onWindowState(cb: (state: import('./companion').CompanionWindowState) => void): () => void;
    moveToDisplay(opts: { displayId: number; fullscreen?: boolean }): Promise<{ ok: boolean; window: import('./companion').CompanionWindowState }>;
    setFullscreen(fullscreen: boolean): Promise<{ ok: boolean; window: import('./companion').CompanionWindowState }>;
    setKeepAwake(active: boolean): Promise<{ awakeHeld: boolean }>;
    openDisplaySettings(): Promise<{ ok: boolean }>;
  };
}

declare global {
  interface Window {
    omfv: OmfvApi;
  }
}
