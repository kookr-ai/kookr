import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { MAX_BREAKER_INCIDENTS, type BreakerIncident } from '../shared/contracts/runtime-breakers.js';
import { createGuardedEventsStore } from './guarded-events-store.js';
import { createRuntimeBreakersStore } from './runtime-breakers-store.js';

const SECRET_TOKEN = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_'); // pragma: allowlist secret

function makeIncident(overrides: Partial<BreakerIncident> = {}): BreakerIncident {
  return {
    id: 'inc-1',
    targetId: 'sched-1',
    targetName: `Nightly Scout ${SECRET_TOKEN}`,
    reason: 'hard_cap_usd',
    softWarning: true,
    dryRun: false,
    enforcedPause: true,
    spendUsd: 15,
    p90Usd: 6,
    hardCapUsd: 15,
    identicalErrorCount: 0,
    cpuPercent: 30,
    auditRef: 'audit-0001',
    trippedAtIso: '2026-12-30T00:00:00.000Z',
    timeline: [
      {
        id: 'step-1',
        timestampIso: '2026-12-30T00:00:00.000Z',
        label: `Trip token=${SECRET_TOKEN}`,
        detail: `Bearer ${SECRET_TOKEN}`,
        severity: 'critical',
      },
    ],
    ...overrides,
  };
}

let dir: string;
let file: string;
let auditFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'runtime-breakers-store-'));
  file = join(dir, 'runtime-breakers.json');
  auditFile = join(dir, 'guarded-events.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('runtime-breakers-store', () => {
  test('defaults dryRun=true, scrubs secrets, enforces preview-before-resume, and persists capOverridesUsd', async () => {
    const guardedEvents = createGuardedEventsStore({ filePath: auditFile, warn: () => {} });
    const store = createRuntimeBreakersStore({ filePath: file, guardedEvents, warn: () => {} });

    expect(store.getState().dryRun).toBe(true);
    const modeRes = await store.setDryRun(false);
    expect(modeRes.state.dryRun).toBe(false);
    expect(modeRes.event?.source).toBe('breaker');
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const incRes = await store.recordIncident({ incident: makeIncident() });
    expect(incRes.duplicate).toBe(false);
    expect(incRes.state.pausedScheduleIds['sched-1']?.reason).toBe('hard_cap_usd');
    expect(readFileSync(file, 'utf-8')).not.toContain(SECRET_TOKEN);

    // Fail-closed: cannot resume paused target before preview.
    expect(await store.resumeTarget('sched-1', { capBumpUsd: 5 })).toEqual({ ok: false, reason: 'preview_required' });
    expect(await store.previewIncident('missing')).toEqual({ ok: false, reason: 'not_found' });

    const preview = await store.previewIncident('inc-1', { capBumpUsd: 5 });
    expect(preview.ok).toBe(true);

    const resumed = await store.resumeTarget('sched-1', { capBumpUsd: 5, incidentId: 'inc-1' });
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) throw new Error('expected ok');
    expect(resumed.state.pausedScheduleIds['sched-1']).toBeUndefined();
    expect(resumed.state.capOverridesUsd['sched-1']).toBe(5);

    // Reload and confirm persistence + breaker audit events.
    const reloaded = createRuntimeBreakersStore({ filePath: file, guardedEvents, warn: () => {} });
    expect(reloaded.getState().dryRun).toBe(false);
    expect(reloaded.getState().capOverridesUsd['sched-1']).toBe(5);
    expect(guardedEvents.list({ source: 'breaker' })).toHaveLength(4);
  });

  test('fails closed when paused incident rotates past 50-item cap and quarantines corrupt JSON', async () => {
    const store = createRuntimeBreakersStore({ filePath: file, warn: () => {} });
    await store.recordIncident({ incident: makeIncident({ id: 'inc-old', targetId: 'sched-old' }) });
    for (let i = 0; i < MAX_BREAKER_INCIDENTS; i += 1) {
      await store.recordIncident({
        incident: makeIncident({
          id: `inc-fill-${i}`,
          targetId: `sched-fill-${i}`,
          enforcedPause: false,
          dryRun: true,
        }),
      });
    }
    expect(store.getState().incidents).toHaveLength(MAX_BREAKER_INCIDENTS);
    expect(store.getState().pausedScheduleIds['sched-old']).toBeTruthy();
    expect(await store.resumeTarget('sched-old', { capBumpUsd: 5 })).toEqual({ ok: false, reason: 'preview_required' });

    // Corrupt file quarantine on first save.
    const corruptPath = join(dir, 'corrupt.json');
    writeFileSync(corruptPath, '{nope');
    const corruptStore = createRuntimeBreakersStore({ filePath: corruptPath, warn: () => {} });
    expect(corruptStore.getState().dryRun).toBe(true);
    await corruptStore.setDryRun(false);
    expect(readdirSync(dir).filter((n) => n.startsWith('corrupt.json.corrupt-'))).toHaveLength(1);

    // Unreadable file rejects writes.
    const unreadable = join(dir, 'unreadable.json');
    mkdirSync(unreadable);
    const badStore = createRuntimeBreakersStore({ filePath: unreadable, warn: () => {} });
    await expect(badStore.setDryRun(false)).rejects.toThrow(/cannot be read/);
  });

  test('rejects prototype keys (toString/hasOwnProperty) from bypassing preview gate and does not re-insert rotated duplicate incidents', async () => {
    const guardedEvents = createGuardedEventsStore({ filePath: auditFile, warn: () => {} });
    const store = createRuntimeBreakersStore({ filePath: file, guardedEvents, warn: () => {} });

    await store.recordIncident({
      incident: makeIncident({ id: 'inc-rot', targetId: 'sched-rot' }),
      idempotencyKey: 'dup-rotated-key',
    });
    expect(await store.resumeTarget('sched-rot', { incidentId: 'toString' })).toEqual({ ok: false, reason: 'preview_required' });
    expect(await store.resumeTarget('sched-rot', { incidentId: 'hasOwnProperty' })).toEqual({ ok: false, reason: 'preview_required' });

    // Rotate inc-rot out of the 50-item ring buffer.
    for (let i = 0; i < MAX_BREAKER_INCIDENTS; i += 1) {
      await store.recordIncident({
        incident: makeIncident({
          id: `inc-pad-${i}`,
          targetId: `sched-pad-${i}`,
          auditRef: `audit-pad-${i}`,
          enforcedPause: false,
          dryRun: true,
        }),
        idempotencyKey: `pad-key-${i}`,
      });
    }
    expect(store.getState().incidents.some((item) => item.id === 'inc-rot')).toBe(false);

    // Re-sending the same idempotencyKey must report duplicate: true and NOT re-insert inc-rot.
    const dupRes = await store.recordIncident({
      incident: makeIncident({ id: 'inc-rot', targetId: 'sched-rot' }),
      idempotencyKey: 'dup-rotated-key',
    });
    expect(dupRes.duplicate).toBe(true);
    expect(dupRes.incident).toBeNull();
    expect(store.getState().incidents.some((item) => item.id === 'inc-rot')).toBe(false);
  });
});
