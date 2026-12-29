import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const mod = process.argv[2];
if (!mod) {
  console.error('usage: remote-load-purity-probe.ts <module-path>');
  process.exit(2);
}

const require = createRequire(join(process.cwd(), 'remote-load-purity-probe.cjs'));
const fs = require('node:fs') as typeof import('node:fs');
const fsp = require('node:fs/promises') as typeof import('node:fs/promises');
const net = require('node:net') as typeof import('node:net');
const beforeCache = new Set(Object.keys(require.cache));
const violations: string[] = [];
const allowedCacheRoots = [
  join(process.cwd(), 'src/remote/'),
  join(process.cwd(), 'src/shared/contracts/'),
];

function isToolingSideEffect(kind: string): boolean {
  if (!kind.includes('writeFile')) return false;
  const stack = new Error().stack ?? '';
  if (stack.includes(mod)) return false;
  // tsx may touch its own transform/cache artifacts while loading TypeScript.
  // Ignore only those loader writes, never writes whose stack reaches the
  // module being probed.
  return stack.includes('/node_modules/.pnpm/tsx@') || stack.includes('/node_modules/tsx/');
}

function isReadOnlyOpen(kind: string, args: unknown[]): boolean {
  if (kind !== 'fs.open' && kind !== 'fs.openSync' && kind !== 'fs.promises.open') return false;
  const flags = args[1];
  if (flags === undefined) return true;
  if (typeof flags === 'string') return flags === 'r' || flags === 'rs';
  if (typeof flags === 'number') {
    // Node does not expose POSIX O_ACCMODE on fs.constants (undefined & flags === 0
    // would treat every numeric flag, including O_WRONLY/O_RDWR, as read-only).
    // Also reject mutating flags combined with O_RDONLY (e.g. O_RDONLY | O_CREAT).
    const accessModeMask = fs.constants.O_RDONLY | fs.constants.O_WRONLY | fs.constants.O_RDWR;
    const mutatingFlags =
      (fs.constants.O_CREAT ?? 0)
      | (fs.constants.O_TRUNC ?? 0)
      | (fs.constants.O_APPEND ?? 0)
      | (fs.constants.O_EXCL ?? 0);
    return (flags & accessModeMask) === fs.constants.O_RDONLY && (flags & mutatingFlags) === 0;
  }
  return false;
}

function record(kind: string, args: unknown[]): void {
  if (isReadOnlyOpen(kind, args)) return;
  if (isToolingSideEffect(kind)) return;
  violations.push(kind);
}

function patchMethod<T extends object, K extends keyof T>(target: T, key: K, kind: string): void {
  const original = target[key];
  if (typeof original !== 'function') return;
  Object.defineProperty(target, key, {
    configurable: true,
    value: (...args: unknown[]) => {
      record(kind, args);
      return (original as (...inner: unknown[]) => unknown).apply(target, args);
    },
  });
}

for (const key of [
  'appendFile',
  'appendFileSync',
  'copyFile',
  'copyFileSync',
  'cp',
  'cpSync',
  'mkdir',
  'mkdirSync',
  'open',
  'openSync',
  'rm',
  'rmSync',
  'rename',
  'renameSync',
  'truncate',
  'truncateSync',
  'unlink',
  'unlinkSync',
  'write',
  'writeFile',
  'writeFileSync',
] as const) {
  patchMethod(fs, key, `fs.${key}`);
}

for (const key of ['appendFile', 'copyFile', 'cp', 'mkdir', 'open', 'rm', 'rename', 'truncate', 'unlink', 'writeFile'] as const) {
  patchMethod(fsp, key, `fs.promises.${key}`);
}

patchMethod(net, 'connect', 'net.connect');
patchMethod(net, 'createConnection', 'net.createConnection');
patchMethod(net.Server.prototype, 'listen', 'net.Server.listen');
patchMethod(net.Socket.prototype, 'connect', 'net.Socket.connect');
patchMethod(process, 'on', 'process.on');
patchMethod(process, 'addListener', 'process.addListener');
patchMethod(process, 'prependListener', 'process.prependListener');

const originalSetTimeout = globalThis.setTimeout;
const originalSetInterval = globalThis.setInterval;
globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
  record('setTimeout', args);
  return originalSetTimeout(...args);
}) as typeof setTimeout;
globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
  record('setInterval', args);
  return originalSetInterval(...args);
}) as typeof setInterval;

async function main(): Promise<void> {
  await import(pathToFileURL(mod).href);

  const afterCache = Object.keys(require.cache);
  const newCacheEntries = afterCache.filter((entry) => (
    !beforeCache.has(entry)
    && entry !== mod
    && !allowedCacheRoots.some((root) => entry.startsWith(root))
  ));
  if (newCacheEntries.length > 0) {
    violations.push(`require.cache:${newCacheEntries.join(',')}`);
  }

  if (violations.length > 0) {
    console.error(JSON.stringify({ module: mod, violations }, null, 2));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
