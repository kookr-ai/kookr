import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { homedir } from 'node:os';
import {
  QuotaAdapter,
  QUOTA_POLLER_LAST_ERROR_MAX_CHARS,
  readQuotaFetchTimeoutMs,
  sanitizeQuotaPollerLastError,
} from './quota-adapter.js';
import { startStalledBodyServer } from '../test-utils/stalled-body-server.js';

// Mock fetch and fs
vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(),
  stat: vi.fn(),
}));

import { readFile, stat } from 'node:fs/promises';
const mockReadFile = vi.mocked(readFile);
const mockStat = vi.mocked(stat);

describe('QuotaAdapter', () => {
  let adapter: QuotaAdapter;

  beforeEach(() => {
    adapter = new QuotaAdapter(120_000);
    vi.restoreAllMocks();
    vi.clearAllMocks();
    mockStat.mockResolvedValue({ mtimeMs: 1 } as Awaited<ReturnType<typeof stat>>);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('initial state is idle with no data', () => {
    expect(adapter.getState()).toBe('idle');
    expect(adapter.getLatest()).toBeNull();
    expect(adapter.getLastError()).toBeNull();
    expect(adapter.getHealthSnapshot()).toEqual({
      state: 'idle',
      lastError: null,
      currentIntervalMs: 120_000,
      consecutiveFailures: 0,
    });
  });

  test('poll succeeds with valid response', async () => {
    mockReadFile.mockResolvedValue(JSON.stringify({
      claudeAiOauth: { accessToken: 'test-token' },
    }));

    const mockResponse = {
      ok: true,
      status: 200,
      json: async () => ({
        five_hour: { utilization: 67.0, resets_at: '2026-03-30T22:59:59+00:00' },
        seven_day: { utilization: 8.0, resets_at: '2026-04-06T19:00:00+00:00' },
      }),
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mockResponse));

    const changed = await adapter.poll();

    expect(changed).toBe(true);
    expect(adapter.getState()).toBe('healthy');

    const quota = adapter.getLatest();
    expect(quota).not.toBeNull();
    expect(quota!.fiveHour).toEqual({ utilization: 67.0, resetsAt: '2026-03-30T22:59:59+00:00' });
    expect(quota!.sevenDay).toEqual({ utilization: 8.0, resetsAt: '2026-04-06T19:00:00+00:00' });
    expect(quota!.updatedAt).toBeGreaterThan(0);
  });

  test('poll handles 429 with backoff', async () => {
    mockReadFile.mockResolvedValue(JSON.stringify({
      claudeAiOauth: { accessToken: 'test-token' },
    }));

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      headers: new Headers(),
    }));

    const changed = await adapter.poll();

    expect(changed).toBe(false);
    expect(adapter.getState()).toBe('backoff');
    expect(adapter.getCurrentIntervalMs()).toBe(240_000); // doubled from 120s
    expect(adapter.getLastError()).toContain('Rate limited');
  });

  test('poll handles 401 as auth_failed', async () => {
    mockReadFile.mockResolvedValue(JSON.stringify({
      claudeAiOauth: { accessToken: 'expired-token' },
    }));

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
    }));

    const changed = await adapter.poll();

    expect(changed).toBe(false);
    expect(adapter.getState()).toBe('auth_failed');
  });

  test('poll handles missing credentials file', async () => {
    mockReadFile.mockRejectedValue(new Error('ENOENT'));

    const changed = await adapter.poll();

    expect(changed).toBe(false);
    expect(adapter.getState()).toBe('disabled');
    expect(adapter.getLastError()).toContain('Cannot read credentials');
  });

  test('poll handles missing access token', async () => {
    mockReadFile.mockResolvedValue(JSON.stringify({ claudeAiOauth: {} }));

    const changed = await adapter.poll();

    expect(changed).toBe(false);
    expect(adapter.getState()).toBe('disabled');
    expect(adapter.getLastError()).toContain('No OAuth access token');
  });

  test('poll handles invalid JSON response', async () => {
    mockReadFile.mockResolvedValue(JSON.stringify({
      claudeAiOauth: { accessToken: 'test-token' },
    }));

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => { throw new SyntaxError('bad json'); },
    }));

    const changed = await adapter.poll();

    expect(changed).toBe(false);
    expect(adapter.getState()).toBe('backoff');
    expect(adapter.getLastError()).toBe('Invalid JSON response');
    expect(adapter.getCurrentIntervalMs()).toBe(240_000); // doubled from 120s
  });

  test('poll handles null quota windows gracefully', async () => {
    mockReadFile.mockResolvedValue(JSON.stringify({
      claudeAiOauth: { accessToken: 'test-token' },
    }));

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        five_hour: null,
        seven_day: null,
      }),
    }));

    const changed = await adapter.poll();

    expect(changed).toBe(true);
    expect(adapter.getState()).toBe('healthy');
    expect(adapter.getLastError()).toBeNull();
    const quota = adapter.getLatest();
    expect(quota!.fiveHour).toBeNull();
    expect(quota!.sevenDay).toBeNull();
    expect(quota!.updatedAt).toBeGreaterThan(0);
  });

  test.each([NaN, Infinity, -Infinity])('poll drops quota windows with non-finite utilization (%s)', async (badUtil) => {
    mockReadFile.mockResolvedValue(JSON.stringify({
      claudeAiOauth: { accessToken: 'test-token' },
    }));

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        five_hour: { utilization: badUtil, resets_at: '2026-03-30T22:59:59+00:00' },
        seven_day: { utilization: 18, resets_at: '2026-04-06T19:00:00+00:00' },
      }),
    }));

    expect(await adapter.poll()).toBe(true);
    expect(adapter.getLatest()?.fiveHour).toBeNull();
    expect(adapter.getLatest()?.sevenDay).toEqual({ utilization: 18, resetsAt: '2026-04-06T19:00:00+00:00' });
  });

  test('mid-write JSON parse error does not pin credentialsMtimeMs so next poll at same mtime recovers', async () => {
    mockStat.mockResolvedValue({ mtimeMs: 12345 } as Awaited<ReturnType<typeof stat>>);
    mockReadFile
      .mockResolvedValueOnce('{"claudeAiOauth":') // truncated mid-write JSON
      .mockResolvedValueOnce(JSON.stringify({ claudeAiOauth: { accessToken: 'recovered-token' } }));
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        five_hour: { utilization: 33, resets_at: '2026-07-19T18:00:00Z' },
      }),
    });
    vi.stubGlobal('fetch', mockFetch);

    // First poll hits SyntaxError while parsing truncated credentials file.
    expect(await adapter.poll()).toBe(false);
    expect(adapter.getState()).toBe('disabled');

    // Next poll sees the exact same mtimeMs — must still re-read and recover.
    expect(await adapter.poll()).toBe(true);
    expect(adapter.getState()).toBe('healthy');
    expect(adapter.getLatest()?.fiveHour?.utilization).toBe(33);
    expect(mockReadFile).toHaveBeenCalledTimes(2);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test('poll respects retry-after header on 429', async () => {
    mockReadFile.mockResolvedValue(JSON.stringify({
      claudeAiOauth: { accessToken: 'test-token' },
    }));

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      headers: new Headers({ 'retry-after': '900' }),
    }));

    await adapter.poll();

    expect(adapter.getState()).toBe('backoff');
    expect(adapter.getCurrentIntervalMs()).toBe(900_000); // 900s from header
  });

  test('auth_failed recovers after the credentials token changes', async () => {
    // First: put into auth_failed state
    mockReadFile
      .mockResolvedValueOnce(JSON.stringify({ claudeAiOauth: { accessToken: 'expired' } }))
      .mockResolvedValueOnce(JSON.stringify({ claudeAiOauth: { accessToken: 'expired' } }))
      .mockResolvedValueOnce(JSON.stringify({ claudeAiOauth: { accessToken: 'fresh' } }));
    const mockFetch = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          five_hour: { utilization: 25, resets_at: '2026-07-19T18:00:00Z' },
        }),
      });
    vi.stubGlobal('fetch', mockFetch);
    await adapter.poll();
    expect(adapter.getState()).toBe('auth_failed');

    mockStat.mockResolvedValue({ mtimeMs: 2 } as Awaited<ReturnType<typeof stat>>);
    const changed = await adapter.poll();

    expect(changed).toBe(true);
    expect(adapter.getState()).toBe('healthy');
    expect(adapter.getLatest()?.fiveHour?.utilization).toBe(25);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch).toHaveBeenNthCalledWith(2, expect.any(String), expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer fresh' }),
    }));
  });

  test('auth_failed does not retry an unchanged invalid credential', async () => {
    mockReadFile.mockResolvedValue(JSON.stringify({
      claudeAiOauth: { accessToken: 'expired' },
    }));
    const mockFetch = vi.fn().mockResolvedValue({ ok: false, status: 401 });
    vi.stubGlobal('fetch', mockFetch);

    await adapter.poll();
    expect(adapter.getState()).toBe('auth_failed');
    expect(adapter.getCurrentIntervalMs()).toBe(240_000);

    await adapter.poll();

    expect(mockStat).toHaveBeenCalledTimes(3);
    expect(mockReadFile).toHaveBeenCalledTimes(2);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test('auth_failed backs off again when a changed credential is still invalid', async () => {
    mockReadFile
      .mockResolvedValueOnce(JSON.stringify({ claudeAiOauth: { accessToken: 'expired' } }))
      .mockResolvedValueOnce(JSON.stringify({ claudeAiOauth: { accessToken: 'expired' } }))
      .mockResolvedValueOnce(JSON.stringify({ claudeAiOauth: { accessToken: 'also-invalid' } }))
      .mockResolvedValueOnce(JSON.stringify({ claudeAiOauth: { accessToken: 'also-invalid' } }));
    const mockFetch = vi.fn().mockResolvedValue({ ok: false, status: 401 });
    vi.stubGlobal('fetch', mockFetch);

    await adapter.poll();
    mockStat.mockResolvedValue({ mtimeMs: 2 } as Awaited<ReturnType<typeof stat>>);
    await adapter.poll();

    expect(adapter.getState()).toBe('auth_failed');
    expect(adapter.getCurrentIntervalMs()).toBe(480_000);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  test('disabled recovers when the credentials file appears', async () => {
    mockStat
      .mockRejectedValueOnce(new Error('ENOENT'))
      .mockRejectedValueOnce(new Error('ENOENT'))
      .mockResolvedValue({ mtimeMs: 1 } as Awaited<ReturnType<typeof stat>>);
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ seven_day: { utilization: 10, resets_at: '2026-07-26T00:00:00Z' } }),
    });
    vi.stubGlobal('fetch', mockFetch);

    expect(await adapter.poll()).toBe(false);
    expect(adapter.getState()).toBe('disabled');
    expect(await adapter.poll()).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();

    mockReadFile.mockResolvedValue(JSON.stringify({
      claudeAiOauth: { accessToken: 'new-token' },
    }));
    expect(await adapter.poll()).toBe(true);
    expect(adapter.getState()).toBe('healthy');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer new-token' }),
    }));
  });

  test('backoff decays after 3 consecutive successes', async () => {
    mockReadFile.mockResolvedValue(JSON.stringify({
      claudeAiOauth: { accessToken: 'test-token' },
    }));

    // First: trigger backoff with 429
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 429, headers: new Headers() }));
    await adapter.poll();
    expect(adapter.getCurrentIntervalMs()).toBe(240_000);

    // Then: 3 consecutive successes
    const successResponse = {
      ok: true,
      status: 200,
      json: async () => ({ five_hour: { utilization: 50, resets_at: '2026-01-01T00:00:00Z' } }),
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(successResponse));

    await adapter.poll(); // success 1
    await adapter.poll(); // success 2
    await adapter.poll(); // success 3 — triggers decay

    expect(adapter.getCurrentIntervalMs()).toBe(120_000); // back to base
  });

  test('401 with token refresh retry — both attempts fail', async () => {
    // First readAccessToken returns 'old-token', then 'new-token' on re-read
    mockReadFile
      .mockResolvedValueOnce(JSON.stringify({ claudeAiOauth: { accessToken: 'old-token' } }))
      .mockResolvedValueOnce(JSON.stringify({ claudeAiOauth: { accessToken: 'new-token' } }));

    const mockFetch = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 401 })  // first fetch: 401
      .mockResolvedValueOnce({ ok: false, status: 401 }); // retry with new token: also 401
    vi.stubGlobal('fetch', mockFetch);

    const changed = await adapter.poll();

    expect(changed).toBe(false);
    expect(adapter.getState()).toBe('auth_failed');
    expect(adapter.getLastError()).toContain('re-read failed');
    // Verify both tokens were used
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  test('401 with token refresh that succeeds on retry', async () => {
    // First readAccessToken returns 'expired-token', then 'fresh-token' on re-read
    mockReadFile
      .mockResolvedValueOnce(JSON.stringify({ claudeAiOauth: { accessToken: 'expired-token' } }))
      .mockResolvedValueOnce(JSON.stringify({ claudeAiOauth: { accessToken: 'fresh-token' } }));

    const mockFetch = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 401 })  // first fetch: 401
      .mockResolvedValueOnce({                             // retry with fresh token: 200
        ok: true,
        status: 200,
        json: async () => ({
          five_hour: { utilization: 42.0, resets_at: '2026-03-31T10:00:00+00:00' },
          seven_day: { utilization: 5.0, resets_at: '2026-04-06T00:00:00+00:00' },
        }),
      });
    vi.stubGlobal('fetch', mockFetch);

    const changed = await adapter.poll();

    expect(changed).toBe(true);
    expect(adapter.getState()).toBe('healthy');
    const quota = adapter.getLatest();
    expect(quota).not.toBeNull();
    expect(quota!.fiveHour).toEqual({ utilization: 42.0, resetsAt: '2026-03-31T10:00:00+00:00' });
    expect(quota!.sevenDay).toEqual({ utilization: 5.0, resetsAt: '2026-04-06T00:00:00+00:00' });
  });

  test('network error (fetch rejection) triggers backoff', async () => {
    mockReadFile.mockResolvedValue(JSON.stringify({
      claudeAiOauth: { accessToken: 'test-token' },
    }));

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));

    const changed = await adapter.poll();

    expect(changed).toBe(false);
    expect(adapter.getState()).toBe('backoff');
    expect(adapter.getLastError()).toContain('ECONNREFUSED');
    expect(adapter.getLastError()).toContain('Network error');
    // Interval should have doubled from the base 120s
    expect(adapter.getCurrentIntervalMs()).toBe(240_000);
  });

  test('non-429/401 HTTP error (503) triggers backoff via handleResponse', async () => {
    mockReadFile.mockResolvedValue(JSON.stringify({
      claudeAiOauth: { accessToken: 'test-token' },
    }));

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
    }));

    const changed = await adapter.poll();

    expect(changed).toBe(false);
    expect(adapter.getState()).toBe('backoff');
    expect(adapter.getLastError()).toContain('503');
    expect(adapter.getCurrentIntervalMs()).toBe(240_000); // doubled from 120s
  });

  test('unexpected response shape triggers backoff and doubles the poll interval', async () => {
    mockReadFile.mockResolvedValue(JSON.stringify({
      claudeAiOauth: { accessToken: 'test-token' },
    }));

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => 'not-an-object',
    }));

    const changed = await adapter.poll();

    expect(changed).toBe(false);
    expect(adapter.getState()).toBe('backoff');
    expect(adapter.getLastError()).toBe('Unexpected response shape');
    expect(adapter.getCurrentIntervalMs()).toBe(240_000); // doubled from 120s
  });

  test('poll passes an AbortSignal to fetch', async () => {
    mockReadFile.mockResolvedValue(JSON.stringify({
      claudeAiOauth: { accessToken: 'test-token' },
    }));

    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ five_hour: { utilization: 10, resets_at: '2026-01-01T00:00:00Z' } }),
    });
    vi.stubGlobal('fetch', mockFetch);

    await adapter.poll();

    expect(mockFetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      signal: expect.any(AbortSignal),
    }));
  });

  test.each([200, 503])('a %i response whose body stalls still settles within the deadline (issue #4357)', async (status) => {
    mockReadFile.mockResolvedValue(JSON.stringify({
      claudeAiOauth: { accessToken: 'test-token' },
    }));
    const server = await startStalledBodyServer(status);
    vi.unstubAllGlobals(); // earlier tests leave a fetch mock stubbed
    const realFetch = globalThis.fetch;
    // Redirect the hard-coded usage URL to the local server, keeping real fetch.
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => realFetch(server.url, init));
    try {
      const timedAdapter = new QuotaAdapter(120_000, 100);
      const started = Date.now();
      const changed = await timedAdapter.poll();
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(changed).toBe(false);
      expect(timedAdapter.getState()).toBe('backoff');
      expect(timedAdapter.getLastError()).toMatch(status === 200 ? /Network error/ : /HTTP 503/);
    } finally {
      vi.unstubAllGlobals();
      await server.close();
    }
  });

  test('a fetch that never resolves aborts within the deadline and settles as a failure', async () => {
    vi.useFakeTimers();
    try {
      mockReadFile.mockResolvedValue(JSON.stringify({
        claudeAiOauth: { accessToken: 'test-token' },
      }));

      // Never resolve on its own — only settle when the abort signal fires.
      const mockFetch = vi.fn((_url: string, opts: { signal: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
      );
      vi.stubGlobal('fetch', mockFetch);

      const timedAdapter = new QuotaAdapter(120_000, 1_000);
      const pollPromise = timedAdapter.poll();

      // Before the deadline the poll is still pending.
      let settled = false;
      void pollPromise.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(999);
      expect(settled).toBe(false);

      // Once the deadline elapses the request aborts and the poll settles.
      await vi.advanceTimersByTimeAsync(1);
      const changed = await pollPromise;

      expect(changed).toBe(false);
      expect(timedAdapter.getState()).toBe('backoff');
      expect(timedAdapter.getLastError()).toContain('Network error');
      // Backoff still advanced, so the pollQuota re-arm can proceed.
      expect(timedAdapter.getCurrentIntervalMs()).toBe(240_000);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('readQuotaFetchTimeoutMs', () => {
    test('defaults to 30s when unset', () => {
      expect(readQuotaFetchTimeoutMs({})).toBe(30_000);
    });

    test('honors a valid override (trimmed)', () => {
      expect(readQuotaFetchTimeoutMs({ KOOKR_QUOTA_FETCH_TIMEOUT_MS: ' 5000 ' })).toBe(5_000);
    });

    test('falls back on invalid, non-positive, or non-integer values', () => {
      expect(readQuotaFetchTimeoutMs({ KOOKR_QUOTA_FETCH_TIMEOUT_MS: 'abc' })).toBe(30_000);
      expect(readQuotaFetchTimeoutMs({ KOOKR_QUOTA_FETCH_TIMEOUT_MS: '0' })).toBe(30_000);
      expect(readQuotaFetchTimeoutMs({ KOOKR_QUOTA_FETCH_TIMEOUT_MS: '-1' })).toBe(30_000);
      expect(readQuotaFetchTimeoutMs({ KOOKR_QUOTA_FETCH_TIMEOUT_MS: '' })).toBe(30_000);
      // Non-integer values are rejected to match the documented positive-integer contract.
      expect(readQuotaFetchTimeoutMs({ KOOKR_QUOTA_FETCH_TIMEOUT_MS: '5000.5' })).toBe(30_000);
    });
  });

  describe('getLiveHeadroom (issue #1894)', () => {
    test('returns the fresh snapshot when the live poll succeeds', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({
        claudeAiOauth: { accessToken: 'test-token' },
      }));
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          five_hour: { utilization: 12, resets_at: '2026-08-02T18:00:00Z' },
          seven_day: { utilization: 3, resets_at: '2026-08-09T00:00:00Z' },
        }),
      }));

      const live = await adapter.getLiveHeadroom();

      expect(live).not.toBeNull();
      expect(live!.fiveHour).toEqual({ utilization: 12, resetsAt: '2026-08-02T18:00:00Z' });
      expect(live!.sevenDay).toEqual({ utilization: 3, resetsAt: '2026-08-09T00:00:00Z' });
      // Same object reference as getLatest after a successful live poll.
      expect(live).toBe(adapter.getLatest());
    });

    test('returns null on poll failure — never a stale getLatest() snapshot', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({
        claudeAiOauth: { accessToken: 'test-token' },
      }));
      // Seed a successful poll so getLatest() is non-null (stale snapshot).
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          five_hour: { utilization: 50, resets_at: '2026-08-02T12:00:00Z' },
          seven_day: null,
        }),
      }));
      expect(await adapter.poll()).toBe(true);
      expect(adapter.getLatest()).not.toBeNull();

      // Live poll fails (network) — admission must not see the stale 50%.
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
      const live = await adapter.getLiveHeadroom();

      expect(live).toBeNull();
      // Stale display snapshot remains available for the dashboard.
      expect(adapter.getLatest()?.fiveHour?.utilization).toBe(50);
    });
  });

  describe('getHealthSnapshot (issue #3312)', () => {
    const credentialsPath = join(homedir(), '.claude', '.credentials.json');

    test('auth_failed, backoff, and disabled are distinguishable from healthy', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({
        claudeAiOauth: { accessToken: 'test-token' },
      }));
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          five_hour: { utilization: 10, resets_at: '2026-01-01T00:00:00Z' },
        }),
      }));
      await adapter.poll();
      expect(adapter.getHealthSnapshot()).toMatchObject({
        state: 'healthy',
        lastError: null,
        consecutiveFailures: 0,
      });

      const backoff = new QuotaAdapter(120_000);
      mockReadFile.mockResolvedValue(JSON.stringify({
        claudeAiOauth: { accessToken: 'test-token' },
      }));
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        headers: new Headers(),
      }));
      await backoff.poll();
      expect(backoff.getHealthSnapshot()).toMatchObject({
        state: 'backoff',
        consecutiveFailures: 1,
        currentIntervalMs: 240_000,
      });
      expect(backoff.getHealthSnapshot().lastError).toContain('Rate limited');

      const authFailed = new QuotaAdapter(120_000);
      mockReadFile.mockResolvedValue(JSON.stringify({
        claudeAiOauth: { accessToken: 'expired-token' },
      }));
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 401 }));
      await authFailed.poll();
      expect(authFailed.getHealthSnapshot()).toMatchObject({
        state: 'auth_failed',
        consecutiveFailures: 1,
      });

      const disabled = new QuotaAdapter(120_000);
      mockReadFile.mockRejectedValue(new Error('ENOENT'));
      await disabled.poll();
      expect(disabled.getHealthSnapshot()).toMatchObject({
        state: 'disabled',
        consecutiveFailures: 0,
      });
    });

    test('strips the credentials path from lastError so health stays secret-free', async () => {
      mockReadFile.mockRejectedValue(
        new Error(`ENOENT: no such file or directory, open '${credentialsPath}'`),
      );

      await adapter.poll();
      const snap = adapter.getHealthSnapshot();
      const serialized = JSON.stringify(snap);

      expect(snap.state).toBe('disabled');
      expect(snap.lastError).toContain('Cannot read credentials');
      expect(snap.lastError).not.toContain(credentialsPath);
      expect(serialized).not.toContain(credentialsPath);
      expect(serialized).not.toContain(homedir());
      // Raw diagnostic still keeps the path for local logs.
      expect(adapter.getLastError()).toContain(credentialsPath);
    });

    test('sanitizeQuotaPollerLastError redacts tokens and credential paths', () => {
      const token = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz';
      const raw = `Bearer ${token} at ${credentialsPath}`;
      const sanitized = sanitizeQuotaPollerLastError(raw);
      expect(sanitized).toContain('[REDACTED]');
      expect(sanitized).toContain('<credentials>');
      expect(sanitized).not.toContain(token);
      expect(sanitized).not.toContain(credentialsPath);
      expect(sanitized).not.toContain(homedir());
    });

    test('sanitizeQuotaPollerLastError returns null for null or empty input', () => {
      expect(sanitizeQuotaPollerLastError(null)).toBeNull();
      expect(sanitizeQuotaPollerLastError('   ')).toBeNull();
    });

    test('sanitizeQuotaPollerLastError caps lastError at 500 characters', () => {
      const sanitized = sanitizeQuotaPollerLastError('x'.repeat(600));
      expect(sanitized).not.toBeNull();
      expect(sanitized!.length).toBe(QUOTA_POLLER_LAST_ERROR_MAX_CHARS);
      expect(sanitized!.endsWith('...')).toBe(true);
    });
  });

  describe('credentialsPath override', () => {
    const defaultPath = join(homedir(), '.claude', '.credentials.json');
    const customPath = '/tmp/kookr-e2e-isolated/claude/.credentials.json';

    test('reads stat and credentials from the overridden path instead of ~/.claude/.credentials.json', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({
        claudeAiOauth: { accessToken: 'isolated-token' },
      }));
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          five_hour: { utilization: 15, resets_at: '2026-08-02T18:00:00Z' },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const isolated = new QuotaAdapter(120_000, undefined, customPath);
      expect(await isolated.poll()).toBe(true);

      expect(mockStat).toHaveBeenCalledWith(customPath);
      expect(mockReadFile).toHaveBeenCalledWith(customPath, 'utf-8');
      expect(mockStat).not.toHaveBeenCalledWith(defaultPath);
      expect(mockReadFile).not.toHaveBeenCalledWith(defaultPath, 'utf-8');
    });

    test('stays disabled with no fetch and redacts the custom path from health when missing', async () => {
      mockStat.mockRejectedValue(
        new Error(`ENOENT: no such file or directory, stat '${customPath}'`),
      );
      const mockFetch = vi.fn();
      vi.stubGlobal('fetch', mockFetch);

      const isolated = new QuotaAdapter(120_000, undefined, customPath);
      expect(await isolated.poll()).toBe(false);

      expect(isolated.getState()).toBe('disabled');
      expect(isolated.getLatest()).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();

      const snap = isolated.getHealthSnapshot();
      expect(snap.state).toBe('disabled');
      expect(snap.lastError).toContain('<credentials>');
      expect(snap.lastError).not.toContain(customPath);

      // Subsequent polls while disabled go through readChangedAccessToken() and
      // must keep stat-ing customPath rather than falling back to defaultPath.
      expect(await isolated.poll()).toBe(false);
      expect(mockStat).toHaveBeenCalledTimes(2);
      expect(mockStat).toHaveBeenNthCalledWith(1, customPath);
      expect(mockStat).toHaveBeenNthCalledWith(2, customPath);
      expect(mockStat).not.toHaveBeenCalledWith(defaultPath);
      expect(mockFetch).not.toHaveBeenCalled();

      // Recovery from disabled reads the newly appearing customPath only.
      mockStat.mockResolvedValue({ mtimeMs: 42 } as Awaited<ReturnType<typeof stat>>);
      mockReadFile.mockResolvedValue(JSON.stringify({
        claudeAiOauth: { accessToken: 'recovered-isolated-token' },
      }));
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          five_hour: { utilization: 22, resets_at: '2026-08-02T18:00:00Z' },
        }),
      });
      expect(await isolated.poll()).toBe(true);
      expect(isolated.getState()).toBe('healthy');
      expect(mockStat).toHaveBeenNthCalledWith(3, customPath);
      expect(mockReadFile).toHaveBeenCalledWith(customPath, 'utf-8');
      expect(mockStat).not.toHaveBeenCalledWith(defaultPath);
      expect(mockReadFile).not.toHaveBeenCalledWith(defaultPath, 'utf-8');
    });

    test('falls back to the default ~/.claude/.credentials.json path when credentialsPath is blank', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({
        claudeAiOauth: { accessToken: 'default-token' },
      }));
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ five_hour: null, seven_day: null }),
      }));

      const fallback = new QuotaAdapter(120_000, undefined, '   ');
      expect(await fallback.poll()).toBe(true);

      expect(mockStat).toHaveBeenCalledWith(defaultPath);
      expect(mockReadFile).toHaveBeenCalledWith(defaultPath, 'utf-8');
    });
  });
});
