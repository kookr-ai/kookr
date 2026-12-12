import { describe, expect, it } from 'vitest';
import { buildEntityIndex, splitEntities } from './lucy-entity-links.js';

const pr = (number: number, url = `https://github.com/o/r/pull/${number}`) => ({ ref: { number, url } }) as never;

describe('splitEntities', () => {
  it('links a task named once, whole word, any case', () => {
    const index = buildEntityIndex([{ taskId: 't1', taskName: 'Fix login' }], {});
    expect(splitEntities('I looked at fix LOGIN today.', index)).toEqual([
      { kind: 'text', text: 'I looked at ' },
      { kind: 'task', text: 'fix LOGIN', taskId: 't1' },
      { kind: 'text', text: ' today.' },
    ]);
  });

  it('leaves a name two tasks share as plain text', () => {
    const index = buildEntityIndex([
      { taskId: 't1', taskName: 'Fix login' }, { taskId: 't2', taskName: 'fix login' },
    ], {});
    expect(splitEntities('Fix login is stuck', index)).toEqual([{ kind: 'text', text: 'Fix login is stuck' }]);
  });

  it('counts two agents of the same task as one task, and ignores short names and partial words', () => {
    const index = buildEntityIndex([
      { taskId: 't1', taskName: 'Refactor' }, { taskId: 't1', taskName: 'Refactor' }, { taskId: 't3', taskName: 'api' },
    ], {});
    expect(splitEntities('Refactoring api', index)).toEqual([{ kind: 'text', text: 'Refactoring api' }]);
    expect(splitEntities('Refactor done', index)[0]).toEqual({ kind: 'task', text: 'Refactor', taskId: 't1' });
  });

  it('links PR #n to its URL only when one pull request has that number', () => {
    const index = buildEntityIndex([], {
      a: { prs: [pr(12), pr(7, 'https://github.com/o/r/pull/7')] },
      b: { prs: [pr(7, 'https://github.com/o/other/pull/7')] },
    });
    expect(splitEntities('PR #12 and PR #7 and PR #99', index)).toEqual([
      { kind: 'pr', text: 'PR #12', url: 'https://github.com/o/r/pull/12' },
      { kind: 'text', text: ' and PR #7 and PR #99' },
    ]);
  });

  it('prefers the longest name and refuses a non-http PR url', () => {
    const index = buildEntityIndex([
      { taskId: 't1', taskName: 'Build docs' }, { taskId: 't2', taskName: 'Build docs site' },
    ], { a: { prs: [pr(5, 'javascript:alert(1)')] } });
    expect(splitEntities('Build docs site; PR #5', index)).toEqual([
      { kind: 'task', text: 'Build docs site', taskId: 't2' },
      { kind: 'text', text: '; PR #5' },
    ]);
  });

  it('returns the text untouched when nothing is indexed', () => {
    expect(splitEntities('hello', buildEntityIndex([], {}))).toEqual([{ kind: 'text', text: 'hello' }]);
  });
});
