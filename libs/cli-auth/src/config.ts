/**
 * Isolated per-tool config directory and `config.env` (`KEY=VALUE`) helpers shared by OMFV CLIs.
 * Precedence is always: CLI flags > process.env > `<configDir>/config.env`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ConfigDirSpec {
  /** Folder name under `$XDG_CONFIG_HOME` or `~/.config`, e.g. `omfv-refdata`. */
  defaultDirName: string;
  /** Optional environment variable that overrides the directory, e.g. `OMFV_REFDATA_CONFIG_DIR`. */
  envVarName?: string;
  /** When false, always resolves relative to `os.homedir()/.config` (ignoring `XDG_CONFIG_HOME`). Default: true. */
  respectXdg?: boolean;
}

export function resolveConfigDir(
  spec: ConfigDirSpec,
  override?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromOverride = override?.trim();
  if (fromOverride) return path.resolve(fromOverride);
  const fromEnv = spec.envVarName ? env[spec.envVarName]?.trim() : undefined;
  if (fromEnv) return path.resolve(fromEnv);
  const base = spec.respectXdg === false ? path.join(os.homedir(), '.config') : env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config');
  return path.join(base, spec.defaultDirName);
}

function stripInlineComment(value: string): string {
  for (let i = 1; i < value.length; i++) {
    if (value[i] === '#' && /\s/.test(value[i - 1]!)) {
      return value.slice(0, i).trim();
    }
  }
  return value.trim();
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
      value = stripInlineComment(value);
    }
    out[key] = value;
  }
  return out;
}

/** Loads optional `<configDir>/config.env` defaults without mutating `process.env`. */
export function loadConfigEnvFile(
  configDir: string,
): { path: string; exists: boolean; values: Record<string, string> } {
  const filePath = path.join(configDir, 'config.env');
  try {
    if (!fs.existsSync(filePath)) return { path: filePath, exists: false, values: {} };
    return { path: filePath, exists: true, values: parseEnvFile(fs.readFileSync(filePath, 'utf8')) };
  } catch {
    return { path: filePath, exists: false, values: {} };
  }
}

/** Merges `<configDir>/config.env` with `env` so shell env vars always override `config.env`. */
export function mergeConfigEnv(
  configDir: string,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const file = loadConfigEnvFile(configDir);
  const merged: NodeJS.ProcessEnv = { ...file.values };
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) merged[k] = v;
  }
  return merged;
}
