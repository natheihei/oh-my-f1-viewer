/**
 * Dynamic ES module loader for user mods and `/build` drafts on the Phone Companion.
 *
 * Desktop's HTTP server serves compiled mod bundles at `/mods/<name>/main.js?v=<version>`.
 * Mods expect `globalThis.__omfvShared` (`omfv`, `omfv/kit`, `react`, `react/jsx-runtime`, `typebox`)
 * and `globalThis.__omfvModConsole(name)` to exist before import.
 */
import { companionModUrl } from '../../shared/companion';
import type { ModStatus } from '../../shared/mods';
import { registerComponent, unregisterComponents, type ComponentDefinition } from './hostShim';

declare global {
  // eslint-disable-next-line no-var
  var __omfvShared: Record<string, unknown> | undefined;
  // eslint-disable-next-line no-var
  var __omfvModConsole: ((name: string) => Console) | undefined;
}

const loadedVersions = new Map<string, number>();
let builtinNames = new Set<string>();
let queue = Promise.resolve();

function companionModConsole(name: string): Console {
  const real = globalThis.console;
  const levels = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const routed = Object.fromEntries(
    levels.map((level) => [level, (...args: unknown[]) => real[level](`[companion:mod:${name}]`, ...args)]),
  );
  return Object.assign(Object.create(real), routed) as Console;
}

const isView = (v: unknown) => typeof v === 'function' || (typeof v === 'object' && v !== null && '$$typeof' in v);

function isValidModDefinition(def: unknown, name: string): def is ComponentDefinition {
  if (!def || typeof def !== 'object') return false;
  const d = def as Partial<ComponentDefinition>;
  if (d.name !== name || builtinNames.has(name)) return false;
  if (typeof d.title !== 'string' || typeof d.description !== 'string') return false;
  if (!d.args || typeof d.args !== 'object') return false;
  if (typeof d.spec !== 'function' || !isView(d.View)) return false;
  return true;
}

/** Populates the shared globals compiled mods read at evaluation time. Call once after registering installed components. */
export function initCompanionModRuntime(shared: Record<string, object>, installedNames: string[]): void {
  builtinNames = new Set(installedNames);
  globalThis.__omfvShared = Object.fromEntries(
    Object.entries(shared).map(([name, ns]) => [name, { ...ns, __esModule: true }]),
  );
  globalThis.__omfvModConsole = companionModConsole;
}

async function syncOnce(mods: ModStatus[], token: string | null): Promise<void> {
  const present = new Set(mods.filter((m) => m.state === 'ready' || m.state === 'loading').map((m) => m.name));
  const gone = [...loadedVersions.keys()].filter((name) => !present.has(name));
  if (gone.length > 0) {
    unregisterComponents(gone);
    for (const name of gone) loadedVersions.delete(name);
  }

  for (const mod of mods) {
    if (mod.state !== 'ready' && mod.state !== 'loading') continue;
    if (builtinNames.has(mod.name)) continue;
    if ((loadedVersions.get(mod.name) ?? 0) >= mod.version) continue;

    const baseUrl = companionModUrl(mod.name, mod.version);
    const url = token ? `${baseUrl}&token=${encodeURIComponent(token)}` : baseUrl;
    try {
      const imported = (await import(/* @vite-ignore */ url)) as { default?: unknown };
      if (!isValidModDefinition(imported.default, mod.name)) continue;
      registerComponent(imported.default, 'local');
      loadedVersions.set(mod.name, mod.version);
    } catch (err) {
      console.warn(`[companion:mods] Failed to load mod ${mod.name}@${mod.version}`, err);
    }
  }
}

/** Synchronizes the phone's local component registry with `snapshot.mods`. */
export function syncCompanionMods(mods: ModStatus[], token: string | null): void {
  queue = queue.then(() => syncOnce(mods, token)).catch((e) => console.warn('[companion:mods] sync error', e));
}

/** Resets loader state (for unit tests). */
export function resetModLoaderForTests(): void {
  loadedVersions.clear();
  queue = Promise.resolve();
}
