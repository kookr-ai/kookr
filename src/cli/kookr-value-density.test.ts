import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  parseValueDensityArgs,
  runValueDensityCli,
  listMergedPrsInWindow,
  listOpenIssuesInWindow,
  ValueDensityUsageError,
} from './kookr-value-density.js';

function capture() {
  const lines: string[] = [];
  const errs: string[] = [];
  return {
    lines,
    errs,
    out: { log: (...a: unknown[]) => lines.push(a.map(String).join(' ')) },
    err: { error: (...a: unknown[]) => errs.push(a.map(String).join(' ')) },
  };
}

describe('parseValueDensityArgs', () => {
  it('parses classify flags', () => {
    const a = parseValueDensityArgs([
      'classify',
      '--title',
      'arch: share x',
      '--labels',
      'architecture,refactor',
      '--json',
    ]);
    expect(a.verb).toBe('classify');
    expect(a.title).toBe('arch: share x');
    expect(a.labels).toEqual(['architecture', 'refactor']);
    expect(a.json).toBe(true);
  });

  it('rejects unknown flags', () => {
    expect(() => parseValueDensityArgs(['classify', '--nope'])).toThrow(
      ValueDensityUsageError,
    );
  });

  it('rejects empty or whitespace-only numeric flags instead of coercing to 0 (#4684)', () => {
    for (const flag of [
      '--drift-score-delta',
      '--refactor-count',
      '--max-refactor',
      '--min-drift-delta',
      '--window-hours',
      '--value-target',
    ]) {
      expect(() => parseValueDensityArgs(['admit', `${flag}=`]), `${flag}=`).toThrow(ValueDensityUsageError);
      expect(() => parseValueDensityArgs(['admit', `${flag}=   `]), `${flag}=spaces`).toThrow(ValueDensityUsageError);
      expect(() => parseValueDensityArgs(['admit', flag, '']), `${flag} ''`).toThrow(ValueDensityUsageError);
    }
  });
});

describe('runValueDensityCli classify / admit', () => {
  it('classifies a cosmetic arch title', async () => {
    const c = capture();
    const code = await runValueDensityCli(
      ['classify', '--title', 'arch: share cleanHtmlText', '--json'],
      { out: c.out, err: c.err },
    );
    expect(code).toBe(0);
    const payload = JSON.parse(c.lines[0]!);
    expect(payload.classification.workClass).toBe('refactor');
    expect(payload.classification.cosmetic).toBe(true);
  });

  it('declines cosmetic admit without drift score', async () => {
    const c = capture();
    const code = await runValueDensityCli(
      [
        'admit',
        '--title',
        'arch: share isoNow',
        '--refactor-count',
        '0',
        '--json',
      ],
      { out: c.out, err: c.err },
    );
    expect(code).toBe(0);
    const payload = JSON.parse(c.lines[0]!);
    expect(payload.verdict.action).toBe('decline');
    expect(payload.verdict.reasonCode).toBe('cosmetic_subthreshold');
  });

  it('admits a feat under any refactor count', async () => {
    const c = capture();
    const code = await runValueDensityCli(
      [
        'admit',
        '--title',
        'feat: SEC-anchor probe',
        '--refactor-count',
        '99',
        '--json',
      ],
      { out: c.out, err: c.err },
    );
    expect(code).toBe(0);
    const payload = JSON.parse(c.lines[0]!);
    expect(payload.verdict.action).toBe('admit');
  });

  it('honors --max-refactor and --min-drift-delta CLI knobs', async () => {
    const c = capture();
    const cap = await runValueDensityCli(
      [
        'admit',
        '--title',
        'refactor: split launch-service into use-cases',
        '--refactor-count',
        '2',
        '--max-refactor',
        '2',
        '--json',
      ],
      { out: c.out, err: c.err },
    );
    expect(cap).toBe(0);
    expect(JSON.parse(c.lines[0]!).verdict.reasonCode).toBe('refactor_cap_reached');

    c.lines.length = 0;
    const low = await runValueDensityCli(
      [
        'admit',
        '--title',
        'arch: share isoNow',
        '--refactor-count',
        '0',
        '--drift-score-delta',
        '0.5',
        '--min-drift-delta',
        '1.0',
        '--json',
      ],
      { out: c.out, err: c.err },
    );
    expect(low).toBe(0);
    expect(JSON.parse(c.lines[0]!).verdict.reasonCode).toBe('drift_score_below_min');
  });

  it('requires --refactor-count for admit', async () => {
    const c = capture();
    const code = await runValueDensityCli(
      ['admit', '--title', 'refactor: x'],
      { out: c.out, err: c.err },
    );
    expect(code).toBe(2);
    expect(c.errs.join(' ')).toMatch(/refactor-count/);
  });

  it('applies --repo metric profiles on classify and admit', async () => {
    const c = capture();
    const generic = await runValueDensityCli(
      ['classify', '--title', 'feat: EDGAR acceptance', '--json'],
      { out: c.out, err: c.err },
    );
    expect(generic).toBe(0);
    expect(JSON.parse(c.lines[0]!).classification.productMetricBlocking).toBe(false);

    c.lines.length = 0;
    const lucy = await runValueDensityCli(
      ['classify', '--repo', 'jeanibarz/lucy', '--title', 'feat: EDGAR acceptance', '--json'],
      { out: c.out, err: c.err },
    );
    expect(lucy).toBe(0);
    expect(JSON.parse(c.lines[0]!).classification.productMetricBlocking).toBe(true);

    c.lines.length = 0;
    const ahcFix = await runValueDensityCli(
      [
        'admit',
        '--repo',
        'kookr-ai/kookr',
        '--title',
        'fix(core): tighten layer boundary',
        '--source',
        'architecture-health-check',
        '--refactor-count',
        '4',
        '--max-refactor',
        '4',
        '--json',
      ],
      { out: c.out, err: c.err },
    );
    expect(ahcFix).toBe(0);
    expect(JSON.parse(c.lines[0]!).verdict.action).toBe('decline');
    expect(JSON.parse(c.lines[0]!).verdict.reasonCode).toBe('refactor_cap_reached');
  });
});

describe('runValueDensityCli composition + decline', () => {
  it('computes composition from injected gh and persists', async () => {
    const c = capture();
    const appended: Array<{ path: string; line: string }> = [];
    const ghPayload = JSON.stringify([
      { title: 'feat: A', labels: [{ name: 'enhancement' }] },
      { title: 'refactor: share x', labels: [] },
      { title: 'arch: share y', labels: [{ name: 'architecture' }] },
      {
        title: 'feat: SEC probe',
        labels: [{ name: 'product-metric' }],
      },
    ]);
    const code = await runValueDensityCli(
      [
        'composition',
        '--repo',
        'jeanibarz/lucy',
        '--window-hours',
        '24',
        '--kookr-dir',
        '/tmp/vd-test',
        '--json',
      ],
      {
        out: c.out,
        err: c.err,
        now: () => new Date('2026-08-01T17:00:00Z'),
        runGh: () => ghPayload,
        appendLine: (path, line) => appended.push({ path, line }),
      },
    );
    expect(code).toBe(0);
    const payload = JSON.parse(c.lines[0]!);
    expect(payload.report.total).toBe(4);
    expect(payload.report.refactorCount).toBe(2);
    expect(payload.report.valueAdvancingCount).toBe(2);
    expect(payload.line).toMatch(/jeanibarz\/lucy/);
    expect(appended).toHaveLength(1);
    expect(appended[0]!.path).toContain('value-density/composition/jeanibarz-lucy.jsonl');
  });

  it('fetches open issues only when --include-open-issues is passed and emits seedCounts', async () => {
    const c = capture();
    const calls: string[][] = [];
    const code = await runValueDensityCli(
      [
        'composition',
        '--repo',
        'kookr-ai/kookr',
        '--window-hours',
        '24',
        '--include-open-issues',
        '--no-persist',
        '--json',
      ],
      {
        out: c.out,
        err: c.err,
        now: () => new Date('2026-08-01T17:00:00Z'),
        runGh: (args) => {
          calls.push(args);
          if (args[0] === 'pr') {
            return JSON.stringify([
              { title: 'arch: split module', labels: [], mergedAt: '2026-08-01T10:00:00Z' },
              { title: 'arch: stale yesterday', labels: [], mergedAt: '2026-07-31T10:00:00Z' },
            ]);
          }
          if (args[0] === 'issue') {
            return JSON.stringify([
              {
                title: 'fix(core): boundary leak',
                labels: [{ name: 'bug' }],
                createdAt: '2026-08-01T12:00:00Z',
                body: 'Generated by architecture-health-check',
              },
              {
                title: 'arch: open smell',
                labels: [{ name: 'architecture' }],
                createdAt: '2026-08-01T13:00:00Z',
                body: 'details',
              },
              {
                title: 'arch: outside window',
                labels: [{ name: 'architecture' }],
                createdAt: '2026-07-31T08:00:00Z',
                body: 'findingKey: old',
              },
              {
                title: 'feat: user issue',
                labels: [{ name: 'enhancement' }],
                createdAt: '2026-08-01T14:00:00Z',
                body: 'unrelated',
              },
              {
                title: 'fix(cli): ahc marker only',
                labels: [{ name: 'bug' }],
                createdAt: '2026-08-01T15:00:00Z',
                body: '<!-- kookr-ahc-finding -->',
              },
            ]);
          }
          throw new Error(`unexpected gh call: ${args.join(' ')}`);
        },
      },
    );
    expect(code).toBe(0);
    expect(calls).toHaveLength(2);
    const payload = JSON.parse(c.lines[0]!);
    expect(payload.report.total).toBe(1);
    expect(payload.report.refactorCount).toBe(1);
    expect(payload.openIssuesInWindow).toBe(4);
    expect(payload.seedCounts).toEqual({
      refactorCount: 2, // 1 merged refactor + 1 open refactor
      ahcWindowCount: 4, // 1 merged refactor + 3 open AHC issues (body, architecture label, marker)
    });
  });

  it('resolves default state dir via KOOKR_PORT when --kookr-dir is omitted', async () => {
    for (const rawPort of ['4801', ' 4801 ']) {
      const c = capture();
      const appended: Array<{ path: string; line: string }> = [];
      const code = await runValueDensityCli(
        [
          'decline',
          '--repo',
          'kookr-ai/kookr',
          '--title',
          'arch: share helper fn',
          '--source',
          'architecture-health-check',
          '--json',
        ],
        {
          env: { HOME: '/tmp/vd-home', KOOKR_PORT: rawPort },
          out: c.out,
          err: c.err,
          now: () => new Date('2026-08-01T17:00:00Z'),
          appendLine: (path, line) => appended.push({ path, line }),
        },
      );
      expect(code).toBe(0);
      expect(appended[0]!.path).toBe(
        '/tmp/vd-home/.kookr-4801/playbook-state/value-density/declined/kookr-ai-kookr.jsonl',
      );
    }
  });

  it('calls runGh only once when --include-open-issues is omitted', async () => {
    const c = capture();
    let callCount = 0;
    const code = await runValueDensityCli(
      ['composition', '--repo', 'kookr-ai/kookr', '--no-persist', '--json'],
      {
        out: c.out,
        err: c.err,
        now: () => new Date('2026-08-01T17:00:00Z'),
        runGh: () => {
          callCount += 1;
          return '[]';
        },
      },
    );
    expect(code).toBe(0);
    expect(callCount).toBe(1);
    const payload = JSON.parse(c.lines[0]!);
    expect(payload.openIssuesInWindow).toBeUndefined();
    expect(payload.seedCounts).toBeUndefined();
  });

  it('keeps writing to legacy double-hyphen ledger when only legacy file exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vd-legacy-'));
    try {
      const legacyDir = join(dir, 'playbook-state', 'value-density', 'declined');
      const fs = await import('node:fs');
      fs.mkdirSync(legacyDir, { recursive: true });
      const legacyPath = join(legacyDir, 'jeanibarz--lucy.jsonl');
      writeFileSync(legacyPath, '');

      const c = capture();
      const appended: Array<{ path: string; line: string }> = [];
      const code = await runValueDensityCli(
        [
          'decline',
          '--repo',
          'jeanibarz/lucy',
          '--title',
          'arch: share helper fn',
          '--source',
          'architecture-health-check',
          '--kookr-dir',
          dir,
          '--json',
        ],
        {
          out: c.out,
          err: c.err,
          now: () => new Date('2026-08-01T17:00:00Z'),
          appendLine: (path, line) => appended.push({ path, line }),
        },
      );
      expect(code).toBe(0);
      expect(appended[0]!.path).toBe(legacyPath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns 4 when gh fails', async () => {
    const c = capture();
    const code = await runValueDensityCli(
      ['composition', '--repo', 'jeanibarz/lucy', '--no-persist'],
      {
        out: c.out,
        err: c.err,
        runGh: () => {
          throw new Error('boom');
        },
      },
    );
    expect(code).toBe(4);
  });

  it('appends a decline record', async () => {
    const c = capture();
    const appended: Array<{ path: string; line: string }> = [];
    const code = await runValueDensityCli(
      [
        'decline',
        '--repo',
        'jeanibarz/lucy',
        '--title',
        'arch: share cleanHtmlText',
        '--source',
        'architecture-health-check',
        '--reason-code',
        'cosmetic_subthreshold',
        '--reason',
        'cosmetic refactor declined',
        '--kookr-dir',
        '/tmp/vd-test',
        '--json',
      ],
      {
        out: c.out,
        err: c.err,
        now: () => new Date('2026-08-01T17:00:00Z'),
        appendLine: (path, line) => appended.push({ path, line }),
      },
    );
    expect(code).toBe(0);
    expect(appended).toHaveLength(1);
    expect(appended[0]!.path).toContain('value-density/declined');
    const rec = JSON.parse(appended[0]!.line);
    expect(rec.reasonCode).toBe('cosmetic_subthreshold');
    expect(rec.reason).toBe('cosmetic refactor declined');
    expect(rec.title).toBe('arch: share cleanHtmlText');
    expect(rec.source).toBe('architecture-health-check');
    expect(rec.cosmetic).toBe(true);
  });
});

describe('listMergedPrsInWindow / listOpenIssuesInWindow', () => {
  it('maps gh json to work items and preserves compatibility when mergedAt is omitted', () => {
    const items = listMergedPrsInWindow(
      () =>
        JSON.stringify([
          { title: 'feat: a', labels: [{ name: 'x' }] },
          { title: 'fix: b', labels: ['y'] },
        ]),
      'o/r',
      '2026-08-01',
      Date.parse('2026-08-01T12:00:00Z'),
    );
    expect(items).toEqual([
      { title: 'feat: a', labels: ['x'] },
      { title: 'fix: b', labels: ['y'] },
    ]);
  });

  it('filters PRs and open issues strictly by cutoffMs when timestamps are present', () => {
    const cutoff = Date.parse('2026-08-01T12:00:00Z');
    const prs = listMergedPrsInWindow(
      () =>
        JSON.stringify([
          { title: 'feat: before', labels: [], mergedAt: '2026-08-01T11:59:59Z' },
          { title: 'feat: at', labels: [], mergedAt: '2026-08-01T12:00:00Z' },
          { title: 'feat: after', labels: [], mergedAt: '2026-08-01T15:00:00Z' },
        ]),
      'o/r',
      '2026-08-01',
      cutoff,
    );
    expect(prs.map((p) => p.title)).toEqual(['feat: at', 'feat: after']);

    const issues = listOpenIssuesInWindow(
      () =>
        JSON.stringify([
          { title: 'old', labels: [], createdAt: '2026-08-01T10:00:00Z', body: '' },
          { title: 'new', labels: [{ name: 'bug' }], createdAt: '2026-08-01T12:00:01Z', body: 'hi' },
        ]),
      'o/r',
      '2026-08-01',
      cutoff,
    );
    expect(issues).toEqual([{ title: 'new', labels: ['bug'], body: 'hi' }]);
  });
});
