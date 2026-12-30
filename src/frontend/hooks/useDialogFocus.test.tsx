// @vitest-environment happy-dom

import React, { act, StrictMode, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  DEFAULT_BACKGROUND_INERT_SELECTOR,
  hasBackgroundInert,
  hasBackgroundInertFor,
  setBackgroundInert,
  subscribeBackgroundInert,
  useBackgroundInert,
  useDialogFocus,
} from './useDialogFocus.js';

function flush() {
  return act(async () => {
    await Promise.resolve();
  });
}

function sendTab(shiftKey = false): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'Tab',
    shiftKey,
    bubbles: true,
    cancelable: true,
  });
  window.dispatchEvent(event);
  return event;
}

interface HarnessProps {
  open: boolean;
  initialFocus?: 'cancel' | 'confirm' | 'none';
  extra?: ReactNode;
}

function FocusHarness({ open, initialFocus = 'cancel', extra }: HarnessProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const initialFocusRef =
    initialFocus === 'cancel' ? cancelRef
      : initialFocus === 'confirm' ? confirmRef
        : undefined;

  useDialogFocus({
    dialogRef,
    initialFocusRef,
  });

  if (!open) return null;

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      tabIndex={-1}
    >
      {extra}
      <button ref={cancelRef} type="button">Cancel</button>
      <button ref={confirmRef} type="button">Confirm</button>
    </div>
  );
}

function OpenableHarness({
  initialFocus = 'cancel',
  extra,
}: {
  initialFocus?: 'cancel' | 'confirm' | 'none';
  extra?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Open dialog</button>
      {open && (
        <FocusHarness open initialFocus={initialFocus} extra={extra} />
      )}
      {open && (
        <button type="button" onClick={() => setOpen(false)}>Close dialog</button>
      )}
    </>
  );
}

async function renderOpenable(options: {
  initialFocus?: 'cancel' | 'confirm' | 'none';
  extra?: ReactNode;
} = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  await act(async () => {
    root.render(<OpenableHarness {...options} />);
  });

  const opener = buttonNamed(container, 'Open dialog');
  opener.focus();
  await act(async () => {
    opener.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await flush();

  return { container, root, opener };
}

function buttonNamed(container: HTMLElement, name: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
    .find((candidate) => candidate.textContent?.trim() === name);
  if (!button) throw new Error(`Missing button: ${name}`);
  return button;
}

describe('useDialogFocus', () => {
  let roots: Root[] = [];

  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(async () => {
    for (const root of roots) {
      await act(async () => {
        root.unmount();
      });
    }
    roots = [];
    document.body.innerHTML = '';
  });

  test('focuses the initialFocusRef element on open', async () => {
    const { container, root } = await renderOpenable({ initialFocus: 'cancel' });
    roots.push(root);

    expect(document.activeElement).toBe(buttonNamed(container, 'Cancel'));
  });

  test('falls back to the first focusable element when initialFocusRef is omitted', async () => {
    const { container, root } = await renderOpenable({
      initialFocus: 'none',
      extra: <a href="/details">Review details</a>,
    });
    roots.push(root);

    expect(document.activeElement).toBe(container.querySelector('a[href="/details"]'));
  });

  test('wraps Tab from last focusable to first', async () => {
    const { container, root } = await renderOpenable();
    roots.push(root);

    const cancel = buttonNamed(container, 'Cancel');
    const confirm = buttonNamed(container, 'Confirm');

    confirm.focus();
    const forwardWrap = sendTab();
    expect(document.activeElement).toBe(cancel);
    expect(forwardWrap.defaultPrevented).toBe(true);
  });

  test('wraps Shift+Tab from first focusable to last', async () => {
    const { container, root } = await renderOpenable();
    roots.push(root);

    const cancel = buttonNamed(container, 'Cancel');
    const confirm = buttonNamed(container, 'Confirm');

    cancel.focus();
    const backwardWrap = sendTab(true);
    expect(document.activeElement).toBe(confirm);
    expect(backwardWrap.defaultPrevented).toBe(true);
  });

  test('does not prevent Tab while focus is inside the dialog boundary', async () => {
    const { container, root } = await renderOpenable();
    roots.push(root);

    buttonNamed(container, 'Cancel').focus();
    const interiorTab = sendTab();

    expect(interiorTab.defaultPrevented).toBe(false);
  });

  test('moves focus back inside when Tab starts outside the dialog', async () => {
    const outside = document.createElement('button');
    outside.type = 'button';
    outside.textContent = 'Outside';
    document.body.appendChild(outside);

    const { container, root } = await renderOpenable();
    roots.push(root);

    outside.focus();
    expect(document.activeElement).toBe(outside);

    const escapedFocus = sendTab();
    expect(document.activeElement).toBe(buttonNamed(container, 'Cancel'));
    expect(escapedFocus.defaultPrevented).toBe(true);
  });

  test('restores focus to the opener on unmount', async () => {
    const { container, root, opener } = await renderOpenable();
    roots.push(root);

    await act(async () => {
      buttonNamed(container, 'Close dialog').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  test('includes extra focusable children in the Tab cycle boundary', async () => {
    const { container, root } = await renderOpenable({
      extra: <a href="/details">Review details</a>,
    });
    roots.push(root);

    const first = container.querySelector<HTMLAnchorElement>('a[href="/details"]');
    const confirm = buttonNamed(container, 'Confirm');

    confirm.focus();
    const forwardWrap = sendTab();
    expect(document.activeElement).toBe(first);
    expect(forwardWrap.defaultPrevented).toBe(true);

    first?.focus();
    const backwardWrap = sendTab(true);
    expect(document.activeElement).toBe(confirm);
    expect(backwardWrap.defaultPrevented).toBe(true);
  });

  describe('host and nested dialog mounted in the same commit', () => {
    // React runs the nested dialog's effects before the host's. Registering
    // traps in effect order would leave the host on top: it would take focus
    // last and own Tab while the nested dialog is visibly in front.
    function NestedDialog() {
      const dialogRef = useRef<HTMLDivElement>(null);
      useDialogFocus({ dialogRef });
      // Portalled out of the host's DOM, like ConfirmDialog.
      return createPortal(
        <div ref={dialogRef} role="alertdialog" tabIndex={-1}>
          <button type="button">Nested first</button>
          <button type="button">Nested last</button>
        </div>,
        document.body,
      );
    }

    function HostDialog({ nestedOpen }: { nestedOpen: boolean }) {
      const dialogRef = useRef<HTMLDivElement>(null);
      useDialogFocus({ dialogRef });
      return (
        <div ref={dialogRef} role="dialog" tabIndex={-1}>
          <button type="button">Host first</button>
          <button type="button">Host last</button>
          {nestedOpen && <NestedDialog />}
        </div>
      );
    }

    function App({ hostOpen, nestedOpen }: { hostOpen: boolean; nestedOpen: boolean }) {
      return (
        <>
          <button type="button">Opener</button>
          {hostOpen && <HostDialog nestedOpen={nestedOpen} />}
        </>
      );
    }

    async function renderBoth(strict = false) {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      roots.push(root);
      const render = (hostOpen: boolean, nestedOpen: boolean) => {
        const app = <App hostOpen={hostOpen} nestedOpen={nestedOpen} />;
        root.render(strict ? <StrictMode>{app}</StrictMode> : app);
      };
      await act(async () => {
        render(false, false);
      });
      const opener = buttonNamed(container, 'Opener');
      opener.focus();
      await act(async () => {
        render(true, true);
      });
      await flush();
      const rerender = async (hostOpen: boolean, nestedOpen: boolean) => {
        await act(async () => {
          render(hostOpen, nestedOpen);
        });
        await flush();
      };
      return { container, root, opener, rerender };
    }

    test('the nested dialog takes initial focus', async () => {
      await renderBoth();
      expect(document.activeElement).toBe(buttonNamed(document.body, 'Nested first'));
    });

    test('only the nested dialog handles Tab', async () => {
      await renderBoth();
      const nestedFirst = buttonNamed(document.body, 'Nested first');
      const nestedLast = buttonNamed(document.body, 'Nested last');

      nestedFirst.focus();
      const interiorTab = sendTab();
      expect(interiorTab.defaultPrevented).toBe(false);

      nestedLast.focus();
      const wrap = sendTab();
      expect(wrap.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(nestedFirst);
    });

    test.each([false, true])(
      'closing the nested dialog returns focus to the host, then to the opener (StrictMode: %s)',
      async (strict) => {
        const { opener, rerender } = await renderBoth(strict);
        expect(document.activeElement).toBe(buttonNamed(document.body, 'Nested first'));

        await rerender(true, false);
        expect(document.activeElement).toBe(buttonNamed(document.body, 'Host first'));

        await rerender(false, false);
        expect(document.activeElement).toBe(opener);
      },
    );

    test('closing host and nested together returns focus to the opener', async () => {
      const { opener, rerender } = await renderBoth();

      await rerender(false, false);
      expect(document.activeElement).toBe(opener);
    });
  });
});

describe('setBackgroundInert / useBackgroundInert', () => {
  let roots: Root[] = [];

  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(async () => {
    for (const root of roots) {
      await act(async () => {
        root.unmount();
      });
    }
    roots = [];
    document.body.innerHTML = '';
  });

  test('ref-counts stacked locks, notifies subscribers, and releases idempotently', () => {
    const bg = document.createElement('div');
    bg.dataset.testid = 'app-dashboard';
    document.body.appendChild(bg);

    const listener = vi.fn();
    const unsubscribe = subscribeBackgroundInert(listener);

    try {
      expect(hasBackgroundInert()).toBe(false);
      expect(bg.inert).toBe(false);

      const noop = setBackgroundInert(bg, false);
      noop();
      expect(hasBackgroundInert()).toBe(false);
      expect(listener).not.toHaveBeenCalled();

      const releaseA = setBackgroundInert('[data-testid="app-dashboard"]', true);
      expect(bg.inert).toBe(true);
      expect(hasBackgroundInert()).toBe(true);
      expect(listener).toHaveBeenCalledTimes(1);

      const releaseB = setBackgroundInert(bg, true);
      expect(bg.inert).toBe(true);
      expect(listener).toHaveBeenCalledTimes(1);

      // Releasing A twice must not decrement B's lock.
      releaseA();
      releaseA();
      expect(bg.inert).toBe(true);
      expect(hasBackgroundInert()).toBe(true);
      expect(listener).toHaveBeenCalledTimes(1);

      releaseB();
      expect(bg.inert).toBe(false);
      expect(hasBackgroundInert()).toBe(false);
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });

  test('restores a target that was already inert before acquisition', () => {
    const bg = document.createElement('div');
    bg.inert = true;
    document.body.appendChild(bg);

    const release = setBackgroundInert(bg, true);
    expect(bg.inert).toBe(true);
    release();
    expect(bg.inert).toBe(true);
    expect(hasBackgroundInert()).toBe(false);
  });

  test('skips targets that contain the dialog element (non-portalled safety)', () => {
    const bg = document.createElement('div');
    const dialog = document.createElement('div');
    bg.appendChild(dialog);
    document.body.appendChild(bg);

    const release = setBackgroundInert(bg, true, dialog);
    expect(bg.inert).toBe(false);
    expect(hasBackgroundInert()).toBe(false);
    release();
    expect(bg.inert).toBe(false);
  });

  test.each([false, true])(
    'useBackgroundInert inerts external background for portalled dialogs and cleans up (StrictMode: %s)',
    async (strict) => {
      const bg = document.createElement('div');
      bg.dataset.testid = 'app-dashboard';
      document.body.appendChild(bg);

      function PortalledModal() {
        const dialogRef = useRef<HTMLDivElement>(null);
        useBackgroundInert('[data-testid="app-dashboard"]', true, dialogRef);
        return createPortal(
          <div ref={dialogRef} role="dialog" aria-modal="true">Modal</div>,
          document.body,
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      roots.push(root);

      const render = (open: boolean) => {
        const tree = open ? <PortalledModal /> : null;
        root.render(strict ? <StrictMode>{tree}</StrictMode> : tree);
      };

      await act(async () => { render(true); });
      await flush();
      expect(bg.inert).toBe(true);
      expect(hasBackgroundInert()).toBe(true);

      await act(async () => { render(false); });
      await flush();
      expect(bg.inert).toBe(false);
      expect(hasBackgroundInert()).toBe(false);
    },
  );

  test('hasBackgroundInertFor scopes locks to matching selectors and elements', () => {
    const dashboard = document.createElement('div');
    dashboard.dataset.testid = 'app-dashboard';
    const unrelated = document.createElement('div');
    unrelated.dataset.testid = 'other-panel';
    document.body.appendChild(dashboard);
    document.body.appendChild(unrelated);

    const listener = vi.fn();
    const unsubscribe = subscribeBackgroundInert(listener);
    try {
      const releaseOther = setBackgroundInert('[data-testid="other-panel"]', true);
      expect(hasBackgroundInert()).toBe(true);
      expect(hasBackgroundInertFor('[data-testid="other-panel"]')).toBe(true);
      expect(hasBackgroundInertFor(DEFAULT_BACKGROUND_INERT_SELECTOR)).toBe(false);
      expect(unrelated.inert).toBe(true);
      expect(dashboard.inert).toBe(false);
      expect(listener).toHaveBeenCalledTimes(1);

      const releaseDashboardEl = setBackgroundInert(dashboard, true);
      expect(hasBackgroundInertFor(DEFAULT_BACKGROUND_INERT_SELECTOR)).toBe(true);
      expect(dashboard.inert).toBe(true);
      expect(listener).toHaveBeenCalledTimes(2);

      releaseDashboardEl();
      expect(hasBackgroundInertFor(DEFAULT_BACKGROUND_INERT_SELECTOR)).toBe(false);
      expect(hasBackgroundInertFor('[data-testid="other-panel"]')).toBe(true);
      expect(dashboard.inert).toBe(false);
      expect(listener).toHaveBeenCalledTimes(3);

      releaseOther();
      expect(hasBackgroundInert()).toBe(false);
      expect(hasBackgroundInertFor('[data-testid="other-panel"]')).toBe(false);
      expect(listener).toHaveBeenCalledTimes(4);
    } finally {
      unsubscribe();
    }
  });

  test('useDialogFocus releases inertTarget before restoring focus to opener', async () => {
    const bg = document.createElement('div');
    bg.dataset.testid = 'app-dashboard';
    const opener = document.createElement('button');
    opener.type = 'button';
    opener.textContent = 'Open';
    bg.appendChild(opener);
    document.body.appendChild(bg);

    let inertDuringRestore: boolean | null = null;
    const origFocus = opener.focus.bind(opener);
    const focusSpy = vi.spyOn(opener, 'focus').mockImplementation((options) => {
      inertDuringRestore = bg.inert;
      origFocus(options);
    });

    function InertDialog() {
      const dialogRef = useRef<HTMLDivElement>(null);
      useDialogFocus({
        dialogRef,
        inertTarget: DEFAULT_BACKGROUND_INERT_SELECTOR,
      });
      return createPortal(
        <div ref={dialogRef} role="dialog" aria-modal="true">
          <button type="button">Inside</button>
        </div>,
        document.body,
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    try {
      opener.focus();
      focusSpy.mockClear();
      inertDuringRestore = null;

      await act(async () => {
        root.render(<InertDialog />);
      });
      await flush();
      expect(bg.inert).toBe(true);
      expect(hasBackgroundInertFor(DEFAULT_BACKGROUND_INERT_SELECTOR)).toBe(true);

      await act(async () => {
        root.render(null);
      });
      await flush();
      expect(bg.inert).toBe(false);
      expect(inertDuringRestore).toBe(false);
      expect(focusSpy).toHaveBeenCalledTimes(1);
    } finally {
      focusSpy.mockRestore();
    }
  });
});
