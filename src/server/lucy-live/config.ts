/**
 * Decides whether Lucy live can be switched on, from the environment.
 *
 * It needs three things: the speech recogniser (`KOOKR_LUCY_EARS_URL`), the helper model
 * (an OpenRouter or Baseten key) and the speech service (`ttsUrl`). When any is missing the dashboard
 * is told which one, in words the operator can act on.
 */

import { readBasetenStreamConfig, type BasetenStreamConfig } from '../../adapters/llm/baseten-stream.js';
import { DEFAULT_BASE_URL as OPENROUTER_BASE_URL, DEFAULT_MODEL as OPENROUTER_MODEL } from '../../adapters/llm/openrouter-client.js';
import { isKillSwitchValue } from '../../core/default-on-flag.js';
import type { LucyLiveStatus } from '../../shared/contracts/lucy-live.js';

export type LucyLiveBrain = BasetenStreamConfig & {
  provider: 'baseten' | 'openrouter';
  /** Optional app attribution, OpenRouter only. */
  httpReferer?: string;
  appTitle?: string;
};

/** The service named for Lucy's typed and spoken conversations, if any. */
function namedService(env: Record<string, string | undefined>): 'openrouter' | 'baseten' | undefined {
  const name = env.KOOKR_LUCY_OPERATOR_PROVIDER?.trim().toLowerCase();
  return name === 'openrouter' || name === 'baseten' ? name : undefined;
}

/**
 * The start-up warning for a `KOOKR_LUCY_OPERATOR_PROVIDER` that names no known service. Lucy's typed
 * conversation reports the same typo itself, so this speaks only when that one is switched off.
 */
export function unknownServiceWarning(env: Record<string, string | undefined>): string | undefined {
  const name = env.KOOKR_LUCY_OPERATOR_PROVIDER?.trim();
  if (!name || namedService(env) || !isKillSwitchValue(env.KOOKR_LUCY_OPERATOR)) return undefined;
  return `KOOKR_LUCY_OPERATOR_PROVIDER="${name.slice(0, 40)}" is not one of baseten, openrouter; choosing by which key is configured.`;
}

const MISSING_KEY_HINT = {
  openrouter: 'set KOOKR_OPENROUTER_API_KEY or OPENROUTER_API_KEY',
  baseten: 'set KOOKR_BASETEN_API_KEY or BASETEN_API_KEY',
  either: 'set KOOKR_OPENROUTER_API_KEY or KOOKR_BASETEN_API_KEY',
};

/**
 * The model that writes Lucy's spoken answers; null when the chosen service has no key.
 * `KOOKR_LUCY_OPERATOR_PROVIDER` decides. When it names neither service, Baseten is used if it has
 * a key, else OpenRouter.
 */
export function resolveLucyLiveBrain(env: Record<string, string | undefined>): LucyLiveBrain | null {
  const named = namedService(env);
  if (named !== 'openrouter') {
    const baseten = readBasetenStreamConfig(env);
    if (baseten) return { ...baseten, provider: 'baseten' };
    if (named === 'baseten') return null;
  }
  const apiKey = env.KOOKR_OPENROUTER_API_KEY?.trim() || env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) return null;
  const httpReferer = env.KOOKR_LLM_HTTP_REFERER?.trim() || undefined;
  const appTitle = env.KOOKR_LLM_APP_TITLE?.trim() || undefined;
  return {
    provider: 'openrouter',
    serviceName: 'OpenRouter',
    reasoningField: 'object',
    apiKey,
    model: env.KOOKR_LLM_MODEL?.trim() || OPENROUTER_MODEL,
    baseUrl: env.KOOKR_LLM_BASE_URL?.trim() || OPENROUTER_BASE_URL,
    httpReferer,
    appTitle,
    extraHeaders: { 'X-Title': appTitle ?? 'Kookr', ...(httpReferer ? { 'HTTP-Referer': httpReferer } : {}) },
  };
}

export interface LucyLiveConfig {
  earsUrl: string;
  brain: LucyLiveBrain;
  ttsUrl: string;
}

export type LucyLiveConfigResult =
  | { ok: true; config: LucyLiveConfig }
  | { ok: false; reason: string };

export function resolveLucyLiveConfig(
  env: Record<string, string | undefined>,
  ttsUrl: string | undefined,
): LucyLiveConfigResult {
  const missing: string[] = [];
  const earsUrl = env.KOOKR_LUCY_EARS_URL?.trim();
  if (!earsUrl) missing.push('the speech recogniser (set KOOKR_LUCY_EARS=true to let Kookr run it, or KOOKR_LUCY_EARS_URL for one you run; see lucy-ears/docker-compose.yml)');
  const brain = resolveLucyLiveBrain(env);
  if (!brain) missing.push(`the helper model (${MISSING_KEY_HINT[namedService(env) ?? 'either']})`);
  if (!ttsUrl) missing.push('the speech service (enable KOOKR_TTS or set KOOKR_TTS_URL)');
  if (!earsUrl || !brain || !ttsUrl) return { ok: false, reason: `Lucy live needs ${missing.join('; ')}.` };
  return { ok: true, config: { earsUrl, brain, ttsUrl } };
}

/**
 * The start-up warning for a recogniser that is not on this machine, or undefined when it is.
 * The recogniser hears the microphone, so a non-loopback `KOOKR_LUCY_EARS_URL` sends the
 * operator's voice over the network. That can be intended (a GPU box on the LAN), so this only
 * warns; Lucy live still switches on.
 */
export function earsUrlWarning(earsUrl: string): string | undefined {
  let host: string;
  try {
    host = new URL(earsUrl).hostname.toLowerCase();
  } catch {
    return 'KOOKR_LUCY_EARS_URL could not be read as a URL, so Kookr cannot check that your voice stays on this machine.';
  }
  if (isLoopbackHost(host)) return undefined;
  return `KOOKR_LUCY_EARS_URL points at ${host}, which is not this machine: what you say to Lucy live is sent there over the network. Use a loopback address (127.0.0.1) to keep the audio on this machine.`;
}

function isLoopbackHost(host: string): boolean {
  // WHATWG URL keeps the brackets around an IPv6 host and normalises IPv4 forms (127.1 -> 127.0.0.1).
  return host === 'localhost' || host === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** `bargeInConfirmation` says whether the server can confirm interruptions with Silero (see the contract). */
export function lucyLiveStatusOf(result: LucyLiveConfigResult, bargeInConfirmation?: 'silero' | 'off'): LucyLiveStatus {
  if (!result.ok) return { available: false, reason: result.reason };
  return bargeInConfirmation ? { available: true, bargeInConfirmation } : { available: true };
}
