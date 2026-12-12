import { describe, expect, test } from 'vitest';
import { runSettingsExclusive } from './settings-exclusive.js';

describe('runSettingsExclusive', () => {
  test('runs changes of one owner one after the other, in the order they were asked for', async () => {
    const owner = {};
    const log: string[] = [];
    const slow = runSettingsExclusive(owner, async () => { log.push('a start'); await new Promise((r) => setTimeout(r, 15)); log.push('a end'); return 'a'; });
    const fast = runSettingsExclusive(owner, async () => { log.push('b start'); log.push('b end'); return 'b'; });
    expect(await Promise.all([slow, fast])).toEqual(['a', 'b']);
    expect(log).toEqual(['a start', 'a end', 'b start', 'b end']);
  });

  test('a change that fails reaches its own caller and does not hold up the next one', async () => {
    const owner = {};
    const failing = runSettingsExclusive(owner, async () => { throw new Error('disk full'); });
    const next = runSettingsExclusive(owner, async () => 'saved');
    await expect(failing).rejects.toThrow('disk full');
    expect(await next).toBe('saved');
  });

  test('owners do not wait for each other', async () => {
    let release!: () => void;
    const held = runSettingsExclusive({}, () => new Promise<void>((resolve) => { release = resolve; }));
    expect(await runSettingsExclusive({}, async () => 'other')).toBe('other');
    release();
    await held;
  });
});
