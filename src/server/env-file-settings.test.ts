import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ENV_FILE_KEYS_VAR, publishEnvFileKeys } from './env-file-settings.js';

describe('publishEnvFileKeys', () => {
  let dir: string;
  let envPath: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kookr-env-file-'));
    envPath = join(dir, '.env');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('lists the names whose value is the one in the file, and warns by name about the others', () => {
    writeFileSync(envPath, '# comment\nFROM_FILE=a\nQUOTED="b c"\nexport EXPORTED=d\nOVERRIDDEN=file-secret\n');
    const env: NodeJS.ProcessEnv = { FROM_FILE: 'a', QUOTED: 'b c', EXPORTED: 'd', OVERRIDDEN: 'shell-secret', UNRELATED: 'x' };
    const warn = vi.fn();
    publishEnvFileKeys(envPath, env, warn);
    expect(env[ENV_FILE_KEYS_VAR]?.split(',').sort()).toEqual(['EXPORTED', 'FROM_FILE', 'QUOTED']);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toContain('OVERRIDDEN');
    expect(warn.mock.calls[0][0]).not.toMatch(/secret/);
  });

  it('replaces the list inherited from the previous server', () => {
    writeFileSync(envPath, 'KEPT=a\n');
    const env: NodeJS.ProcessEnv = { KEPT: 'a', [ENV_FILE_KEYS_VAR]: 'KEPT,REMOVED' };
    publishEnvFileKeys(envPath, env, vi.fn());
    expect(env[ENV_FILE_KEYS_VAR]).toBe('KEPT');
  });

  it('drops an inherited list when there is no file', () => {
    const env: NodeJS.ProcessEnv = { [ENV_FILE_KEYS_VAR]: 'OLD' };
    publishEnvFileKeys(null, env, vi.fn());
    expect(ENV_FILE_KEYS_VAR in env).toBe(false);
  });
});
