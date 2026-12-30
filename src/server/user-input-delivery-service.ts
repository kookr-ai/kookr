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
const MAX_CLIENT_MSG_IDS_PER_SESSION = 256;
const PASTED_TEXT_PLACEHOLDER = '[Pasted text';
const PANE_EVIDENCE_FRAGMENT_CHARS = 48;
const COMPOSER_DRAFT_LINE_RE = /^\s*[❯›]\s+\S/;
const EMPTY_COMPOSER_LINE_RE = /^\s*[❯›]\s*$/;
const TRAILING_COMPOSER_EVIDENCE_LINES = 6;
const MAX_MULTI_LINE_DRAFT_SCAN_LINES = 80;
const COMPOSER_TRAILING_DECORATION_RES = [
  /^\s*$/,
  /^[╭╰│─\s]+$/,
  /\b(?:esc to interrupt|ctrl\+[a-z]|shift\+tab|tab to queue message)\b/i,
  /^\s{2}(?:gpt-[\w.-].*|Fast on\s*$|.*(?:% left|context left).*)$/i,
];

const normalizePrompt = normalizeUserPromptNewlines;

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function paneShowsUnsubmittedDelivery(pane: string, deliveryText: string): boolean {
  const lines = visibleLinesFromTerminalText(stripTerminalControls(pane))
    .map((line) => line.trimEnd());
  if (lines.length === 0) return false;
  const normalizedDelivery = normalizePrompt(deliveryText);
  const deliveryLines = normalizedDelivery.split('\n');
  const firstLine = deliveryLines.find((line) => line.trim().length > 0);
  if (!firstLine) return false;
  const fragment = firstLine.slice(0, PANE_EVIDENCE_FRAGMENT_CHARS);

  // Skip only trailing UI chrome/blank lines below the composer draft.
  let endIdx = lines.length - 1;
  let footerLines = 0;
  while (endIdx >= 0) {
    const line = lines[endIdx];
    if (EMPTY_COMPOSER_LINE_RE.test(line)) return false;
    if (COMPOSER_TRAILING_DECORATION_RES.some((re) => re.test(line))) {
      footerLines += 1;
      if (footerLines >= TRAILING_COMPOSER_EVIDENCE_LINES) return false;
      endIdx -= 1;
      continue;
    }
    break;
  }
  if (endIdx < 0) return false;

  const lastLine = lines[endIdx];
  if (
    COMPOSER_DRAFT_LINE_RE.test(lastLine)
    && (lastLine.includes(PASTED_TEXT_PLACEHOLDER) || lastLine.includes(fragment))
  ) {
    return true;
  }

  // Multi-line draft (e.g. a prepended completion-hold note when the provider
  // does not collapse pasted text into `[Pasted text`). Scan upward to the
  // composer prompt line and compare the full normalized block so scrollback
  // beneath an older submitted prompt can never match.
  const expectedCollapsed = collapseWhitespace(normalizedDelivery);
  const expectedNoWs = expectedCollapsed.replace(/\s+/g, '');
  const maxDraftLines = Math.min(
    MAX_MULTI_LINE_DRAFT_SCAN_LINES,
    Math.max(
      TRAILING_COMPOSER_EVIDENCE_LINES,
      deliveryLines.length * 4 + 4,
      Math.ceil(expectedCollapsed.length / 40) + 4,
    ),
  );
  const minIdx = Math.max(0, endIdx - maxDraftLines + 1);
  for (let i = endIdx - 1; i >= minIdx; i -= 1) {
    const line = lines[i];
    if (EMPTY_COMPOSER_LINE_RE.test(line)) return false;
    if (!COMPOSER_DRAFT_LINE_RE.test(line)) continue;
    const draft = [line.replace(/^\s*[❯›]\s+/, ''), ...lines.slice(i + 1, endIdx + 1)].join('\n');
    const draftCollapsed = collapseWhitespace(draft);
    if (draftCollapsed === expectedCollapsed || draftCollapsed.replace(/\s+/g, '') === expectedNoWs) {
      return true;
    }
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
  /** Bounded per-session dedupe cache keyed by caller-supplied `clientMsgId` (last 256 accepted IDs). */
  private readonly dedupeBySession = new Map<string, Map<string, UserInputDeliverySnapshot>>();
  private readonly sessionLocks = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: UserInputDeliveryServiceDeps) {}

  async submitMessage(
    sessionId: string,
    text: string,
    source: UserInputDeliverySource,
    clientMsgId?: string,
  ): Promise<UserInputDeliverySnapshot> {
    const prior = this.sessionLocks.get(sessionId);
    // Start immediately (synchronously up to sendInput) when uncontended so
    // callers and tests observe sendInput before awaiting; chain behind any
    // in-flight submission on the same session to serialize markDelivered.
    const run = prior
      ? prior.catch(() => undefined).then(() => this.submitMessageInner(sessionId, text, source, clientMsgId))
      : this.submitMessageInner(sessionId, text, source, clientMsgId);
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
    clientMsgId?: string,
  ): Promise<UserInputDeliverySnapshot> {
    const normalizedClientMsgId = clientMsgId && clientMsgId.length > 0 ? clientMsgId : undefined;
    if (normalizedClientMsgId) {
      const existing = this.lookupClientMsgId(sessionId, normalizedClientMsgId);
      if (existing) {
        return existing;
      }
    }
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
        if (normalizedClientMsgId) {
          this.recordClientMsgId(sessionId, normalizedClientMsgId, current);
        }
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
      const snapshot = this.getDelivery(sessionId, delivery.deliveryId);
      if (normalizedClientMsgId) {
        this.recordClientMsgId(sessionId, normalizedClientMsgId, snapshot);
      }
      return snapshot;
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
        const expectedText = this.wireTextByDeliveryId.get(beforeEnter.deliveryId) ?? beforeEnter.text;
        if (!paneShowsUnsubmittedDelivery(pane, expectedText)) continue;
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

  private lookupClientMsgId(
    sessionId: string,
    clientMsgId: string,
  ): UserInputDeliverySnapshot | undefined {
    const sessionMap = this.dedupeBySession.get(sessionId);
    const cached = sessionMap?.get(clientMsgId);
    if (!cached) return undefined;
    const live = (this.deliveriesBySession.get(sessionId) ?? [])
      .find((candidate) => candidate.deliveryId === cached.deliveryId);
    return { ...(live ?? cached) };
  }

  private recordClientMsgId(
    sessionId: string,
    clientMsgId: string,
    snapshot: UserInputDeliverySnapshot,
  ): void {
    let sessionMap = this.dedupeBySession.get(sessionId);
    if (!sessionMap) {
      sessionMap = new Map<string, UserInputDeliverySnapshot>();
      this.dedupeBySession.set(sessionId, sessionMap);
    }
    if (!sessionMap.has(clientMsgId) && sessionMap.size >= MAX_CLIENT_MSG_IDS_PER_SESSION) {
      const oldestKey = sessionMap.keys().next().value;
      if (oldestKey !== undefined) {
        sessionMap.delete(oldestKey);
      }
    }
    sessionMap.set(clientMsgId, { ...snapshot });
  }

  private nowIso(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }
}
