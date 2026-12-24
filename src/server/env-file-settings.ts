// src/server/env-file-settings.ts — which settings of this process came from `.env`.
//
// `process.loadEnvFile` never overrides a variable that is already set. A server
// that redeploys itself starts the next one with a copy of its own environment
// (deploy-routes.ts → prod-update.sh → prod-restart.sh), and so does an agent
// that runs `pnpm prod:restart`, because agents inherit the server's
// environment. Without a record of where a value came from, the next server
// takes the previous server's `.env` values as deliberate overrides, and an edit
// to `.env` never takes effect.
//
// The record is a list of names, published in the environment so it follows the
// values wherever they go. `scripts/prod-restart.sh` unsets those names before
// it starts the server, which then reads `.env` afresh.

import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

/** Comma-separated names (never values) of the settings this server took from `.env`. */
export const ENV_FILE_KEYS_VAR = 'KOOKR_ENV_FILE_KEYS';

export interface EnvFileSettings {
  /** Names whose value in this process is the one in the file. */
  fromFile: string[];
  /** Names the file sets but the inherited environment overrode with another value. */
  overridden: string[];
}

export function classifyEnvFileSettings(fileText: string, env: NodeJS.ProcessEnv): EnvFileSettings {
  const fromFile: string[] = [];
  const overridden: string[] = [];
  for (const [name, value] of Object.entries(parseEnv(fileText))) {
    (env[name] === value ? fromFile : overridden).push(name);
  }
  return { fromFile, overridden };
}

/**
 * Publish {@link ENV_FILE_KEYS_VAR} in `env` after `.env` was loaded from
 * `envPath` (null when there is none), replacing a list inherited from an
 * earlier server, and name the settings where an inherited value won.
 */
export function publishEnvFileKeys(
  envPath: string | null,
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = (message) => console.warn(message),
): void {
  delete env[ENV_FILE_KEYS_VAR];
  if (envPath === null) return;
  let settings: EnvFileSettings;
  try {
    settings = classifyEnvFileSettings(readFileSync(envPath, 'utf8'), env);
  } catch (err) {
    warn(`[env] could not record which settings came from ${envPath}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  if (settings.fromFile.length > 0) env[ENV_FILE_KEYS_VAR] = settings.fromFile.join(',');
  if (settings.overridden.length > 0) {
    warn(`[env] these settings differ from ${envPath}, because the environment this server was started with already set them: ${settings.overridden.join(', ')}`);
  }
}
