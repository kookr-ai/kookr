/**
 * What Lucy's server side keeps on disk so a restart does not make her forget (issue #4394): the
 * remembered conversation, and the two maps that tie a task she launched to the conversation that
 * must hear how it ended. One small JSON file in the data directory, owner-only.
 *
 * It is bounded three ways, applied every time the file is written and every time it is read: a
 * conversation keeps at most {@link MAX_HISTORY_MESSAGES} messages (ten exchanges), nothing older than
 * the retention period is kept, and the file never exceeds {@link MAX_STATE_BYTES} (the oldest
 * conversations, then the oldest launch records, go first). Message text is passed through the same
 * secret redaction the interaction log uses before it is written, because this file outlives the process.
 *
 * Writes are batched (one a second at most) and atomic; `flush` writes at once and is called at
 * shutdown. A missing or damaged file reads as empty: Lucy then starts with a blank memory, as before.
 */

import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFile, quarantineCorruptJsonFile } from '../../core/persistence-utils.js';
import type { LucyHistoryMessage } from '../../core/lucy-operator/turn.js';
import { redactSpeechSecrets } from '../../core/task-speech-summary.js';

export const LUCY_STATE_FILE = 'lucy-conversations.json';
/** Messages kept per conversation: ten exchanges, the same as a turn is sent. */
export const MAX_STORED_MESSAGES = 20;
export const MAX_STATE_BYTES = 256 * 1024;
const WRITE_DELAY_MS = 1000;

export interface LucyStoredConversation {
  id: string;
  messages: LucyHistoryMessage[];
  lastUsedAt: number;
  lastReplyAt?: number;
}

export interface LucyStoredLaunches {
  /** Task id -> the conversation that asked for it, for tasks that have not ended yet. */
  launchedFrom: Array<[string, string]>;
  /** Task id -> the sentence last announced for it. */
  reports: Array<[string, string]>;
  /** Tasks in `launchedFrom` that said they are done and were reported as such (issue #4149); absent in older files. */
  reportedDone?: string[];
}

export interface LucyStateStore {
  loadConversations(): LucyStoredConversation[];
  saveConversations(conversations: ReadonlyArray<LucyStoredConversation>): void;
  loadLaunches(): LucyStoredLaunches;
  saveLaunches(launches: LucyStoredLaunches): void;
  /** Write now what is waiting to be written. Never rejects. */
  flush(): Promise<void>;
}

export interface LucyStateStoreOptions {
  filePath: string;
  retentionMs: number;
  now?: () => number;
  warn?: (message: string) => void;
}

export const defaultLucyStatePath = (kookrDir: string): string => join(kookrDir, LUCY_STATE_FILE);

const isPair = (v: unknown): v is [string, string] => Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string';

function parseMessage(v: unknown): LucyHistoryMessage | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  const m = v as Record<string, unknown>;
  if ((m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') return undefined;
  return { role: m.role, content: m.content, ...(m.note === true ? { note: true as const } : {}) } as LucyHistoryMessage;
}

function parseConversation(v: unknown): LucyStoredConversation | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  const c = v as Record<string, unknown>;
  if (typeof c.id !== 'string' || typeof c.lastUsedAt !== 'number' || !Array.isArray(c.messages)) return undefined;
  const messages = c.messages.map(parseMessage).filter((m): m is LucyHistoryMessage => m !== undefined).slice(-MAX_STORED_MESSAGES);
  return { id: c.id, messages, lastUsedAt: c.lastUsedAt, ...(typeof c.lastReplyAt === 'number' ? { lastReplyAt: c.lastReplyAt } : {}) };
}

export function createLucyStateStore(options: LucyStateStoreOptions): LucyStateStore {
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((m: string) => console.warn(`[lucy-state] ${m}`));
  let conversations: LucyStoredConversation[] = [];
  let launches: LucyStoredLaunches = { launchedFrom: [], reports: [] };
  let loaded = false;
  // Mirrors standing-orders-store.ts: unreadable refuses overwrite; damaged is
  // quarantined before the next write so prior memory is never silently wiped.
  let loadState: 'ok' | 'damaged' | 'unreadable' = 'ok';
  let dirty = false;
  let timer: NodeJS.Timeout | undefined;
  let writing: Promise<void> = Promise.resolve();

  const fresh = (list: ReadonlyArray<LucyStoredConversation>): LucyStoredConversation[] =>
    list.filter((c) => now() - c.lastUsedAt <= options.retentionMs && c.messages.length > 0);

  const parseDiskData = (data: Record<string, unknown>): {
    conversations: LucyStoredConversation[];
    launches: LucyStoredLaunches;
  } => ({
    conversations: fresh((Array.isArray(data.conversations) ? data.conversations : []).map(parseConversation).filter((c): c is LucyStoredConversation => c !== undefined)),
    launches: {
      launchedFrom: (Array.isArray(data.launchedFrom) ? data.launchedFrom : []).filter(isPair),
      reports: (Array.isArray(data.reports) ? data.reports : []).filter(isPair),
      reportedDone: (Array.isArray(data.reportedDone) ? data.reportedDone : []).filter((id): id is string => typeof id === 'string'),
    },
  });

  const probeDiskState = (): { state: 'ok' | 'damaged' | 'unreadable'; data?: Record<string, unknown>; error?: string } => {
    let raw: string;
    try {
      raw = readFileSync(options.filePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'ok' };
      return { state: 'unreadable', error: err instanceof Error ? err.message : String(err) };
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { state: 'damaged' };
      }
      return { state: 'ok', data: parsed as Record<string, unknown> };
    } catch {
      return { state: 'damaged' };
    }
  };

  const mergeRecoveredDiskData = (disk: { conversations: LucyStoredConversation[]; launches: LucyStoredLaunches }): void => {
    const convIds = new Set(conversations.map((c) => c.id));
    conversations = [...disk.conversations.filter((c) => !convIds.has(c.id)), ...conversations];
    const fromIds = new Set(launches.launchedFrom.map(([id]) => id));
    const reportIds = new Set(launches.reports.map(([id]) => id));
    const doneIds = new Set([...(disk.launches.reportedDone ?? []), ...(launches.reportedDone ?? [])]);
    launches = {
      launchedFrom: [...disk.launches.launchedFrom.filter(([id]) => !fromIds.has(id)), ...launches.launchedFrom],
      reports: [...disk.launches.reports.filter(([id]) => !reportIds.has(id)), ...launches.reports],
      reportedDone: [...doneIds],
    };
  };

  const load = (): void => {
    if (loaded) return;
    loaded = true;
    const probed = probeDiskState();
    loadState = probed.state;
    if (probed.state === 'unreadable') {
      warn(`could not read ${options.filePath}: ${probed.error}`);
      return;
    }
    if (probed.state === 'damaged') {
      warn(`${options.filePath} is damaged; starting with an empty memory`);
      return;
    }
    if (probed.data === undefined) return;
    const parsed = parseDiskData(probed.data);
    conversations = parsed.conversations;
    launches = parsed.launches;
  };

  /** The text to write: redacted, aged out and cut to the byte cap, oldest first. */
  const serialize = (): string => {
    const convs = fresh(conversations).map((c) => ({
      ...c,
      messages: c.messages.slice(-MAX_STORED_MESSAGES).map((m) => ({ ...m, content: redactSpeechSecrets(m.content) })),
    }));
    const from = [...launches.launchedFrom];
    const reports = launches.reports.map(([id, text]): [string, string] => [id, redactSpeechSecrets(text)]);
    const text = (): string => JSON.stringify({ version: 1, conversations: convs, launchedFrom: from, reports, reportedDone: launches.reportedDone ?? [] });
    let out = text();
    while (Buffer.byteLength(out) > MAX_STATE_BYTES && (convs.length > 0 || reports.length > 0 || from.length > 0)) {
      if (convs.length > 1) {
        let oldest = 0;
        convs.forEach((c, i) => { if (c.lastUsedAt < convs[oldest]!.lastUsedAt) oldest = i; });
        convs.splice(oldest, 1);
      } else if (reports.length > 0) reports.shift();
      else if (from.length > 0) from.shift();
      else convs.pop();
      out = text();
    }
    return out;
  };

  const write = (): Promise<void> => {
    if (timer) { clearTimeout(timer); timer = undefined; }
    if (!dirty) return writing;
    dirty = false;
    writing = writing.then(async () => {
      try {
        if (loadState !== 'ok') {
          const again = probeDiskState();
          if (again.state === 'unreadable') {
            loadState = 'unreadable';
            dirty = true;
            warn(`${options.filePath} cannot be read; not writing over it (${again.error})`);
            return;
          }
          if (again.state === 'damaged') {
            const copy = await quarantineCorruptJsonFile(options.filePath);
            loadState = 'ok';
            warn(`${options.filePath} was damaged; moved it to ${copy} before saving`);
          } else {
            if (again.data !== undefined) {
              mergeRecoveredDiskData(parseDiskData(again.data));
              warn(`${options.filePath} became readable; merged existing state before saving`);
            }
            loadState = 'ok';
          }
        }
        const data = serialize();
        mkdirSync(dirname(options.filePath), { recursive: true });
        await atomicWriteFile(options.filePath, data, { mode: 0o600 });
      } catch (err) {
        warn(`could not write ${options.filePath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    return writing;
  };

  const touch = (): void => {
    dirty = true;
    if (timer) return;
    timer = setTimeout(() => { void write(); }, WRITE_DELAY_MS);
    timer.unref?.();
  };

  return {
    loadConversations: () => { load(); return conversations.map((c) => ({ ...c, messages: [...c.messages] })); },
    saveConversations: (list) => { load(); conversations = list.map((c) => ({ ...c, messages: [...c.messages] })); touch(); },
    loadLaunches: () => { load(); return { launchedFrom: [...launches.launchedFrom], reports: [...launches.reports], reportedDone: [...(launches.reportedDone ?? [])] }; },
    saveLaunches: (next) => { load(); launches = { launchedFrom: [...next.launchedFrom], reports: [...next.reports], reportedDone: [...(next.reportedDone ?? [])] }; touch(); },
    flush: () => write(),
  };
}
