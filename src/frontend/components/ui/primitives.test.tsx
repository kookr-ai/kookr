// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  Badge,
  Button,
  Dialog,
  ICON_NAMES,
  Icon,
  Switch,
  Tooltip,
  clampTooltipPosition,
} from './index.js';

describe('UI primitives (I-08)', () => {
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
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  test('Icon renders inline SVG for every declared icon name with proper a11y attributes', () => {
    act(() => {
      root.render(
        <div>
          {ICON_NAMES.map((name) => (
            <Icon key={name} name={name} />
          ))}
          <Icon name="shield" size={20} title="Protected" />
        </div>,
      );
    });

    const svgs = container.querySelectorAll('svg');
    expect(svgs).toHaveLength(ICON_NAMES.length + 1);
    expect(svgs[0].getAttribute('aria-hidden')).toBe('true');
    const labeled = svgs[svgs.length - 1];
    expect(labeled.getAttribute('role')).toBe('img');
    expect(labeled.getAttribute('aria-label')).toBe('Protected');
    expect(labeled.classList.contains('ui-icon--md')).toBe(true);
  });

  test('Switch exposes role="switch", aria-checked, and toggles on click', () => {
    const onChange = vi.fn();
    act(() => {
      root.render(
        <Switch
          checked={false}
          onChange={onChange}
          label="Avatar alerts"
          description="Show subtle visual indicator"
        />,
      );
    });

    const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-checked')).toBe('false');
    expect(toggle?.getAttribute('aria-labelledby')).toBeTruthy();
    expect(toggle?.getAttribute('aria-describedby')).toBeTruthy();

    act(() => {
      toggle?.click();
    });
    expect(onChange).toHaveBeenCalledWith(true);
  });

  test('Button applies variant/size classes and defaults type to button', () => {
    act(() => {
      root.render(
        <Button variant="primary" size="sm" iconLeft="plus">
          Launch
        </Button>,
      );
    });

    const btn = container.querySelector('button');
    expect(btn?.getAttribute('type')).toBe('button');
    expect(btn?.className).toContain('ui-btn');
    expect(btn?.className).toContain('ui-btn--primary');
    expect(btn?.className).toContain('ui-btn--sm');
    expect(btn?.querySelector('svg')).not.toBeNull();
  });

  test('Badge pairs tone or status with an SVG icon or shape cue', () => {
    act(() => {
      root.render(
        <div>
          <Badge tone="degraded">CPU 99%</Badge>
          <Badge status="required">Policy</Badge>
          <Badge status="optional" icon={false}>Optional</Badge>
        </div>,
      );
    });

    const badges = container.querySelectorAll('.ui-badge');
    expect(badges).toHaveLength(3);
    expect(badges[0].className).toContain('ui-badge--degraded');
    expect(badges[0].querySelector('svg')).not.toBeNull();
    expect(badges[1].className).toContain('ui-badge--required');
    expect(badges[1].querySelector('svg')).not.toBeNull();
    expect(badges[2].querySelector('.ui-badge-shape--diamond')).not.toBeNull();
  });

  test('Dialog renders an accessible modal with a single close button, sticky dirty footer, and Escape/backdrop dismiss', () => {
    const onClose = vi.fn();
    act(() => {
      root.render(
        <Dialog
          title="Settings"
          description="Tune alerts and relays"
          dirty
          onClose={onClose}
          footer={<Button variant="primary">Save</Button>}
        >
          <p>Dialog body</p>
        </Dialog>,
      );
    });

    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.querySelectorAll('.ui-dialog-header button')).toHaveLength(1);
    expect(dialog?.querySelector('.ui-dialog-footer--dirty')).not.toBeNull();
    expect(dialog?.contains(document.activeElement)).toBe(true);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    const overlay = document.querySelector<HTMLElement>('.ui-dialog-overlay');
    act(() => {
      overlay?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  test('clampTooltipPosition keeps tooltip inside bounds and flips when blocked above', () => {
    const bounds = { left: 56, top: 48, right: 1280, bottom: 720 };
    const topClipped = clampTooltipPosition(
      { left: 60, top: 52, right: 120, bottom: 80 },
      { width: 220, height: 40 },
      bounds,
      'top',
    );
    expect(topClipped.left).toBe(64);
    expect(topClipped.top).toBe(88);

    const rightClipped = clampTooltipPosition(
      { left: 1220, top: 300, right: 1270, bottom: 330 },
      { width: 240, height: 40 },
      bounds,
      'top',
    );
    expect(rightClipped.left).toBe(1032);
    expect(rightClipped.top).toBe(252);
  });

  test('Tooltip opens after hover delay and closes on Escape', () => {
    vi.useFakeTimers();
    act(() => {
      root.render(
        <Tooltip content="Helpful detail" delayMs={150}>
          <button type="button">Hover me</button>
        </Tooltip>,
      );
    });

    const trigger = container.querySelector('.ui-tooltip-trigger')!;
    act(() => {
      // React maps onMouseEnter from mouseover in event delegation.
      trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('Helpful detail');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });
});
