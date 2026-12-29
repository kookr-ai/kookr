// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AgentState } from '../../shared/protocol.js';
import { AgentSignalNotice } from './DetailPanel/AgentNotices.js';
import { deriveDetailHeaderActions } from './DetailPanel/detail-header-actions.js';
import { SnoozeDialog } from './SnoozeDialog.js';
import { ReapWarningBanners } from './ReapWarningBanner.js';
import { SnoozedRow } from './FindingsPanel/SnoozedRow.js';
import { findingKindClass, findingTypeLabel, turnStateClass, turnStateLabel } from '../presentation.js';
import { findingWords } from '../avatar/desk.js';

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

function render(node: React.ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(node);
  });
  return container;
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  document.body.innerHTML = '';
});

function baseAgent(over: Partial<AgentState> = {}): AgentState {
  return {
    agentId: 'sess-1',
    taskId: 'task-1',
    taskName: 'Verify hold UI',
    taskStatus: 'inProgress',
    events: [],
    anomaly: {
      agentId: 'sess-1',
      type: 'needs_input',
      severity: 'warning',
      explanation: 'Waiting',
      detectedAt: new Date('2026-12-29T10:00:00.000Z'),
    },
    turnState: 'completed_turn',
    lastEventSeq: 2,
    ...over,
  } as AgentState;
}

describe('completion-hold UI', () => {
  test('AgentSignalNotice renders Not complete yet when active, and Held banner + Resume review when held', () => {
    const onMark = vi.fn();
    const el1 = render(
      <AgentSignalNotice placement="banner" ready onMarkIncomplete={onMark} />,
    );
    const btn = el1.querySelector<HTMLButtonElement>('[data-testid="agent-signal-not-complete"]')!;
    expect(btn.textContent).toBe('Not complete yet');
    act(() => btn.click());
    expect(onMark).toHaveBeenCalledTimes(1);

    act(() => root!.unmount());
    container!.remove();

    const onResume = vi.fn();
    const el2 = render(
      <AgentSignalNotice
        placement="banner"
        ready={false}
        completionHold={{
          markedAt: '2026-12-29T10:00:00.000Z',
          effectiveExpiresAt: '2026-12-29T22:00:00.000Z',
          reason: 'waiting on CI',
        }}
        onResumeReview={onResume}
      />,
    );
    expect(el2.textContent).toContain('marked not complete (auto-close paused)');
    expect(el2.textContent).toContain('waiting on CI');
    const resumeBtn = el2.querySelector<HTMLButtonElement>('[data-testid="agent-signal-resume-review"]')!;
    act(() => resumeBtn.click());
    expect(onResume).toHaveBeenCalledTimes(1);
  });

  test('deriveDetailHeaderActions offers Mark not complete / Resume review only when appropriate', () => {
    expect(deriveDetailHeaderActions({
      taskId: 't1',
      taskStatus: 'inProgress',
      canMigrate: false,
      showMarkNotComplete: true,
    }).menu).toContain('markNotComplete');
    expect(deriveDetailHeaderActions({
      taskId: 't1',
      taskStatus: 'inProgress',
      canMigrate: false,
      hasCompletionHold: true,
    }).menu).toContain('resumeReview');
    expect(deriveDetailHeaderActions({
      taskId: 't1',
      taskStatus: 'inProgress',
      canMigrate: false,
    }).menu).not.toContain('markNotComplete');
  });

  test('SnoozeDialog defaults markIncomplete checked and labels >12h presets honestly', () => {
    const onSnooze = vi.fn();
    render(
      <SnoozeDialog
        agentId="sess-1"
        agentName="Worker"
        showMarkIncompleteOption
        onSnooze={onSnooze}
        onClose={() => {}}
      />,
    );
    const checkbox = document.querySelector<HTMLInputElement>('[data-testid="snooze-mark-incomplete"]')!;
    expect(checkbox.checked).toBe(true);
    expect(document.body.textContent).toContain('24h (up to 12h)');
    const btn24h = [...document.querySelectorAll<HTMLButtonElement>('.snooze-dialog-btn')]
      .find((b) => b.textContent?.includes('24h'))!;
    act(() => btn24h.click());
    expect(onSnooze).toHaveBeenCalledWith(24 * 60 * 60 * 1000, true);
  });

  test('ReapWarningBanner replaces Keep it alive with Not complete yet only on finished_awaiting_ack', () => {
    const send = vi.fn();
    const el1 = render(
      <ReapWarningBanners
        agents={[baseAgent({
          reapWarning: {
            kind: 'finished_awaiting_ack',
            remainingMs: 30_000,
            silentForMs: 300_000,
            keptAliveCount: 3,
            vetoCapReached: true,
            heldByPresence: false,
          },
        })]}
        send={send}
      />,
    );
    const nc = el1.querySelector<HTMLButtonElement>('[data-testid="reap-warning-not-complete"]')!;
    expect(nc.disabled).toBe(false);
    act(() => nc.click());
    expect(send).toHaveBeenCalledWith({ type: 'markTaskIncomplete', taskId: 'task-1' });

    act(() => root!.unmount());
    container!.remove();

    const el2 = render(
      <ReapWarningBanners
        agents={[baseAgent({
          reapWarning: {
            kind: 'hung_task',
            remainingMs: 30_000,
            silentForMs: 3 * 3_600_000,
            keptAliveCount: 0,
            vetoCapReached: false,
            heldByPresence: false,
          },
        })]}
        send={send}
      />,
    );
    expect(el2.textContent).toContain('Keep it alive');
    expect(el2.querySelector('[data-testid="reap-warning-not-complete"]')).toBeNull();
  });

  test('SnoozedRow displays Show task and held / hold expired labels', () => {
    const send = vi.fn();
    const el1 = render(
      <SnoozedRow
        agent={baseAgent({
          snoozedUntil: Date.now() + 3600_000,
          completionHold: {
            markedAt: '2026-12-29T10:00:00.000Z',
            effectiveExpiresAt: '2026-12-29T22:00:00.000Z',
          },
        })}
        selected={false}
        send={send}
      />,
    );
    expect(el1.textContent).toContain('Snoozed · held until');
    expect(el1.textContent).toContain('Show task');

    act(() => root!.unmount());
    container!.remove();

    const el2 = render(
      <SnoozedRow
        agent={baseAgent({
          snoozedUntil: Date.now() + 3600_000,
          completionSignalReverted: true,
        })}
        selected={false}
        send={send}
      />,
    );
    expect(el2.textContent).toContain('Snoozed · hold expired');
    expect(el2.textContent).toContain('Show task');
  });

  test('presentation.ts and avatar/desk.ts stay neutral post-expiry and exclude ask_user_question', () => {
    expect(turnStateLabel('completed_turn', { completionHeld: true })).toBe('Held — waiting (not complete)');
    expect(turnStateLabel('completed_turn', { completionSignalReverted: true })).toBe('Waiting for follow-up');
    expect(turnStateClass('completed_turn', { completionSignalReverted: true })).toBe('waiting');
    expect(findingKindClass('needs_input', 'completed_turn', { completionSignalReverted: true })).toBe('input');
    expect(findingTypeLabel(baseAgent({ completionSignalReverted: true }))).toBe('Needs Input');
    expect(findingTypeLabel(baseAgent({
      completionHold: {
        markedAt: '2026-12-29T10:00:00.000Z',
        effectiveExpiresAt: '2026-12-29T22:00:00.000Z',
      },
    }))).toBe('Not Complete (Held)');
    expect(findingTypeLabel(baseAgent({
      anomaly: {
        agentId: 'sess-1',
        type: 'needs_input',
        subType: 'ask_user_question',
        severity: 'warning',
        explanation: 'Which option?',
        detectedAt: new Date(),
      },
    }))).toBe('Needs Input');
    expect(findingWords(baseAgent({ completionSignalReverted: true })).kind).toBe('Asks for input');
  });
});
