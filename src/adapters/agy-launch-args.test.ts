import { describe, test, expect } from 'vitest';
import {
  AGY_MODEL_ENV,
  buildAgyLaunchArgs,
  buildAgySettings,
  resolveAgyModel,
  translateAllowlistForAgy,
} from './agy-launch-args.js';

describe('agy-launch-args', () => {
  test('buildAgyLaunchArgs wires --add-dir, --settings, and optional flags cleanly', () => {
    expect(
      buildAgyLaunchArgs({
        sessionDir: '/tmp/~kookr-agy-s1',
        settingsPath: '/tmp/~kookr-agy-s1/settings.json',
      }),
    ).toEqual([
      '--add-dir',
      '/tmp/~kookr-agy-s1',
      '--settings',
      '/tmp/~kookr-agy-s1/settings.json',
    ]);

    expect(
      buildAgyLaunchArgs({
        sessionDir: '/tmp/~kookr-agy-s1',
        settingsPath: '/tmp/~kookr-agy-s1/settings.json',
        bypassAllPermissions: true,
        model: 'gemini-4-neon-high',
        effort: 'high',
        resumeSessionId: 'conv-abc-123',
      }),
    ).toEqual([
      '--add-dir',
      '/tmp/~kookr-agy-s1',
      '--settings',
      '/tmp/~kookr-agy-s1/settings.json',
      '--dangerously-skip-permissions',
      '--model',
      'gemini-4-neon-high',
      '--effort',
      'high',
      '--resume',
      'conv-abc-123',
    ]);
  });

  test('translateAllowlistForAgy maps Claude Bash/Read/Write rules without widening argument-scoped globs', () => {
    const translated = translateAllowlistForAgy([
      'Bash(git *)',
      'Bash(gh pr *)',
      'Bash(curl *http://127.0.0.1:4800/api/tasks*)',
      'Read(//repo/.git/**)',
      'Write(//repo/.git/**)',
      'UnknownTool(foo)',
    ]);
    expect(translated).toEqual([
      'command(git)',
      'command(gh pr)',
      'read_file(/repo/.git)',
      'write_file(/repo/.git)',
    ]);
    expect(translated).not.toContain('command(curl)');
  });

  test('buildAgySettings always disables altScreenMode and includes translated permissions when non-empty', () => {
    expect(buildAgySettings()).toEqual({ altScreenMode: 'never' });
    expect(buildAgySettings({ permissionAllowlist: ['Bash(git *)'] })).toEqual({
      altScreenMode: 'never',
      permissions: { allow: ['command(git)'] },
    });
  });

  test('resolveAgyModel prefers explicit request over KOOKR_AGY_MODEL over undefined', () => {
    expect(resolveAgyModel('gemini-4-carbon-low', { [AGY_MODEL_ENV]: 'gemini-4-neon-high' })).toBe(
      'gemini-4-carbon-low',
    );
    expect(resolveAgyModel(undefined, { [AGY_MODEL_ENV]: 'gemini-4-neon-high' })).toBe(
      'gemini-4-neon-high',
    );
    expect(resolveAgyModel(undefined, {})).toBeUndefined();
  });
});
