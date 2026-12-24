import { describe, expect, test, vi } from 'vitest';
import type { PreflightResult } from '../adapters/agent-adapter.js';
import { AgentAvailabilityService } from './agent-availability.js';

const timedOut: Extract<PreflightResult, { kind: 'absent' }> = {
  kind: 'absent',
  reason: 'binary "agy" timed out responding to probe',
  cause: 'timeout',
  configuredVia: 'default',
  envVarName: 'KOOKR_AGY_BIN',
};

describe('AgentAvailabilityService.ensureAvailable', () => {
  test('a slow on-demand re-probe does not hold the caller past onDemandMaxWaitMs, and still registers the agent', async () => {
    let finishProbe!: (result: PreflightResult) => void;
    const probe = vi.fn(() => new Promise<PreflightResult>((resolve) => { finishProbe = resolve; }));
    const register = vi.fn();
    const service = new AgentAvailabilityService({
      logger: { log: () => {}, warn: () => {} },
      retryDelaysMs: [3_600_000],
      onDemandMinIntervalMs: 0,
      onDemandMaxWaitMs: 20,
      resolveOnPath: async (bin) => `/usr/local/bin/${bin}`,
    });
    service.defer({ agentType: 'agy-cli', binary: 'agy', probe, register }, timedOut);

    const started = Date.now();
    const entry = await service.ensureAvailable('agy-cli');
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(entry).toMatchObject({ status: 'unavailable', reason: timedOut.reason });
    // The check is still running, so no next scheduled time is reported.
    expect(entry?.nextCheckAt).toBeUndefined();
    expect(register).not.toHaveBeenCalled();

    // The binary answers after the caller gave up waiting: the background check registers it.
    finishProbe({ kind: 'ok', resolvedPath: 'agy', version: '1.5.23' });
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(1));
    expect(service.snapshot().find((e) => e.agentType === 'agy-cli')).toMatchObject({ status: 'available' });
    // A later call joins nothing and spawns nothing more.
    await service.ensureAvailable('agy-cli');
    expect(probe).toHaveBeenCalledTimes(1);
    service.stop();
  });

  test('concurrent launches share one probe', async () => {
    const probe = vi.fn(async (): Promise<PreflightResult> => timedOut);
    const service = new AgentAvailabilityService({
      logger: { log: () => {}, warn: () => {} },
      retryDelaysMs: [3_600_000],
      onDemandMinIntervalMs: 60_000,
      resolveOnPath: async (bin) => bin,
    });
    service.defer({ agentType: 'agy-cli', binary: 'agy', probe, register: vi.fn() }, timedOut);
    // The startup failure counts as the last check, so a burst right after it spawns nothing.
    await Promise.all([service.ensureAvailable('agy-cli'), service.ensureAvailable('agy-cli')]);
    expect(probe).not.toHaveBeenCalled();
    service.stop();
  });
});
