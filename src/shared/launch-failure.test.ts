import { describe, expect, test } from 'vitest';
import { launchFailureText } from './launch-failure.js';

describe('launchFailureText', () => {
  test('gives the launch error of a task that never started, however it ended', () => {
    expect(launchFailureText('terminated', { reason: 'launch_error', detail: 'boom' })).toBe('boom');
    expect(launchFailureText('terminated', { reason: 'launch_timeout', detail: 'slow' })).toBe('slow');
    expect(launchFailureText('cancelled', { reason: 'launch_error', detail: 'not saved' })).toBe('not saved');
  });

  test('says something useful when no error text was recorded', () => {
    expect(launchFailureText('terminated', { reason: 'launch_error', detail: '  ' })).toBe('The launch failed before the agent started.');
    expect(launchFailureText('terminated', { reason: 'launch_error' })).toBe('The launch failed before the agent started.');
  });

  test('is empty for tasks that started, are still open or have no record', () => {
    expect(launchFailureText('terminated', { reason: 'hung_reap', detail: 'x' })).toBeUndefined();
    expect(launchFailureText('completed', { reason: 'launch_error', detail: 'x' })).toBeUndefined();
    expect(launchFailureText('cancelled', undefined)).toBeUndefined();
  });
});
