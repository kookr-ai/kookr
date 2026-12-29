import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const remoteRoot = join(root, 'src/remote');
const probe = join(root, 'scripts/remote-load-purity-probe.ts');

function listRemoteModules(dir = remoteRoot): string[] {
  let entries: ReturnType<typeof readdirSync>;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }

  const modules: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__' && entry.name !== '__fixtures__') {
        modules.push(...listRemoteModules(path));
      }
      continue;
    }
    if (
      entry.isFile()
      && entry.name.endsWith('.ts')
      && !entry.name.endsWith('.test.ts')
      && !entry.name.endsWith('.spec.ts')
      && statSync(path).size > 0
    ) {
      modules.push(path);
    }
  }
  return modules.sort();
}

describe('src/remote module-load purity', () => {
  it('has a load-purity gate even before remote modules exist', () => {
    expect(Array.isArray(listRemoteModules())).toBe(true);
  });

  it('loads each remote module without top-level local-only side effects', () => {
    const modules = listRemoteModules();
    for (const mod of modules) {
      const result = spawnSync(process.execPath, ['--import', 'tsx', probe, mod], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          KOOKR_RELAY_URL: '',
          TSX_DISABLE_CACHE: '1',
        },
      });
      expect(result.status, `${mod}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
    }
  }, 60_000);

  it('still catches top-level writes from the probed module when loaded through tsx', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-remote-purity-negative-'));
    try {
      const sideEffectPath = join(dir, 'side-effect.txt');
      const mod = join(dir, 'bad-remote-module.ts');
      writeFileSync(mod, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(sideEffectPath)}, 'bad');\n`, 'utf8');

      const result = spawnSync(process.execPath, ['--import', 'tsx', probe, mod], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          KOOKR_RELAY_URL: '',
        },
      });

      expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(1);
      expect(result.stderr).toContain('fs.writeFileSync');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('catches numeric O_WRONLY | O_CREAT openSync flags at module load', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-remote-purity-numeric-open-'));
    try {
      const sideEffectPath = join(dir, 'side-effect.txt');
      const mod = join(dir, 'bad-open-module.ts');
      writeFileSync(
        mod,
        `import { closeSync, constants, openSync } from 'node:fs';\nconst fd = openSync(${JSON.stringify(sideEffectPath)}, constants.O_WRONLY | constants.O_CREAT);\ncloseSync(fd);\n`,
        'utf8',
      );

      const result = spawnSync(process.execPath, ['--import', 'tsx', probe, mod], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          KOOKR_RELAY_URL: '',
        },
      });

      expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(1);
      expect(result.stderr).toContain('fs.openSync');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it.each([
    { name: 'O_CREAT', expr: 'constants.O_RDONLY | constants.O_CREAT', precreate: false },
    { name: 'O_TRUNC', expr: 'constants.O_RDONLY | constants.O_TRUNC', precreate: true },
    { name: 'O_APPEND', expr: 'constants.O_RDONLY | constants.O_APPEND', precreate: true },
    { name: 'O_EXCL', expr: 'constants.O_RDONLY | constants.O_EXCL', precreate: true },
  ])('catches numeric O_RDONLY | $name openSync flags at module load', ({ name, expr, precreate }) => {
    const dir = mkdtempSync(join(tmpdir(), `kookr-remote-purity-rdonly-${name.toLowerCase()}-`));
    try {
      const sideEffectPath = join(dir, 'side-effect.txt');
      if (precreate) writeFileSync(sideEffectPath, 'seed', 'utf8');
      const mod = join(dir, 'bad-rdonly-open-module.ts');
      writeFileSync(
        mod,
        `import { closeSync, constants, openSync } from 'node:fs';\nconst fd = openSync(${JSON.stringify(sideEffectPath)}, ${expr});\ncloseSync(fd);\n`,
        'utf8',
      );

      const result = spawnSync(process.execPath, ['--import', 'tsx', probe, mod], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          KOOKR_RELAY_URL: '',
        },
      });

      expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(1);
      expect(result.stderr).toContain('fs.openSync');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
