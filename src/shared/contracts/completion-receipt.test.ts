import { describe, expect, test } from 'vitest';
import {
  computeReceiptVerificationStats,
  deriveDeterministicReceipt,
  humanizeEvidenceSource,
  isReceiptMergeGateBlocked,
} from './completion-receipt.js';

describe('deterministic completion receipt (I-07)', () => {
  test('marks missing digest as fail-closed missing-digest', () => {
    const receipt = deriveDeterministicReceipt({
      claimedGoal: 'Fix cache race',
      hasDigest: false,
      actualCostUsd: 4.5,
      capCostUsd: 10,
    });
    expect(receipt.status).toBe('missing-digest');
    expect(receipt.gateBlocked).toBe(true);
    expect(isReceiptMergeGateBlocked(receipt)).toBe(true);
    expect(receipt.evidenceSource).toBe('digest-missing');
  });

  test('stays unverified when no command exits or passing criteria exist (never trusts prose)', () => {
    const receipt = deriveDeterministicReceipt({
      claimedGoal: 'GPU parity preserved',
      hasDigest: true,
      commands: [{ command: 'pytest tests/gpu.py', exitCode: null }],
    });
    expect(receipt.status).toBe('unverified');
    expect(receipt.gateBlocked).toBe(true);
    expect(receipt.executedCommands[0]?.outcome).toBe('missing');
    expect(receipt.unverifiedClaims.length).toBeGreaterThan(0);
  });

  test('fails closed on non-zero exit code or failing criteria/test summary', () => {
    const byExit = deriveDeterministicReceipt({
      claimedGoal: 'Run suite',
      hasDigest: true,
      commands: [
        { command: 'pnpm typecheck', exitCode: 0 },
        { command: 'pnpm test', exitCode: 1 },
      ],
    });
    expect(byExit.status).toBe('failed');
    expect(byExit.gateBlocked).toBe(true);

    const bySummary = deriveDeterministicReceipt({
      claimedGoal: 'Run suite',
      hasDigest: true,
      testSummary: '10 passed, 2 failed',
    });
    expect(bySummary.status).toBe('failed');
    expect(bySummary.gateBlocked).toBe(true);
  });

  test('marks verified only when all objective checks pass with zero unverified gaps', () => {
    const verified = deriveDeterministicReceipt({
      claimedGoal: 'Fix race',
      hasDigest: true,
      commands: [{ command: 'pnpm test', exitCode: 0, summary: '12/12 passed' }],
      criteriaSummary: { pass: 2, fail: 0, unknown: 0 },
      actualCostUsd: 3.12,
      capCostUsd: 15,
    });
    expect(verified.status).toBe('verified');
    expect(verified.gateBlocked).toBe(false);
    expect(isReceiptMergeGateBlocked(verified)).toBe(false);

    const withGap = deriveDeterministicReceipt({
      claimedGoal: 'Fix race',
      hasDigest: true,
      commands: [{ command: 'pnpm test', exitCode: 0 }],
      unverifiedGaps: ['GPU benchmark deferred'],
    });
    expect(withGap.status).toBe('unverified');
    expect(withGap.gateBlocked).toBe(true);
  });

  test('humanizes evidenceSource enum slugs and excludes waived receipts from verified numerator and denominator', () => {
    expect(humanizeEvidenceSource('transcript-exits+diffstat')).toBe('Command exit codes & diffstat');
    expect(humanizeEvidenceSource('digest-missing')).toBe('No completion digest recorded');

    const stats = computeReceiptVerificationStats([
      { status: 'verified' },
      { status: 'unverified' },
      { status: 'missing-digest' },
      { status: 'failed' },
      { status: 'missing-digest', waived: true },
    ]);
    expect(stats).toEqual({
      verified: 1,
      waived: 1,
      unverified: 1,
      missingDigest: 1,
      failed: 1,
      attention: 3,
      denominator: 4,
      verifiedRate: 0.25,
    });
  });
});
