// @vitest-environment jsdom
import { describe, expect, test, vi, beforeEach, afterEach } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ClearCompletedButton } from './ClearCompletedButton.js';

describe('ClearCompletedButton', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  test('portals ConfirmDialog to document.body outside sticky section headers', () => {
    act(() => {
      root.render(
        React.createElement(
          'div',
          { className: 'completed-section-header-row' },
          React.createElement(ClearCompletedButton, {
            finishedCount: 2,
            terminatedCount: 0,
            finishedTaskIds: ['t1', 't2'],
            terminatedTaskIds: [],
          }),
        ),
      );
    });

    const clearBtn = container.querySelector<HTMLButtonElement>('button.btn-clear-completed')!;
    act(() => clearBtn.click());

    const overlay = document.body.querySelector('.dialog-overlay');
    expect(overlay).not.toBeNull();
    // Critical stacking-context invariant: the overlay must NOT live inside
    // `.completed-section-header-row` (which has `position: sticky; z-index: 1`).
    expect(overlay!.closest('.completed-section-header-row')).toBeNull();
    expect(overlay!.closest('[data-kookr-modal-portal="dialog"]')?.parentElement).toBe(document.body);
  });

  test('updates confirmation copy and queued taskIds when includeTerminated is toggled', () => {
    const onQueueClearCompleted = vi.fn();

    act(() => {
      root.render(
        React.createElement(ClearCompletedButton, {
          finishedCount: 1,
          terminatedCount: 2,
          finishedTaskIds: ['fin-1'],
          terminatedTaskIds: ['term-1', 'term-2'],
          projectId: 'github.com/acme/repo',
          onQueueClearCompleted,
        }),
      );
    });

    act(() => container.querySelector<HTMLButtonElement>('button.btn-clear-completed')!.click());

    expect(document.querySelector('.confirm-dialog-message')?.textContent).toBe(
      'Delete 1 finished task?',
    );

    const checkbox = document.querySelector<HTMLInputElement>(
      '.clear-completed-include-terminated input[type="checkbox"]',
    )!;
    act(() => checkbox.click());

    expect(document.querySelector('.confirm-dialog-message')?.textContent).toBe(
      'Delete 1 finished task and 2 terminated tasks?',
    );

    const deleteBtn = document.querySelector<HTMLButtonElement>('.confirm-dialog-actions .btn-danger')!;
    act(() => deleteBtn.click());

    expect(onQueueClearCompleted).toHaveBeenCalledWith({
      includeTerminated: true,
      projectId: 'github.com/acme/repo',
      taskIds: ['fin-1', 'term-1', 'term-2'],
      count: 3,
    });
  });

  test('resets open confirmation state when finishedCount drops to 0', () => {
    const props = {
      finishedCount: 1,
      terminatedCount: 1,
      finishedTaskIds: ['fin-1'],
      terminatedTaskIds: ['term-1'],
    };

    act(() => {
      root.render(React.createElement(ClearCompletedButton, props));
    });
    act(() => container.querySelector<HTMLButtonElement>('button.btn-clear-completed')!.click());
    expect(document.querySelector('.confirm-dialog')).not.toBeNull();

    // Another tab clears completed tasks (or project switches to one with 0 finished).
    act(() => {
      root.render(React.createElement(ClearCompletedButton, { ...props, finishedCount: 0, finishedTaskIds: [] }));
    });
    expect(document.querySelector('.confirm-dialog')).toBeNull();

    // Later another task finishes — dialog must NOT auto-open without a user click.
    act(() => {
      root.render(React.createElement(ClearCompletedButton, { ...props, finishedCount: 1, finishedTaskIds: ['fin-2'] }));
    });
    expect(document.querySelector('.confirm-dialog')).toBeNull();
  });

  test('clears stale includeTerminated when terminatedCount drops to 0 while dialog is open', () => {
    const onQueueClearCompleted = vi.fn();
    const baseProps = {
      finishedCount: 1,
      terminatedCount: 1,
      finishedTaskIds: ['fin-1'],
      terminatedTaskIds: ['term-1'],
      onQueueClearCompleted,
    };

    act(() => {
      root.render(React.createElement(ClearCompletedButton, baseProps));
    });
    act(() => container.querySelector<HTMLButtonElement>('button.btn-clear-completed')!.click());

    const checkbox = document.querySelector<HTMLInputElement>(
      '.clear-completed-include-terminated input[type="checkbox"]',
    )!;
    act(() => checkbox.click());
    expect(document.querySelector('.confirm-dialog-message')?.textContent).toBe(
      'Delete 1 finished task and 1 terminated task?',
    );

    // Live update removes the terminated task before Delete is clicked.
    act(() => {
      root.render(React.createElement(ClearCompletedButton, { ...baseProps, terminatedCount: 0, terminatedTaskIds: [] }));
    });
    expect(document.querySelector('.confirm-dialog-message')?.textContent).toBe(
      'Delete 1 finished task?',
    );

    act(() => document.querySelector<HTMLButtonElement>('.confirm-dialog-actions .btn-danger')!.click());
    expect(onQueueClearCompleted).toHaveBeenCalledWith({
      includeTerminated: false,
      taskIds: ['fin-1'],
      count: 1,
    });
  });

  test('closes open confirmation and clears includeTerminated when projectId changes', () => {
    const propsA = {
      finishedCount: 2,
      terminatedCount: 1,
      finishedTaskIds: ['a-1', 'a-2'],
      terminatedTaskIds: ['a-term'],
      projectId: 'github.com/acme/project-a',
    };

    act(() => {
      root.render(React.createElement(ClearCompletedButton, propsA));
    });
    act(() => container.querySelector<HTMLButtonElement>('button.btn-clear-completed')!.click());

    const checkbox = document.querySelector<HTMLInputElement>(
      '.clear-completed-include-terminated input[type="checkbox"]',
    )!;
    act(() => checkbox.click());
    expect(document.querySelector('.confirm-dialog-message')?.textContent).toBe(
      'Delete 2 finished tasks and 1 terminated task?',
    );

    // Switching projects must dismiss the confirmation so it cannot rebind to Project B.
    act(() => {
      root.render(
        React.createElement(ClearCompletedButton, {
          ...propsA,
          finishedTaskIds: ['b-1', 'b-2'],
          terminatedTaskIds: ['b-term'],
          projectId: 'github.com/acme/project-b',
        }),
      );
    });
    expect(document.querySelector('.confirm-dialog')).toBeNull();
  });
});
