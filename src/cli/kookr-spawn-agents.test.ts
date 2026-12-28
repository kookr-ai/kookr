/**
 * #4467: AVAILABLE_AGENT_TYPES (src/shared/contracts/agent-types.ts) is the
 * source of truth for launchable agent types, while bin/kookr-spawn.js and
 * docs/reference/cli.md maintain inline copies so the CLI runs without a build.
 * Keep both in lockstep so a newly added agent type is never offered by the
 * launch form while refused by `kookr spawn --agent`.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ACCEPTED_AGENTS, UsageError, parseArgs } from '../../bin/kookr-spawn.js';
import { AGENT_TYPES, AVAILABLE_AGENT_TYPES } from '../shared/contracts/agent-types.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('kookr-spawn ACCEPTED_AGENTS parity with AVAILABLE_AGENT_TYPES (#4467)', () => {
  const launchable = AVAILABLE_AGENT_TYPES.map((entry) => entry.type);

  it('ACCEPTED_AGENTS contains exactly the launchable agent types', () => {
    expect([...ACCEPTED_AGENTS].sort()).toEqual([...launchable].sort());
  });

  it('parseArgs accepts every launchable agent type', () => {
    for (const agent of launchable) {
      expect(parseArgs(['--agent', agent]).agent).toBe(agent);
    }
  });

  it('parseArgs normalizes short agy aliases to agy-cli', () => {
    for (const alias of ['agy', 'antigravity', 'antigravity-cli']) {
      expect(parseArgs(['--agent', alias]).agent).toBe('agy-cli');
    }
  });

  it('parseArgs rejects identity-only and unknown agent types', () => {
    const identityOnly = AGENT_TYPES.filter((type) => !launchable.includes(type));
    for (const agent of [...identityOnly, 'not-an-agent']) {
      expect(() => parseArgs(['--agent', agent])).toThrow(UsageError);
    }
  });

  it('docs/reference/cli.md documents every launchable agent type for --agent', () => {
    const cliDoc = readFileSync(join(REPO_ROOT, 'docs/reference/cli.md'), 'utf8');
    const row = cliDoc.split('\n').find((line) => line.startsWith('| `-a`, `--agent` |'));
    expect(row, 'expected `-a`, `--agent` table row in docs/reference/cli.md').toBeDefined();
    for (const agent of launchable) {
      expect(row, `docs/reference/cli.md --agent row is missing ${agent}`).toContain(`\`${agent}\``);
    }
  });
});
