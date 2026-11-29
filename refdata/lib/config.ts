/**
 * Local config & secrets loading for `refdata/`, completely isolated under `~/.config/omfv-refdata/`:
 * defaults live in `~/.config/omfv-refdata/config.env` (`KEY=VALUE`, `chmod 600`),
 * and precedence is: CLI flags > process.env > config.env.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONFIG_DIR_NAME = 'omfv-refdata';

export function getConfigDir(override?: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromOverride = override?.trim();
  if (fromOverride) return path.resolve(fromOverride);
  const fromEnv = env.OMFV_REFDATA_CONFIG_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const base = xdg || path.join(os.homedir(), '.config');
  return path.join(base, DEFAULT_CONFIG_DIR_NAME);
}

export function getEnvFilePath(configDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(getConfigDir(configDir, env), 'config.env');
}

/** Parses a simple KEY=VALUE dotenv file (comments, optional `export `, single/double quotes). */
export function parseEnvFile(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ') || line.startsWith('export\t')) {
      line = line.slice(6).trim();
    }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value
        .slice(1, -1)
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
    }
    out[key] = value;
  }
  return out;
}

/** Loads optional `<configDir>/config.env` defaults without mutating `process.env`. */
export function loadConfigEnv(
  configDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): { path: string; exists: boolean; values: Record<string, string> } {
  const filePath = getEnvFilePath(configDir, env);
  try {
    if (!fs.existsSync(filePath)) return { path: filePath, exists: false, values: {} };
    return { path: filePath, exists: true, values: parseEnvFile(fs.readFileSync(filePath, 'utf8')) };
  } catch {
    return { path: filePath, exists: false, values: {} };
  }
}

/** Merges `config.env` with `process.env` so shell env vars always override `config.env`. */
export function resolveEnv(configDir?: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const file = loadConfigEnv(configDir, env);
  const merged: NodeJS.ProcessEnv = { ...file.values };
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) merged[k] = v;
  }
  return merged;
}
