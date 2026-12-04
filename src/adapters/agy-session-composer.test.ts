import { describe, test, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AGY_TOOLKIT_PLUGIN_NAME,
  AGY_WORKSPACE_COMPAT_PLUGIN_NAME,
  buildAgyHooksConfig,
  composeAgySession,
  translateClaudeAgentMarkdownForAgy,
} from './agy-session-composer.js';

describe('agy-session-composer', () => {
  const dirs: string[] = [];

  function makeTmp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test('translateClaudeAgentMarkdownForAgy maps model tiers, normalizes scalar skills, and drops Claude tools', () => {
    const raw = [
      '---',
      'name: test-fixer',
      'description: Fixes failing tests.',
      'model: opus',
      'skills: testing-patterns, vitest-tips',
      'tools: Read, Edit, Bash',
      '---',
      '',
      '# Body stays untouched',
    ].join('\n');

    const translated = translateClaudeAgentMarkdownForAgy(raw);
    expect(translated).toContain('model: pro');
    expect(translated).toContain('skills:\n  - testing-patterns\n  - vitest-tips');
    expect(translated).not.toContain('tools:');
    expect(translated).toContain('# Body stays untouched');

    expect(
      translateClaudeAgentMarkdownForAgy('---\nname: a\nmodel: sonnet\n---\nbody'),
    ).toContain('model: inherit');
    expect(
      translateClaudeAgentMarkdownForAgy('---\nname: b\nmodel: haiku\n---\nbody'),
    ).toContain('model: flash_lite');
  });

  test('buildAgyHooksConfig wires monitoring, optional bridged stop-nudge, and unattended ask_question deny', () => {
    const cfg = buildAgyHooksConfig({
      tmuxName: 'kookr-agy-1',
      hookFile: '/tmp/kookr-agy-1.jsonl',
      serverPort: 4801,
      writerPath: '/repo/bin/kookr-hook-writer.js',
      stopNudgePath: '/repo/bin/kookr-stop-nudge.js',
      hookBridgePath: '/repo/bin/kookr-agy-hook-bridge.js',
      unattended: true,
    });

    expect(cfg['kookr-monitoring'].SessionStart).toHaveLength(1);
    expect(cfg['kookr-monitoring'].PreInvocation).toHaveLength(1);
    expect(cfg['kookr-monitoring'].PreToolUse?.[0].matcher).toBe('*');
    expect(cfg['kookr-monitoring'].PostToolUse?.[0].matcher).toBe('*');
    expect(cfg['kookr-monitoring'].Stop).toHaveLength(1);
    expect(cfg['kookr-stop-nudge'].Stop?.[0].command).toContain('kookr-agy-hook-bridge.js');
    expect(cfg['kookr-stop-nudge'].Stop?.[0].command).toContain('kookr-stop-nudge.js');
    expect(cfg['kookr-unattended-deny'].PreToolUse?.[0].matcher).toBe('ask_question');
  });

  test('composeAgySession stages kookr-toolkit and workspace .claude compat without mutating cwd', async () => {
    const sessionDir = makeTmp('~kookr-agy-comp-');
    const cwd = makeTmp('agy-work-');
    mkdirSync(join(cwd, '.claude', 'skills', 'local-skill'), { recursive: true });
    mkdirSync(join(cwd, '.claude', 'agents'), { recursive: true });
    writeFileSync(
      join(cwd, '.claude', 'skills', 'local-skill', 'SKILL.md'),
      '---\nname: local-skill\ndescription: Local workspace skill.\n---\n# Local',
    );
    writeFileSync(
      join(cwd, '.claude', 'agents', 'local-reviewer.md'),
      '---\nname: local-reviewer\ndescription: Reviews changes.\nmodel: sonnet\n---\nReview carefully.',
    );

    const repoPluginDir = resolve(process.cwd(), 'plugin');
    const composed = await composeAgySession({
      sessionDir,
      cwd,
      hooks: {
        tmuxName: 'kookr-agy-stage',
        hookFile: join(sessionDir, 'hooks.jsonl'),
      },
      permissionAllowlist: ['Bash(git *)'],
      toolkitPluginDir: repoPluginDir,
    });

    expect(composed.stagedPlugins).toEqual([
      AGY_TOOLKIT_PLUGIN_NAME,
      AGY_WORKSPACE_COMPAT_PLUGIN_NAME,
    ]);
    expect(composed.translatedAgentCount).toBeGreaterThan(20);
    expect(existsSync(composed.hooksPath)).toBe(true);
    expect(existsSync(composed.settingsPath)).toBe(true);
    expect(existsSync(composed.pluginsConfigPath)).toBe(true);
    expect(composed.hooksConfig['kookr-toolkit']).toBeDefined();
    expect(composed.hooksConfig['kookr-toolkit']?.PreToolUse?.[1]?.hooks.some((h) => h.command.includes('git-add-all-guard.sh'))).toBe(true);
    expect(JSON.parse(readFileSync(composed.settingsPath, 'utf8'))).toEqual({
      altScreenMode: 'never',
      permissions: { allow: ['command(git)'] },
    });

    // If agy binary is installed locally, validate the staged kookr-toolkit plugin has ZERO errors!
    let hasAgy = false;
    try {
      execFileSync('agy', ['--version'], { stdio: 'pipe', timeout: 3000 });
      hasAgy = true;
    } catch {
      hasAgy = false;
    }
    if (hasAgy) {
      const out = execFileSync(
        'agy',
        ['plugin', 'validate', join(sessionDir, 'plugins', AGY_TOOLKIT_PLUGIN_NAME), '--json'],
        { encoding: 'utf8', timeout: 10_000 },
      );
      const report = JSON.parse(out) as {
        components: { agents: number; hooks: number; skills: number };
        findings: Array<{ severity: string; file: string; message: string }>;
      };
      const errors = report.findings.filter((f) => f.severity === 'error');
      expect(errors).toEqual([]);
      expect(report.components.skills).toBeGreaterThan(50);
      expect(report.components.agents).toBeGreaterThan(20);
    }
  });
});
