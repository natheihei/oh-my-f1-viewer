/**
 * Where startfinder keeps its own things, apart from the app, the ingestor and refdata:
 * config in `~/.config/omfv-startfinder/` (backed by `@omfv/cli-auth`), and run outputs
 * (`starts/` and `runs/`) in `~/.cache/omfv-startfinder/` by default.
 */
import os from 'node:os';
import path from 'node:path';
import { mergeConfigEnv, parseEnvFile, resolveConfigDir } from '@omfv/cli-auth';

export { parseEnvFile };

export const CONFIG_DIR_NAME = 'omfv-startfinder';

const CONFIG_SPEC = {
  defaultDirName: CONFIG_DIR_NAME,
  envVarName: 'OMFV_STARTFINDER_CONFIG_DIR',
} as const;

export function configDir(override?: string, env: NodeJS.ProcessEnv = process.env): string {
  return resolveConfigDir(CONFIG_SPEC, override, env);
}

/** Where startfinder writes `starts/` and `runs/` unless `--out` or `OMFV_STARTFINDER_OUT_DIR` overrides it. */
export function defaultOutDir(override?: string | null, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (override?.trim()) return path.resolve(override.trim());
  const fromEnv = env.OMFV_STARTFINDER_OUT_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, CONFIG_DIR_NAME);
  }
  const cacheBase = env.XDG_CACHE_HOME?.trim() || path.join(os.homedir(), '.cache');
  return path.join(cacheBase, CONFIG_DIR_NAME);
}

/** The environment, with `config.env` under it: a variable set in the shell wins. */
export function resolveEnv(dir: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return mergeConfigEnv(dir, env);
}
