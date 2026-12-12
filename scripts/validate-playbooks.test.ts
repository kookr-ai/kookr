import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { validatePlaybooks } from './validate-playbooks';

const repoRoot = process.cwd();
const scriptPath = join(repoRoot, 'scripts/validate-playbooks.ts');
const tsxLoader = import.meta.resolve('tsx');

const GOOD_PLAYBOOK = `---
name: Good Playbook
description: A playbook that parses cleanly.
checklist:
  - Step one
  - Step two
---

# Good Playbook

Body content.
`;

// Missing the required \`name\` field — parsePlaybook throws PlaybookParseError.
const BROKEN_PLAYBOOK = `---
description: A playbook with no name.
---

# Broken Playbook
`;

// A typo'd \`checkist:\` that the parser silently ignores — the class of bug
// this gate is meant to surface.
const TYPO_KEY_PLAYBOOK = `---
name: Typo Playbook
description: Has an unrecognized frontmatter key.
checkist:
  - This checklist silently vanishes.
---

# Typo Playbook
`;

// A select that enumerates agent types: an agent type added to Kookr later
// would be missing from it until someone edits the playbook.
const HARDCODED_AGENTS_PLAYBOOK = `---
name: Agent Picker Playbook
description: Lets the operator pick the agent for child tasks.
parameters:
  - name: childAgent
    description: Agent type for child tasks
    required: true
    default: "default"
    type: select
    options:
      - label: "Server default"
        value: "default"
      - label: "Claude Code"
        value: "claude-code"
      - label: "Codex CLI"
        value: "codex-cli"
---

# Agent Picker Playbook
`;

function makeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'kookr-validate-playbooks-'));
  for (const [relativePath, content] of Object.entries(files)) {
    const abs = join(root, relativePath);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return root;
}

describe('validate-playbooks', () => {
  it('passes on the real shipped playbook set', () => {
    const { errors } = validatePlaybooks(repoRoot);
    expect(errors, errors.map((e) => `${e.file}: ${e.message}`).join('\n')).toEqual([]);
  });

  it('reports a parse error for a broken bundled playbook', () => {
    const root = makeRepo({ 'plugin/playbooks/broken.md': BROKEN_PLAYBOOK });
    try {
      const { errors, warnings } = validatePlaybooks(root);
      expect(errors).toHaveLength(1);
      expect(errors[0].message).toMatch(/missing required field: name/);
      expect(warnings).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a parameter that lists agent types in its static options', () => {
    const root = makeRepo({ 'plugin/playbooks/hardcoded-agents.md': HARDCODED_AGENTS_PLAYBOOK });
    try {
      const { errors } = validatePlaybooks(root);
      expect(errors).toHaveLength(1);
      expect(errors[0].message).toContain('parameter "childAgent" lists agent types in its options (claude-code, codex-cli)');
      expect(errors[0].message).toContain('Remove those options and add "source: agent-types"');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('accepts an agent parameter that uses the agent-types source', () => {
    const root = makeRepo({
      'plugin/playbooks/sourced-agents.md': HARDCODED_AGENTS_PLAYBOOK
        .replace('    type: select\n', '    type: select\n    source: agent-types\n')
        .replace(/      - label: "Claude Code"[\s\S]*?value: "codex-cli"\n/, ''),
    });
    try {
      expect(validatePlaybooks(root).errors).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects an agent listed next to the agent-types source', () => {
    // The source already offers every launchable agent. A listed agent would
    // stay in the dropdown even on a server that cannot launch it.
    const root = makeRepo({
      'plugin/playbooks/listed-agent.md': HARDCODED_AGENTS_PLAYBOOK
        .replace('    type: select\n', '    type: select\n    source: agent-types\n'),
    });
    try {
      const { errors } = validatePlaybooks(root);
      expect(errors).toHaveLength(1);
      expect(errors[0].message).toContain('parameter "childAgent" lists agent types in its options (claude-code, codex-cli)');
      expect(errors[0].message).toContain('"source: agent-types" already offers every agent type');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a parameter source the launch form does not know', () => {
    const root = makeRepo({
      'plugin/playbooks/unknown-source.md': HARDCODED_AGENTS_PLAYBOOK
        .replace('    type: select\n', '    type: select\n    source: agent-typos\n')
        .replace(/      - label: "Claude Code"[\s\S]*?value: "codex-cli"\n/, ''),
    });
    try {
      const { errors } = validatePlaybooks(root);
      expect(errors).toHaveLength(1);
      expect(errors[0].message).toContain('parameter "childAgent" names unknown source "agent-typos"');
      expect(errors[0].message).toContain('tracked-projects, agent-types');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('warns on unrecognized frontmatter keys without erroring', () => {
    const root = makeRepo({ 'plugin/playbooks/typo.md': TYPO_KEY_PLAYBOOK });
    try {
      const { errors, warnings } = validatePlaybooks(root);
      expect(errors).toEqual([]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toContain('checkist');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('ignores the dev-tree .claude/playbooks location', () => {
    // Discovery never loads .claude/playbooks; the gate scopes to plugin/playbooks.
    const root = makeRepo({ '.claude/playbooks/broken.md': BROKEN_PLAYBOOK });
    try {
      const { errors, warnings } = validatePlaybooks(root);
      expect(errors).toEqual([]);
      expect(warnings).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('CLI exits 0 on a clean playbook set', () => {
    const root = makeRepo({ 'plugin/playbooks/good.md': GOOD_PLAYBOOK });
    try {
      const result = spawnSync(process.execPath, ['--import', tsxLoader, scriptPath, root], {
        encoding: 'utf8',
        env: { ...process.env, TSX_DISABLE_CACHE: '1' },
      });
      expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
      expect(result.stdout).toContain('Playbook validation passed.');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('CLI passes (exit 0) when only unknown-key warnings are present', () => {
    // The default, non-strict contract: a shipped-playbook typo warns on stderr
    // but must not block a push. Guards against a regression that flips the
    // strict default and fails warning-only runs.
    const root = makeRepo({ 'plugin/playbooks/typo.md': TYPO_KEY_PLAYBOOK });
    try {
      const result = spawnSync(process.execPath, ['--import', tsxLoader, scriptPath, root], {
        encoding: 'utf8',
        env: { ...process.env, TSX_DISABLE_CACHE: '1' },
      });
      expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
      expect(result.stdout).toContain('Playbook validation passed.');
      expect(result.stderr).toContain('checkist');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('accumulates errors across multiple broken playbooks', () => {
    const root = makeRepo({
      'plugin/playbooks/broken-a.md': BROKEN_PLAYBOOK,
      'plugin/playbooks/broken-b.md': BROKEN_PLAYBOOK,
    });
    try {
      const { errors } = validatePlaybooks(root);
      expect(errors).toHaveLength(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('CLI exits 1 on a broken playbook', () => {
    const root = makeRepo({ 'plugin/playbooks/broken.md': BROKEN_PLAYBOOK });
    try {
      const result = spawnSync(process.execPath, ['--import', tsxLoader, scriptPath, root], {
        encoding: 'utf8',
        env: { ...process.env, TSX_DISABLE_CACHE: '1' },
      });
      expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(1);
      expect(result.stderr).toContain('Playbook validation failed:');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('CLI exits 2 on an unknown flag', () => {
    const result = spawnSync(process.execPath, ['--import', tsxLoader, scriptPath, '--bogus'], {
      encoding: 'utf8',
      env: { ...process.env, TSX_DISABLE_CACHE: '1' },
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Unknown flag(s): --bogus');
  });

  it('CLI --strict escalates unknown-key warnings to failure', () => {
    const root = makeRepo({ 'plugin/playbooks/typo.md': TYPO_KEY_PLAYBOOK });
    try {
      const result = spawnSync(process.execPath, ['--import', tsxLoader, scriptPath, '--strict', root], {
        encoding: 'utf8',
        env: { ...process.env, TSX_DISABLE_CACHE: '1' },
      });
      expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(1);
      expect(result.stderr).toContain('failing due to --strict');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
