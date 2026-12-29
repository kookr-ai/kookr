import { describe, expect, test } from 'vitest';
import { existsSync, statSync } from 'node:fs';
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureCodexWorkspaceTrusted, upsertCodexTrustEntry } from './codex-config.js';

describe('ensureCodexWorkspaceTrusted', () => {
  test('does not create .codex in the workspace cwd (#234)', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'codex-config-234-'));
    const workspaceCwd = join(tempDir, 'workspace');
    const codexConfigPath = join(tempDir, 'codex-home', 'config.toml');
    await mkdir(workspaceCwd, { recursive: true });

    try {
      await ensureCodexWorkspaceTrusted(workspaceCwd, { configPath: codexConfigPath });

      // The config should be written to the explicit config path, not the workspace
      expect(existsSync(codexConfigPath)).toBe(true);
      // No .codex directory should appear in the workspace
      expect(existsSync(join(workspaceCwd, '.codex'))).toBe(false);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('overlapping launches keep every trust entry and the existing settings', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'codex-config-concurrent-'));
    const codexHome = join(tempDir, 'codex-home');
    const codexConfigPath = join(codexHome, 'config.toml');
    await mkdir(codexHome, { recursive: true });
    await writeFile(codexConfigPath, 'model = "operator-choice"\n', 'utf-8');
    const workspaces = Array.from({ length: 20 }, (_, index) => join(tempDir, `workspace-${index}`));

    try {
      await Promise.all(
        workspaces.map((cwd) => ensureCodexWorkspaceTrusted(cwd, { configPath: codexConfigPath })),
      );

      const content = await readFile(codexConfigPath, 'utf-8');
      expect(content).toContain('model = "operator-choice"');
      for (const cwd of workspaces) {
        expect(content).toContain(`[projects."${cwd}"]`);
      }
      // The temp files used for the atomic replace are all renamed away.
      expect(await readdir(codexHome)).toEqual(['config.toml']);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('ensureCodexWorkspaceTrusted file permissions', () => {
  test('keeps the permission bits of an owner-only config when replacing it', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'codex-config-mode-'));
    const codexConfigPath = join(tempDir, 'config.toml');
    await writeFile(codexConfigPath, 'model = "operator-choice"\n', 'utf-8');
    await chmod(codexConfigPath, 0o600);

    try {
      await ensureCodexWorkspaceTrusted(join(tempDir, 'workspace'), { configPath: codexConfigPath });

      expect(await readFile(codexConfigPath, 'utf-8')).toContain('trust_level = "trusted"');
      expect(statSync(codexConfigPath).mode & 0o777).toBe(0o600);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('upsertCodexTrustEntry', () => {
  test('appends a trusted workspace section when the config is empty', () => {
    expect(upsertCodexTrustEntry('', '/tmp/project')).toBe(
      '[projects."/tmp/project"]\ntrust_level = "trusted"\n',
    );
  });

  test('adds trust_level to an existing project section without one', () => {
    const input = [
      '[features]',
      'codex_hooks = true',
      '',
      '[projects."/tmp/project"]',
      'model = "gpt-5.4"',
      '',
      '[profiles.default]',
      'model = "gpt-5.4"',
      '',
    ].join('\n');

    expect(upsertCodexTrustEntry(input, '/tmp/project')).toBe([
      '[features]',
      'codex_hooks = true',
      '',
      '[projects."/tmp/project"]',
      'trust_level = "trusted"',
      'model = "gpt-5.4"',
      '',
      '[profiles.default]',
      'model = "gpt-5.4"',
      '',
    ].join('\n'));
  });

  test('leaves an existing project trust level unchanged', () => {
    const input = [
      '[projects."/tmp/project"]',
      'trust_level = "untrusted"',
      '',
    ].join('\n');

    expect(upsertCodexTrustEntry(input, '/tmp/project')).toBe(input);
  });

  test('escapes TOML basic-string control characters and stays idempotent (#4683)', () => {
    const cwd = '/tmp/proj\n[evil]\r\t\b\f\u0000\u001b\u007f"\\end';
    const first = upsertCodexTrustEntry('', cwd);
    expect(first).toBe(
      '[projects."/tmp/proj\\n[evil]\\r\\t\\b\\f\\u0000\\u001b\\u007f\\"\\\\end"]\ntrust_level = "trusted"\n',
    );
    expect(first.trimEnd().split('\n')).toHaveLength(2);
    expect(upsertCodexTrustEntry(first, cwd)).toBe(first);
  });
});
