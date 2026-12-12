// @vitest-environment happy-dom

import React, { useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useEscapeToClose } from './useEscapeToClose.js';

function fireEscape() {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
}

function fireKey(key: string) {
  window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

let root: Root;
let container: HTMLDivElement;

function mount(cb: () => void) {
  function Wrapper() {
    useEscapeToClose(cb);
    return null;
  }
  act(() => {
    root = createRoot(container);
    root.render(React.createElement(Wrapper));
  });
}

describe('useEscapeToClose', () => {
  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
  });

  test('calls onClose when Escape is pressed', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    const onClose = vi.fn();
    mount(onClose);

    act(() => fireEscape());
    expect(onClose).toHaveBeenCalledOnce();
  });

  test('does not call onClose for other keys', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    const onClose = vi.fn();
    mount(onClose);

    act(() => {
      fireKey('Enter');
      fireKey('Tab');
      fireKey('a');
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  test('removes listener on unmount', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    const onClose = vi.fn();
    mount(onClose);

    act(() => root.unmount());
    fireEscape();
    expect(onClose).not.toHaveBeenCalled();
  });

  test('uses latest callback via ref without re-registering', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    const first = vi.fn();
    const second = vi.fn();

    let setCb: (cb: () => void) => void;
    function Wrapper() {
      const [cb, _setCb] = useState<() => void>(() => first);
      setCb = (fn: () => void) => _setCb(() => fn);
      useEscapeToClose(cb);
      return null;
    }
    act(() => {
      root = createRoot(container);
      root.render(React.createElement(Wrapper));
    });

    act(() => setCb(second));
    act(() => fireEscape());

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
  });

  test('closes only the topmost nested modal on Escape (LIFO)', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    const closeParent = vi.fn();
    const closeChild = vi.fn();

    function Layer({ onClose }: { onClose: () => void }) {
      useEscapeToClose(onClose);
      return null;
    }

    act(() => {
      root = createRoot(container);
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(Layer, { onClose: closeParent }),
          React.createElement(Layer, { onClose: closeChild }),
        ),
      );
    });

    act(() => fireEscape());
    expect(closeChild).toHaveBeenCalledTimes(1);
    expect(closeParent).not.toHaveBeenCalled();

    // After the child unmounts, the next Escape closes the parent.
    act(() => {
      root.render(React.createElement(Layer, { onClose: closeParent }));
    });
    act(() => fireEscape());
    expect(closeParent).toHaveBeenCalledTimes(1);
  });

  test('a nested modal mounted in the same commit as its host closes first', () => {
    // React runs the child's effects before the parent's, so registering in
    // effect order would put the host on top of a nested modal that is
    // already open on the host's first render.
    container = document.createElement('div');
    document.body.appendChild(container);
    const closeHost = vi.fn();
    const closeNested = vi.fn();

    function Nested() {
      useEscapeToClose(closeNested);
      return null;
    }
    function Host({ nestedOpen }: { nestedOpen: boolean }) {
      useEscapeToClose(closeHost);
      return nestedOpen ? React.createElement(Nested) : null;
    }

    act(() => {
      root = createRoot(container);
      root.render(React.createElement(Host, { nestedOpen: true }));
    });

    act(() => fireEscape());
    expect(closeNested).toHaveBeenCalledTimes(1);
    expect(closeHost).not.toHaveBeenCalled();

    act(() => {
      root.render(React.createElement(Host, { nestedOpen: false }));
    });
    act(() => fireEscape());
    expect(closeHost).toHaveBeenCalledTimes(1);
    expect(closeNested).toHaveBeenCalledTimes(1);
  });

  test('stops immediate propagation so global window Escape handlers do not fire', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    const closeModal = vi.fn();
    const globalHandler = vi.fn();
    window.addEventListener('keydown', globalHandler);

    try {
      mount(closeModal);
      act(() => fireEscape());
      expect(closeModal).toHaveBeenCalledTimes(1);
      expect(globalHandler).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', globalHandler);
    }
  });
});
