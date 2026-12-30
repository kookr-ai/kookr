import { apiFetch, fetchJson, fetchResult, type ApiResult } from './client.js';

interface RawSettingsResponse {
  ok: boolean;
  status: number;
  body: unknown;
  hasParseError: boolean;
  parseError: unknown;
}

let inFlightSettings: Promise<RawSettingsResponse> | null = null;

function clearInFlightSettings(): void {
  inFlightSettings = null;
}

/**
 * Drop any shared in-flight `GET /api/settings` promise so the next read hits
 * the server. Exported for test isolation.
 */
export function resetSettingsFetchCacheForTests(): void {
  clearInFlightSettings();
}

// Share one in-flight GET across concurrent mount readers (App, DetailPanel,
// LucyTypedInput) while preserving each wrapper's JSON parse semantics.
function loadSettingsRaw(): Promise<RawSettingsResponse> {
  if (inFlightSettings) return inFlightSettings;
  const promise = (async (): Promise<RawSettingsResponse> => {
    const res = await apiFetch('/api/settings');
    try {
      const body = (await res.json()) as unknown;
      return { ok: res.ok, status: res.status, body, hasParseError: false, parseError: undefined };
    } catch (parseError) {
      return { ok: res.ok, status: res.status, body: null, hasParseError: true, parseError };
    }
  })().finally(() => {
    if (inFlightSettings === promise) {
      inFlightSettings = null;
    }
  });
  inFlightSettings = promise;
  return promise;
}

/**
 * GET server settings, parsing the body regardless of status (matching the
 * settings dialog's `fetch().then(r => r.json())`). Callers that must react to
 * a failure use {@link getSettingsSnapshot} instead.
 */
export async function getSettings<T>(): Promise<T> {
  const result = await loadSettingsRaw();
  if (result.hasParseError) throw result.parseError;
  return result.body as T;
}

/**
 * GET server settings as a status envelope for best-effort readers (e.g. the
 * detail panel's reply-snippet hydration) that skip the body on a non-2xx.
 */
export async function getSettingsSnapshot<T>(): Promise<ApiResult<T | null>> {
  const result = await loadSettingsRaw();
  return {
    ok: result.ok,
    status: result.status,
    body: result.hasParseError ? null : (result.body as T | null),
  };
}

/**
 * The Kokoro voice ids the speech service in use says it can speak, read from its health
 * report as the server relays it. Empty when speech is off or unreachable, or when the
 * service does not list them: an older bundled service, or another speech server set with
 * KOOKR_TTS_URL.
 */
export async function getSpeechServiceKokoroVoices(): Promise<string[]> {
  try {
    const { ok, body } = await fetchResult<{ kokoro_voices?: unknown }>('/api/health/tts', { cache: 'no-store' });
    const voices = ok && body && typeof body === 'object' ? body.kokoro_voices : undefined;
    return Array.isArray(voices) ? voices.filter((voice): voice is string => typeof voice === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * PUT updated server settings. Parses the body before inspecting `ok` so the
 * caller can surface the server's `error` on failure or the normalized saved
 * settings on success.
 */
export function saveSettings<T>(updated: unknown): Promise<ApiResult<T>> {
  clearInFlightSettings();
  return fetchJson<T>('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(updated),
  }).finally(clearInFlightSettings);
}
