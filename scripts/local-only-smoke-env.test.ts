import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { readOperationalAlertConfigFromEnv } from '../src/server/config.js';
import { createOperationalAlertEvaluator } from '../src/server/operational-alert-rules.js';
import { OperationalAlertSink } from '../src/server/operational-alert-sink.js';
import {
  DATA_DIRECTORY_DISK_CRITICAL_CODE,
  DATA_DIRECTORY_INODES_EXHAUSTED_CAUSE,
  DataDirectoryDiskAdmissionTracker,
  evaluateDiskAdmission,
  readDiskAdmissionConfigFromEnv,
} from '../src/server/task-admission.js';
import type { ServerMessage, SystemResourceStatus } from '../src/shared/contracts/messages.js';
import { applyLocalOnlySmokeEnv } from './local-only-smoke-env.js';
import { assertKookrDiff, snapshotDir } from './local-only-smoke-files.js';

type AlertMessage = Extract<ServerMessage, { type: 'alert' }>;

function diskSample(opts: {
  tick: number;
  diskFreePercent: number;
  diskFreeBytes: number;
  diskTotalBytes?: number;
  diskFreeInodes?: number;
  diskTotalInodes?: number;
}): SystemResourceStatus {
  const sampledAt = new Date(Date.UTC(2026, 11, 13, 20, 0, opts.tick * 2)).toISOString();
  return {
    source: { kind: 'server-host' },
    sampledAt,
    sampleGapMs: null,
    timerDriftMs: null,
    host: {
      cpuUsagePercent: 10,
      memoryUsedPercent: 30,
      memoryFreeBytes: 8 * 1024 * 1024 * 1024,
      memoryTotalBytes: 16 * 1024 * 1024 * 1024,
      dataDirectory: {
        path: '/tmp/kookr-local-only-smoke',
        diskFreePercent: opts.diskFreePercent,
        diskFreeBytes: opts.diskFreeBytes,
        diskTotalBytes: opts.diskTotalBytes ?? 100 * 1024 * 1024 * 1024,
        ...(opts.diskFreeInodes !== undefined ? { diskFreeInodes: opts.diskFreeInodes } : {}),
        ...(opts.diskTotalInodes !== undefined ? { diskTotalInodes: opts.diskTotalInodes } : {}),
      },
    },
    server: {
      eventLoopDelayP95Ms: 5,
      processRssBytes: 128 * 1024 * 1024,
      processHeapUsedBytes: 64 * 1024 * 1024,
      processHeapTotalBytes: 96 * 1024 * 1024,
    },
    unavailable: [],
  };
}

async function runResourceTicks(opts: {
  env: NodeJS.ProcessEnv;
  kookrDir: string;
  samples: SystemResourceStatus[];
}): Promise<{
  alerts: AlertMessage[];
  tracker: DataDirectoryDiskAdmissionTracker;
  lastDecision: ReturnType<typeof evaluateDiskAdmission>;
}> {
  const alertConfig = readOperationalAlertConfigFromEnv(opts.env);
  const evaluator = createOperationalAlertEvaluator(alertConfig);
  const sink = new OperationalAlertSink({ kookrDir: opts.kookrDir });
  const diskAdmissionConfig = readDiskAdmissionConfigFromEnv(opts.env);
  const tracker = new DataDirectoryDiskAdmissionTracker();
  const alerts: AlertMessage[] = [];

  for (const sample of opts.samples) {
    for (const msg of evaluator.evaluate(sample)) {
      if (msg.type === 'alert') {
        alerts.push(msg);
        await sink.append(msg);
      }
    }
    tracker.observe(
      {
        diskFreePercent: sample.host.dataDirectory.diskFreePercent,
        diskFreeBytes: sample.host.dataDirectory.diskFreeBytes,
        diskFreeInodes: sample.host.dataDirectory.diskFreeInodes,
        diskTotalInodes: sample.host.dataDirectory.diskTotalInodes,
        path: sample.host.dataDirectory.path,
        sampledAt: sample.sampledAt,
      },
      diskAdmissionConfig,
    );
  }

  const last = opts.samples.at(-1)!;
  const lastDecision = evaluateDiskAdmission({
    config: diskAdmissionConfig,
    sample: {
      diskFreePercent: last.host.dataDirectory.diskFreePercent,
      diskFreeBytes: last.host.dataDirectory.diskFreeBytes,
      diskFreeInodes: last.host.dataDirectory.diskFreeInodes,
      diskTotalInodes: last.host.dataDirectory.diskTotalInodes,
      path: last.host.dataDirectory.path,
      sampledAt: last.sampledAt,
    },
    critical: tracker.isCritical(),
    pressureCause: tracker.getPressureCause(),
  });

  return { alerts, tracker, lastDecision };
}

function makeTempKookrDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kookr-smoke-env-test-'));
  writeFileSync(join(dir, 'tasks.json'), '[]\n');
  return dir;
}

describe('local-only smoke environment', () => {
  it('reproduces the default low-disk failure without applyLocalOnlySmokeEnv (control)', async () => {
    const kookrDir = makeTempKookrDir();
    try {
      const before = snapshotDir(kookrDir);
      const samples = [1, 2, 3].map((tick) => diskSample({
        tick,
        diskFreePercent: 4.0,
        diskFreeBytes: 50 * 1024 * 1024 * 1024,
      }));
      const { alerts, tracker, lastDecision } = await runResourceTicks({
        env: {},
        kookrDir,
        samples,
      });

      expect(alerts.some((alert) => alert.operationalAlert?.metric === 'data_directory_disk_free')).toBe(true);
      expect(() => assertKookrDiff(before, snapshotDir(kookrDir))).toThrow('new file: operational-alerts.jsonl');
      expect(tracker.isCritical()).toBe(true);
      expect(lastDecision.admit).toBe(false);
      if (!lastDecision.admit) {
        expect(lastDecision.rejection.code).toBe(DATA_DIRECTORY_DISK_CRITICAL_CODE);
      }
    } finally {
      rmSync(kookrDir, { recursive: true, force: true });
    }
  });

  it('suppresses disk-free alerts and byte-space admission on a <=5% free-percent host (even with ambient thresholds)', async () => {
    const kookrDir = makeTempKookrDir();
    try {
      const before = snapshotDir(kookrDir);
      const env: NodeJS.ProcessEnv = {
        KOOKR_RELAY_URL: 'https://relay.example.test',
        KOOKR_ALERT_DATA_DIR_FREE_PERCENT: '8',
        KOOKR_ALERT_DATA_DIR_FREE_BYTES: '4294967296',
        KOOKR_ADMISSION_DATA_DIR_FREE_PERCENT: '8',
        KOOKR_ADMISSION_DATA_DIR_FREE_BYTES: '4294967296',
      };
      applyLocalOnlySmokeEnv(env);

      // Percent is below the 5% default while free bytes remain well above the 2 GiB floor.
      const samples = [1, 2, 3, 4, 5].map((tick) => diskSample({
        tick,
        diskFreePercent: 2.5,
        diskFreeBytes: 100 * 1024 * 1024 * 1024,
        diskFreeInodes: 50_000,
        diskTotalInodes: 100_000,
      }));
      const { alerts, tracker, lastDecision } = await runResourceTicks({
        env,
        kookrDir,
        samples,
      });

      expect(alerts).toEqual([]);
      expect(() => assertKookrDiff(before, snapshotDir(kookrDir))).not.toThrow();
      expect(tracker.isCritical()).toBe(false);
      expect(lastDecision).toEqual({ admit: true });
      expect(env.KOOKR_RELAY_URL).toBeUndefined();
      expect(env.KOOKR_TASK_STORE).toBe('sqlite');
      expect(env.KOOKR_RESOURCE_WATCHDOG_AUTO_ENABLE).toBe('0');
    } finally {
      rmSync(kookrDir, { recursive: true, force: true });
    }
  });

  it('suppresses disk-free alerts and byte-space admission on a <=2 GiB free-bytes host', async () => {
    const kookrDir = makeTempKookrDir();
    try {
      const before = snapshotDir(kookrDir);
      const env: NodeJS.ProcessEnv = {
        KOOKR_ALERT_DATA_DIR_FREE_PERCENT: '5',
        KOOKR_ALERT_DATA_DIR_FREE_BYTES: '2147483648',
        KOOKR_ADMISSION_DATA_DIR_FREE_PERCENT: '5',
        KOOKR_ADMISSION_DATA_DIR_FREE_BYTES: '2147483648',
      };
      applyLocalOnlySmokeEnv(env);

      // Free bytes are below the 2 GiB default while free percent stays well above 5%.
      const samples = [1, 2, 3, 4, 5].map((tick) => diskSample({
        tick,
        diskFreePercent: 50,
        diskFreeBytes: 512 * 1024 * 1024,
        diskTotalBytes: 1024 * 1024 * 1024,
        diskFreeInodes: 50_000,
        diskTotalInodes: 100_000,
      }));
      const { alerts, tracker, lastDecision } = await runResourceTicks({
        env,
        kookrDir,
        samples,
      });

      expect(alerts).toEqual([]);
      expect(() => assertKookrDiff(before, snapshotDir(kookrDir))).not.toThrow();
      expect(tracker.isCritical()).toBe(false);
      expect(lastDecision).toEqual({ admit: true });
    } finally {
      rmSync(kookrDir, { recursive: true, force: true });
    }
  });

  it('keeps zero-free-inode admission protection armed when byte-space floors are zeroed', async () => {
    const kookrDir = makeTempKookrDir();
    try {
      const env: NodeJS.ProcessEnv = {};
      applyLocalOnlySmokeEnv(env);

      const samples = [1, 2, 3].map((tick) => diskSample({
        tick,
        diskFreePercent: 50,
        diskFreeBytes: 100 * 1024 * 1024 * 1024,
        diskFreeInodes: 0,
        diskTotalInodes: 10_000,
      }));
      const { alerts, tracker, lastDecision } = await runResourceTicks({
        env,
        kookrDir,
        samples,
      });

      expect(alerts).toEqual([]);
      expect(tracker.isCritical()).toBe(true);
      expect(lastDecision.admit).toBe(false);
      if (!lastDecision.admit) {
        expect(lastDecision.rejection.code).toBe(DATA_DIRECTORY_DISK_CRITICAL_CODE);
        expect(lastDecision.rejection.pressureCause).toBe(DATA_DIRECTORY_INODES_EXHAUSTED_CAUSE);
      }
    } finally {
      rmSync(kookrDir, { recursive: true, force: true });
    }
  });
});
