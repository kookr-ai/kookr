import type { LlmClient } from '../../core/llm-client.js';
import type { LaunchResult, LaunchOpts } from '../../shared/contracts/launch.js';
import type {
  PermissionPromptCardInfo,
  PermissionPromptClosedReason,
  TelegramHandle,
  TelegramTaskOutcome,
  TelegramReplyResult,
} from '../../shared/contracts/telegram.js';
import type { TelegramLucyPort } from '../../shared/contracts/telegram.js';
import type { TelegramTaskBridge } from '../telegram-task-bridge.js';
import type { AskAnswerPort } from '../../shared/contracts/asks.js';
import type { WisdomReviewAnswerPort } from '../../shared/contracts/wisdom-review.js';
import { parseAllowedUserIds } from '../../integrations/telegram/allowed-users.js';
import type { OperatorInbox } from '../../shared/contracts/operator-inbox.js';

type Env = Record<string, string | undefined>;

export interface TelegramTriggerModule {
  startTelegramTrigger(deps: {
    token: string;
    allowedUserIds: Set<number>;
    allowedProjects: Array<{ name: string; cwd: string }>;
    dataDir: string;
    dryRun: boolean;
    allowCodexRemoteSpawn?: boolean;
    dashboardBaseUrl: string;
    launchTask: (opts: LaunchOpts) => Promise<LaunchResult>;
    llmClient: LlmClient | null;
    whisperUrl?: string;
    transcriptionModel?: string;
    lifecycleSignal?: AbortSignal;
    replyToTask?: (taskId: string, text: string) => Promise<TelegramReplyResult>;
    approveTaskPermission?: (taskId: string, expectedPromptId?: string, senderId?: number) => Promise<TelegramReplyResult>;
    permissionPromptId?: (taskId: string) => string | null;
    denyTaskPermission?: (taskId: string, expectedPromptId: string, senderId: number) => Promise<TelegramReplyResult>;
    describePermissionPrompt?: (taskId: string) => Promise<PermissionPromptCardInfo | null>;
    permissionPromptClosedReason?: (taskId: string) => PermissionPromptClosedReason;
    asks?: AskAnswerPort;
    wisdomReview?: WisdomReviewAnswerPort;
    getOperatorInbox?: () => OperatorInbox;
    lucy?: TelegramLucyPort;
  }): Promise<TelegramHandle>;
  probeWhisperReachability(url: string): Promise<
    | { ok: true; modelCount: number | null }
    | { ok: false; reason: string }
  >;
}

export interface RemoteChatTriggerDeps {
  sttTranscription?: { url: string; model: string };
  host: string;
  port: number;
  kookrDir: string;
  launchTask: (opts: LaunchOpts) => Promise<LaunchResult>;
  llmClient: LlmClient | null;
  lifecycleSignal?: AbortSignal;
  /** When set, enables answering a task from Telegram (reply routing + approve). */
  taskBridge?: TelegramTaskBridge;
  /** `kookr ask` answer port (the ask service). When set the handle carries the ask notifier. */
  asks?: AskAnswerPort;
  /** The monthly wisdom review (issue #4316, M4): its buttons and replies. */
  wisdomReview?: WisdomReviewAnswerPort;
  /** The operator's inbox for `/brief` (issue #3931). */
  getOperatorInbox?: () => OperatorInbox;
  /**
   * Lucy's conversation for free-text messages (issue #4393). Used unless `KOOKR_TELEGRAM_LUCY` is
   * `0`/`false`/`off`/`no`; when her conversation is not available on the server, free text is rephrased as before.
   */
  lucy?: TelegramLucyPort;
  env?: Env;
  loadTelegramModule?: () => Promise<TelegramTriggerModule>;
  log?: (message: string) => void;
  warn?: (message: string) => void;
  error?: (message: string, err?: unknown) => void;
}

export interface RemoteChatTrigger {
  handle: TelegramHandle | null;
  onPermissionBlocked?: (taskId: string, promptText: string) => void;
  onTaskOutcome?: (taskId: string, outcome: TelegramTaskOutcome) => void;
}

/** The kill-switch spellings used by the other Lucy switches. */
function isOff(value: string | undefined): boolean {
  return ['0', 'false', 'off', 'no'].includes((value ?? '').trim().toLowerCase());
}

function parseAllowedProjects(value: string | undefined): Array<{ name: string; cwd: string }> {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((cwd) => ({ name: cwd.split('/').pop() ?? cwd, cwd }));
}

function localDashboardBaseUrl(host: string, port: number): string {
  return `http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`;
}

/** Do not send the bundled model to an independently configured HTTP service. */
function sameSpeechEndpoint(left: string | undefined, right: string): boolean {
  if (!left) return false;
  const normalize = (value: string): string => {
    const url = new URL(value);
    if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
    return url.href.replace(/\/+$/, '');
  };
  try { return normalize(left) === normalize(right); } catch { return false; }
}

/**
 * `KOOKR_REMOTE_CHAT_DASHBOARD_URL` as an origin, when it is a valid one: the
 * only dashboard address a phone can open. Undefined when unset or invalid.
 */
export function configuredDashboardOrigin(env: Env): string | undefined {
  const configured = env.KOOKR_REMOTE_CHAT_DASHBOARD_URL?.trim();
  if (!configured) return undefined;
  try {
    const url = new URL(configured);
    const isHttp = url.protocol === 'http:' || url.protocol === 'https:';
    const isOrigin = url.pathname === '/' && url.search === '' && url.hash === '' && url.username === '' && url.password === '';
    return isHttp && isOrigin ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/** The dashboard URL Telegram links use, and whether the operator set it (a phone can open only a configured one). */
function dashboardBaseUrl(env: Env, host: string, port: number, warn: (message: string) => void): { url: string; configured: boolean } {
  const configured = env.KOOKR_REMOTE_CHAT_DASHBOARD_URL?.trim();
  if (configured) {
    try {
      const url = new URL(configured);
      const isHttp = url.protocol === 'http:' || url.protocol === 'https:';
      const isOrigin = url.pathname === '/' && url.search === '' && url.hash === '' && url.username === '' && url.password === '';
      if (isHttp && isOrigin) {
        return { url: url.origin, configured: true };
      }
    } catch {
      // Fall through to the warning below.
    }
    warn(
      '[telegram] KOOKR_REMOTE_CHAT_DASHBOARD_URL must be an http(s) origin like ' +
      'https://kookr.example.com; using local dashboard URL instead.',
    );
  } else if (host === '0.0.0.0' || host === '127.0.0.1' || host === 'localhost') {
    warn(
      `[telegram] KOOKR_REMOTE_CHAT_DASHBOARD_URL is unset; Telegram dashboard links will use ` +
      `${localDashboardBaseUrl(host, port)} and may not open from a phone.`,
    );
  }
  return { url: localDashboardBaseUrl(host, port), configured: false };
}

export async function startRemoteChatTrigger(deps: RemoteChatTriggerDeps): Promise<RemoteChatTrigger> {
  const env = deps.env ?? process.env;
  const log = deps.log ?? console.log;
  const warn = deps.warn ?? console.warn;
  const error = deps.error ?? console.error;

  if (env.KOOKR_REMOTE_CHAT_DISABLED === '1') {
    log('[telegram] disabled via KOOKR_REMOTE_CHAT_DISABLED');
    return { handle: null };
  }

  const token = env.KOOKR_TELEGRAM_BOT_TOKEN;
  if (!token) {
    return { handle: null };
  }

  try {
    const telegramModule = await (deps.loadTelegramModule ?? (async () => await import('../../integrations/telegram/index.js')))();
    const allowedUserIds = parseAllowedUserIds(env.KOOKR_TELEGRAM_ALLOWED_USERS);
    const allowedProjects = parseAllowedProjects(env.KOOKR_REMOTE_CHAT_PROJECTS);

    if (allowedUserIds.size === 0) {
      warn(
        '[telegram] KOOKR_TELEGRAM_BOT_TOKEN set but KOOKR_TELEGRAM_ALLOWED_USERS empty — refusing to start ' +
        '(an unauthenticated bot would be a backdoor).',
      );
      return { handle: null };
    }

    if (allowedProjects.length === 0) {
      warn(
        '[telegram] KOOKR_TELEGRAM_BOT_TOKEN set but KOOKR_REMOTE_CHAT_PROJECTS empty — refusing to start ' +
        '(no projects to spawn against).',
      );
      return { handle: null };
    }

    const bridge = deps.taskBridge;
    const dashboard = dashboardBaseUrl(env, deps.host, deps.port, warn);
    const handle = await telegramModule.startTelegramTrigger({
      token,
      allowedUserIds,
      allowedProjects,
      dataDir: deps.kookrDir,
      dryRun: env.KOOKR_REMOTE_CHAT_DRY_RUN === '1',
      allowCodexRemoteSpawn: env.KOOKR_REMOTE_CHAT_ALLOW_CODEX === '1',
      dashboardBaseUrl: dashboard.url,
      dashboardUrlConfigured: dashboard.configured,
      launchTask: deps.launchTask,
      llmClient: deps.llmClient,
      whisperUrl: env.KOOKR_STT_WHISPER_URL,
      transcriptionModel: deps.sttTranscription && sameSpeechEndpoint(env.KOOKR_STT_WHISPER_URL, deps.sttTranscription.url)
        ? deps.sttTranscription.model : undefined,
      lifecycleSignal: deps.lifecycleSignal,
      ...(deps.asks ? { asks: deps.asks } : {}),
      ...(deps.wisdomReview ? { wisdomReview: deps.wisdomReview } : {}),
      ...(deps.getOperatorInbox ? { getOperatorInbox: deps.getOperatorInbox } : {}),
      ...(deps.lucy && !isOff(env.KOOKR_TELEGRAM_LUCY) ? { lucy: deps.lucy } : {}),
      ...(bridge
        ? {
          replyToTask: (taskId: string, text: string) => bridge.sendText(taskId, text),
          approveTaskPermission: (taskId: string, expectedPromptId?: string, senderId?: number) =>
            bridge.approvePermission(taskId, expectedPromptId, senderId === undefined ? undefined : { telegramUserId: senderId }),
          permissionPromptId: (taskId: string) => bridge.permissionPromptId(taskId),
          denyTaskPermission: (taskId: string, expectedPromptId: string, senderId: number) =>
            bridge.denyPermission(taskId, expectedPromptId, { telegramUserId: senderId }),
          describePermissionPrompt: (taskId: string) => bridge.describePermissionPrompt(taskId),
          permissionPromptClosedReason: (taskId: string) => bridge.permissionPromptClosedReason(taskId),
        }
        : {}),
    });

    log(
      `[telegram] active — allowedUsers=${allowedUserIds.size} projects=${allowedProjects.length} ` +
      `dryRun=${env.KOOKR_REMOTE_CHAT_DRY_RUN === '1'} ` +
      `codex=${env.KOOKR_REMOTE_CHAT_ALLOW_CODEX === '1' ? 'enabled' : 'disabled'} ` +
      `audio=${env.KOOKR_STT_WHISPER_URL ? 'enabled' : 'disabled'} ` +
      `lucy=${deps.lucy && !isOff(env.KOOKR_TELEGRAM_LUCY) ? 'on' : 'off'}`,
    );

    if (env.KOOKR_STT_WHISPER_URL) {
      const whisperUrl = env.KOOKR_STT_WHISPER_URL;
      void telegramModule.probeWhisperReachability(whisperUrl).then((probe) => {
        if (probe.ok) {
          const suffix = probe.modelCount !== null ? ` (${probe.modelCount} models)` : '';
          log(`[telegram] voice probe: 200 OK${suffix}`);
        } else {
          warn(
            `[telegram] voice probe FAILED: ${probe.reason} at ${whisperUrl}/v1/models — ` +
            'voice transcription will fail per-message',
          );
        }
      });
    }

    return {
      handle,
      onPermissionBlocked: handle.onPermissionBlocked,
      onTaskOutcome: handle.onTaskOutcome,
    };
  } catch (err) {
    error('[telegram] Failed to start integration:', err instanceof Error ? err.message : err);
    return { handle: null };
  }
}
