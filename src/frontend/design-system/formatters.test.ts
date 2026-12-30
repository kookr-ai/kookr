import { describe, expect, test } from 'vitest';
import {
  formatAgeBucketLabel,
  formatShortSha,
  humanizeCheckSummary,
  humanizeCompactNumber,
  humanizeToolCall,
} from './formatters.js';

describe('humanizeCompactNumber', () => {
  test('formats sub-thousand, K, M, and B values cleanly', () => {
    expect(humanizeCompactNumber(0)).toBe('0');
    expect(humanizeCompactNumber(42)).toBe('42');
    expect(humanizeCompactNumber(1000)).toBe('1K');
    expect(humanizeCompactNumber(1540)).toBe('1.5K');
    expect(humanizeCompactNumber(5_715_384)).toBe('5.7M');
    expect(humanizeCompactNumber(2_000_000_000)).toBe('2B');
    expect(humanizeCompactNumber(-1500)).toBe('-1.5K');
    expect(humanizeCompactNumber(Number.NaN)).toBe('0');
  });
});

describe('humanizeToolCall', () => {
  test('maps common raw tool calls to human-intent phrasing', () => {
    expect(humanizeToolCall('read_file 21-settings-hooks.png')).toBe('Inspecting 21-settings-hooks.png');
    expect(humanizeToolCall('edit_file src/frontend/styles.css')).toBe('Editing src/frontend/styles.css');
    expect(humanizeToolCall('read_file /home/jean/git/kookr/docs/spec.md')).toBe('Inspecting spec.md');
    expect(humanizeToolCall('run_command pnpm test')).toBe('Running command pnpm test');
    expect(humanizeToolCall('Bash')).toBe('Running command');
    expect(humanizeToolCall('')).toBe('Working');
  });

  test('humanizes unknown snake_case tool names without dropping args', () => {
    expect(humanizeToolCall('inspect_trace run-42')).toBe('Inspect trace run-42');
  });
});

describe('humanizeCheckSummary', () => {
  test('expands child tallies and compacts check counts', () => {
    expect(humanizeCheckSummary('1c 1/0/0 · 5715384 checks')).toBe(
      '1 child (1 waiting) · 5.7M checks',
    );
    expect(humanizeCheckSummary('3c 1/2/0 · 1 check')).toBe(
      '3 children (1 waiting, 2 running) · 1 check',
    );
    expect(humanizeCheckSummary('2c 0/0/1 · 1200 checks')).toBe(
      '2 children (1 failed) · 1.2K checks',
    );
    expect(humanizeCheckSummary('2c 0/0/0')).toBe('2 children');
    expect(humanizeCheckSummary('  ')).toBe('');
  });
});

describe('formatShortSha', () => {
  test('truncates to 7 characters and trims whitespace', () => {
    expect(formatShortSha('635893995abcdef123456')).toBe('6358939');
    expect(formatShortSha('  abc123456  ')).toBe('abc1234');
    expect(formatShortSha('')).toBe('');
  });
});

describe('formatAgeBucketLabel', () => {
  test('buckets elapsed milliseconds into triage intervals', () => {
    expect(formatAgeBucketLabel(-5000)).toBe('<15m');
    expect(formatAgeBucketLabel(5 * 60_000)).toBe('<15m');
    expect(formatAgeBucketLabel(20 * 60_000)).toBe('1h');
    expect(formatAgeBucketLabel(4 * 60 * 60_000)).toBe('Today');
    expect(formatAgeBucketLabel(30 * 60 * 60_000)).toBe('Yesterday');
    expect(formatAgeBucketLabel(4 * 24 * 60 * 60_000)).toBe('This week');
    expect(formatAgeBucketLabel(10 * 24 * 60 * 60_000)).toBe('Older');
  });
});
