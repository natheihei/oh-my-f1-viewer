/**
 * Where startfinder keeps its own things, apart from the app, the ingestor and refdata:
 * `~/.config/omfv-startfinder/`, backed by `@omfv/cli-auth`.
 */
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

/** The environment, with `config.env` under it: a variable set in the shell wins. */
export function resolveEnv(dir: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return mergeConfigEnv(dir, env);
}
