// Tests for the local-model route of the oss-pr-notebook-lessons skill. The Python scripts carry their own
// unittest files (test_*.py); this file runs them under vitest so CI covers them, and checks the two
// non-Python files: daemon.sh and consolidate-workflow.js. No model, network or notebook is touched.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HERE = import.meta.dirname;
const hasPython = spawnSync('python3', ['--version']).status === 0;

describe.skipIf(!hasPython)('oss-pr-notebook-lessons local route', () => {
  it('passes the Python unit tests of filters, consolidate scripts and the mining scripts', () => {
    const r = spawnSync('python3', ['-m', 'unittest', 'discover', '-s', HERE, '-p', 'test_*.py'], { encoding: 'utf8', cwd: HERE });
    expect(r.status, r.stderr).toBe(0);
    const ran = /Ran (\d+) tests/.exec(r.stderr);
    expect(Number(ran?.[1] ?? 0)).toBeGreaterThanOrEqual(50);
  });

  describe('daemon.sh', () => {
    const daemon = (args, state, extra = {}) =>
      spawnSync('bash', [join(HERE, 'daemon.sh'), ...args], { encoding: 'utf8', env: { ...process.env, LOCAL_LESSONS_STATE: state, ...extra } });

    it('reports an empty state without failing', () => {
      const state = mkdtempSync(join(tmpdir(), 'local-daemon-'));
      try {
        const r = daemon(['status'], state);
        expect(r.status).toBe(0);
        expect(r.stdout).toContain('not running');
        expect(r.stdout).toContain('queue: none');
      } finally {
        rmSync(state, { recursive: true, force: true });
      }
    });

    it('refuses to start without a queue or without an endpoint', () => {
      const state = mkdtempSync(join(tmpdir(), 'local-daemon-'));
      try {
        const noQueue = daemon(['start'], state, { BASE_URL: 'http://127.0.0.1:9/v1', MODEL: 'm' });
        expect(noQueue.status).toBe(2);
        expect(noQueue.stdout).toContain('no queue');
        writeFileSync(join(state, 'queue.txt'), 'a/b\n');
        const noUrl = daemon(['start'], state, { BASE_URL: '', MODEL: '' });
        expect(noUrl.status).not.toBe(0);
      } finally {
        rmSync(state, { recursive: true, force: true });
      }
    });

    it('passes extra run_repo.py arguments after a "--" so queue_loop.py does not reject them', () => {
      const src = readFileSync(join(HERE, 'daemon.sh'), 'utf8');
      expect(src).toContain('args+=(-- "$@")');
    });
  });

  describe('consolidate-workflow.js', () => {
    const src = readFileSync(join(HERE, 'consolidate-workflow.js'), 'utf8');

    it('parses as a workflow script body', () => {
      const body = src.replace('export const meta', 'const meta');
      const r = spawnSync('node', ['--check', '-'], { input: `async function w(args, agent, parallel, pipeline, phase, log) {\n${body}\n}`, encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
    });

    it('takes the model from args and defaults to sonnet', () => {
      expect(src).toContain("const MODEL = A.model || 'sonnet'");
      expect(src).not.toMatch(/model: 'opus'/);
      // one model for every agent: no second, hard-coded tier
      expect(src.match(/model: MODEL/g)).toHaveLength(6);
      expect(src).not.toMatch(/model: (?!MODEL)[A-Z']/);
    });

    it('passes the judgment-call flag of the expert skeptic through to the result', () => {
      expect(src).toContain('wisdom_candidate: !!b.wisdom_candidate');
      expect(src).toContain("tradeoff: b.tradeoff || ''");
    });

    it('never tells an agent to write to a notebook', () => {
      expect(src).toContain('READ-ONLY on notebooks');
    });
  });
});
