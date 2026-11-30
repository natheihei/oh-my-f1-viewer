/**
 * Where startfinder keeps its own things, apart from the app, the ingestor and refdata:
 * `~/.config/omfv-startfinder/`, with `config.env` (the Jev key), `f1tv-token.json` (the F1 TV sign-in) and
 * `profile/` (Electron's user data, with the DRM module).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CONFIG_DIR_NAME = 'omfv-startfinder';

export function configDir(override?: string, env: NodeJS.ProcessEnv = process.env): string {
  const given = override ?? env.OMFV_STARTFINDER_CONFIG_DIR;
  if (given) return path.resolve(given);
  const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, CONFIG_DIR_NAME);
}

/** A `KEY=VALUE` file: one a line, `#` comments, an optional `export `, and quotes around a value taken off. */
export function parseEnvFile(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, '');
    const eq = line.indexOf('=');
    if (!line || line.startsWith('#') || eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    const value = line.slice(eq + 1).trim();
    out[key] = /^(".*"|'.*')$/.test(value) ? value.slice(1, -1) : value.replace(/\s+#.*$/, '').trim();
  }
  return out;
}

/** The environment, with `config.env` under it: a variable set in the shell wins. */
export function resolveEnv(dir: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  let fromFile: Record<string, string> = {};
  try {
    fromFile = parseEnvFile(fs.readFileSync(path.join(dir, 'config.env'), 'utf8'));
  } catch {
    // No file is fine: everything can come from the shell.
  }
  return { ...fromFile, ...env };
}
