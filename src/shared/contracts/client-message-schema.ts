import { ASK_LIMITS } from './asks.js';
import { WISDOM_REVIEW_MAX_COMMENT_CHARS, WISDOM_REVIEW_TOKEN_PATTERN } from './wisdom-review.js';
import { z } from 'zod';
import { type ClientMessage, MAX_BATCH_ABORT_TASKS } from './messages.js';
import { TELEMETRY_EVENT_TYPES } from './telemetry.js';
import { LAUNCH_DEPENDENCIES } from './playbook.js';
import { AGENT_SELECTIONS } from './agent-types.js';
import { canonicalizeAnomalyTypeKey } from './anomalies.js';

/**
 * Runtime validators for the ClientMessage discriminated union.
 *
 * The source-of-truth type is `ClientMessage` in ./messages.ts. These schemas
 * mirror each member shape so the WS boundary can reject malformed payloads
 * before typed handlers dereference fields.
 *
 * Extra keys are stripped by default. Telemetry events carry an open
 * `[key: string]: unknown` shape and use `looseObject` so extra fields survive.
 */

// Launch-time selections may carry the `round-robin` sentinel, which the
// server resolves to a concrete agent. Persisted task/session shapes never do.
const agentSelection = z.enum(AGENT_SELECTIONS);
const playbookScope = z.enum(['project', 'user', 'plugin']);
const launchDependency = z.enum(LAUNCH_DEPENDENCIES);
const taskPriorityUpdate = z.enum(['high', 'normal']);
const permissionRequestBinding = z.object({
  requestId: z.string(),
  toolName: z.string(),
  toolInputHash: z.string(),
  detectedAt: z.string(),
  ttlMs: z.number(),
});
const anomalyTypeCanonical = z.enum([
  'needs_input',
  'permission_blocked',
  'repeated_error',
  'merge_conflict',
  'stale_agent',
  'hook_disconnected',
  'hook_missing',
  'backend_unreachable',
  'api_error',
  'budget_exceeded',
]);
/** Accepts deprecated wire aliases and rewrites them to the canonical type. */
const anomalyType = z.preprocess(
  (val) => (typeof val === 'string' ? canonicalizeAnomalyTypeKey(val) : val),
  anomalyTypeCanonical,
);
const anomalySeverity = z.enum(['info', 'warning', 'critical']);
const nonNegativeSafeInteger = z.number()
  .refine(Number.isSafeInteger, 'must be a safe integer')
  .refine((value) => value >= 0, 'must be non-negative');
const zeroDrainIssueLimit = z.number()
  .refine(Number.isSafeInteger, 'must be a safe integer')
  .refine((value) => value >= -1, 'must be -1 or non-negative');

const telemetryEventType = z.enum(TELEMETRY_EVENT_TYPES);

const telemetryEvent = z.object({
  type: telemetryEventType,
  timestamp: z.string(),
  sessionId: z.string(),
  platform: z.enum(['linux', 'darwin', 'wsl2', 'unknown']),
}).passthrough();

const projectConfigPartial = z.object({
  project: z.string().optional(),
  tracked: z.boolean().optional(),
  dailyPrLimit: nonNegativeSafeInteger.nullable().optional(),
  weeklyPrLimit: z.number().optional(),
  budgetWarnUsd: z.number().nullable().optional(),
  zeroDrainIssueLimit: zeroDrainIssueLimit.nullable().optional(),
  notes: z.string().nullable().optional(),
  webhook: z.object({
    enabled: z.boolean().optional(),
    minSeverity: anomalySeverity.optional(),
  }).optional(),
  automationEnabled: z.boolean().optional(),
});

const launchPlaybookMessage = z.object({
  type: z.literal('launchPlaybook'),
  playbookPath: z.string(),
  cwd: z.string().optional(),
  playbookSourceCwd: z.string().optional(),
  taskTargetCwd: z.string().optional(),
  projectId: z.string().optional(),
  parameterValues: z.record(z.string(), z.string()),
  agentType: agentSelection.optional(),
  effort: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  scope: playbookScope.optional(),
  parentTaskId: z.string().min(1).optional(),
  // Bounds are range-checked by validateChainSpec in the handler, which owns the limits.
  chain: z.object({
    maxIterations: z.number().optional(),
    durationMinutes: z.number().optional(),
  }).optional(),
}).superRefine((value, ctx) => {
  const hasLegacy = value.cwd !== undefined;
  const hasSource = value.playbookSourceCwd !== undefined;
  const hasTarget = value.taskTargetCwd !== undefined;
  if (!hasLegacy && !(hasSource && hasTarget)) {
    ctx.addIssue({
      code: 'custom',
      path: ['cwd'],
      message: 'launchPlaybook requires cwd or both playbookSourceCwd and taskTargetCwd',
    });
  }
  if ((hasSource || hasTarget) && !(hasSource && hasTarget)) {
    ctx.addIssue({
      code: 'custom',
      path: ['playbookSourceCwd'],
      message: 'playbookSourceCwd and taskTargetCwd must be supplied together',
    });
  }
});

const ClientMessageSchemaImpl = z.union([
  z.object({
    type: z.literal('respond'),
    agentId: z.string(),
    input: z.string(),
    clientMsgId: z.string().min(1).max(128).optional(),
  }),
  z.object({
    type: z.literal('requestResync'),
    reason: z.enum(['seq_gap', 'epoch_change', 'apply_error']),
    haveSeq: z.number(),
  }),
  z.object({ type: z.literal('respondAll'), agentIds: z.array(z.string()), input: z.string() }),
  z.object({
    type: z.literal('directReply'),
    agentId: z.string(),
    input: z.string(),
    clientMsgId: z.string().min(1).max(128).optional(),
  }),
  z.object({ type: z.literal('navigate'), agentId: z.string() }),
  z.object({ type: z.literal('getNext') }),
  z.object({
    type: z.literal('selectionChanged'),
    selectedTaskId: z.string().nullable(),
    selectedSessionId: z.string().nullable(),
  }),
  z.object({ type: z.literal('composerDraft'), taskId: z.string().min(1), hasDraft: z.boolean() }),
  z.object({
    type: z.literal('emptyEnterIntent'),
    intentId: z.string(),
    taskId: z.string(),
    sessionId: z.string(),
    selectionVersion: z.number().int().nonnegative(),
    inputStateEpoch: z.string(),
    observedReadinessVersion: z.number().int().nonnegative(),
    orderedCandidateSessionIds: z.array(z.string()).optional(),
  }),
  z.object({ type: z.literal('skip'), agentId: z.string() }),
  z.object({ type: z.literal('skipAll'), agentIds: z.array(z.string()) }),
  z.object({
    type: z.literal('snooze'),
    agentId: z.string(),
    taskId: z.string().optional(),
    durationMs: z.number(),
    reason: z.string().optional(),
    resumeMonitoring: z.boolean().optional(),
    markIncomplete: z.boolean().optional(),
  }),
  z.object({ type: z.literal('cancelSnooze'), agentId: z.string(), taskId: z.string().optional() }),
  z.object({
    type: z.literal('launch'),
    dictationSubmissionId: z.string().uuid().optional(),
    prompt: z.string(),
    cwd: z.string(),
    criteria: z.string().optional(),
    agentType: agentSelection.optional(),
    dependencies: z.array(launchDependency).optional(),
    effort: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    claudeAccount: z.string().trim().min(1).max(200).optional(),
    disableDedup: z.boolean().optional(),
    metadataIntent: z.literal('keep_as_duplicate').optional(),
    parentTaskId: z.string().min(1).optional(),
    hardCapUsd: z.number().finite().positive().optional(),
    newWorktree: z.boolean().optional(),
  }).superRefine((val, ctx) => {
    if (val.disableDedup === true && val.metadataIntent !== 'keep_as_duplicate') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'disableDedup requires metadataIntent "keep_as_duplicate"',
        path: ['metadataIntent'],
      });
    }
    if (val.metadataIntent === 'keep_as_duplicate' && val.disableDedup !== true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'metadataIntent "keep_as_duplicate" requires disableDedup true',
        path: ['disableDedup'],
      });
    }
  }),
  z.object({
    type: z.literal('completeTask'),
    taskId: z.string(),
    feedback: z.object({
      rating: z.enum(['up', 'down']),
      note: z.string().optional(),
      downReason: z.enum(['agent_behavior', 'my_prompt']).optional(),
    }).optional(),
    requestReflect: z.boolean().optional(),
    cleanupWorktree: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('worktree:inspectCleanup'),
    taskId: z.string(),
  }),
  z.object({
    type: z.literal('setTaskFeedback'),
    taskId: z.string(),
    feedback: z.object({
      rating: z.enum(['up', 'down']),
      note: z.string().optional(),
      downReason: z.enum(['agent_behavior', 'my_prompt']).optional(),
    }),
  }),
  z.object({
    type: z.literal('requestTaskReflect'),
    taskId: z.string(),
    direction: z.enum(['up', 'down']),
  }),
  z.object({
    type: z.literal('requestTaskSnapshotReflect'),
    taskId: z.string(),
    hint: z.string().optional(),
  }),
  z.object({
    type: z.literal('relaunch'),
    taskId: z.string(),
    prompt: z.string(),
    agentType: agentSelection.optional(),
    dependencies: z.array(launchDependency).optional(),
  }),
  z.object({ type: z.literal('cancelTask'), taskId: z.string() }),
  z.object({
    type: z.literal('batchAbortTasks'),
    taskIds: z.array(z.string()).max(MAX_BATCH_ABORT_TASKS),
    reason: z.string().optional(),
  }),
  z.object({ type: z.literal('reopenTask'), taskId: z.string() }),
  z.object({ type: z.literal('dismissAgentSignal'), taskId: z.string() }),
  z.object({
    type: z.literal('markTaskIncomplete'),
    taskId: z.string(),
    reason: z.string().optional(),
    holdDurationMs: z.number().positive().finite().optional(),
  }),
  z.object({ type: z.literal('clearCompletionHold'), taskId: z.string() }),
  z.object({ type: z.literal('keepTaskAlive'), taskId: z.string() }),
  z.object({ type: z.literal('deleteTask'), taskId: z.string() }),
  z.object({ type: z.literal('renameTask'), taskId: z.string(), name: z.string() }),
  z.object({ type: z.literal('setTaskPriority'), taskId: z.string(), priority: taskPriorityUpdate }),
  z.object({ type: z.literal('stop'), agentId: z.string() }),
  z.object({ type: z.literal('reflect') }),
  z.object({ type: z.literal('listPlaybooks'), cwd: z.string() }),
  launchPlaybookMessage,
  z.object({ type: z.literal('telemetry'), events: z.array(telemetryEvent) }),
  z.object({
    type: z.literal('setProjectConfig'),
    project: z.string(),
    config: projectConfigPartial,
  }),
  z.object({
    type: z.literal('clearCompleted'),
    includeTerminated: z.boolean().optional(),
    projectId: z.string().trim().min(1).optional(),
  }),
  z.object({ type: z.literal('ackTerminatedTask'), taskId: z.string() }),
  z.object({ type: z.literal('achievement:reset') }),
  z.object({ type: z.literal('achievement:setEnabled'), enabled: z.boolean() }),
  z.object({
    type: z.literal('permissionChoice'),
    agentId: z.string(),
    keystroke: z.string(),
    permissionRequest: permissionRequestBinding,
  }),
  z.object({ type: z.literal('rearmCircuitBreaker'), name: z.string() }),
  // `kookr ask` answered in Lucy's panel, or declined ("Don't answer"). The service rejects a message that
  // carries more than one of the three, or none.
  z.object({
    type: z.literal('answerAsk'),
    askId: z.string().regex(/^[0-9a-f]{12}$/),
    optionIndex: z.number().int().min(0).max(ASK_LIMITS.maxOptions - 1).optional(),
    text: z.string().max(ASK_LIMITS.maxAnswerTextChars).optional(),
    decline: z.literal(true).optional(),
  }),
  // The monthly wisdom review rated or submitted in the dashboard (issue #4316, M4).
  z.object({
    type: z.literal('wisdomReviewRate'),
    item: z.string().regex(WISDOM_REVIEW_TOKEN_PATTERN),
    rating: z.enum(['helpful', 'neutral', 'wrong']),
  }),
  z.object({ type: z.literal('wisdomReviewSubmit'), comment: z.string().max(WISDOM_REVIEW_MAX_COMMENT_CHARS).optional() }),
  z.object({ type: z.literal('wisdomReviewComment'), comment: z.string().min(1).max(WISDOM_REVIEW_MAX_COMMENT_CHARS) }),
  z.object({
    type: z.literal('switchClaudeAccount'),
    requestId: z.string().min(1).max(64),
    taskId: z.string(),
    account: z.string().min(1).max(200),
  }),
  z.object({
    type: z.literal('findingFeedback'),
    agentId: z.string(),
    anomalyType,
    explanation: z.string(),
    verdict: z.literal('false_positive'),
    userReason: z.string().optional(),
  }),
  z.object({
    type: z.literal('missedFinding'),
    agentId: z.string(),
    userReason: z.string().min(1),
    suspectedType: anomalyType.optional(),
  }),
  z.object({ type: z.literal('workspace:getView'), projectId: z.string() }),
  z.object({
    type: z.literal('workspace:getCleanupDetail'),
    projectId: z.string(),
    worktreePath: z.string(),
  }),
  z.object({
    type: z.literal('workspace:cleanupCandidate'),
    projectId: z.string(),
    worktreePath: z.string(),
    branch: z.string().optional(),
    repoPath: z.string().optional(),
    deleteBranch: z.boolean().optional(),
    riskAccepted: z.boolean().optional(),
    discardDirtyState: z.boolean().optional(),
    confirmProtectedBranch: z.boolean().optional(),
    reviewFingerprint: z.string().optional(),
  }),
  z.object({ type: z.literal('workspace:bulkSafeCleanup'), projectId: z.string() }),
  z.object({
    type: z.literal('workspace:runCleanupDiagnostic'),
    projectId: z.string(),
    worktreePath: z.string(),
    reviewFingerprint: z.string(),
  }),
  z.object({ type: z.literal('workspace:sweep') }),
  z.object({ type: z.literal('workspace:requestSweepReport'), runId: z.string() }),
  z.object({
    type: z.literal('workspace:bulkRemoveProbablySafe'),
    rows: z.array(z.object({
      projectId: z.string(),
      worktreePath: z.string(),
      branch: z.string(),
      fingerprint: z.string().optional(),
    })),
  }),
]);

export const ClientMessageSchema = ClientMessageSchemaImpl as unknown as z.ZodType<ClientMessage>;

// Compile-time drift guards. Both directions are checked because a one-way
// check would silently accept the case where someone adds a variant to
// `ClientMessage` in messages.ts but forgets to mirror it here — legitimate
// new traffic would then be rejected at runtime with no build-time warning.
type _SchemaToUnion = Exclude<z.infer<typeof ClientMessageSchema>, ClientMessage> extends never ? true : false;
type _UnionToSchema = Exclude<ClientMessage, z.infer<typeof ClientMessageSchema>> extends never ? true : false;
const _driftSchemaToUnion: _SchemaToUnion = true;
const _driftUnionToSchema: _UnionToSchema = true;
void _driftSchemaToUnion;
void _driftUnionToSchema;

/**
 * Summarize a ZodError into a short human-readable string naming the bad
 * field(s). Used as the `details` body of the malformed-payload alert so
 * the operator can see which field tripped validation.
 */
export function summarizeZodIssues(error: z.ZodError, input?: unknown): string {
  const issues = flattenZodIssues(error.issues);
  if (issues.length === 0) return 'validation failed';
  return issues
    .slice(0, 5)
    .map((issue) => {
      const path = issue.path.length === 0 ? '(root)' : issue.path.join('.');
      return `${path}: ${formatZodIssueMessage(issue, input)}`;
    })
    .join('; ');
}

function formatZodIssueMessage(issue: z.ZodIssue, input: unknown): string {
  const rejectedValue = getRejectedValue(issue, input);
  if (rejectedValue === undefined) return issue.message;
  return `${issue.message} (received ${rejectedValue})`;
}

function getRejectedValue(issue: z.ZodIssue, input: unknown): string | undefined {
  const raw = issue as unknown as { code: string; received?: unknown };
  if (raw.code === 'invalid_type') return undefined;

  // Zod 3 exposed `received` on enum/literal issues. Zod 4 often omits it,
  // so recover the value from the original payload when the issue path exists.
  const value = Object.prototype.hasOwnProperty.call(raw, 'received')
    ? { found: true, value: raw.received }
    : getValueAtPath(input, issue.path);
  if (!value.found) return undefined;

  const rendered = renderRejectedValue(value.value);
  if (issueMessageAlreadyIncludesValue(issue.message, value.value, rendered)) return undefined;
  return rendered;
}

function issueMessageAlreadyIncludesValue(message: string, value: unknown, rendered: string): boolean {
  if (message.includes(rendered)) return true;
  if (typeof value !== 'string') return message.includes(`received ${String(value)}`);
  return message.includes(`received '${value}'`) || message.includes(`received \`${value}\``);
}

function getValueAtPath(input: unknown, path: z.ZodIssue['path']): { found: boolean; value: unknown } {
  if (path.length === 0) return { found: true, value: input };

  let current = input;
  for (const segment of path) {
    if ((typeof current !== 'object' && typeof current !== 'function') || current === null) {
      return { found: false, value: undefined };
    }
    if (!(segment in Object(current))) {
      return { found: false, value: undefined };
    }
    current = (current as Record<PropertyKey, unknown>)[segment];
  }
  return { found: true, value: current };
}

function renderRejectedValue(value: unknown): string {
  let rendered: string;
  if (typeof value === 'string') {
    rendered = JSON.stringify(value);
  } else if (value === undefined) {
    rendered = 'undefined';
  } else {
    rendered = JSON.stringify(value) ?? String(value);
  }

  return rendered.length > 120 ? `${rendered.slice(0, 117)}...` : rendered;
}

function flattenZodIssues(issues: z.ZodIssue[]): z.ZodIssue[] {
  const flattened = issues.flatMap((issue) => {
    if (issue.code === 'invalid_union') {
      const unionIssueLists = getUnionIssueLists(issue);
      const bestMatch = [...unionIssueLists].sort((a, b) => scoreUnionIssues(a) - scoreUnionIssues(b))[0];
      return bestMatch ?? [];
    }
    return [issue];
  });
  return flattened.sort((a, b) => {
    const aSpecific = a.path.length > 0 && a.path[0] !== 'type';
    const bSpecific = b.path.length > 0 && b.path[0] !== 'type';
    if (aSpecific === bSpecific) return 0;
    return aSpecific ? -1 : 1;
  });
}

function getUnionIssueLists(issue: z.ZodIssue): z.ZodIssue[][] {
  const raw = issue as unknown as {
    unionErrors?: z.ZodError[];
    errors?: z.ZodIssue[][];
  };
  if (raw.unionErrors) return raw.unionErrors.map((error) => error.issues);
  return raw.errors ?? [];
}

function scoreUnionIssues(issues: z.ZodIssue[]): number {
  const discriminatorIssues = issues.filter((issue) => issue.path[0] === 'type').length;
  return discriminatorIssues * 100 + issues.length;
}
