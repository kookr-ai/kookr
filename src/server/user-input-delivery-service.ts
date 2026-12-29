import { asInputRefusal, guardChoiceDialog, type AwaitingChoiceProbe } from '../core/choice-dialog-guard.js';
import { randomUUID } from 'node:crypto';
import type { AgentAdapter } from '../adapters/agent-adapter.js';
import { isPaneBusyOrAwaitingDialog } from '../adapters/agent-launch-context.js';
import type { DeferredInteractionLogWriter } from '../core/interaction-log.js';
import { nowISO } from '../core/interaction-log.js';
import { normalizeUserPromptNewlines } from '../shared/contracts/user-prompt-text.js';
import { stripTerminalControls, visibleLinesFromTerminalText } from '../shared/pane-semantics.js';
import type {
  UserInputDeliverySnapshot,
  UserInputDeliverySource,
} from '../shared/contracts/user-input-delivery.js';

export interface CompletionHoldNoticePort {
  peek(sessionId: string): { text: string; taskId: string; markedAt: string } | undefined;
  markDelivered(taskId: string, expectedMarkedAt: string): void;
}

export interface ObservedProviderUserPrompt {
  source: UserInputDeliverySource;
  createdAtMs: number;
}

interface UserInputDeliveryServiceDeps {
  adapter: Pick<AgentAdapter, 'sendInput'>;
  /** Refuse free text while the agent is on a choice dialog (issue #3513). */
  isAwaitingChoice?: AwaitingChoiceProbe;
  interactionLog?: DeferredInteractionLogWriter;
  retry?: UserInputDeliveryRetryDeps;
  /** Optional one-shot completion-hold advisory note port (RFC §5). */
  completionHoldNotice?: CompletionHoldNoticePort;
  now?: () => Date;
  idGenerator?: () => string;
}

export interface UserInputDeliveryRetryDeps {
  /** Send one bare Enter keystroke to the session. */
  sendEnter: (sessionId: string) => Promise<void>;
  /** Capture the current rendered pane for retry evidence gates. */
  capturePane: (sessionId: string) => Promise<string>;
  /** Age after PTY acceptance or last retry before another Enter nudge. */
  confirmTimeoutMs?: number;
  /** Max bare-Enter retries per delivery. */
  maxEnterRetries?: number;
}

const DEFAULT_SUBMIT_CONFIRM_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_ENTER_RETRIES = 2;
const PASTED_TEXT_PLACEHOLDER = '[Pasted text';
const PANE_EVIDENCE_FRAGMENT_CHARS = 48;
const COMPOSER_DRAFT_LINE_RE = /^\s*[❯›]\s+\S/;
const EMPTY_COMPOSER_LINE_RE = /^\s*[❯›]\s*$/;
const TRAILING_COMPOSER_EVIDENCE_LINES = 6;
const COMPOSER_TRAILING_DECORATION_RES = [
  /^\s*$/,
  /^[╭╰│─\s]+$/,
  /\b(?:esc to interrupt|ctrl\+[a-z]|shift\+tab|tab to queue message)\b/i,
  /^\s{2}(?:gpt-[\w.-].*|Fast on\s*$|.*(?:% left|context left).*)$/i,
];

const normalizePrompt = normalizeUserPromptNewlines;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function paneShowsUnsubmittedDelivery(pane: string, deliveryText: string): boolean {
  const trailingLines = visibleLinesFromTerminalText(stripTerminalControls(pane))
    .map((line) => line.trimEnd())
    .slice(-TRAILING_COMPOSER_EVIDENCE_LINES);
  if (trailingLines.length === 0) return false;
  const firstLine = normalizePrompt(deliveryText).split('\n').find((line) => line.trim().length > 0);
  if (!firstLine) return false;
  const fragment = firstLine.slice(0, PANE_EVIDENCE_FRAGMENT_CHARS);

  for (let i = trailingLines.length - 1; i >= 0; i -= 1) {
    const line = trailingLines[i];
    if (EMPTY_COMPOSER_LINE_RE.test(line)) return false;
    if (!COMPOSER_DRAFT_LINE_RE.test(line)) {
      if (COMPOSER_TRAILING_DECORATION_RES.some((re) => re.test(line))) continue;
      return false;
    }
    return line.includes(PASTED_TEXT_PLACEHOLDER) || line.includes(fragment);
  }
  return false;
}

/**
 * True when a delivery carries the operator's own words (a dashboard reply, a
 * Lucy-typed reply the operator confirmed, an answer relayed by the sentinel).
 * Kookr's own nudges (`github_watcher`, `sentinel`) are not operator activity.
 */
export function isOperatorDeliverySource(source: UserInputDeliverySource): boolean {
  return source === 'respond'
    || source === 'directReply'
    || source === 'lucy_operator'
    || source === 'operator-via-sentinel';
}

export class UserInputDeliveryService {
  private readonly deliveriesBySession = new Map<string, UserInputDeliverySnapshot[]>();
  private readonly nextSeqBySession = new Map<string, number>();
  private readonly observedHookIds = new Set<string>();
  /** Server-internal delivered text (with optional prepended Kookr note), never projected to clients. */
  private readonly wireTextByDeliveryId = new Map<string, string>();
  private readonly sessionLocks = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: UserInputDeliveryServiceDeps) {}

  async submitMessage(
    sessionId: string,
    text: string,
    source: UserInputDeliverySource,
  ): Promise<UserInputDeliverySnapshot> {
    const prior = this.sessionLocks.get(sessionId);
    // Start immediately (synchronously up to sendInput) when uncontended so
    // callers and tests observe sendInput before awaiting; chain behind any
    // in-flight submission on the same session to serialize markDelivered.
    const run = prior
      ? prior.catch(() => undefined).then(() => this.submitMessageInner(sessionId, text, source))
      : this.submitMessageInner(sessionId, text, source);
    this.sessionLocks.set(sessionId, run);
    try {
      return await run;
    } finally {
      if (this.sessionLocks.get(sessionId) === run) {
        this.sessionLocks.delete(sessionId);
      }
    }
  }

  private async submitMessageInner(
    sessionId: string,
    text: string,
    source: UserInputDeliverySource,
  ): Promise<UserInputDeliverySnapshot> {
    // Throws AgentInputRefusedError before anything is recorded or typed.
    const sendOpts = guardChoiceDialog(sessionId, this.deps.isAwaitingChoice);
    // Prepend one-shot advisory note on operator messages only; never corrupt slash commands.
    const notice = isOperatorDeliverySource(source) && !text.trimStart().startsWith('/')
      ? this.deps.completionHoldNotice?.peek(sessionId)
      : undefined;
    const wireText = notice ? `${notice.text}\n\n${text}` : text;
    const delivery = this.createDelivery(sessionId, text, source);
    if (notice) {
      this.wireTextByDeliveryId.set(delivery.deliveryId, wireText);
    }
    this.appendDelivery(delivery);

    try {
      try {
        await (sendOpts
          ? this.deps.adapter.sendInput(sessionId, wireText, sendOpts)
          : this.deps.adapter.sendInput(sessionId, wireText));
      } catch (sendErr) {
        throw asInputRefusal(sendErr, sessionId);
      }
      if (notice) {
        this.deps.completionHoldNotice?.markDelivered(notice.taskId, notice.markedAt);
      }
      const acceptedAt = this.nowIso();
      const current = this.getDelivery(sessionId, delivery.deliveryId);
      if (current.status !== 'queued' || current.terminalReason) {
        return current;
      }
      this.replaceDelivery(sessionId, delivery.deliveryId, {
        ...current,
        status: 'queued',
        ptyAcceptedAt: acceptedAt,
        updatedAt: acceptedAt,
      });
      try {
        await this.deps.interactionLog?.append({
          type: 'user_input',
          agentId: sessionId,
          content: text,
          source,
          timestamp: acceptedAt,
        });
      } catch (error) {
        console.warn('[user-input-delivery] Failed to write user_input interaction log', error);
      }
      return this.getDelivery(sessionId, delivery.deliveryId);
    } catch (error) {
      this.wireTextByDeliveryId.delete(delivery.deliveryId);
      const failedAt = this.nowIso();
      this.replaceDelivery(sessionId, delivery.deliveryId, {
        ...delivery,
        status: 'failed',
        updatedAt: failedAt,
        error: errorMessage(error),
      });
      throw error;
    }
  }

  observeProviderUserPrompt(
    sessionId: string,
    prompt: string,
    hookLineId: string,
    observedAtMs = Date.now(),
  ): ObservedProviderUserPrompt | undefined {
    const hookKey = `${sessionId}:${hookLineId}`;
    if (this.observedHookIds.has(hookKey)) return undefined;
    this.observedHookIds.add(hookKey);

    const deliveries = this.deliveriesBySession.get(sessionId) ?? [];
    const normalizedPrompt = normalizePrompt(prompt);
    const match = deliveries.find((delivery) => {
      const expectedText = this.wireTextByDeliveryId.get(delivery.deliveryId) ?? delivery.text;
      return (
        delivery.status === 'queued'
        && delivery.ptyAcceptedAt !== undefined
        && delivery.submittedHookLineId === undefined
        && observedAtMs > Date.parse(delivery.createdAt)
        && normalizePrompt(expectedText) === normalizedPrompt
      );
    });
    if (!match) return undefined;

    this.wireTextByDeliveryId.delete(match.deliveryId);
    const submittedAt = this.nowIso();
    this.replaceDelivery(sessionId, match.deliveryId, {
      ...match,
      status: 'submitted_by_agent',
      submittedHookLineId: hookLineId,
      updatedAt: submittedAt,
    });
    return {
      source: match.source,
      createdAtMs: Date.parse(match.createdAt),
    };
  }

  finalizeSession(sessionId: string): void {
    const deliveries = this.deliveriesBySession.get(sessionId) ?? [];
    for (const delivery of deliveries) {
      if (delivery.status !== 'queued') continue;
      this.wireTextByDeliveryId.delete(delivery.deliveryId);
      const finalizedAt = this.nowIso();
      this.replaceDelivery(sessionId, delivery.deliveryId, {
        ...delivery,
        status: 'failed',
        updatedAt: finalizedAt,
        terminalReason: 'session_ended_before_submit_hook',
      });
    }
  }

  /**
   * Closed-loop submit retry for mid-session messages. If a delivery was
   * accepted by the PTY but no provider `UserPromptSubmit` hook arrives, the
   * original Enter may have been swallowed by TUI paste-burst handling. Send a
   * bare Enter only when the pane still shows the queued text and is not busy
   * or awaiting a permission choice.
   */
  async sweepUnsubmittedDeliveries(): Promise<number> {
    const retry = this.deps.retry;
    if (!retry) return 0;

    const confirmTimeoutMs = retry.confirmTimeoutMs ?? DEFAULT_SUBMIT_CONFIRM_TIMEOUT_MS;
    const maxEnterRetries = retry.maxEnterRetries ?? DEFAULT_MAX_ENTER_RETRIES;
    const nowMs = (this.deps.now?.() ?? new Date()).getTime();
    let nudges = 0;

    for (const [sessionId, deliveries] of this.deliveriesBySession) {
      const candidates = deliveries.filter((delivery) => (
        delivery.status === 'queued'
        && delivery.ptyAcceptedAt !== undefined
        && delivery.submittedHookLineId === undefined
        && (delivery.enterRetries ?? 0) < maxEnterRetries
        && nowMs - Date.parse(delivery.lastRetryAt ?? delivery.ptyAcceptedAt) >= confirmTimeoutMs
      ));
      if (candidates.length === 0) continue;

      let pane: string;
      try {
        pane = await retry.capturePane(sessionId);
      } catch {
        continue;
      }
      if (isPaneBusyOrAwaitingDialog(pane)) continue;

      for (const delivery of candidates) {
        // Re-read before acting: the UserPromptSubmit hook may have
        // confirmed this delivery while we awaited the pane capture.
        const beforeEnter = deliveries.find((d) => d.deliveryId === delivery.deliveryId);
        if (!beforeEnter || beforeEnter.status !== 'queued' || beforeEnter.submittedHookLineId !== undefined) continue;
        if (!paneShowsUnsubmittedDelivery(pane, beforeEnter.text)) continue;
        try {
          await retry.sendEnter(sessionId);
        } catch {
          break;
        }
        nudges += 1;

        // Re-read again: a confirmation that raced the Enter write must not
        // be clobbered back to 'queued' by the stale pre-await snapshot —
        // the hook line is dedup-consumed and could never re-confirm.
        const afterEnter = deliveries.find((d) => d.deliveryId === delivery.deliveryId);
        if (!afterEnter || afterEnter.status !== 'queued') break;
        const retriedAt = this.nowIso();
        const attempt = (afterEnter.enterRetries ?? 0) + 1;
        this.replaceDelivery(sessionId, afterEnter.deliveryId, {
          ...afterEnter,
          enterRetries: attempt,
          lastRetryAt: retriedAt,
          updatedAt: retriedAt,
        });
        console.log(JSON.stringify({
          event: 'user_input_delivery.retry_enter',
          sessionId,
          deliveryId: delivery.deliveryId,
          attempt,
        }));
        break;
      }
    }

    return nudges;
  }

  getSnapshot(sessionId: string): UserInputDeliverySnapshot[] {
    return [...(this.deliveriesBySession.get(sessionId) ?? [])]
      .sort((a, b) => a.deliverySeq - b.deliverySeq)
      .map((delivery) => ({ ...delivery }));
  }

  private createDelivery(
    sessionId: string,
    text: string,
    source: UserInputDeliverySource,
  ): UserInputDeliverySnapshot {
    const createdAt = this.nowIso();
    const deliverySeq = this.nextSeqBySession.get(sessionId) ?? 1;
    this.nextSeqBySession.set(sessionId, deliverySeq + 1);
    return {
      deliveryId: this.deps.idGenerator?.() ?? randomUUID(),
      sessionId,
      deliverySeq,
      source,
      text,
      status: 'queued',
      createdAt,
      updatedAt: createdAt,
    };
  }

  private appendDelivery(delivery: UserInputDeliverySnapshot): void {
    const deliveries = this.deliveriesBySession.get(delivery.sessionId) ?? [];
    deliveries.push(delivery);
    this.deliveriesBySession.set(delivery.sessionId, deliveries);
  }

  private replaceDelivery(
    sessionId: string,
    deliveryId: string,
    next: UserInputDeliverySnapshot,
  ): void {
    const deliveries = this.deliveriesBySession.get(sessionId) ?? [];
    const index = deliveries.findIndex((delivery) => delivery.deliveryId === deliveryId);
    if (index === -1) return;
    deliveries[index] = next;
  }

  private getDelivery(sessionId: string, deliveryId: string): UserInputDeliverySnapshot {
    const delivery = (this.deliveriesBySession.get(sessionId) ?? [])
      .find((candidate) => candidate.deliveryId === deliveryId);
    if (!delivery) {
      throw new Error(`User input delivery ${deliveryId} disappeared for ${sessionId}`);
    }
    return { ...delivery };
  }

  private nowIso(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }
}
