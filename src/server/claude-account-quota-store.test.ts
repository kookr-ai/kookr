import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ClaudeAccountQuotaStore } from './claude-account-quota-store.js';

const dirs: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'kookr-quota-'));
  dirs.push(dir);
  return join(dir, 'claude-account-quota.json');
};
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('ClaudeAccountQuotaStore', () => {
  test('a mark survives a restart and a clear survives too', async () => {
    const file = tmp();
    const now = Date.now();
    const first = new ClaudeAccountQuotaStore(file);
    first.markOutOfQuota('pro', now + 3_600_000, now);
    await vi.waitFor(() => expect(new ClaudeAccountQuotaStore(file).isOutOfQuota('pro', now)).toBe(true));

    new ClaudeAccountQuotaStore(file).clear('pro');
    await vi.waitFor(() => expect(new ClaudeAccountQuotaStore(file).isOutOfQuota('pro', now)).toBe(false));
  });

  test('an unreadable file starts empty', () => {
    const file = tmp();
    writeFileSync(file, '{not json');
    expect(new ClaudeAccountQuotaStore(file).snapshot().accounts).toEqual({});
  });

  test('without a file it works in memory only', () => {
    const store = new ClaudeAccountQuotaStore();
    store.markOutOfQuota('host');
    expect(store.isOutOfQuota('host')).toBe(true);
  });
});
