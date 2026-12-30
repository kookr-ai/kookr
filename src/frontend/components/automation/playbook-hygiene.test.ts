import { describe, expect, test } from 'vitest';
import type { Playbook } from '../../../shared/protocol.js';
import {
  formatBranchDriftChip,
  parseExpiredOneTimeDate,
  partitionPlaybooksByHygiene,
  sortPlaybooksCanonical,
  visiblePlaybookTags,
} from './playbook-hygiene.js';

const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);

function makePlaybook(overrides: Partial<Playbook> = {}): Playbook {
  return {
    id: 'health.md',
    scope: 'project',
    name: 'Health Check',
    description: 'General check',
    parameters: [],
    checklist: [],
    tags: [],
    body: '',
    sourceCwd: '/repo',
    ...overrides,
  };
}

describe('playbook-hygiene', () => {
  test('parses explicit expiration and one-time dates without false positives', () => {
    const expiredText = makePlaybook({
      id: 'nb-followup.md',
      name: 'agent-notebook follow-up',
      description: 'One-time cleanup (24 Nov 2026)',
    });
    const parsedText = parseExpiredOneTimeDate(expiredText);
    expect(parsedText?.toISOString()).toBe('2026-11-24T23:59:59.999Z');

    const expiredIso = makePlaybook({
      id: 'tmp.md',
      body: 'Note: normal line\nexpires: 2026-10-01\n',
    });
    expect(parseExpiredOneTimeDate(expiredIso)?.toISOString()).toBe('2026-10-01T23:59:59.999Z');

    const createdBeforeExpiry = makePlaybook({
      id: 'future-expiry.md',
      description: 'Created 2025-01-01 (expires: 2027-06-15)',
    });
    expect(parseExpiredOneTimeDate(createdBeforeExpiry)?.toISOString()).toBe('2027-06-15T23:59:59.999Z');

    const invalidDate = makePlaybook({ description: 'expires: 2026-02-31' });
    expect(parseExpiredOneTimeDate(invalidDate)).toBeNull();

    const evergreen = makePlaybook({
      description: 'Added 2024-01-10 for routine triage',
      body: 'Last reviewed 15 Jan 2025.',
    });
    expect(parseExpiredOneTimeDate(evergreen)).toBeNull();
  });

  test('partitions active and expired one-time playbooks cleanly', () => {
    const expired = makePlaybook({ id: 'old.md', name: 'Old follow-up', description: 'one-time 24 Nov 2026' });
    const future = makePlaybook({ id: 'future.md', name: 'Future', description: 'expires: 2027-02-01' });
    const normal = makePlaybook({ id: 'normal.md', name: 'Normal' });

    const { active, archived } = partitionPlaybooksByHygiene([expired, future, normal], NOW);
    expect(active.map((p) => p.id)).toEqual(['future.md', 'normal.md']);
    expect(archived.map((e) => e.playbook.id)).toEqual(['old.md']);
  });

  test('caps visible playbook tags at 2 with deduplicated overflow count', () => {
    expect(visiblePlaybookTags(['ops', 'OPS', 'workflow', 'nightly', 'audit'], 2)).toEqual({
      visible: ['ops', 'workflow'],
      hiddenCount: 2,
    });
    expect(visiblePlaybookTags(['', '  ', 'ops'], 2)).toEqual({
      visible: ['ops'],
      hiddenCount: 0,
    });
  });

  test('sorts strictly Pinned -> Recent -> Alpha', () => {
    const alpha = makePlaybook({ id: 'alpha.md', name: 'Alpha' });
    const beta = makePlaybook({ id: 'beta.md', name: 'Beta' });
    const gamma = makePlaybook({ id: 'gamma.md', name: 'Gamma' });
    const zebraPinned = makePlaybook({ id: 'zebra.md', name: 'Zebra' });

    const sorted = sortPlaybooksCanonical(
      [gamma, alpha, zebraPinned, beta],
      new Set(['/repo::zebra.md']),
      ['beta.md', '/repo::gamma.md'],
    );
    expect(sorted.map((p) => p.id)).toEqual(['zebra.md', 'beta.md', 'gamma.md', 'alpha.md']);
  });

  test('formats collapsible 1-line branch drift chip or null when clean', () => {
    expect(formatBranchDriftChip(null)).toBeNull();
    expect(formatBranchDriftChip({ defaultBranchRef: 'origin/main', missing: [] })).toBeNull();
    expect(formatBranchDriftChip({
      defaultBranchRef: 'origin/main',
      checkoutBranch: 'feat-old',
      missing: ['z.md', 'a.md'],
    })).toEqual({
      ref: 'origin/main',
      count: 2,
      checkoutBranch: 'feat-old',
      label: 'origin/main +2',
      files: ['a.md', 'z.md'],
    });
  });
});
