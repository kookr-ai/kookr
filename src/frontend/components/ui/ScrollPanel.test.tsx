// @vitest-environment happy-dom

import React, { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { ScrollPanel, ScrollPanelBody, ScrollPanelFoot } from './ScrollPanel.js';

describe('ScrollPanel primitive (I-07)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    document.body.innerHTML = '';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = '';
  });

  test('renders shell, scrolling body, and pinned footer classes with custom class names merged', () => {
    act(() => {
      root.render(
        <ScrollPanel className="custom-shell" data-testid="shell">
          <ScrollPanelBody className="custom-body" data-testid="body">
            <p>Scrollable content</p>
          </ScrollPanelBody>
          <ScrollPanelFoot className="custom-foot" data-testid="foot">
            <span>Footer</span>
          </ScrollPanelFoot>
        </ScrollPanel>,
      );
    });

    const shell = container.querySelector('[data-testid="shell"]');
    const body = container.querySelector('[data-testid="body"]');
    const foot = container.querySelector('[data-testid="foot"]');

    expect(shell?.tagName).toBe('DIV');
    expect(shell?.className).toBe('scroll-pane-shell custom-shell');
    expect(body?.className).toBe('scroll-pane-body custom-body');
    expect(foot?.className).toBe('scroll-pane-foot custom-foot');
    expect(shell?.children).toHaveLength(2);
    expect(body?.textContent).toBe('Scrollable content');
    expect(foot?.textContent).toBe('Footer');
  });

  test('supports semantic landmark elements and forwards refs to shell, body, and foot', () => {
    const shellRef = createRef<HTMLElement>();
    const bodyRef = createRef<HTMLDivElement>();
    const footRef = createRef<HTMLDivElement>();

    act(() => {
      root.render(
        <ScrollPanel as="nav" ref={shellRef} aria-label="Projects">
          <ScrollPanelBody ref={bodyRef} role="listbox">
            <div>Item</div>
          </ScrollPanelBody>
          <ScrollPanelFoot ref={footRef}>
            <span>Summary</span>
          </ScrollPanelFoot>
        </ScrollPanel>,
      );
    });

    expect(shellRef.current?.tagName).toBe('NAV');
    expect(shellRef.current?.getAttribute('aria-label')).toBe('Projects');
    expect(bodyRef.current?.getAttribute('role')).toBe('listbox');
    expect(footRef.current?.textContent).toBe('Summary');
  });
});
