// @vitest-environment happy-dom
// The wisdom review banner and panel (issue #4316, M4).

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { WisdomReviewView } from '../../shared/contracts/wisdom-review.js';
import {
  consumeWisdomReviewQuery,
  getWisdomReviewSnapshot,
  handleWisdomReview,
  handleWisdomReviewResult,
  resetWisdomReviewStore,
} from '../store/wisdom-review.js';
import { WisdomReviewBanner } from './WisdomReviewBanner.js';
import { WisdomReviewPanel } from './WisdomReviewPanel.js';

const openReview: WisdomReviewView = {
  month: '2026-12',
  state: 'open',
  deadline: '2026-12-13T15:46:00.000Z',
  items: [
    { item: '0123456789abcdef', claim: 'Pin the reviewed head before merging', applies_when: 'a merge follows a review', fails_when: 'nothing was reviewed' },
    { item: 'fedcba9876543210', claim: 'Measure twice, cut once.', applies_when: 'a step is costly to undo', fails_when: 'redoing is cheap', rating: 'helpful' },
  ],
  rated: 1,
  total: 2,
};

describe('WisdomReviewBanner and panel', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    resetWisdomReviewStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const banner = () => container.querySelector('[data-testid="wisdom-review-banner"]');
  const panel = () => container.querySelector('[data-testid="wisdom-review-panel"]');

  function renderBoth(send = vi.fn(() => true)) {
    act(() => {
      root.render(React.createElement(React.Fragment, null,
        React.createElement(WisdomReviewBanner),
        React.createElement(WisdomReviewPanel, { send })));
    });
    return send;
  }

  test('shows while a review is open and disappears when it is submitted', () => {
    renderBoth();
    expect(banner()).toBeNull();
    act(() => handleWisdomReview(openReview));
    expect(banner()?.textContent).toContain('1 of 2 rated');
    act(() => handleWisdomReview({ ...openReview, state: 'submitted', rated: 2 }));
    expect(banner()).toBeNull();
    act(() => handleWisdomReview(null));
    expect(banner()).toBeNull();
  });

  test('dismissing hides this month’s review only', () => {
    renderBoth();
    act(() => handleWisdomReview(openReview));
    act(() => (container.querySelector('[data-testid="wisdom-review-banner-dismiss"]') as HTMLButtonElement).click());
    expect(banner()).toBeNull();
    expect(window.localStorage.getItem('kookr-wisdom-review-banner-dismissed:2026-12')).toBe('1');
    act(() => handleWisdomReview({ ...openReview, month: '2027-01' }));
    expect(banner()).not.toBeNull();
  });

  test('the banner opens the panel; the page is blind and a tap sends the opaque token', () => {
    const send = renderBoth();
    act(() => handleWisdomReview(openReview));
    act(() => (container.querySelector('[data-testid="wisdom-review-banner-open"]') as HTMLButtonElement).click());
    expect(panel()).not.toBeNull();
    const html = panel()!.innerHTML;
    expect(html).toContain('Pin the reviewed head before merging');
    expect(html).not.toMatch(/\bw-[a-z0-9]/); // no entry id
    for (const secret of ['technique', 'candidate', 'control', 'source', 'kind']) expect(html).not.toContain(secret);
    const items = container.querySelectorAll('[data-testid="wisdom-review-item"]');
    expect(items).toHaveLength(2);
    // The rated item's buttons are disabled.
    expect([...items[1]!.querySelectorAll('button')].every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    act(() => (items[0]!.querySelectorAll('button')[2] as HTMLButtonElement).click());
    expect(send).toHaveBeenCalledWith({ type: 'wisdomReviewRate', item: '0123456789abcdef', rating: 'wrong' });
    expect(getWisdomReviewSnapshot().sending).toBe(true);
    act(() => handleWisdomReviewResult(false, 'already_rated'));
    expect(panel()!.textContent).toContain('already rated');
  });

  test('a lost reply re-enables the buttons after the timeout', () => {
    vi.useFakeTimers();
    try {
      const send = renderBoth();
      act(() => handleWisdomReview(openReview));
      act(() => (container.querySelector('[data-testid="wisdom-review-banner-open"]') as HTMLButtonElement).click());
      act(() => (container.querySelectorAll('[data-testid="wisdom-review-item"]')[0]!.querySelector('button') as HTMLButtonElement).click());
      expect(send).toHaveBeenCalledTimes(1);
      expect(getWisdomReviewSnapshot().sending).toBe(true);
      act(() => { vi.advanceTimersByTime(10_000); });
      expect(getWisdomReviewSnapshot()).toMatchObject({ sending: false, refused: 'No reply from the server. Try again.' });
      expect((container.querySelectorAll('[data-testid="wisdom-review-item"]')[0]!.querySelector('button') as HTMLButtonElement).disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test('submit carries the comment; the result names the controls only after the review closed', () => {
    const send = renderBoth();
    act(() => handleWisdomReview(openReview));
    act(() => { window.history.replaceState(null, '', '/?wisdom-review=1'); });
    expect(consumeWisdomReviewQuery()).toBe(true);
    expect(window.location.search).toBe('');
    // Open via the store (the App does this from the query).
    act(() => (container.querySelector('[data-testid="wisdom-review-banner-open"]') as HTMLButtonElement).click());
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(textarea, ' too vague ');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => (container.querySelector('[data-testid="wisdom-review-submit"]') as HTMLButtonElement).click());
    expect(send).toHaveBeenLastCalledWith({ type: 'wisdomReviewSubmit', comment: 'too vague' });
    act(() => handleWisdomReview({
      ...openReview, state: 'submitted', rated: 2,
      result: { entries: { rated: 1, score: -1 }, controls: { rated: 1, score: 1 }, entriesBeatControls: false, wrong: [{ claim: 'Pin the reviewed head before merging', control: false }] },
    }));
    const result = container.querySelector('[data-testid="wisdom-review-result"]')!;
    expect(result.textContent).toContain('The entries scored no better than the proverbs.');
    expect(result.textContent).toContain('Rated wrong or odd:');
  });
});
