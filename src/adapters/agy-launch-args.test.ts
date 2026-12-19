import { describe, test, expect } from 'vitest';
import {
  AGY_MODEL_ENV,
  DEFAULT_AGY_MODEL,
  buildAgyLaunchArgs,
  buildAgySettings,
  resolveAgyLaunchModelAndEffort,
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

  test('resolveAgyModel prefers explicit request over KOOKR_AGY_MODEL over DEFAULT_AGY_MODEL', () => {
    expect(DEFAULT_AGY_MODEL).toBe('gemini-helium-xhigh');
    expect(resolveAgyModel('gemini-4-carbon-low', { [AGY_MODEL_ENV]: 'gemini-4-neon-high' })).toBe(
      'gemini-4-carbon-low',
    );
    expect(resolveAgyModel(undefined, { [AGY_MODEL_ENV]: 'gemini-4-neon-high' })).toBe(
      'gemini-4-neon-high',
    );
    expect(resolveAgyModel(undefined, {})).toBe('gemini-helium-xhigh');
    expect(resolveAgyModel(undefined, { [AGY_MODEL_ENV]: '   ' })).toBe('gemini-helium-xhigh');
  });

  test('resolveAgyModel adapts the default Helium variant to an explicit effort to avoid agy CLI conflicts', () => {
    expect(resolveAgyModel(undefined, {}, 'low')).toBe('gemini-helium-low');
    expect(resolveAgyModel(undefined, {}, 'medium')).toBe('gemini-helium-medium');
    expect(resolveAgyModel(undefined, {}, 'high')).toBe('gemini-helium-high');
    expect(resolveAgyModel(undefined, {}, 'xhigh')).toBe('gemini-helium-xhigh');
    expect(resolveAgyModel(undefined, {}, 'max')).toBe('gemini-helium-xhigh');
    // Explicit model pin or KOOKR_AGY_MODEL wins over effort-based default adaptation.
    expect(resolveAgyModel('gemini-4-neon-high', {}, 'low')).toBe('gemini-4-neon-high');
    expect(resolveAgyModel(undefined, { [AGY_MODEL_ENV]: 'gemini-4-neon-high' }, 'low')).toBe(
      'gemini-4-neon-high',
    );
  });

  test('resolveAgyLaunchModelAndEffort aligns any suffixed Helium model with its effort suffix', () => {
    expect(resolveAgyLaunchModelAndEffort(undefined, {})).toEqual({ model: 'gemini-helium-xhigh' });
    expect(resolveAgyLaunchModelAndEffort(undefined, {}, 'medium')).toEqual({
      model: 'gemini-helium-medium',
      effort: 'medium',
    });
    expect(resolveAgyLaunchModelAndEffort(undefined, {}, 'max')).toEqual({
      model: 'gemini-helium-xhigh',
      effort: 'xhigh',
    });
    // --model-tier small (gemini-helium-low) combined with configured default effort (high/max)
    expect(resolveAgyLaunchModelAndEffort('gemini-helium-low', {}, 'high')).toEqual({
      model: 'gemini-helium-low',
      effort: 'low',
    });
    expect(resolveAgyLaunchModelAndEffort('gemini-helium-xhigh', {}, 'max')).toEqual({
      model: 'gemini-helium-xhigh',
      effort: 'xhigh',
    });
    // Env-pinned Helium aligns effort; env-pinned non-Helium preserves effort verbatim.
    expect(
      resolveAgyLaunchModelAndEffort(undefined, { [AGY_MODEL_ENV]: 'gemini-helium-high' }, 'low'),
    ).toEqual({ model: 'gemini-helium-high', effort: 'high' });
    expect(
      resolveAgyLaunchModelAndEffort(undefined, { [AGY_MODEL_ENV]: 'gemini-4-neon-high' }, 'max'),
    ).toEqual({ model: 'gemini-4-neon-high', effort: 'max' });
  });
});
