import { lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * Root directory of the Kookr package containing the currently running code.
 * Works identically when running TypeScript sources (`src/server/package-paths.ts`)
 * and compiled output (`dist/server/package-paths.js`), so globally linked or
 * `npx` invocations outside the repo checkout still find bundled assets
 * (`vendor/dtach/dtach`, `dist/frontend`, `stt`, `tts`, `lucy-ears`, `.env`).
 */
export const PACKAGE_ROOT = typeof __dirname !== 'undefined'
  ? resolve(__dirname, '..', '..')
  : process.cwd();

/** Resolve a Kookr-bundled asset path relative to the installed package root. */
export function resolvePackageAssetPath(
  relativePath: string,
  packageRoot: string = PACKAGE_ROOT,
): string {
  return join(packageRoot, relativePath);
}

/**
 * Return candidate paths for the vendored `dtach` binary, preferring the
 * installed package root and falling back to `cwd` when they differ.
 */
export function resolveVendoredDtachCandidates(
  cwd: string = process.cwd(),
  packageRoot: string = PACKAGE_ROOT,
): string[] {
  const resolvedRoot = resolve(packageRoot);
  const resolvedCwd = resolve(cwd);
  const fromPackage = join(resolvedRoot, 'vendor', 'dtach', 'dtach');
  if (resolvedCwd === resolvedRoot) {
    return [fromPackage];
  }
  return [fromPackage, join(resolvedCwd, 'vendor', 'dtach', 'dtach')];
}

export interface LoadOptionalEnvOptions {
  cwd?: string;
  packageRoot?: string;
  loadEnvFile?: (path: string) => void;
  isDanglingSymlink?: (path: string) => boolean;
  warn?: (message: string) => void;
}

function isEnoentError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === 'ENOENT';
}

function defaultIsDanglingSymlink(envPath: string): boolean {
  try {
    return lstatSync(envPath).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Load an optional `.env` file, checking `cwd/.env` first (so per-directory
 * overrides win) and falling back to `<PACKAGE_ROOT>/.env` when started from
 * outside the Kookr checkout. Truly absent `.env` files (`ENOENT`) are silent;
 * dangling symlinks, permission errors, and parse failures log a warning.
 */
export function loadOptionalEnvFile(options: LoadOptionalEnvOptions = {}): string | null {
  const cwd = resolve(options.cwd ?? process.cwd());
  const packageRoot = resolve(options.packageRoot ?? PACKAGE_ROOT);
  const loadEnvFile = options.loadEnvFile ?? ((path: string) => process.loadEnvFile(path));
  const isDanglingSymlink = options.isDanglingSymlink ?? defaultIsDanglingSymlink;
  const warn = options.warn ?? ((message: string) => console.warn(message));

  const candidates = cwd === packageRoot
    ? [join(cwd, '.env')]
    : [join(cwd, '.env'), join(packageRoot, '.env')];

  for (const envPath of candidates) {
    try {
      loadEnvFile(envPath);
      return envPath;
    } catch (err) {
      if (isEnoentError(err)) {
        if (isDanglingSymlink(envPath)) {
          warn(`[env] Warning: ${envPath} is a broken symlink (target missing)`);
        }
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
      warn(`[env] Warning: failed to load .env from ${envPath}: ${msg}`);
      return null;
    }
  }
  return null;
}
