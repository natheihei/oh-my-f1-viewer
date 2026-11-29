/**
 * Mods: plugins in folders under the app's data folder, each defining one tile component for now. This
 * watches the folder, compiles each mod with esbuild on save and serves the build to the renderer, which imports and registers it. The
 * renderer reports back whether it loaded. It also puts the installed components' sources where they can be read, and forks one into a
 * new mod. See docs/MODS.md.
 */
import { existsSync, promises as fsp, realpathSync, statSync, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';
import { SHARED_MODULES, type BuildState, type ModLogLine, type ModStatus } from '../../shared/mods';
import { BuildSnapshot, describeChanges } from './snapshot';

export const MOD_SCHEME = 'omfv-mod';
const ENTRIES = ['main.tsx', 'main.ts', 'main.jsx', 'main.js'];
/** The files the app writes into a mod's folder, which mustn't start a build. */
const WRITTEN = new Set(['mod.error', 'mod.log']);
/** A component name: what the folder is called. */
const NAME = /^[a-z][a-z0-9_-]{0,47}$/;
/** Where installed components' sources are copied, read-only, on every start: `.installed/<package>/<name>/`. */
export const INSTALLED = '.installed';
/** The package the app's own components come in. Components installed from elsewhere would be other packages. */
export const BUILTIN = 'builtin';
/** Source files, whose strings a fork renames. */
const SOURCE = /\.(tsx?|jsx?)$/;
/** Editors and agents often write a temp file and rename it, or save several files at once. */
const DEBOUNCE_MS = 120;
const MAX_LOG_LINES = 300;

interface Mod {
  name: string;
  dir: string;
  entry: string | null;
  context: esbuild.BuildContext | null;
  status: ModStatus;
  code: string | null;
  log: ModLogLine[];
  timer: NodeJS.Timeout | null;
  logTimer: NodeJS.Timeout | null;
  building: Promise<void> | null;
  /** A save arrived during a build: build again when it's done. */
  again: boolean;
}

const urlOf = (name: string, version: number) => `${MOD_SCHEME}://mods/${name}/main.js?v=${version}`;
const inside = (file: string, dir: string) => file === dir || file.startsWith(dir + path.sep);

function entryOf(dir: string): string | null {
  return ENTRIES.find((name) => existsSync(path.join(dir, name))) ?? null;
}

/** Keeps a mod's imports to the modules it shares with the app and its own files. */
function sharedModules(dir: string): esbuild.Plugin {
  // esbuild resolves symlinks, so `resolveDir` is a real path: on macOS the temp folder, /var/..., is /private/var/....
  let real = dir;
  try {
    real = realpathSync(dir);
  } catch {
    // Not there yet: the build fails on its own.
  }
  return {
    name: 'omfv-shared',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === 'entry-point') return undefined;
        if ((SHARED_MODULES as readonly string[]).includes(args.path)) return { path: args.path, namespace: 'omfv-shared' };
        if (args.path.startsWith('.') || path.isAbsolute(args.path)) {
          const target = path.resolve(args.resolveDir, args.path);
          if (inside(target, dir) || inside(target, real)) return undefined;
          return { errors: [{ text: `A mod can only import files in its own folder, not "${args.path}".` }] };
        }
        return { errors: [{ text: `"${args.path}" isn't available to mods. They can import ${SHARED_MODULES.join(', ')} and their own files.` }] };
      });
      // The app's own copy, which src/main.tsx hands over, so hooks and schemas work across the boundary.
      build.onLoad({ filter: /.*/, namespace: 'omfv-shared' }, (args) => ({
        contents: `module.exports = globalThis.__omfvShared[${JSON.stringify(args.path)}];`,
        loader: 'js',
      }));
    },
  };
}

async function formatErrors(e: unknown): Promise<string> {
  const errors = (e as { errors?: esbuild.Message[] })?.errors;
  if (Array.isArray(errors) && errors.length) {
    const lines = await esbuild.formatMessages(errors, { kind: 'error', color: false });
    return lines.join('\n').trim();
  }
  return e instanceof Error ? e.message : String(e);
}

/** Where the app keeps what it copies into the mods folder on every start. */
export interface TypeSources {
  /** `dist-types`, from `npm run build:types`: the host's and kit's declarations. */
  declarations: string;
  /** The app's own components, a folder of each like a mod's: `src/components`. */
  installed?: string;
}

/** What `fork` made. */
export interface Fork {
  /** Where the source came from, relative to the mods folder. */
  from: string;
  /** Whether that was an installed component or another mod. */
  origin: 'installed' | 'local';
  /** The new mod's files, relative to the mods folder. */
  files: string[];
  /** How many strings named the old component, and now name the new one: its name and its keys. */
  renamed: number;
  /** The title it had, or null when the fork couldn't find one to replace. */
  oldTitle: string | null;
  /** The label its tiles' title bars showed, from `spec`, or null when that isn't written out as text. */
  oldLabel: string | null;
}

/** Every file under `dir` a copy carries, relative to it: not what's hidden, not node_modules, not the app's own files, not tests. */
async function sourceFiles(dir: string, base = ''): Promise<string[]> {
  const entries = await fsp.readdir(path.join(dir, base), { withFileTypes: true }).catch(() => []);
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name.includes('.test.')) continue;
    const rel = path.join(base, entry.name);
    if (!base && WRITTEN.has(entry.name)) continue;
    if (entry.isDirectory()) out.push(...(await sourceFiles(dir, rel)));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const quoted = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/**
 * A component's source with every string that names it naming `name` instead: `'tower'`, and keys such
 * as `` `tower:${driver}` ``. A string that only starts with the name, like `'tower-row'`, is left alone.
 */
export function renameIn(source: string, from: string, to: string): { source: string; count: number } {
  let count = 0;
  const out = source.replace(new RegExp(`(['"\`])${escapeRegExp(from)}(?=['"\`:])`, 'g'), (_m, quote: string) => {
    count += 1;
    return quote + to;
  });
  return { source: out, count };
}

/** The component's `title: '…'`, the first after `defineComponent(`, replaced. Null when there's none. */
export function retitle(source: string, title: string): { source: string; oldTitle: string } | null {
  const from = Math.max(0, source.indexOf('defineComponent('));
  const match = /(\btitle:\s*)(['"`])((?:\\.|(?!\2).)*)\2/.exec(source.slice(from));
  if (!match) return null;
  const at = from + match.index;
  return { source: source.slice(0, at) + match[1] + quoted(title) + source.slice(at + match[0].length), oldTitle: match[3] };
}

const LABEL = /(\blabel:\s*)(['"`])((?:\\.|(?!\2).)*)\2/;

/** The label `spec` gives a component's tiles, when it's written out as text: the first `label: '…'` after `spec:`. */
export function specLabel(source: string): string | null {
  const at = source.indexOf('spec:');
  const match = at >= 0 ? LABEL.exec(source.slice(at)) : null;
  return match && match[3] ? match[3] : null;
}

/** Every `label: '<from>'` in a source given `to` instead: the spec's label, and a title bar's that matches it. */
export function relabel(source: string, from: string, to: string): string {
  return source.replace(new RegExp(LABEL.source, 'g'), (whole, before: string, _quote: string, text: string) => (text === from ? before + quoted(to) : whole));
}

/** Folders under `dir` that are components: a name a component may have, and a `main` file. */
async function componentsIn(dir: string): Promise<string[]> {
  const names = await fsp.readdir(dir).catch(() => [] as string[]);
  return names.filter((name) => NAME.test(name) && statSync(path.join(dir, name), { throwIfNoEntry: false })?.isDirectory() && entryOf(path.join(dir, name))).sort();
}

/**
 * Copies a component into a new mod in the mods folder `dir`, to change it: an installed one from
 * `.installed`, or another mod. The copy is renamed throughout and given `title`, and its main file says
 * where it came from. It's copied into a hidden folder and renamed into place, so the watcher sees the new
 * folder whole and builds it once. See docs/MODS.md, "Installed and local".
 */
export async function forkComponent(
  dir: string,
  component: string,
  name: string,
  title: string,
  { label = title, on = new Date() }: { label?: string; on?: Date } = {},
): Promise<Fork> {
  const installedDir = path.join(dir, INSTALLED, BUILTIN);
  const installed = await componentsIn(installedDir);
  if (!NAME.test(name)) throw new Error(`"${name}" can't be a mod's name: use lower-case letters, digits, _ and -, starting with a letter.`);
  if (installed.includes(name)) throw new Error(`"${name}" is an installed component's name. Give the fork a name of its own.`);
  if (existsSync(path.join(dir, name))) throw new Error(`There's already a mod named "${name}". Pick another name, or edit that one.`);
  const isInstalled = installed.includes(component);
  const from = isInstalled ? path.join(INSTALLED, BUILTIN, component) : component;
  const source = path.join(dir, from);
  if (!(isInstalled || (NAME.test(component) && entryOf(source)))) {
    const mods = await componentsIn(dir);
    throw new Error(`There's no component "${component}". Installed: ${installed.join(', ') || 'none'}. Mods: ${mods.join(', ') || 'none'}.`);
  }
  const day = on.toISOString().slice(0, 10);
  const header = isInstalled
    ? `// A fork of the installed component ${component}, made on ${day}. Its original is in .installed/${BUILTIN}/${component}/ and stays as it is.\n`
    : `// A fork of the mod ${component}, made on ${day}.\n`;
  const entry = entryOf(source)!;
  // The label the original's tiles show, so the fork's can show another and the two can be told apart.
  const oldLabel = specLabel(await fsp.readFile(path.join(source, entry), 'utf8'));
  const staging = path.join(dir, `.fork-${name}-${process.pid}`);
  await fsp.rm(staging, { recursive: true, force: true });
  let renamed = 0;
  let oldTitle: string | null = null;
  const files = await sourceFiles(source);
  try {
    for (const rel of files) {
      const target = path.join(staging, rel);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      if (!SOURCE.test(rel)) {
        await fsp.copyFile(path.join(source, rel), target);
        await fsp.chmod(target, 0o644);
        continue;
      }
      const renaming = renameIn(await fsp.readFile(path.join(source, rel), 'utf8'), component, name);
      let text = oldLabel === null ? renaming.source : relabel(renaming.source, oldLabel, label);
      renamed += renaming.count;
      if (rel === entry) {
        const titled = retitle(text, title);
        if (titled) ({ source: text, oldTitle } = titled);
        text = header + text;
      }
      await fsp.writeFile(target, text);
      // Installed files are read-only, and the fork is the user's to change.
      await fsp.chmod(target, 0o644);
    }
    await fsp.rename(staging, path.join(dir, name));
  } catch (e) {
    await fsp.rm(staging, { recursive: true, force: true });
    throw e;
  }
  return { from: from.split(path.sep).join('/'), origin: isInstalled ? 'installed' : 'local', files: files.map((rel) => path.join(name, rel).split(path.sep).join('/')), renamed, oldTitle, oldLabel };
}

export class Mods {
  private readonly mods = new Map<string, Mod>();
  private watcher: FSWatcher | null = null;
  private scanTimer: NodeJS.Timeout | null = null;
  private readonly snapshot: BuildSnapshot;
  private buildTimer: NodeJS.Timeout | null = null;
  private lastBuild = '';
  /** Callers waiting for a mod's next build to load or fail. */
  private readonly waiters = new Set<() => void>();
  /** The installed components whose source is in `.installed`, by name. */
  private readonly installedNames = new Set<string>();

  /** `snapshotDir` holds build mode's copy of the folder, and must be outside it. */
  constructor(
    readonly dir: string,
    private readonly onChange: (list: ModStatus[]) => void,
    private readonly types: TypeSources | null = null,
    snapshotDir: string = `${dir}-snapshot`,
    private readonly onBuild: (state: BuildState) => void = () => {},
  ) {
    this.snapshot = new BuildSnapshot(dir, snapshotDir);
  }

  async start(): Promise<void> {
    await fsp.mkdir(this.dir, { recursive: true });
    // A build the app quit in the middle of is undone, before anything reads the folder.
    if (await this.snapshot.restore().catch((e: Error) => (console.warn('[mods] undoing an unfinished build:', e.message), false))) {
      console.log('[mods] undid an unfinished build');
    }
    if (this.types) await this.writeTypes(this.types).catch((e: Error) => console.warn('[mods] types:', e.message));
    if (this.types?.installed) await this.writeInstalled(this.types.installed).catch((e: Error) => console.warn('[mods] installed:', e.message));
    await this.scan();
    this.watcher = watch(this.dir, { recursive: true }, (_event, file) => this.changed(file ? String(file) : null));
    this.watcher.on('error', (e) => console.warn('[mods] watcher:', e.message));
  }

  async stop(): Promise<void> {
    this.watcher?.close();
    this.watcher = null;
    if (this.buildTimer) clearTimeout(this.buildTimer);
    await Promise.all([...this.mods.values()].map((m) => m.context?.dispose()));
    await esbuild.stop();
  }

  /** Copies the declarations into `.types`, where the build agent reads them. */
  private async writeTypes({ declarations }: TypeSources): Promise<void> {
    const target = path.join(this.dir, '.types');
    await fsp.rm(target, { recursive: true, force: true });
    if (existsSync(declarations)) await fsp.cp(declarations, target, { recursive: true });
    else console.warn('[mods] no declarations at', declarations, ': run npm run build:types');
  }

  /**
   * Copies the installed components' sources into `.installed/builtin`, where they can be read and forked
   * but not changed: the files are read-only, and the build agent's tools refuse to write there. A component
   * is a folder with a `main` file, as a mod is.
   */
  private async writeInstalled(from: string): Promise<void> {
    const target = path.join(this.dir, INSTALLED);
    await fsp.rm(target, { recursive: true, force: true });
    this.installedNames.clear();
    for (const name of (await fsp.readdir(from).catch(() => [] as string[])).sort()) {
      const dir = path.join(from, name);
      if (!NAME.test(name) || !statSync(dir, { throwIfNoEntry: false })?.isDirectory() || !entryOf(dir)) continue;
      for (const rel of await sourceFiles(dir)) {
        const file = path.join(target, BUILTIN, name, rel);
        await fsp.mkdir(path.dirname(file), { recursive: true });
        await fsp.copyFile(path.join(dir, rel), file);
        await fsp.chmod(file, 0o444);
      }
      this.installedNames.add(name);
    }
  }

  /** The installed components whose source can be read and forked. */
  installed(): string[] {
    return [...this.installedNames];
  }

  /** Copies a component, installed or a mod, into a new mod: see `forkComponent`. */
  fork(component: string, name: string, title: string, options: { label?: string; on?: Date } = {}): Promise<Fork> {
    return forkComponent(this.dir, component, name, title, options);
  }

  /** Starts a build: from here until `saveBuild` or `undoBuild`, the folder can be put back as it is now. */
  async beginBuild(): Promise<BuildState> {
    await this.snapshot.take();
    return this.publishBuild();
  }

  /** Ends the build and keeps its changes. Returns what it changed, in the app's words, or null for nothing. */
  async saveBuild(): Promise<string | null> {
    const summary = describeChanges(await this.snapshot.changes());
    await this.snapshot.discard();
    await this.publishBuild();
    return summary;
  }

  /** Ends the build and puts the folder back. Returns how many mods that undid. */
  async undoBuild(): Promise<number> {
    const count = (await this.snapshot.changes()).length;
    await this.snapshot.restore();
    this.scheduleScan();
    await this.publishBuild();
    return count;
  }

  async buildState(): Promise<BuildState> {
    return { active: this.snapshot.active, changes: await this.snapshot.changes() };
  }

  private async publishBuild(): Promise<BuildState> {
    const state = await this.buildState();
    const text = JSON.stringify(state);
    if (text !== this.lastBuild) {
      this.lastBuild = text;
      this.onBuild(state);
    }
    return state;
  }

  /** The folder changed: while a build is under way, work out again what differs. */
  private scheduleBuildState(): void {
    if (!this.snapshot.active || this.buildTimer) return;
    this.buildTimer = setTimeout(() => {
      this.buildTimer = null;
      void this.publishBuild().catch((e: Error) => console.warn('[mods] build state:', e.message));
    }, DEBOUNCE_MS);
  }

  /**
   * Waits for what was last saved in a mod's folder to load or fail, and returns its status: null if
   * the folder isn't a mod. Gives up after `timeoutMs` and returns the status as it stands.
   */
  async settled(name: string, timeoutMs = 8000): Promise<ModStatus | null> {
    const deadline = Date.now() + timeoutMs;
    // A save reaches the watcher a moment after the write returns.
    await new Promise((resolve) => setTimeout(resolve, DEBOUNCE_MS * 2));
    // On macOS it can come later than that, and a new mod would read as no mod at all: one on disk is looked for now.
    if (!this.mods.has(name) && !this.scanTimer && entryOf(path.join(this.dir, name))) await this.scan();
    for (;;) {
      const mod = this.mods.get(name);
      const busy = mod ? mod.timer != null || mod.building != null || mod.status.state === 'loading' : this.scanTimer != null;
      if (!busy || Date.now() >= deadline) return mod?.status ?? null;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, 250);
        this.waiters.add(done);
      });
    }
  }

  list(): ModStatus[] {
    return [...this.mods.values()].map((m) => m.status).sort((a, b) => a.name.localeCompare(b.name));
  }

  status(name: string): ModStatus | null {
    return this.mods.get(name)?.status ?? null;
  }

  logs(name: string): ModLogLine[] {
    return this.mods.get(name)?.log ?? [];
  }

  /** The latest compiled JavaScript bundle for `name`, or null when none has compiled yet. */
  code(name: string): string | null {
    return this.mods.get(name)?.code ?? null;
  }

  /** Serves `omfv-mod://mods/<name>/main.js`: the latest build that compiled. */
  serve(request: Request): Response {
    const url = new URL(request.url);
    const [, name, file] = url.pathname.split('/');
    const mod = url.host === 'mods' && file === 'main.js' ? this.mods.get(name) : undefined;
    if (!mod?.code) return new Response('Not found', { status: 404 });
    return new Response(mod.code, {
      headers: {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  /** The renderer's report on a build: it loaded and registered, or `error` says why not. */
  loaded(name: string, version: number, error: string | null): void {
    const mod = this.mods.get(name);
    if (!mod || mod.status.version !== version) return;
    mod.status = { ...mod.status, state: error ? 'failed' : 'ready', error };
    void this.writeError(mod);
    this.publish();
  }

  /** A line of a mod's console output or a render error, from the renderer. */
  log(name: string, line: ModLogLine): void {
    const mod = this.mods.get(name);
    if (!mod) return;
    mod.log.push({ at: Number(line.at) || Date.now(), level: line.level, text: String(line.text).slice(0, 4000) });
    if (mod.log.length > MAX_LOG_LINES) mod.log.splice(0, mod.log.length - MAX_LOG_LINES);
    if (mod.logTimer) return;
    mod.logTimer = setTimeout(() => {
      mod.logTimer = null;
      const text = mod.log.map((l) => `${new Date(l.at).toISOString()} ${l.level} ${l.text}`).join('\n') + '\n';
      fsp.writeFile(path.join(mod.dir, 'mod.log'), text).catch(() => {});
    }, 500);
  }

  private changed(file: string | null): void {
    this.scheduleBuildState();
    const parts = file ? file.split(path.sep) : [];
    // At the top level: a folder came or went, or the app wrote its own files there.
    if (parts.length < 2) return this.scheduleScan();
    if (parts.some((p) => p.startsWith('.') || p === 'node_modules')) return;
    if (parts.length === 2 && WRITTEN.has(parts[1])) return;
    const mod = this.mods.get(parts[0]);
    if (mod) this.scheduleBuild(mod);
    else this.scheduleScan();
  }

  private scheduleScan(): void {
    if (this.scanTimer) clearTimeout(this.scanTimer);
    this.scanTimer = setTimeout(() => {
      void this.scan().finally(() => (this.scanTimer = null));
    }, DEBOUNCE_MS);
  }

  private scheduleBuild(mod: Mod): void {
    if (mod.timer) clearTimeout(mod.timer);
    mod.timer = setTimeout(() => {
      mod.timer = null;
      this.build(mod);
    }, DEBOUNCE_MS);
  }

  /** Finds mods that appeared or went. A folder is a mod once it has a `main` file. */
  private async scan(): Promise<void> {
    const names = await fsp.readdir(this.dir).catch(() => [] as string[]);
    const present = new Set<string>();
    for (const name of names) {
      const dir = path.join(this.dir, name);
      if (name.startsWith('.') || !statSync(dir, { throwIfNoEntry: false })?.isDirectory() || !entryOf(dir)) continue;
      present.add(name);
      if (this.mods.has(name)) continue;
      const mod: Mod = {
        name,
        dir,
        entry: null,
        context: null,
        status: { name, state: 'loading', version: 0, url: null, error: null },
        code: null,
        log: [],
        timer: null,
        logTimer: null,
        building: null,
        again: false,
      };
      this.mods.set(name, mod);
      if (!NAME.test(name)) {
        mod.status = { ...mod.status, state: 'failed', error: `"${name}" can't be a mod's name: use lower-case letters, digits, _ and -, starting with a letter.` };
        void this.writeError(mod);
        continue;
      }
      this.build(mod);
    }
    let removed = false;
    for (const [name, mod] of this.mods) {
      if (present.has(name)) continue;
      this.mods.delete(name);
      if (mod.timer) clearTimeout(mod.timer);
      void mod.context?.dispose();
      removed = true;
    }
    if (removed) this.publish();
  }

  private build(mod: Mod): void {
    if (!NAME.test(mod.name)) return;
    if (mod.building) {
      mod.again = true;
      return;
    }
    mod.building = (async () => {
      do {
        mod.again = false;
        await this.buildOnce(mod);
      } while (mod.again);
    })().finally(() => {
      mod.building = null;
    });
  }

  private async buildOnce(mod: Mod): Promise<void> {
    const entry = entryOf(mod.dir);
    if (!entry) return this.scheduleScan();
    try {
      if (!mod.context || mod.entry !== entry) {
        await mod.context?.dispose();
        mod.entry = entry;
        mod.context = await esbuild.context({
          entryPoints: [path.join(mod.dir, entry)],
          absWorkingDir: mod.dir,
          bundle: true,
          format: 'esm',
          platform: 'browser',
          target: 'es2022',
          write: false,
          outfile: path.join(mod.dir, 'main.js'),
          jsx: 'automatic',
          sourcemap: 'inline',
          logLevel: 'silent',
          // Its console writes to mod.log as well as the app's.
          banner: { js: `const console = globalThis.__omfvModConsole(${JSON.stringify(mod.name)});` },
          plugins: [sharedModules(mod.dir)],
        });
      }
      const result = await mod.context.rebuild();
      const output = result.outputFiles?.find((f) => f.path.endsWith('.js'));
      if (!output) throw new Error('The build produced no JavaScript.');
      mod.code = output.text;
      const version = mod.status.version + 1;
      mod.status = { name: mod.name, state: 'loading', version, url: urlOf(mod.name, version), error: null };
    } catch (e) {
      mod.status = { ...mod.status, state: 'failed', error: await formatErrors(e) };
      await this.writeError(mod);
    }
    this.publish();
  }

  private async writeError(mod: Mod): Promise<void> {
    const file = path.join(mod.dir, 'mod.error');
    if (mod.status.state === 'failed' && mod.status.error) await fsp.writeFile(file, mod.status.error + '\n').catch(() => {});
    else await fsp.rm(file, { force: true }).catch(() => {});
  }

  private publish(): void {
    this.onChange(this.list());
    for (const wake of [...this.waiters]) wake();
    this.scheduleBuildState();
  }
}
