// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { formatYieldRate, LessonYieldPanel } from './LessonYieldPanel.js';
import type { LessonYieldStatus } from '../store/store-types.js';
import { createKookrStore, useKookrStore } from '../store/useStore.js';

let root: Root | null = null;
let container: HTMLDivElement;

function syncGlobalStore() {
  const freshState = createKookrStore().getState();
  const nextData = Object.fromEntries(
    Object.entries(freshState).filter(([, value]) => typeof value !== 'function'),
  );
  useKookrStore.setState(nextData);
}

function fixture(overrides: Partial<LessonYieldStatus> = {}): LessonYieldStatus {
  return {
    windowDays: 1,
    yieldRate: 0.75,
    decided: 3,
    completedInWindow: 4,
    buckets: {
      wroteLesson: 2,
      explicitSkip: 1,
      searchOnly: 0,
      noKbActivity: 1,
    },
    ...overrides,
  };
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  syncGlobalStore();
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
});

describe('formatYieldRate', () => {
  test('formats rates to two decimals, collapsing zero and clamping negatives', () => {
    expect(formatYieldRate(0)).toBe('0');
    expect(formatYieldRate(0.75)).toBe('0.75');
    expect(formatYieldRate(1)).toBe('1.00');
    expect(formatYieldRate(-1)).toBe('0');
    expect(formatYieldRate(Number.NaN)).toBe('0');
  });
});

describe('LessonYieldPanel', () => {
  test('renders a 4-cell KPI strip with yield rate, decided denominator, and buckets from a fixture', () => {
    act(() => {
      root = createRoot(container);
      root.render(React.createElement(LessonYieldPanel, { snapshot: fixture() }));
    });

    expect(container.textContent).toContain('Lesson Yield');
    expect(container.textContent).toContain('rate 0.75');
    expect(container.querySelectorAll('[data-testid="lesson-yield-kpi-strip"] .lesson-yield-kpi')).toHaveLength(4);
    expect(container.querySelector('[data-testid="lesson-yield-kpi-rate"]')?.textContent).toContain('0.75');
    expect(container.querySelector('[data-testid="lesson-yield-kpi-rate"]')?.textContent).toContain('1d window');
    expect(container.querySelector('[data-testid="lesson-yield-kpi-decided"]')?.textContent).toContain('3/4');
    expect(container.querySelector('[data-testid="lesson-yield-kpi-wrote"]')?.textContent).toContain('2');
    expect(container.querySelector('[data-testid="lesson-yield-kpi-wrote"]')?.textContent).toContain('1 explicit skip');
    expect(container.querySelector('[data-testid="lesson-yield-kpi-other"]')?.textContent).toContain('1');
    expect(container.querySelector('[data-testid="lesson-yield-kpi-other"]')?.textContent).toContain('0 search · 1 no KB');
    expect(container.textContent).not.toContain('rate=');
    expect(container.textContent).not.toContain('decided=');
    expect(container.textContent).not.toContain('wrote=');
    expect(container.textContent).not.toContain('searchOnly=');
    expect(container.textContent).not.toContain('noKb=');
    // Below target: completions exist and yieldRate < 1.
    expect(container.textContent).toContain('below target');
  });

  test('renders em-dash and No decisions when decided is 0 without misleadingly showing rate=0', () => {
    act(() => {
      root = createRoot(container);
      root.render(React.createElement(LessonYieldPanel, {
        snapshot: fixture({
          yieldRate: 0,
          decided: 0,
          completedInWindow: 0,
          buckets: { wroteLesson: 0, explicitSkip: 0, searchOnly: 0, noKbActivity: 0 },
        }),
      }));
    });

    expect(container.querySelector('.stats-summary')?.textContent).toBe('No decisions');
    const values = Array.from(container.querySelectorAll('.lesson-yield-kpi__value')).map((el) => el.textContent);
    expect(values).toEqual(['\u2014', '\u2014', '\u2014', '\u2014']);
    expect(container.textContent).toContain('No decisions');
    expect(container.textContent).not.toContain('rate=0');
    expect(container.textContent).not.toContain('rate 0');
    expect(container.textContent).not.toContain('below target');
  });

  test('shows real Search / No KB counts when decided is 0 but completedInWindow has searchOnly or noKbActivity', () => {
    act(() => {
      root = createRoot(container);
      root.render(React.createElement(LessonYieldPanel, {
        snapshot: fixture({
          yieldRate: 0,
          decided: 0,
          completedInWindow: 3,
          buckets: { wroteLesson: 0, explicitSkip: 0, searchOnly: 1, noKbActivity: 2 },
        }),
      }));
    });

    expect(container.querySelector('[data-testid="lesson-yield-kpi-rate"] .lesson-yield-kpi__value')?.textContent).toBe('\u2014');
    expect(container.querySelector('[data-testid="lesson-yield-kpi-decided"] .lesson-yield-kpi__value')?.textContent).toBe('\u2014');
    expect(container.querySelector('[data-testid="lesson-yield-kpi-decided"]')?.textContent).toContain('3 completed');
    expect(container.querySelector('[data-testid="lesson-yield-kpi-wrote"] .lesson-yield-kpi__value')?.textContent).toBe('\u2014');

    const otherCard = container.querySelector('[data-testid="lesson-yield-kpi-other"]')!;
    const otherValue = otherCard.querySelector('.lesson-yield-kpi__value')!;
    expect(otherValue.textContent).toBe('3');
    expect(otherValue.classList.contains('lesson-yield-kpi__value--empty')).toBe(false);
    expect(otherCard.querySelector('.lesson-yield-kpi__sub')?.textContent).toBe('1 search · 2 no KB');
  });

  test('keeps Search / No KB as em-dash and No decisions when completedInWindow > 0 but both buckets are 0', () => {
    act(() => {
      root = createRoot(container);
      root.render(React.createElement(LessonYieldPanel, {
        snapshot: fixture({
          yieldRate: 0,
          decided: 0,
          completedInWindow: 2,
          buckets: { wroteLesson: 0, explicitSkip: 0, searchOnly: 0, noKbActivity: 0 },
        }),
      }));
    });

    const otherCard = container.querySelector('[data-testid="lesson-yield-kpi-other"]')!;
    const otherValue = otherCard.querySelector('.lesson-yield-kpi__value')!;
    expect(otherValue.textContent).toBe('\u2014');
    expect(otherValue.classList.contains('lesson-yield-kpi__value--empty')).toBe(true);
    expect(otherCard.querySelector('.lesson-yield-kpi__sub')?.textContent).toBe('No decisions');
  });

  test('omits the below-target pill when yield meets target', () => {
    act(() => {
      root = createRoot(container);
      root.render(React.createElement(LessonYieldPanel, {
        snapshot: fixture({ yieldRate: 1, decided: 4, completedInWindow: 4 }),
      }));
    });

    expect(container.textContent).toContain('rate 1.00');
    expect(container.textContent).not.toContain('below target');
  });

  test('shows a muted empty state when the block is missing', () => {
    act(() => {
      root = createRoot(container);
      root.render(React.createElement(LessonYieldPanel, { snapshot: null }));
    });

    expect(container.textContent).toContain('Lesson Yield');
    expect(container.textContent).toContain('no data');
    expect(container.textContent).toContain('No lesson yield data yet.');
    expect(container.textContent).not.toContain('below target');
  });

  test('collapses and expands the card body when the header is toggled', () => {
    act(() => {
      root = createRoot(container);
      root.render(React.createElement(LessonYieldPanel, { snapshot: fixture() }));
    });

    const header = container.querySelector<HTMLButtonElement>('.lesson-yield-header');
    expect(header?.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('#lesson-yield-body')).not.toBeNull();
    expect(container.textContent).toContain('3/4');

    act(() => header?.dispatchEvent(new MouseEvent('click', { bubbles: true })));

    expect(header?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('#lesson-yield-body')).toBeNull();
    expect(container.textContent).not.toContain('3/4');

    act(() => header?.dispatchEvent(new MouseEvent('click', { bubbles: true })));

    expect(header?.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('3/4');
  });

  test('reads the projection from the ops-health store', () => {
    useKookrStore.getState().handleOpsHealth({ lessonYield: fixture() });

    act(() => {
      root = createRoot(container);
      root.render(React.createElement(LessonYieldPanel));
    });

    expect(container.textContent).toContain('3/4');
    expect(container.querySelector('[data-testid="lesson-yield-kpi-wrote"]')?.textContent).toContain('2');
  });
});
