import { describe, test, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePlaybook } from './playbook-parser.js';

/**
 * Contract tests for architecture-health-check emission-budget wiring (#1607)
 * and value-density governor (#1846).
 */
describe('architecture-health-check playbook', () => {
  const playbookPath = join(
    import.meta.dirname,
    '..',
    '..',
    'plugin',
    'playbooks',
    'architecture-health-check.md',
  );
  const content = readFileSync(playbookPath, 'utf-8');
  const pb = parsePlaybook(content, 'architecture-health-check.md', '/');
  const phase3 = pb.body.slice(pb.body.indexOf('## Phase 3 — Create Issues'));

  test('parses with maxIssues and value-density parameters', () => {
    expect(pb.name).toBe('Architecture Health Check');
    expect(pb.parameters.some((p) => p.name === 'maxIssues')).toBe(true);
    expect(pb.parameters.some((p) => p.name === 'maxRefactorPerWindow')).toBe(true);
    expect(pb.parameters.some((p) => p.name === 'minDriftScoreDelta')).toBe(true);
  });

  test('Phase 3 uses emission plan fail-closed and ALLOWED gate', () => {
    expect(phase3).toContain('kookr emission plan');
    expect(phase3).toMatch(/emission plan failed|refusing to file/i);
    expect(phase3).toContain('ALLOWED');
    expect(phase3).toMatch(/FILED.*-ge.*"\$ALLOWED"|FILED=0/);
    expect(phase3).toContain('kookr emission defer');
    expect(phase3).toContain('kookr emission dedupe');
    expect(phase3).toContain('isDuplicate');
    expect(phase3).toContain('kookr emission metrics');
    expect(phase3).toContain('playbook-state/emission-metrics');
    expect(phase3).toMatch(/netBacklogDelta7d/);
  });

  test('Phase 3 gates refactor-class filing via value-density admit + decline log', () => {
    expect(phase3).toContain('kookr value-density admit');
    expect(phase3).toContain('kookr value-density decline');
    expect(phase3).toContain('kookr value-density composition');
    expect(phase3).toContain('REFACTOR_FILED');
    expect(phase3).toContain('--refactor-count');
    expect(phase3).toContain('--max-refactor');
    expect(phase3).toContain('--min-drift-delta');
    expect(phase3).toContain('--reason-code');
    expect(phase3).toContain('refactorCount');
    expect(phase3).toContain('playbook-state/value-density');
    expect(phase3).toMatch(/cosmetic|value-density decline/i);
  });

  test('routes only large dependent architecture refactors through the RFC-first playbook', () => {
    expect(pb.body).toContain('## Large-Refactor Threshold');
    const threshold = pb.body.slice(
      pb.body.indexOf('## Large-Refactor Threshold'),
      pb.body.indexOf('## Phase 3 — Create Issues'),
    );
    expect(threshold).toMatch(/behavior-preserving.*structural/i);
    expect(threshold).toMatch(/size.*large/i);
    expect(threshold).toMatch(/at least two|2\+/i);
    expect(threshold).toMatch(/ordered.*depend/i);
    const normalizedThreshold = threshold.replace(/\s+/g, ' ');
    for (const label of [
      'Repository',
      'Finding key',
      'Finding title',
      'Source reference',
      'Verified evidence and affected boundaries',
      'Ordered phase plan',
    ]) {
      expect(normalizedThreshold).toContain(label);
    }

    expect(phase3).toContain('architecture-refactor-rfc.md');
    expect(phase3).toContain('rfc-first');
    expect(phase3).toContain('--idempotency-key');
    const route = phase3.indexOf('RFC-first routing gate');
    const routePredicate = phase3.indexOf('if [ "${FINDING_ROUTE:-plain-issue}" = "rfc-first" ]; then');
    const routeContinue = phase3.indexOf('continue', routePredicate);
    const plainIssue = phase3.indexOf('# ... gh issue create ...');
    expect(route).toBeGreaterThan(-1);
    expect(routePredicate).toBeGreaterThan(route);
    expect(routeContinue).toBeGreaterThan(routePredicate);
    expect(plainIssue).toBeGreaterThan(route);
    expect(plainIssue).toBeGreaterThan(routeContinue);

    const rfcBranch = phase3.slice(routePredicate, plainIssue);
    const launchCommand = rfcBranch.slice(
      rfcBranch.indexOf('RFC_SPAWN_JSON=$(kookr spawn -C "$(pwd)"'),
      rfcBranch.indexOf('|| { echo "architecture-health-check: RFC-first launch ambiguous'),
    );
    expect(launchCommand).toContain('--prompt-file "$RFC_HANDOFF_FILE"');
    expect(launchCommand).toContain('--playbook architecture-refactor-rfc.md --playbook-scope plugin');
    expect(launchCommand).not.toContain('--criteria');
    expect(rfcBranch).toContain(
      '|| { echo "architecture-health-check: RFC-first launch ambiguous; stop and inspect idempotency state before retry"; exit 0; }',
    );

    const taskRead = rfcBranch.slice(
      rfcBranch.indexOf('if ! curl -fsS --max-time 5'),
      rfcBranch.indexOf('# Record rfcTaskId'),
    );
    expect(taskRead).toContain('/api/tasks/$RFC_TASK_ID');
    expect(taskRead).toContain('.taskId == $taskId');
    expect(taskRead).toContain('exit 0');

    const counters = rfcBranch.slice(rfcBranch.indexOf('FILED=$((FILED + 1))'));
    expect(counters).toContain('if [ "$ADMIT_PM" != "true" ] && { [ "$ADMIT_REFACTOR" = "true" ] || [ "$ADMIT_CLASS" = "fix" ]; }; then');
    expect(counters).toContain('REFACTOR_FILED=$((REFACTOR_FILED + 1))');
  });

  test('preserves plain issue creation below the large-refactor threshold', () => {
    expect(phase3).toMatch(/below.*large-refactor threshold.*existing.*issue/i);
    expect(phase3).toContain('# ... gh issue create ...');
    const reportOnlyGuard = phase3.indexOf('If `{{maxIssues}}` is `0`, skip this phase entirely');
    const rfcSpawn = phase3.indexOf('kookr spawn');
    expect(reportOnlyGuard).toBeGreaterThan(-1);
    expect(rfcSpawn).toBeGreaterThan(reportOnlyGuard);
  });

  test('uses canonical changeShape labels (bug for corrective, issueLabel otherwise) and excludes reductive', () => {
    expect(pb.body).toMatch(/`changeShape` \(`additive` \| `corrective` \| `structural` \| `reductive`/);
    expect(phase3).toContain('`bug` for `changeShape: corrective` findings');
    expect(phase3).toContain('`{{issueLabel}}` for `structural` or `additive` findings');
    expect(phase3).toMatch(/never file `changeShape: reductive` findings as plain issues/i);
    expect(phase3).toMatch(/Skip creating plain issues for:\s+- `changeShape: reductive` findings/);
  });

  test('runs dedupe before admit, uses canonical slug + KOOKR_PORT dir, and caps non-PM AHC fixes', () => {
    const dedupeIdx = phase3.indexOf('kookr emission dedupe');
    const admitIdx = phase3.indexOf('kookr value-density admit');
    expect(dedupeIdx).toBeGreaterThan(-1);
    expect(admitIdx).toBeGreaterThan(dedupeIdx);

    expect(phase3).not.toContain('KOOKR_DATA_DIR');
    expect(phase3).toContain('KOOKR_PORT');
    expect(phase3).toContain('KOOKR_PORT_NUM=$((10#$KOOKR_PORT_TRIMMED))');
    expect(phase3).toContain('KOOKR_DIR="$HOME/.kookr-${KOOKR_PORT_NUM}"');
    expect(phase3).toContain('<!-- kookr-ahc-finding -->');
    expect(phase3).toContain('Source: architecture-health-check (findingKey: <findingKey>)');
    expect(phase3).toContain("REPO_SLUG=$(printf '%s' \"$REPO\" | tr '/.' '-')");
    expect(phase3).not.toContain("tr '/.' '--'");
    expect(phase3).toContain('--include-open-issues --kookr-dir "$KOOKR_DIR"');
    expect(phase3).toContain('.seedCounts.ahcWindowCount // .seedCounts.refactorCount // .report.refactorCount // 0');
    expect(phase3).toContain('--repo "$REPO"');
    expect(phase3).toContain('--labels "$ISSUE_LABELS"');
    expect(phase3).toContain('--source architecture-health-check');
    expect(phase3).toContain('--kookr-dir "$KOOKR_DIR"');
    expect(phase3).toContain('if [ "$ADMIT_PM" != "true" ] && { [ "$ADMIT_REFACTOR" = "true" ] || [ "$ADMIT_CLASS" = "fix" ]; }; then');
  });

  test('supports multi-root auto-detect, excludeGlobs, dated reports, and short-circuit parameters', () => {
    const byName = new Map(pb.parameters.map((p) => [p.name, p]));
    expect(byName.get('srcRoot')?.default).toBe('');
    expect(byName.get('srcRoots')?.default).toBe('');
    expect(byName.get('excludeGlobs')?.default).toContain('node_modules');
    expect(byName.get('reportPath')?.default).toBe('');
    expect(byName.get('force')?.default).toBe('false');
    expect(byName.get('wipCap')?.default).toBe('5');
    expect(byName.get('minChangedFiles')?.default).toBe('3');
    expect(byName.get('minChangedLines')?.default).toBe('100');
    expect(byName.get('maxNoChangeStreak')?.default).toBe('2');

    const phase0 = pb.body.slice(
      pb.body.indexOf('## Phase 0 —'),
      pb.body.indexOf('## Phase 1 —'),
    );
    expect(phase0).toContain('os.path.realpath');
    expect(phase0).toContain('os.path.commonpath');
    expect(phase0).toContain('auto_candidates');
    expect(phase0).toContain('division-by-zero guard');
    expect(phase0).toContain('RUNS_DIR="$STATE_DIR/runs"');
    expect(phase0).toContain('REPORT_PATH="$RUNS_DIR/$(date -u +%Y%m%d-%H%M).md"');
    expect(phase0).toContain('state.json');
    expect(phase0).toContain('"noChangeStreak"');
    expect(phase0).toContain('"reconsideredKeys"');
    expect(phase0).not.toContain('"driftScore"');
    expect(phase0).not.toContain('"recentlyFiledPaths"');
    expect(phase0).not.toContain('"findings"');
    expect(phase0).toContain('git status --porcelain');
    expect(phase0).toContain('git merge-base --is-ancestor');
    expect(phase0).toContain('--numstat');
    expect(phase0).toContain('<!-- kookr-ahc-finding -->');
    expect(phase0).toContain('kookr chain stop --reason');
    expect(phase0).toContain('WIP cap reached');
    expect(phase0).toContain('No qualifying code changes');
    expect(phase0.indexOf('Unchanged-code check (first)')).toBeLessThan(
      phase0.indexOf('WIP-cap check (second)'),
    );
  });

  test('activates Phase 1D, cross-root checks, harness fallback, and same-run batching', () => {
    const phase1 = pb.body.slice(
      pb.body.indexOf('## Phase 1 —'),
      pb.body.indexOf('## Phase 2 —'),
    );
    expect(phase1).toContain('Cross-harness fallback');
    expect(phase1).toContain('plugin/agents/*.md');
    expect(phase1).toContain('architecture-drift-signals');
    expect(phase1).toContain('### 1D. Architecture Drift & Reductive Health (`architecture-drift-detector`)');
    expect(phase1).toContain('docs/system-models/');
    expect(phase1).toContain('docs/rfc-*.md');
    expect(phase1).toContain('never propose re-enabling disabled GitHub Actions');
    expect(phase1).toContain('per-root FP001');
    expect(phase1).toContain('cross-root FP002 / FP006');
    expect(phase1).toContain('cross-root cycles');

    const phase2 = pb.body.slice(
      pb.body.indexOf('## Phase 2 —'),
      pb.body.indexOf('## Large-Refactor Threshold'),
    );
    expect(phase2).toContain('### Same-Run Finding Batching');
    expect(phase2).toContain('label homogeneity');
    expect(phase2).toContain('#4621');
    expect(phase2).toContain('#4623');
    expect(phase2).toContain('cross-issue file-path hard-dedupe');
  });

  test('wires anti-churn contract, scoped deferred-ideas resurfacing, defer flags, and clean state checkpoint', () => {
    expect(phase3).toContain('**Implementation contract:**');
    expect(phase3).toContain('deferred-ideas/${REPO_SLUG}.jsonl');
    expect(phase3).toContain("source = row.get('source')");
    expect(phase3).toContain("if not isinstance(source, str) or source != 'architecture-health-check':");
    expect(phase3).toContain("reason_code = row.get('reasonCode')");
    expect(phase3).toContain("if isinstance(reason_code, str) and reason_code == 'deferred_depth_cap':");
    expect(phase3).toContain('timedelta(days=14)');
    expect(phase3).toContain('reconsideredKeys');
    expect(phase3).toContain('--state all');
    expect(phase3).toContain('--reason-code deferred_budget');
    expect(phase3).toContain('--reason-code declined_value_density');
    expect(phase3).toContain('--allowed-budget "$ALLOWED"');
    expect(phase3).toContain('--open-backlog "$OPEN_BACKLOG"');
    expect(phase3).toContain('--finding-key "$FINDING_KEY"');
    expect(phase3).toContain('STATE_CLEAN=0');
    expect(phase3).toContain('### Commit Checkpoint (`state.json`)');
    expect(phase3).toContain('os.replace(tmp, state_path)');
    expect(phase3).toContain("'noChangeStreak': 0");
  });

  test('avoids GNU-only and bash-4-only shell idioms in embedded scripts', () => {
    const bashBlocks = Array.from(
      pb.body.matchAll(/```bash\n([\s\S]*?)```/g),
      (m) => m[1] ?? '',
    ).join('\n');
    expect(bashBlocks.length).toBeGreaterThan(0);
    expect(bashBlocks).not.toMatch(/\breadlink\s+-f\b/);
    expect(bashBlocks).not.toMatch(/\bmapfile\b|\breadarray\b/);
    expect(bashBlocks).not.toMatch(/\bdeclare\s+-A\b/);
    expect(bashBlocks).not.toMatch(/\bsed\s+-i\b/);
    expect(bashBlocks).not.toMatch(/\$\{[A-Za-z_][A-Za-z0-9_]*,,\}/);
  });

  test('closes STATE_CLEAN, reconsideredKeys, and cross-block checkpoint review findings', () => {
    const phase0 = pb.body.slice(
      pb.body.indexOf('## Phase 0 —'),
      pb.body.indexOf('## Phase 1 —'),
    );
    expect(phase0).toContain('.current-roots.json');
    expect(phase0).toContain("re.fullmatch(r'[0-9a-fA-F]{40}', last_sha)");
    expect(phase0).toContain('core.quotepath=false');
    expect(phase0).toContain('--no-renames');
    expect(phase0).toContain('No scannable source files found under resolved roots');
    const forceIdx = phase0.indexOf('if [ "$FORCE" != "true" ]; then');
    const preWip = phase0.slice(forceIdx, phase0.indexOf('OPEN_AHC_RAW=', forceIdx));
    expect(preWip).not.toContain('failing open to full scan');
    expect(preWip).toContain('proceeding to WIP check');

    expect(phase3).toContain('RECONSIDERED_TMP');
    expect(phase3).toContain('if not isinstance(row, dict):');
    expect(phase3).toContain('rm -f "/tmp/kookr-dedupe-$$.log"; echo "dedupe failed');
    expect(phase3).toContain('gh issue create --repo "$REPO"');
    expect(phase3).toContain('STATE_CLEAN=0; continue; }');
    expect(phase3).toContain("if [ '{{maxIssues}}' != '0' ]");
    expect(phase3).toContain('advance = state_clean and max_issues != \'0\'');
    expect(phase3).toContain('elif new_keys or prev:');

    const rfcStart = phase3.indexOf('if [ "${FINDING_ROUTE:-plain-issue}" = "rfc-first" ]; then');
    const rfcSpawn = phase3.indexOf('RFC_SPAWN_JSON=', rfcStart);
    const rfcPreChecks = phase3.slice(rfcStart, rfcSpawn);
    expect((rfcPreChecks.match(/STATE_CLEAN=0/g) ?? []).length).toBe(2);
  });

  test('executes Phase 0 root-resolver Python block and rejects /, /etc, and symlink escapes', () => {
    const m = pb.body.match(/ROOTS_JSON=\$\(python3 -[^\n]*<<'PY'\n([\s\S]*?)\nPY/);
    expect(m).not.toBeNull();
    const pyScript = m![1]!;

    const root = mkdtempSync(join(tmpdir(), 'ahc-roots-test-'));
    const outside = mkdtempSync(join(tmpdir(), 'ahc-outside-'));
    try {
      mkdirSync(join(root, 'src'), { recursive: true });
      writeFileSync(join(root, 'src', 'index.ts'), 'export const x = 1;\n');
      symlinkSync(outside, join(root, 'escape'));

      const run = (srcRoots: string) => {
        const res = spawnSync('python3', ['-c', pyScript, root, srcRoots, '', 'node_modules,dist'], {
          encoding: 'utf8',
        });
        expect(res.status, res.stderr).toBe(0);
        return JSON.parse(res.stdout) as {
          roots: string[];
          rejected: Array<[string, string]>;
          fileCounts: Record<string, number>;
          totalFiles: number;
        };
      };

      const slash = run('/');
      expect(slash.roots).toEqual([]);
      expect(slash.rejected.map(([r]) => r)).toContain('/');

      const etc = run('/etc');
      expect(etc.roots).toEqual([]);
      expect(etc.rejected.map(([r]) => r)).toContain('/etc');

      const mixed = run('escape,src,src/');
      expect(mixed.roots).toEqual(['src']);
      expect(mixed.fileCounts).toEqual({ src: 1 });
      expect(mixed.totalFiles).toBe(1);
      expect(mixed.rejected.map(([r]) => r)).toContain('escape');
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('executes Phase 0 DIFF_STATS Python block and excludes renamed test files', () => {
    const m = pb.body.match(/DIFF_STATS=\$\(python3 -[^\n]*<<'PY'\n([\s\S]*?)\nPY/);
    expect(m).not.toBeNull();
    const pyScript = m![1]!;

    const repo = mkdtempSync(join(tmpdir(), 'ahc-diff-test-'));
    const git = (...args: string[]) => {
      const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
      expect(res.status, `git ${args.join(' ')}: ${res.stderr}`).toBe(0);
      return res.stdout.trim();
    };
    try {
      git('init');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test User');
      mkdirSync(join(repo, 'src'), { recursive: true });
      mkdirSync(join(repo, 'tests'), { recursive: true });
      const bigBody = Array.from({ length: 120 }, (_, i) => `x_${i} = ${i}`).join('\n') + '\n';
      writeFileSync(join(repo, 'tests', 'old_test.py'), bigBody);
      writeFileSync(join(repo, 'src', 'app.py'), 'val = 1\n');
      git('add', '.');
      git('commit', '-m', 'init');
      const baseSha = git('rev-parse', 'HEAD');

      git('mv', 'tests/old_test.py', 'src/new_test.py');
      git('commit', '-m', 'rename test file');

      const res1 = spawnSync('python3', ['-c', pyScript, 'node_modules,dist', baseSha, 'src', 'tests'], {
        cwd: repo,
        encoding: 'utf8',
      });
      expect(res1.status, res1.stderr).toBe(0);
      expect(JSON.parse(res1.stdout)).toEqual({ changedFiles: 0, changedLines: 0 });

      writeFileSync(join(repo, 'src', 'app.py'), 'val = 2\nval2 = 3\n');
      git('add', 'src/app.py');
      git('commit', '-m', 'real code change');

      const res2 = spawnSync('python3', ['-c', pyScript, 'node_modules,dist', baseSha, 'src', 'tests'], {
        cwd: repo,
        encoding: 'utf8',
      });
      expect(res2.status, res2.stderr).toBe(0);
      expect(JSON.parse(res2.stdout)).toEqual({ changedFiles: 1, changedLines: 3 });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
