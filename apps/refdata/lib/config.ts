/**
 * Local config & secrets loading for `@omfv/refdata`, backed by `@omfv/cli-auth` under
 * `~/.config/omfv-refdata/`.
 */
import path from 'node:path';
import { loadConfigEnvFile, mergeConfigEnv, parseEnvFile, resolveConfigDir } from '@omfv/cli-auth';

export { parseEnvFile };

export const DEFAULT_CONFIG_DIR_NAME = 'omfv-refdata';

const CONFIG_SPEC = {
  defaultDirName: DEFAULT_CONFIG_DIR_NAME,
  envVarName: 'OMFV_REFDATA_CONFIG_DIR',
} as const;

export function getConfigDir(override?: string, env: NodeJS.ProcessEnv = process.env): string {
  return resolveConfigDir(CONFIG_SPEC, override, env);
}

export function getEnvFilePath(configDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(getConfigDir(configDir, env), 'config.env');
}

export function loadConfigEnv(
  configDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): { path: string; exists: boolean; values: Record<string, string> } {
  return loadConfigEnvFile(getConfigDir(configDir, env));
}

export function resolveEnv(configDir?: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return mergeConfigEnv(getConfigDir(configDir, env), env);
}
