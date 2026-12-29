import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { isAgentType, type AgentType } from '../../shared/contracts/agent-types.js';
import {
  atomicWriteTextFileSync,
  CoordinatorSuppressionStore,
  type AtomicWriteTextFileSyncFs,
} from './suppression-store.js';

const NOW = new Date('2026-07-15T12:00:00.000Z');
const UNKNOWN_AGENT_TYPE = 'unknown-agent' as AgentType;

const tempDirectories: string[] = [];

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function createTempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'coordinator-suppressions-'));
  tempDirectories.push(directory);
  return directory;
}

describe('TS-COORD-001: shared agent type validation', () => {
  test('accepts every concrete agent type and rejects unknown values', () => {
    expect(isAgentType('claude-code')).toBe(true);
    expect(isAgentType('codex-cli')).toBe(true);
    expect(isAgentType('grok-build')).toBe(true);
    expect(isAgentType(UNKNOWN_AGENT_TYPE)).toBe(false);
  });
});

describe('TS-COORD-002: coordinator suppression persistence', () => {
  test('preserves a grok-build suppression across a store round-trip', () => {
    const directory = createTempDirectory();
    const writer = new CoordinatorSuppressionStore(directory);

    const created = writer.suppress('stale', 'grok-build', NOW);
    const reader = new CoordinatorSuppressionStore(directory);

    expect(reader.isSuppressed('stale', 'grok-build', new Date('2026-07-16T12:00:00.000Z'))).toBe(true);
    expect(JSON.parse(readFileSync(join(directory, 'coordinator-suppressions.json'), 'utf8'))).toEqual({
      version: 'coordinator-suppressions.v1',
      suppressions: [created],
    });
  });
});

describe('TS-COORD-003: invalid coordinator suppression types', () => {
  test('rejects an unknown agent type before writing a suppression', () => {
    const directory = createTempDirectory();
    const store = new CoordinatorSuppressionStore(directory);

    expect(() => store.suppress('stale', UNKNOWN_AGENT_TYPE, NOW)).toThrow('Unknown agent type: unknown-agent');
    expect(existsSync(join(directory, 'coordinator-suppressions.json'))).toBe(false);
  });

  test('ignores and logs a persisted suppression with an unknown agent type', () => {
    const directory = createTempDirectory();
    writeFileSync(join(directory, 'coordinator-suppressions.json'), JSON.stringify({
      version: 'coordinator-suppressions.v1',
      suppressions: [{
        key: 'stale:unknown-agent',
        detectorId: 'stale',
        agentType: UNKNOWN_AGENT_TYPE,
        suppressedUntil: '2026-07-22T12:00:00.000Z',
        dismissalCount: 1,
        lastDismissedAt: NOW.toISOString(),
      }],
    }));
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const store = new CoordinatorSuppressionStore(directory);

      expect(store.isSuppressed('stale', 'codex-cli', NOW)).toBe(false);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('unknown-agent'));
    } finally {
      warning.mockRestore();
    }
  });
});

describe('TS-COORD-004: prune expired coordinator suppressions (#2270)', () => {
  const ACTIVE = {
    key: 'stale:claude-code',
    detectorId: 'stale' as const,
    agentType: 'claude-code' as const,
    suppressedUntil: '2026-08-01T12:00:00.000Z',
    dismissalCount: 1,
    lastDismissedAt: '2026-07-14T12:00:00.000Z',
  };
  const EXPIRED = {
    key: 'stale:claude-code:task:task-old',
    detectorId: 'stale' as const,
    agentType: 'claude-code' as const,
    taskId: 'task-old',
    suppressedUntil: '2026-07-01T12:00:00.000Z',
    dismissalCount: 1,
    lastDismissedAt: '2026-06-01T12:00:00.000Z',
  };

  function seedMixed(directory: string): void {
    writeFileSync(join(directory, 'coordinator-suppressions.json'), `${JSON.stringify({
      version: 'coordinator-suppressions.v1',
      suppressions: [ACTIVE, EXPIRED],
    }, null, 2)}\n`);
  }

  test('load/write cycle drops expired entries and keeps active ones on disk', () => {
    const directory = createTempDirectory();
    seedMixed(directory);
    const store = new CoordinatorSuppressionStore(directory);

    // isSuppressed loads + prunes + rewrites when expired rows are present.
    expect(store.isSuppressed('stale', 'claude-code', NOW)).toBe(true);

    const onDisk = JSON.parse(readFileSync(join(directory, 'coordinator-suppressions.json'), 'utf8'));
    expect(onDisk).toEqual({
      version: 'coordinator-suppressions.v1',
      suppressions: [ACTIVE],
    });
  });

  test('suppress write path prunes expired peers while adding a new entry', () => {
    const directory = createTempDirectory();
    seedMixed(directory);
    const store = new CoordinatorSuppressionStore(directory);

    const created = store.suppress('duplicate', 'codex-cli', NOW);
    const onDisk = JSON.parse(readFileSync(join(directory, 'coordinator-suppressions.json'), 'utf8'));

    expect(onDisk.suppressions).toEqual(
      expect.arrayContaining([ACTIVE, created]),
    );
    expect(onDisk.suppressions).toHaveLength(2);
    expect(onDisk.suppressions.some((entry: { key: string }) => entry.key === EXPIRED.key)).toBe(false);
  });

  test('isSuppressed returns true for active keys and false for expired keys', () => {
    const directory = createTempDirectory();
    seedMixed(directory);
    const store = new CoordinatorSuppressionStore(directory);

    // Active class-level entry still suppresses.
    expect(store.isSuppressed('stale', 'claude-code', NOW)).toBe(true);
    // Expired task ack alone would not suppress; class-level peer keeps the key true.
    expect(store.isSuppressed('stale', 'claude-code', NOW, 'task-old')).toBe(true);
    // Unrelated agent type with no entry is not suppressed.
    expect(store.isSuppressed('stale', 'codex-cli', NOW)).toBe(false);

    // After the class-level window ends, both keys are inactive.
    const afterActive = new Date('2026-08-02T12:00:00.000Z');
    expect(store.isSuppressed('stale', 'claude-code', afterActive)).toBe(false);
    expect(store.isSuppressed('stale', 'claude-code', afterActive, 'task-old')).toBe(false);

    // Expired-only store: isSuppressed is false and the file is compacted empty.
    const expiredOnlyDir = createTempDirectory();
    writeFileSync(join(expiredOnlyDir, 'coordinator-suppressions.json'), `${JSON.stringify({
      version: 'coordinator-suppressions.v1',
      suppressions: [EXPIRED],
    }, null, 2)}\n`);
    const expiredOnly = new CoordinatorSuppressionStore(expiredOnlyDir);
    expect(expiredOnly.isSuppressed('stale', 'claude-code', NOW, 'task-old')).toBe(false);
    expect(JSON.parse(readFileSync(join(expiredOnlyDir, 'coordinator-suppressions.json'), 'utf8'))).toEqual({
      version: 'coordinator-suppressions.v1',
      suppressions: [],
    });
  });

  test('acknowledgeTask write path prunes expired peers', () => {
    const directory = createTempDirectory();
    seedMixed(directory);
    const store = new CoordinatorSuppressionStore(directory);

    const created = store.acknowledgeTask('stale', 'claude-code', 'task-new', NOW);
    const onDisk = JSON.parse(readFileSync(join(directory, 'coordinator-suppressions.json'), 'utf8'));

    expect(onDisk.suppressions).toEqual(
      expect.arrayContaining([ACTIVE, created]),
    );
    expect(onDisk.suppressions).toHaveLength(2);
    expect(onDisk.suppressions.some((entry: { key: string }) => entry.key === EXPIRED.key)).toBe(false);
  });
});

describe('TS-COORD-005: atomic coordinator-suppressions writes (#2297)', () => {
  const PRIOR = {
    key: 'stale:claude-code',
    detectorId: 'stale' as const,
    agentType: 'claude-code' as const,
    suppressedUntil: '2026-08-01T12:00:00.000Z',
    dismissalCount: 1,
    lastDismissedAt: '2026-07-14T12:00:00.000Z',
  };

  function trackingFs(overrides: Partial<AtomicWriteTextFileSyncFs> = {}): {
    fs: AtomicWriteTextFileSyncFs;
    openPaths: string[];
    writeTargets: Array<string | number>;
    renames: Array<[string, string]>;
  } {
    const openPaths: string[] = [];
    const writeTargets: Array<string | number> = [];
    const renames: Array<[string, string]> = [];
    const fs: AtomicWriteTextFileSyncFs = {
      mkdirSync,
      openSync: (path, flags, mode) => {
        if (typeof path === 'string') openPaths.push(path);
        return openSync(path, flags, mode);
      },
      writeFileSync: (target, data, options) => {
        writeTargets.push(typeof target === 'number' ? target : String(target));
        return writeFileSync(target, data, options as never);
      },
      fsyncSync,
      closeSync,
      renameSync: (from, to) => {
        renames.push([String(from), String(to)]);
        return renameSync(from, to);
      },
      unlinkSync,
      ...overrides,
    };
    return { fs, openPaths, writeTargets, renames };
  }

  test('atomicWriteTextFileSync opens a temp path then renames; never streams to the live path', () => {
    const directory = createTempDirectory();
    const finalPath = join(directory, 'coordinator-suppressions.json');
    const { fs, openPaths, writeTargets, renames } = trackingFs();

    atomicWriteTextFileSync(finalPath, '{"ok":true}\n', fs);

    expect(openPaths.some((path) => path === finalPath)).toBe(false);
    expect(openPaths.some((path) => path.includes('.tmp-'))).toBe(true);
    expect(writeTargets.every((target) => target !== finalPath)).toBe(true);
    expect(renames).toEqual([[expect.stringMatching(/\.tmp-/), finalPath]]);
    expect(readdirSync(directory).filter((name) => name.startsWith('.tmp-'))).toEqual([]);
    expect(readFileSync(finalPath, 'utf8')).toBe('{"ok":true}\n');
  });

  test('failed rename leaves the prior suppressions file intact', () => {
    const directory = createTempDirectory();
    const finalPath = join(directory, 'coordinator-suppressions.json');
    const prior = {
      version: 'coordinator-suppressions.v1',
      suppressions: [PRIOR],
    };
    writeFileSync(finalPath, `${JSON.stringify(prior, null, 2)}\n`);

    const { fs } = trackingFs({
      renameSync: () => {
        throw new Error('simulated rename failure');
      },
    });

    expect(() => atomicWriteTextFileSync(finalPath, '{"replaced":true}\n', fs)).toThrow(
      'simulated rename failure',
    );
    expect(JSON.parse(readFileSync(finalPath, 'utf8'))).toEqual(prior);
    expect(readdirSync(directory).filter((name) => name.startsWith('.tmp-'))).toEqual([]);
  });

  test('store suppress path leaves a complete JSON file and no temp leftovers', () => {
    const directory = createTempDirectory();
    const store = new CoordinatorSuppressionStore(directory);
    const created = store.suppress('stale', 'grok-build', NOW);

    const finalPath = join(directory, 'coordinator-suppressions.json');
    expect(readdirSync(directory).filter((name) => name.startsWith('.tmp-'))).toEqual([]);
    expect(JSON.parse(readFileSync(finalPath, 'utf8'))).toEqual({
      version: 'coordinator-suppressions.v1',
      suppressions: [created],
    });
    expect(existsSync(finalPath)).toBe(true);
  });

  test('quarantines corrupt suppressions file once before overwriting on suppress (#4681)', () => {
    const directory = createTempDirectory();
    const finalPath = join(directory, 'coordinator-suppressions.json');
    const corrupt = '{not-json';
    writeFileSync(finalPath, corrupt, 'utf8');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const store = new CoordinatorSuppressionStore(directory);
      expect(store.isSuppressed('stale', 'codex-cli', NOW)).toBe(false);
      // Reading a damaged file must not touch disk.
      expect(readdirSync(directory).filter((name) => name.startsWith('coordinator-suppressions.json.corrupt-'))).toEqual([]);

      store.suppress('stale', 'codex-cli', NOW);
      const quarantined = readdirSync(directory).filter((name) => name.startsWith('coordinator-suppressions.json.corrupt-'));
      expect(quarantined).toHaveLength(1);
      expect(readFileSync(join(directory, quarantined[0]!), 'utf8')).toBe(corrupt);
      expect(JSON.parse(readFileSync(finalPath, 'utf8')).suppressions).toHaveLength(1);

      // A second write must not create another quarantine backup.
      store.suppress('stale', 'codex-cli', NOW);
      expect(readdirSync(directory).filter((name) => name.startsWith('coordinator-suppressions.json.corrupt-'))).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  test('refuses to overwrite an unreadable suppressions file (#4681)', () => {
    const directory = createTempDirectory();
    const finalPath = join(directory, 'coordinator-suppressions.json');
    const original = JSON.stringify({
      version: 'coordinator-suppressions.v1',
      suppressions: [{ ...PRIOR, dismissalCount: 2 }],
    }, null, 2) + '\n';
    writeFileSync(finalPath, original, 'utf8');
    chmodSync(finalPath, 0o000);
    let readable = false;
    try {
      readFileSync(finalPath, 'utf8');
      readable = true;
    } catch {
      readable = false;
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      if (readable) return;
      const store = new CoordinatorSuppressionStore(directory);
      expect(store.isSuppressed('stale', 'claude-code', NOW)).toBe(false);
      expect(() => store.suppress('duplicate', 'codex-cli', NOW)).toThrow(/unreadable/i);
      expect(() => store.acknowledgeTask('stale', 'codex-cli', 'task-1', NOW)).toThrow(/unreadable/i);
      chmodSync(finalPath, 0o600);
      expect(readFileSync(finalPath, 'utf8')).toBe(original);
    } finally {
      chmodSync(finalPath, 0o600);
      warn.mockRestore();
    }
  });
});

describe('per-pass suppression reader', () => {
  const LATER = new Date('2026-07-16T12:00:00.000Z');

  test('answers like isSuppressed for global, task-scoped and expired keys', () => {
    const directory = createTempDirectory();
    const store = new CoordinatorSuppressionStore(directory);
    store.suppress('stale', 'claude-code', NOW);
    store.acknowledgeTask('done_not_cleared', 'codex-cli', 'task-1', NOW);
    store.suppress('duplicate', 'grok-build', new Date('2026-06-01T12:00:00.000Z'));

    const reader = store.readerFor(LATER);
    const cases: Array<[Parameters<typeof store.isSuppressed>[0], AgentType, string | undefined, boolean]> = [
      ['stale', 'claude-code', undefined, true],
      ['stale', 'claude-code', 'task-9', true],
      ['stale', 'codex-cli', undefined, false],
      ['done_not_cleared', 'codex-cli', 'task-1', true],
      ['done_not_cleared', 'codex-cli', 'task-2', false],
      ['done_not_cleared', 'codex-cli', undefined, false],
      ['duplicate', 'grok-build', undefined, false],
    ];
    for (const [detectorId, agentType, taskId, expected] of cases) {
      expect(reader.isSuppressed(detectorId, agentType, LATER, taskId), `${detectorId}/${agentType}/${taskId}`).toBe(expected);
      expect(store.isSuppressed(detectorId, agentType, LATER, taskId), `store ${detectorId}/${agentType}/${taskId}`).toBe(expected);
    }
  });

  test('rejects an unknown agent type like isSuppressed does', () => {
    const store = new CoordinatorSuppressionStore(createTempDirectory());
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(() => store.readerFor(NOW).isSuppressed('stale', UNKNOWN_AGENT_TYPE, NOW)).toThrow('Unknown agent type');
    } finally {
      warning.mockRestore();
    }
  });

  test('prunes expired entries once on creation and keeps active ones', () => {
    const directory = createTempDirectory();
    const file = join(directory, 'coordinator-suppressions.json');
    const store = new CoordinatorSuppressionStore(directory);
    store.suppress('stale', 'claude-code', NOW);
    store.suppress('duplicate', 'claude-code', new Date('2026-06-01T12:00:00.000Z'));
    expect(JSON.parse(readFileSync(file, 'utf8')).suppressions).toHaveLength(2);

    const reader = store.readerFor(LATER);

    expect(JSON.parse(readFileSync(file, 'utf8')).suppressions.map((entry: { key: string }) => entry.key)).toEqual(['stale:claude-code']);
    expect(reader.isSuppressed('stale', 'claude-code', LATER)).toBe(true);
  });

  test('does not cache across passes: a write by another instance shows up in the next reader', () => {
    const directory = createTempDirectory();
    const a = new CoordinatorSuppressionStore(directory);
    const b = new CoordinatorSuppressionStore(directory);

    const first = a.readerFor(NOW);
    expect(first.isSuppressed('stale', 'claude-code', NOW)).toBe(false);
    expect(a.isSuppressed('stale', 'claude-code', NOW)).toBe(false);

    b.suppress('stale', 'claude-code', NOW);

    expect(a.isSuppressed('stale', 'claude-code', NOW)).toBe(true);
    expect(a.readerFor(NOW).isSuppressed('stale', 'claude-code', NOW)).toBe(true);
  });

  test('a reader is a snapshot of one pass: it does not re-read the file per lookup', () => {
    const directory = createTempDirectory();
    const a = new CoordinatorSuppressionStore(directory);
    const b = new CoordinatorSuppressionStore(directory);

    const reader = a.readerFor(NOW);
    b.suppress('stale', 'claude-code', NOW);

    expect(reader.isSuppressed('stale', 'claude-code', NOW)).toBe(false);
  });
});
