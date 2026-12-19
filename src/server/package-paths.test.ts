import { describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  PACKAGE_ROOT,
  loadOptionalEnvFile,
  resolvePackageAssetPath,
  resolveVendoredDtachCandidates,
} from './package-paths.js';

describe('package-paths', () => {
  it('resolves PACKAGE_ROOT to the repository root containing package.json', () => {
    expect(existsSync(join(PACKAGE_ROOT, 'package.json'))).toBe(true);
    expect(resolvePackageAssetPath('dist/frontend')).toBe(join(PACKAGE_ROOT, 'dist', 'frontend'));
  });

  it('prefers package-root vendored dtach and falls back to cwd when running outside PACKAGE_ROOT', () => {
    const candidates = resolveVendoredDtachCandidates('/tmp/some-user-project', '/opt/kookr');
    expect(candidates).toEqual([
      resolve('/opt/kookr', 'vendor', 'dtach', 'dtach'),
      resolve('/tmp/some-user-project', 'vendor', 'dtach', 'dtach'),
    ]);
  });

  it('deduplicates vendored dtach candidates when cwd equals packageRoot', () => {
    const candidates = resolveVendoredDtachCandidates('/opt/kookr', '/opt/kookr');
    expect(candidates).toEqual([resolve('/opt/kookr', 'vendor', 'dtach', 'dtach')]);
  });

  it('loads cwd/.env first, falling back to packageRoot/.env silently on ENOENT', () => {
    const attempted: string[] = [];
    const warn = vi.fn();
    const loaded = loadOptionalEnvFile({
      cwd: '/tmp/user-project',
      packageRoot: '/opt/kookr',
      loadEnvFile: (envPath) => {
        attempted.push(envPath);
        if (envPath === resolve('/tmp/user-project', '.env')) {
          const err = Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
          throw err;
        }
      },
      warn,
    });

    expect(attempted).toEqual([
      resolve('/tmp/user-project', '.env'),
      resolve('/opt/kookr', '.env'),
    ]);
    expect(loaded).toBe(resolve('/opt/kookr', '.env'));
    expect(warn).not.toHaveBeenCalled();
  });

  it('stays silent when neither cwd/.env nor packageRoot/.env exists', () => {
    const warn = vi.fn();
    const loaded = loadOptionalEnvFile({
      cwd: '/tmp/user-project',
      packageRoot: '/opt/kookr',
      loadEnvFile: () => {
        throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
      },
      warn,
    });

    expect(loaded).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns on non-ENOENT errors when loading .env', () => {
    const warn = vi.fn();
    const loaded = loadOptionalEnvFile({
      cwd: '/tmp/user-project',
      packageRoot: '/opt/kookr',
      loadEnvFile: () => {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      },
      warn,
    });

    expect(loaded).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('EACCES: permission denied');
  });

  it('warns when a candidate .env is a dangling symlink instead of ignoring ENOENT silently', () => {
    const warn = vi.fn();
    const loaded = loadOptionalEnvFile({
      cwd: '/tmp/kookr-prod',
      packageRoot: '/tmp/kookr-prod',
      loadEnvFile: () => {
        throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
      },
      isDanglingSymlink: () => true,
      warn,
    });

    expect(loaded).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('broken symlink');
  });
});
