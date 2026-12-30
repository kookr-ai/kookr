import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API, Snapshot } from 'typescript/sync';

import { checkRemoteImportBoundaries } from './check-remote-import-boundaries';

const repoRoot = process.cwd();
const scriptPath = join(repoRoot, 'scripts/check-remote-import-boundaries.ts');
const tsxLoader = import.meta.resolve('tsx');
const require = createRequire(import.meta.url);

describe('remote import boundaries', () => {
  it('keeps local runtime code from importing src/remote', async () => {
    const result = await checkRemoteImportBoundaries();

    expect(
      result.violations.map((violation) => `${relative(result.root, violation.file)}:${violation.line} ${violation.message}`),
    ).toEqual([]);
  }, 30_000);

  it('reports runtime imports from src/remote in local code', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kookr-import-boundary-'));
    try {
      const serverFile = join(root, 'src/server/bad.ts');

      mkdirSync(join(root, 'src/server'), { recursive: true });
      mkdirSync(join(root, 'src/remote'), { recursive: true });
      writeFileSync(join(root, 'src/remote/session.ts'), 'export const value = 1;\n', 'utf8');
      writeFileSync(serverFile, "import { value } from '../remote/session';\nconsole.log(value);\n", 'utf8');

      const result = await checkRemoteImportBoundaries(root);

      expect(result.violations).toEqual([
        {
          file: serverFile,
          line: 1,
          message: 'runtime import from ../remote/session',
        },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('allows type-only imports from src/remote in local code', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kookr-import-boundary-'));
    try {
      mkdirSync(join(root, 'src/server'), { recursive: true });
      mkdirSync(join(root, 'src/remote'), { recursive: true });
      writeFileSync(join(root, 'src/remote/session.ts'), 'export interface RemoteSession { id: string }\n', 'utf8');
      writeFileSync(
        join(root, 'src/server/types.ts'),
        "import type { RemoteSession } from '../remote/session';\nexport type LocalSession = RemoteSession;\n",
        'utf8',
      );

      const result = await checkRemoteImportBoundaries(root);

      expect(result.violations).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports runtime re-exports and disallowed dynamic imports from src/remote', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kookr-import-boundary-'));
    try {
      mkdirSync(join(root, 'src/core'), { recursive: true });
      mkdirSync(join(root, 'src/adapters'), { recursive: true });
      mkdirSync(join(root, 'src/remote'), { recursive: true });
      writeFileSync(join(root, 'src/remote/session.ts'), 'export const value = 1;\n', 'utf8');
      writeFileSync(join(root, 'src/core/reexport.ts'), "export { value } from '../remote/session';\n", 'utf8');
      writeFileSync(
        join(root, 'src/adapters/dynamic.ts'),
        "export async function load() { return import('../remote/session'); }\n",
        'utf8',
      );

      const result = await checkRemoteImportBoundaries(root);
      const messages = result.violations.map((v) => `${relative(result.root, v.file)} ${v.message}`).sort();

      expect(messages).toEqual([
        'src/adapters/dynamic.ts dynamic import from ../remote/session outside src/server/index.ts, src/server/remote-relay-runtime.ts',
        'src/core/reexport.ts runtime export from ../remote/session',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('scans all non-remote src directories including cli, containers, observability, shared, and new siblings', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kookr-import-boundary-all-dirs-'));
    try {
      mkdirSync(join(root, 'src/remote'), { recursive: true });
      writeFileSync(join(root, 'src/remote/session.ts'), 'export const value = 1;\n', 'utf8');

      const dirs = ['cli', 'integrations', 'observability', 'containers', 'pr-checklist', 'test-utils', 'shared', 'plugin', 'future-layer'];
      for (const dir of dirs) {
        mkdirSync(join(root, 'src', dir), { recursive: true });
        writeFileSync(
          join(root, 'src', dir, 'bad.ts'),
          "import { value } from '../remote/session';\nexport const leaked = value;\n",
          'utf8',
        );
      }
      mkdirSync(join(root, 'src/__fixtures__'), { recursive: true });
      writeFileSync(
        join(root, 'src/__fixtures__/ignored.ts'),
        "import { value } from '../remote/session';\nexport const leaked = value;\n",
        'utf8',
      );
      mkdirSync(join(root, 'src/__tests__'), { recursive: true });
      writeFileSync(
        join(root, 'src/__tests__/ignored.ts'),
        "import { value } from '../remote/session';\nexport const leaked = value;\n",
        'utf8',
      );

      const result = await checkRemoteImportBoundaries(root);
      expect(result.fileCount).toBe(dirs.length);
      expect(
        result.violations.map((v) => `${relative(result.root, v.file)}:${v.line} ${v.message}`).sort(),
      ).toEqual(
        dirs.map((dir) => `src/${dir}/bad.ts:1 runtime import from ../remote/session`).sort(),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('exits non-zero when the CLI entrypoint finds violations', () => {
    const root = mkdtempSync(join(tmpdir(), 'kookr-import-boundary-cli-'));
    try {
      mkdirSync(join(root, 'src/server'), { recursive: true });
      mkdirSync(join(root, 'src/remote'), { recursive: true });
      writeFileSync(join(root, 'src/remote/session.ts'), 'export const value = 1;\n', 'utf8');
      writeFileSync(join(root, 'src/server/bad.ts'), "import { value } from '../remote/session';\nconsole.log(value);\n", 'utf8');

      const result = spawnSync(process.execPath, ['--import', tsxLoader, scriptPath], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          TSX_DISABLE_CACHE: '1',
        },
      });

      expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(1);
      expect(result.stderr).not.toMatch(/Cannot read properties of undefined/);
      expect(result.stderr).not.toMatch(/TypeError/);
      expect(result.stderr).toContain('Remote import boundary violations:');
      expect(result.stderr).toContain('src/server/bad.ts:1 runtime import from ../remote/session');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Regression for #1438: TypeScript 7 package reshape made the root export
  // version-only, so `ts.ScriptTarget.Latest` / `createSourceFile` throw under CI.
  it('uses TypeScript 7 ast/sync parse APIs instead of the version-only package root', async () => {
    const source = readFileSync(scriptPath, 'utf8');
    expect(source).toMatch(/from ['"]typescript\/ast['"]/);
    expect(source).toMatch(/from ['"]typescript\/sync['"]/);
    // Only flag real imports of the version-only package root — comments may mention it.
    expect(source).not.toMatch(/^\s*import\s+.*from\s+['"]typescript['"]/m);
    expect(source).not.toMatch(/createSourceFile\s*\(/);
    expect(source).not.toMatch(/ScriptTarget\.Latest/);

    // Runtime proof of the package reshape that broke CI:
    // the root entry must not expose ScriptTarget / createSourceFile.
    const rootPackage = require('typescript') as {
      ScriptTarget?: unknown;
      createSourceFile?: unknown;
      version?: string;
    };
    expect(rootPackage.ScriptTarget).toBeUndefined();
    expect(rootPackage.createSourceFile).toBeUndefined();
    expect(typeof rootPackage.version).toBe('string');

    const { ScriptTarget } = await import('typescript/ast');
    expect(ScriptTarget?.Latest).toBeDefined();

    // Empty fixture must parse cleanly (no TypeError) via the ast/sync API path.
    const root = mkdtempSync(join(tmpdir(), 'kookr-import-boundary-empty-'));
    try {
      mkdirSync(join(root, 'src/server'), { recursive: true });
      writeFileSync(join(root, 'src/server/ok.ts'), 'export const ok = true;\n', 'utf8');
      const result = await checkRemoteImportBoundaries(root);
      expect(result.fileCount).toBe(1);
      expect(result.violations).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// Exercise the real parser session while observing its resource boundary.
// Failures must reject the gate and still release the child process.
// TS 7.1 defines sync API methods as lazy getters that cache onto the instance;
// spying directly invokes the getter on the prototype with `this` uninitialized.
function spyLazyMethod<T extends object, K extends keyof T>(
  proto: T,
  key: K,
  override?: (...args: never[]) => unknown,
) {
  const originalGetter = Object.getOwnPropertyDescriptor(proto, key)!.get!;
  const spy = vi.fn();
  vi.spyOn(proto, key as never, 'get' as never).mockImplementation(function (this: T) {
    const real = originalGetter.call(this) as ((...args: unknown[]) => unknown) & { gen?: unknown };
    const wrapped = Object.assign(
      (...args: unknown[]) => {
        spy(...args);
        return override ? override(...(args as never[])) : real(...args);
      },
      real.gen ? { gen: real.gen } : {},
    ) as unknown as T[K];
    // Re-pin the wrapper on the instance: originalGetter cached `real` there, so a second read would skip the spy.
    Object.defineProperty(this, key, { configurable: true, value: wrapped });
    return wrapped;
  } as never);
  return spy;
}

describe('parser lifecycle', () => {
  afterEach(() => vi.restoreAllMocks());

  it('opens one batch and disposes it after checking all files', async () => {
    const create = spyLazyMethod(API.prototype, 'createSnapshot');
    const dispose = spyLazyMethod(Snapshot.prototype, 'dispose');
    const close = spyLazyMethod(API.prototype, 'close');
    const root = mkdtempSync(join(tmpdir(), 'kookr-import-boundary-lifecycle-'));
    try {
      mkdirSync(join(root, 'src/server'), { recursive: true });
      writeFileSync(join(root, 'src/server/ok.ts'), 'export const ok = true;\n', 'utf8');
      const result = await checkRemoteImportBoundaries(root);
      expect(result.fileCount).toBe(1);
      expect(create).toHaveBeenCalledExactlyOnceWith({
        openFiles: [join(root, 'src/server/ok.ts')],
      });
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('closes the parser when snapshot creation fails', async () => {
    spyLazyMethod(API.prototype, 'createSnapshot', () => {
      throw new Error('snapshot failed');
    });
    const close = spyLazyMethod(API.prototype, 'close');
    const root = mkdtempSync(join(tmpdir(), 'kookr-import-boundary-snapshot-fail-'));
    try {
      mkdirSync(join(root, 'src/server'), { recursive: true });
      writeFileSync(join(root, 'src/server/ok.ts'), 'export const ok = true;\n', 'utf8');
      await expect(checkRemoteImportBoundaries(root)).rejects.toThrow('snapshot failed');
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects missing project assignments and releases the snapshot and parser', async () => {
    spyLazyMethod(Snapshot.prototype, 'getDefaultProjectForFile', () => undefined);
    const dispose = spyLazyMethod(Snapshot.prototype, 'dispose');
    const close = spyLazyMethod(API.prototype, 'close');
    const root = mkdtempSync(join(tmpdir(), 'kookr-import-boundary-missing-project-'));
    try {
      mkdirSync(join(root, 'src/server'), { recursive: true });
      writeFileSync(join(root, 'src/server/ok.ts'), 'export const ok = true;\n', 'utf8');
      await expect(checkRemoteImportBoundaries(root)).rejects.toThrow(/could not assign a project.*ok\.ts/);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
