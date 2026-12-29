import { describe, expect, test } from 'vitest';
import { parseFiniteCliNumber } from './parse-cli-number.js';

class UsageError extends Error {}
const makeError = (message: string) => new UsageError(message);

describe('parseFiniteCliNumber', () => {
  test('parses finite integers, zero, negatives, and decimals', () => {
    expect(parseFiniteCliNumber('--count', '0', makeError)).toBe(0);
    expect(parseFiniteCliNumber('--count', '42', makeError)).toBe(42);
    expect(parseFiniteCliNumber('--ratio', '-1.5', makeError)).toBe(-1.5);
    expect(parseFiniteCliNumber('--ratio', ' 3.25 ', makeError)).toBe(3.25);
  });

  test('rejects empty and whitespace-only values without coercing to zero', () => {
    expect(() => parseFiniteCliNumber('--count', '', makeError)).toThrow(UsageError);
    expect(() => parseFiniteCliNumber('--count', '', makeError)).toThrow('got empty value');
    expect(() => parseFiniteCliNumber('--count', '   \t ', makeError)).toThrow(UsageError);
  });

  test('rejects NaN, Infinity, and non-numeric strings', () => {
    for (const bad of ['NaN', 'Infinity', '-Infinity', 'abc', '12px']) {
      expect(() => parseFiniteCliNumber('--limit', bad, makeError)).toThrow(UsageError);
    }
  });
});
