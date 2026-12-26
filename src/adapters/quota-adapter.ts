import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

import type { QuotaStatus, QuotaWindow } from '../core/quota-types.js';
import { redactSecrets } from '../core/redact-secrets.js';

/** Poller status for diagnostics. */
export type PollerState = 'idle' | 'polling' | 'healthy' | 'backoff' | 'auth_failed' | 'disabled';

function defaultCredentialsPath(): string {
  return join(homedir(), '.claude', '.credentials.json');
}

/** Cap for the operator-visible lastError on GET /api/health (issue #3312). */
export const QUOTA_POLLER_LAST_ERROR_MAX_CHARS = 500;

/**
 * Secret-free quota-poller projection for GET `/api/health` (issue #3312).
 *
 * Distinguishes a poller that is healthy from one that is backing off,
 * auth-failed, or disabled — health previously only showed utilization from
 * the last *successful* snapshot, so an hours-long auth failure looked the
 * same as "never polled."
 */
export interface QuotaPollerHealthSnapshot {
  state: PollerState;
  lastError: string | null;
  currentIntervalMs: number;
  consecutiveFailures: number;
}

/**
 * Strip credential paths and known secret patterns from a poller lastError
 * before it leaves the process on `/api/health`. Node `ENOENT` messages
 * include the credentials file path; the health block must not.
 */
export function sanitizeQuotaPollerLastError(
  message: string | null,
  credentialsPath?: string,
): string | null {
  if (message === null) return null;
  const defaultPath = defaultCredentialsPath();
  const customPath = credentialsPath?.trim();
  let out = message;
  if (customPath) {
    out = out.split(customPath).join('<credentials>');
  }
  if (customPath !== defaultPath) {
    out = out.split(defaultPath).join('<credentials>');
  }
  const home = homedir();
  // Skip a one-character home (e.g. "/") so we do not rewrite every slash.
  if (home.length > 1) {
    out = out.split(home).join('~');
  }
  out = redactSecrets(out).replace(/\s+/g, ' ').trim();
  if (out.length > QUOTA_POLLER_LAST_ERROR_MAX_CHARS) {
    return `${out.slice(0, QUOTA_POLLER_LAST_ERROR_MAX_CHARS - 3)}...`;
  }
  return out.length > 0 ? out : null;
}

interface CredentialsFile {
  claudeAiOauth?: {
    accessToken?: string;
    subscriptionType?: string;
    rateLimitTier?: string;
  };
}

// OAuth usage endpoint (undocumented but functional)
const USAGE_API = 'https://api.anthropic.com/api/oauth/usage';
const BETA_HEADER = 'oauth-2025-04-20';

// Bound each usage fetch so a hung request cannot silently stall the poll loop.
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

/**
 * Resolve the per-request usage-fetch timeout, overridable via
 * `KOOKR_QUOTA_FETCH_TIMEOUT_MS`. Falls back to the default on absent or
 * invalid (non-positive, non-integer) values, matching the `isPositiveInteger`
 * config-preflight constraint and the documented "positive integer ms" contract.
 */
export function readQuotaFetchTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.KOOKR_QUOTA_FETCH_TIMEOUT_MS?.trim();
  if (raw === undefined || raw === '') return DEFAULT_FETCH_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_FETCH_TIMEOUT_MS;
}

/**
 * QuotaAdapter polls the Anthropic OAuth usage endpoint for quota utilization.
 * Read-only credential access — never attempts token refresh.
 */
/** A usage response whose body was already consumed under the fetch deadline. */
interface UsageFetchResult {
  response: Response;
  body: { kind: 'json'; value: unknown } | { kind: 'invalid-json' } | { kind: 'unread' };
}

export class QuotaAdapter {
  private latest: QuotaStatus | null = null;
  private state: PollerState = 'idle';
  private consecutiveFailures = 0;
  private consecutiveSuccesses = 0;
  private baseIntervalMs: number;
  private currentIntervalMs: number;
  private maxBackoffMs = 1_800_000; // 30 minutes — the usage endpoint can stay 429'd for a long time
  private lastError: string | null = null;
  private credentialsMtimeMs: number | null = null;
  private lastAttemptedToken: string | null = null;
  private fetchTimeoutMs: number;
  private credentialsPath: string;

  constructor(
    intervalMs = 120_000,
    fetchTimeoutMs = readQuotaFetchTimeoutMs(),
    credentialsPath?: string,
  ) {
    this.baseIntervalMs = intervalMs;
    this.currentIntervalMs = intervalMs;
    this.fetchTimeoutMs = fetchTimeoutMs;
    this.credentialsPath = credentialsPath?.trim() || defaultCredentialsPath();
  }

  /**
   * Fetch the usage endpoint with a bounded deadline that covers the body
   * read too. On timeout the AbortController aborts the request (or the body
   * stream), so the promise rejects into the caller's normal failure/backoff
   * path: the poll always settles, even when the server sends headers and
   * then stalls the body (issue #4357). A 2xx body is read here, under the
   * deadline; any other body is cancelled unread so the socket is released.
   */
  private async fetchUsage(token: string): Promise<UsageFetchResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.fetchTimeoutMs);
    try {
      const response = await fetch(USAGE_API, {
        headers: {
          'Authorization': `Bearer ${token}`,
          'anthropic-beta': BETA_HEADER,
          'Content-Type': 'application/json',
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return { response, body: { kind: 'unread' } };
      }
      try {
        return { response, body: { kind: 'json', value: await response.json() as unknown } };
      } catch (err) {
        // A deadline hit mid-body is a network failure, not bad JSON.
        if (controller.signal.aborted) throw err;
        return { response, body: { kind: 'invalid-json' } };
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** Get the latest quota snapshot (may be null if never polled or all polls failed). */
  getLatest(): QuotaStatus | null {
    return this.latest;
  }

  /**
   * Live headroom snapshot for launch admission (issue #1894 / #1699 WS1.2).
   *
   * Forces a poll of the Anthropic OAuth usage endpoint and returns the
   * resulting snapshot **only when the live poll succeeded**. Never returns a
   * stale {@link getLatest} snapshot: if the poll fails (auth, network, 429,
   * missing credentials), returns `null` so the admission gate can fail-open
   * rather than deny/admit on outdated data.
   *
   * Display paths should keep using {@link getLatest} + the lifecycle timer
   * poller; only launch gating should call this.
   */
  async getLiveHeadroom(): Promise<QuotaStatus | null> {
    const updated = await this.poll();
    if (!updated || !this.latest) return null;
    return this.latest;
  }

  /** Get the current poller state for diagnostics. */
  getState(): PollerState {
    return this.state;
  }

  /** Get the last error message. */
  getLastError(): string | null {
    return this.lastError;
  }

  /** Get the current effective polling interval in ms. */
  getCurrentIntervalMs(): number {
    return this.currentIntervalMs;
  }

  /**
   * Secret-free poller diagnostics for GET `/api/health` (issue #3312).
   * Cheap in-memory read; never touches disk or the usage endpoint.
   */
  getHealthSnapshot(): QuotaPollerHealthSnapshot {
    return {
      state: this.state,
      lastError: sanitizeQuotaPollerLastError(this.lastError, this.credentialsPath),
      currentIntervalMs: this.currentIntervalMs,
      consecutiveFailures: this.consecutiveFailures,
    };
  }

  /**
   * Poll the OAuth usage endpoint once. Call this from a lifecycle timer.
   * Returns true if quota data was updated.
   */
  async poll(): Promise<boolean> {
    let token: string | null;
    try {
      if (this.state === 'disabled' || this.state === 'auth_failed') {
        const recoveredToken = await this.readChangedAccessToken();
        // Stay dormant until the credentials file contains a genuinely new token.
        if (!recoveredToken || recoveredToken === this.lastAttemptedToken) return false;
        token = recoveredToken;
      } else {
        token = await this.readAccessToken();
      }
    } catch (err) {
      this.state = 'disabled';
      this.lastError = `Cannot read credentials: ${err instanceof Error ? err.message : String(err)}`;
      console.warn(`[quota] ${this.lastError}`);
      return false;
    }

    if (!token) {
      this.state = 'disabled';
      this.lastError = 'No OAuth access token found in credentials file';
      console.warn(`[quota] ${this.lastError}`);
      return false;
    }

    this.state = 'polling';

    try {
      this.lastAttemptedToken = token;
      const { response, body } = await this.fetchUsage(token);

      if (response.status === 401) {
        // Token expired — try re-reading (Claude Code may have refreshed it)
        const refreshedToken = await this.readAccessToken();
        if (refreshedToken && refreshedToken !== token) {
          // Token was refreshed, retry once
          this.lastAttemptedToken = refreshedToken;
          const retry = await this.fetchUsage(refreshedToken);
          if (retry.response.status === 401) {
            return this.handleAuthFailure('OAuth token expired and re-read failed');
          }
          return this.handleResponse(retry);
        }
        return this.handleAuthFailure('OAuth token expired');
      }

      if (response.status === 429) {
        this.consecutiveFailures++;
        this.consecutiveSuccesses = 0;
        // Respect retry-after header if present, otherwise double the interval
        const retryAfter = response.headers.get('retry-after');
        if (retryAfter) {
          const retrySeconds = parseInt(retryAfter, 10);
          if (!isNaN(retrySeconds) && retrySeconds > 0) {
            this.currentIntervalMs = Math.max(retrySeconds * 1000, this.currentIntervalMs);
          }
        } else {
          this.doublePollInterval();
        }
        this.state = 'backoff';
        this.lastError = `Rate limited (429). Next retry in ${Math.round(this.currentIntervalMs / 1000)}s`;
        console.warn(`[quota] ${this.lastError}`);
        return false;
      }

      return this.handleResponse({ response, body });
    } catch (err) {
      this.consecutiveFailures++;
      this.consecutiveSuccesses = 0;
      this.doublePollInterval();
      this.state = 'backoff';
      this.lastError = `Network error: ${err instanceof Error ? err.message : String(err)}. Next retry in ${Math.round(this.currentIntervalMs / 1000)}s`;
      console.warn(`[quota] ${this.lastError}`);
      return false;
    }
  }

  private async handleResponse({ response, body: read }: UsageFetchResult): Promise<boolean> {
    if (!response.ok) {
      this.consecutiveFailures++;
      this.consecutiveSuccesses = 0;
      this.doublePollInterval();
      this.state = 'backoff';
      this.lastError = `HTTP ${response.status}`;
      console.warn(`[quota] Unexpected response: ${response.status}`);
      return false;
    }

    if (read.kind !== 'json') {
      this.consecutiveFailures++;
      this.consecutiveSuccesses = 0;
      this.doublePollInterval();
      this.state = 'backoff';
      this.lastError = 'Invalid JSON response';
      console.warn('[quota] Invalid JSON in usage response');
      return false;
    }
    const body = read.value;

    // Schema validation: expect an object with five_hour and/or seven_day
    if (!body || typeof body !== 'object') {
      this.consecutiveFailures++;
      this.consecutiveSuccesses = 0;
      this.doublePollInterval();
      this.state = 'backoff';
      this.lastError = 'Unexpected response shape';
      console.warn('[quota] Unexpected response shape');
      return false;
    }

    const data = body as Record<string, unknown>;

    const fiveHour = this.parseWindow(data['five_hour']);
    const sevenDay = this.parseWindow(data['seven_day']);

    this.latest = {
      fiveHour,
      sevenDay,
      updatedAt: Date.now(),
    };

    this.consecutiveSuccesses++;
    this.consecutiveFailures = 0;
    this.state = 'healthy';
    this.lastError = null;

    // Decay backoff after 3 consecutive successes
    if (this.consecutiveSuccesses >= 3 && this.currentIntervalMs > this.baseIntervalMs) {
      this.currentIntervalMs = this.baseIntervalMs;
    }

    return true;
  }

  private parseWindow(raw: unknown): QuotaWindow | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    const utilization = obj['utilization'];
    const resetsAt = obj['resets_at'];
    if (typeof utilization !== 'number' || !Number.isFinite(utilization) || typeof resetsAt !== 'string') return null;
    return { utilization, resetsAt };
  }

  private handleAuthFailure(message: string): false {
    this.consecutiveFailures++;
    this.consecutiveSuccesses = 0;
    this.doublePollInterval();
    this.state = 'auth_failed';
    this.lastError = message;
    console.warn(`[quota] ${this.lastError}`);
    return false;
  }

  /** Double the poll interval, capped at {@link maxBackoffMs} (30 minutes). */
  private doublePollInterval(): void {
    this.currentIntervalMs = Math.min(
      this.currentIntervalMs * 2,
      this.maxBackoffMs,
    );
  }

  private async readChangedAccessToken(): Promise<string | null> {
    const credentialsStat = await stat(this.credentialsPath);
    if (credentialsStat.mtimeMs === this.credentialsMtimeMs) return null;
    return this.readAccessToken(credentialsStat.mtimeMs);
  }

  private async readAccessToken(knownMtimeMs?: number): Promise<string | null> {
    const mtimeMs = knownMtimeMs ?? (await stat(this.credentialsPath)).mtimeMs;
    const content = await readFile(this.credentialsPath, 'utf-8');
    const creds = JSON.parse(content) as CredentialsFile;
    this.credentialsMtimeMs = mtimeMs;
    return creds.claudeAiOauth?.accessToken ?? null;
  }
}
