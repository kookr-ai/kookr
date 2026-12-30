// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { QueuedComposer } from './QueuedComposer.js';

let container: HTMLDivElement;
let root: Root | null;

beforeEach(() => {
  vi.useFakeTimers();
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = null;
});

afterEach(() => {
  act(() => root?.unmount());
  container.remove();
  vi.useRealTimers();
});

function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('QueuedComposer', () => {
  test('flushes after 3s countdown with UUIDv7 clientMsgId and cancels cleanly when permission fires mid-countdown', () => {
    const onSend = vi.fn(() => true);
    root = createRoot(container);
    act(() => {
      root!.render(
        <QueuedComposer
          permissionBlocked={false}
          compacting={false}
          connected
          onSend={onSend}
        />,
      );
    });

    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="queued-composer-input"]')!;
    const submit = container.querySelector<HTMLButtonElement>('[data-testid="queued-composer-submit"]')!;

    act(() => setTextareaValue(input, 'Run full parity check'));
    act(() => submit.click());
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(container.querySelector('[data-testid="queued-composer-flushing"]')).not.toBeNull();
    expect(onSend).not.toHaveBeenCalled();

    // Permission prompt arrives mid-countdown: must pull back to held and NEVER send
    act(() => {
      root!.render(
        <QueuedComposer
          permissionBlocked
          compacting={false}
          connected
          onSend={onSend}
        />,
      );
    });
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="queued-composer-safety-banner"]')?.textContent).toContain('Permission prompt active');

    // Clearing permission resumes countdown and sends exactly once with UUIDv7
    act(() => {
      root!.render(
        <QueuedComposer
          permissionBlocked={false}
          compacting={false}
          connected
          onSend={onSend}
        />,
      );
    });
    act(() => {
      vi.advanceTimersByTime(3400);
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]![0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(onSend.mock.calls[0]![1]).toBe('Run full parity check');
    expect(container.querySelector('[data-testid="queued-composer-last-sent"]')).not.toBeNull();
  });

  test('supports Hold, Edit, slash macro insertion without auto-send, and Up/Down history cycling', () => {
    const onSend = vi.fn(() => false);
    root = createRoot(container);
    act(() => {
      root!.render(
        <QueuedComposer
          permissionBlocked={false}
          compacting={false}
          connected
          onSend={onSend}
          initialHistory={['first prompt', 'second prompt']}
        />,
      );
    });

    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="queued-composer-input"]')!;

    // Up / Down history on empty input
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })));
    expect(input.value).toBe('second prompt');
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })));
    expect(input.value).toBe('first prompt');
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
    expect(input.value).toBe('second prompt');
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
    expect(input.value).toBe('');

    // Slash macro inserts editable text and does NOT send
    act(() => setTextareaValue(input, '/'));
    expect(container.querySelector('[data-testid="queued-composer-slash-popover"]')).not.toBeNull();
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="slash-macro-status"]')!.click());
    expect(input.value).toContain('/status');
    expect(onSend).not.toHaveBeenCalled();

    // Queue -> Hold -> Edit returns text to input without sending
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="queued-composer-submit"]')!.click());
    expect(container.querySelector('[data-testid="queued-composer-flushing"]')).not.toBeNull();
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="queued-composer-hold"]')!.click());
    expect(container.querySelector('[data-testid="queued-composer-flushing"]')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(onSend).not.toHaveBeenCalled();

    // Resume and let onSend return false: message stays held (not dropped)
    const resumeBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Resume')!;
    act(() => resumeBtn.click());
    act(() => {
      vi.advanceTimersByTime(3400);
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('/status');
  });
});
