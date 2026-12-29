import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

interface EnsureCodexWorkspaceTrustedOptions {
  configPath?: string;
}

/**
 * Serialize in-process writers of the Codex config. Each launch reads the
 * whole file, adds one trust entry and writes the whole file back, so two
 * overlapping launches would otherwise each write a copy that lacks the
 * other's entry (same guard as `claude-config.ts`).
 */
let writeChain: Promise<unknown> = Promise.resolve();

export async function ensureCodexWorkspaceTrusted(
  cwd: string,
  options?: EnsureCodexWorkspaceTrustedOptions,
): Promise<void> {
  const run = async (): Promise<void> => {
    const configPath = options?.configPath ?? getDefaultCodexConfigPath();

    let existing = '';
    try {
      existing = await readFile(configPath, 'utf-8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        throw error;
      }
    }

    const updated = upsertCodexTrustEntry(existing, cwd);
    if (updated === existing) {
      return;
    }

    await mkdir(dirname(configPath), { recursive: true });
    // Write a sibling temp file and rename it over the config: a plain
    // writeFile truncates first, so a crash (or a reader such as Codex itself)
    // in that window would see an empty or half-written user config.
    // The rename swaps in a new file, so carry over the permission bits of the
    // one it replaces: an owner-only config must not become world-readable.
    let existingMode: number | undefined;
    try {
      existingMode = (await stat(configPath)).mode & 0o777;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const tmpPath = `${configPath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      await writeFile(tmpPath, updated, { encoding: 'utf-8', mode: existingMode ?? 0o666 });
      // writeFile applies the mode through the umask; chmod sets the exact bits.
      if (existingMode !== undefined) await chmod(tmpPath, existingMode);
      await rename(tmpPath, configPath);
    } catch (error) {
      await rm(tmpPath, { force: true });
      throw error;
    }
  };

  const next = writeChain.then(run, run);
  writeChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export function upsertCodexTrustEntry(content: string, cwd: string): string {
  const sectionHeader = `[projects."${escapeTomlBasicString(cwd)}"]`;
  const lines = content === '' ? [] : content.split('\n');
  const sectionIndex = lines.findIndex((line) => line.trim() === sectionHeader);

  if (sectionIndex >= 0) {
    const sectionEnd = findNextTableIndex(lines, sectionIndex + 1);
    const sectionLines = lines.slice(sectionIndex + 1, sectionEnd);
    if (sectionLines.some((line) => /^\s*trust_level\s*=/.test(line))) {
      return content;
    }

    lines.splice(sectionIndex + 1, 0, 'trust_level = "trusted"');
    return lines.join('\n');
  }

  const suffix = [
    sectionHeader,
    'trust_level = "trusted"',
  ].join('\n');

  if (content.trim() === '') {
    return `${suffix}\n`;
  }

  const separator = content.endsWith('\n\n') ? '' : content.endsWith('\n') ? '\n' : '\n\n';
  return `${content}${separator}${suffix}\n`;
}

function findNextTableIndex(lines: string[], startIndex: number): number {
  for (let index = startIndex; index < lines.length; index += 1) {
    if (/^\s*\[.*\]\s*$/.test(lines[index])) {
      return index;
    }
  }
  return lines.length;
}

function getDefaultCodexConfigPath(): string {
  return join(homedir(), '.codex', 'config.toml');
}

function escapeTomlBasicString(value: string): string {
  // TOML basic strings require escaping backslash, quote, and control chars
  // (U+0000-U+001F and U+007F) so paths with newlines/CR/tabs cannot inject
  // extra config lines or break idempotent section lookup (#4683).
  return value.replace(/[\u0000-\u001f\u007f"\\]/g, (ch) => {
    switch (ch) {
      case '\\': return '\\\\';
      case '"': return '\\"';
      case '\b': return '\\b';
      case '\t': return '\\t';
      case '\n': return '\\n';
      case '\f': return '\\f';
      case '\r': return '\\r';
      default: return `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
    }
  });
}
