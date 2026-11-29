/**
 * Reads the wisdom store for the monthly review (issue #4316, slice M4)
 * through the `wisdom` command, never by opening entry files: the command is
 * the store's one reader and applies the core pin. The review never writes to
 * the store; `wisdom apply` is its only writer.
 *
 * In production the runner is `bin/wisdom.js` of the checkout the server runs
 * from, found from this module's own location and run with the server's own
 * Node. That shim always applies the committed pin
 * (config/wisdom-core.fingerprint), so no variable or flag here can unpin the
 * store. Tests inject a runner that calls the shim's logic in-process with a
 * temp pin file and a synthetic store (see bin/wisdom-lib.js).
 */

import { execFile } from 'node:child_process';
import { join } from 'node:path';

import type { WisdomListEntry } from '../../core/wisdom-review/selection.js';

export interface WisdomCliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type WisdomCliRunner = (argv: string[]) => Promise<WisdomCliResult>;

/** A store entry as a review shows it. */
export interface WisdomEntryText {
  id: string;
  layer: string;
  kind: string | null;
  status: string | null;
  claim: string;
  applies_when: string;
  fails_when: string;
}

export type ReaderResult<T> = { ok: true; value: T } | { ok: false; error: string };

const WISDOM_TIMEOUT_MS = 30_000;

/** `bin/wisdom.js` of this checkout: src/server/wisdom-review and dist/server/wisdom-review are both three levels down. */
function binWisdomPath(): string {
  return join(__dirname, '..', '..', '..', 'bin', 'wisdom.js');
}

/** The production runner: `node bin/wisdom.js <argv>` with the server's environment. */
export function createBinWisdomRunner(env: NodeJS.ProcessEnv = process.env): WisdomCliRunner {
  return (argv) => new Promise((resolve) => {
    execFile(process.execPath, [binWisdomPath(), ...argv], { env, timeout: WISDOM_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr || (err && code !== 0 && !stderr ? err.message : '')) });
    });
  });
}

function firstError(r: WisdomCliResult): string {
  const line = r.stderr.split('\n').map((l) => l.trim()).find((l) => l.startsWith('wisdom:') && /error|refused|cannot/i.test(l))
    ?? r.stderr.split('\n').map((l) => l.trim()).find(Boolean);
  return `wisdom exited ${r.code}${line ? `: ${line.slice(0, 300)}` : ''}`;
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

export class WisdomStoreReader {
  constructor(private readonly run: WisdomCliRunner) {}

  /** Every entry and precedent, as `wisdom list --json` prints them. */
  async list(): Promise<ReaderResult<WisdomListEntry[]>> {
    const r = await this.run(['list', '--json']);
    if (r.code !== 0) return { ok: false, error: firstError(r) };
    let parsed: unknown;
    try {
      parsed = JSON.parse(r.stdout);
    } catch {
      return { ok: false, error: 'wisdom list --json printed something that is not JSON' };
    }
    if (!Array.isArray(parsed)) return { ok: false, error: 'wisdom list --json did not print a list' };
    const entries = parsed
      .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object' && typeof (e as { id?: unknown }).id === 'string')
      .map((e) => ({
        id: e.id as string,
        layer: text(e.layer),
        kind: typeof e.kind === 'string' ? e.kind : null,
        status: typeof e.status === 'string' ? e.status : null,
      }));
    return { ok: true, value: entries };
  }

  /** One entry's claim and conditions, from `wisdom show <id> --json`. */
  async show(id: string): Promise<ReaderResult<WisdomEntryText>> {
    const r = await this.run(['show', id, '--json']);
    if (r.code !== 0) return { ok: false, error: firstError(r) };
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(r.stdout) as Record<string, unknown>;
    } catch {
      return { ok: false, error: `wisdom show ${id} --json printed something that is not JSON` };
    }
    const entry: WisdomEntryText = {
      id: text(e.id) || id,
      layer: text(e.layer),
      kind: typeof e.kind === 'string' ? e.kind : null,
      status: typeof e.status === 'string' ? e.status : null,
      claim: text(e.claim).trim(),
      applies_when: text(e.applies_when).trim(),
      fails_when: text(e.fails_when).trim(),
    };
    if (!entry.claim || !entry.applies_when || !entry.fails_when) return { ok: false, error: `entry ${id} has no claim, applies_when or fails_when` };
    return { ok: true, value: entry };
  }
}
