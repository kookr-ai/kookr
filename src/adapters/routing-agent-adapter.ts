import type { SendInputOptions } from '../core/ports/agent-interaction-port.js';
import type { EventOrigin, InjectHookEventResult } from '../core/types.js';
import type { TaskStore } from '../core/tasks.js';
import { normalizeAgentType } from '../core/agent-types.js';
import { isAgentType, isIdentityOnlyAgentType, type AgentType } from '../shared/contracts/agent-types.js';
import type {
  AdapterEventHandler,
  AdapterLaunchOptions,
  AgentAdapter,
  EffectiveHookSettings,
  ResumeContext,
} from './agent-adapter.js';
import { AdapterRegistry } from './agent-adapter.js';

interface DeferredHookEvent {
  tmuxName: string;
  rawJson: string;
  sequence?: number;
  options?: { origin?: EventOrigin };
}

/** Upper bound on buffered hook events per unregistered agent type (issue #4568). */
const MAX_DEFERRED_HOOKS_PER_AGENT = 500;
/** Per-session cap so one active session cannot evict another during the re-probe window. */
const MAX_DEFERRED_HOOKS_PER_SESSION = 200;

/**
 * Session-scoped router that fans in events from all registered adapters and
 * dispatches session operations to the adapter recorded on the owning task.
 */
export class RoutingAgentAdapter implements AgentAdapter {
  readonly agentType = 'claude-code' as const;

  private eventHandlers: Array<AdapterEventHandler> = [];
  private refreshHandlers: Array<() => void> = [];
  private deferredHooks = new Map<AgentType, DeferredHookEvent[]>();
  private deferredLogged = new Set<AgentType>();
  private deferredReplayHandler?: (
    tmuxName: string,
    rawJson: string,
    sequence: number | undefined,
    options?: { origin?: EventOrigin },
  ) => void;

  /**
   * Register the ingestion-layer replay callback so flushed deferred hooks go
   * through `HookIngestion`'s dedup cache, activity ledger, and diagnostics
   * rather than bypassing straight into the adapter (issue #4568).
   */
  setDeferredHookReplayHandler(
    handler: (
      tmuxName: string,
      rawJson: string,
      sequence: number | undefined,
      options?: { origin?: EventOrigin },
    ) => void,
  ): void {
    this.deferredReplayHandler = handler;
  }

  constructor(
    private taskStore: TaskStore,
    private registry: AdapterRegistry,
    /**
     * Called after text is sent to a session by anything other than the
     * dashboard terminal (a reply, Lucy, `kookr reply`). That text goes into
     * the same input box as an operator's unsent draft, so the draft is gone.
     */
    private onProgrammaticInput?: (tmuxName: string) => void,
  ) {
    const subscribed = new WeakSet<AgentAdapter>();
    registry.onRegistered((adapter) => {
      if (subscribed.has(adapter)) return;
      subscribed.add(adapter);
      adapter.onEvent((tmuxName, event, meta) => {
        for (const handler of this.eventHandlers) {
          handler(tmuxName, event, meta);
        }
      });
      adapter.onRefreshNeeded(() => {
        for (const handler of this.refreshHandlers) {
          handler();
        }
      });
      this.flushDeferredHooks(adapter);
    });
  }

  async launch(
    taskId: string,
    prompt: string,
    cwd: string,
    resume?: ResumeContext,
    opts?: AdapterLaunchOptions,
  ): Promise<string> {
    return this.registry.getDefault().launch(taskId, prompt, cwd, resume, opts);
  }

  async sendInput(tmuxName: string, text: string, opts?: SendInputOptions): Promise<void> {
    const target = this.resolve(tmuxName);
    await (opts ? target.sendInput(tmuxName, text, opts) : target.sendInput(tmuxName, text));
    this.onProgrammaticInput?.(tmuxName);
  }

  async sendKeystroke(tmuxName: string, key: string): Promise<void> {
    return this.resolve(tmuxName).sendKeystroke(tmuxName, key);
  }

  async stop(tmuxName: string): Promise<void> {
    return this.resolve(tmuxName).stop(tmuxName);
  }

  async captureDisplay(tmuxName: string): Promise<string> {
    return this.resolve(tmuxName).captureDisplay(tmuxName);
  }

  onEvent(handler: AdapterEventHandler): void {
    this.eventHandlers.push(handler);
  }

  onRefreshNeeded(handler: () => void): void {
    this.refreshHandlers.push(handler);
  }

  injectHookEvent(
    tmuxName: string,
    rawJson: string,
    sequence?: number,
    options?: { origin?: EventOrigin },
  ): InjectHookEventResult {
    const task = this.taskStore.findTaskBySession(tmuxName);
    const session = task?.sessions.find((item) => item.tmuxSession === tmuxName);
    if (
      session
      && isAgentType(session.agentType)
      && !isIdentityOnlyAgentType(session.agentType)
      && !this.registry.getTypes().includes(session.agentType)
    ) {
      // Optional agents whose startup preflight failed are re-probed in the
      // background (~15 s initial window). Buffer hook events for a known
      // launchable agent type instead of throwing `Unknown agent type` and
      // advancing the watcher past them; flush on late registration (#4568).
      this.enqueueDeferredHook(session.agentType, { tmuxName, rawJson, sequence, options });
      return {
        parseStatus: 'dropped',
        agentType: session.agentType,
        error: 'deferred_agent_unregistered',
        origin: options?.origin,
      };
    }
    const adapter = this.resolve(tmuxName);
    return options
      ? adapter.injectHookEvent(tmuxName, rawJson, sequence, options)
      : adapter.injectHookEvent(tmuxName, rawJson, sequence);
  }

  private enqueueDeferredHook(agentType: AgentType, entry: DeferredHookEvent): void {
    let queue = this.deferredHooks.get(agentType);
    if (!queue) {
      queue = [];
      this.deferredHooks.set(agentType, queue);
    }
    if (!this.deferredLogged.has(agentType)) {
      this.deferredLogged.add(agentType);
      console.warn(
        `[routing-adapter] deferring hook events for unregistered agent "${agentType}" until registration (session ${entry.tmuxName})`,
      );
    }
    // Dual-delivery (HTTP + file) can resend the same record while HookIngestion
    // does not cache `dropped` rows; avoid buffering exact duplicates.
    if (queue.some((existing) => existing.tmuxName === entry.tmuxName && existing.rawJson === entry.rawJson)) {
      return;
    }
    // Enforce per-session cap first so one chatty session cannot evict another.
    let sessionCount = 0;
    let oldestSessionIndex = -1;
    for (let i = 0; i < queue.length; i += 1) {
      if (queue[i]!.tmuxName !== entry.tmuxName) continue;
      if (oldestSessionIndex === -1) oldestSessionIndex = i;
      sessionCount += 1;
    }
    if (sessionCount >= MAX_DEFERRED_HOOKS_PER_SESSION && oldestSessionIndex !== -1) {
      const [evicted] = queue.splice(oldestSessionIndex, 1);
      console.warn(
        `[routing-adapter] deferred hook buffer reached per-session cap (${MAX_DEFERRED_HOOKS_PER_SESSION}) for "${agentType}"/${evicted?.tmuxName}; dropped oldest event`,
      );
    }
    if (queue.length >= MAX_DEFERRED_HOOKS_PER_AGENT) {
      const evicted = queue.shift();
      console.warn(
        `[routing-adapter] deferred hook buffer reached per-agent cap (${MAX_DEFERRED_HOOKS_PER_AGENT}) for "${agentType}"; dropped oldest event for ${evicted?.tmuxName}`,
      );
    }
    queue.push(entry);
  }

  private flushDeferredHooks(adapter: AgentAdapter): void {
    const queue = this.deferredHooks.get(adapter.agentType);
    this.deferredHooks.delete(adapter.agentType);
    this.deferredLogged.delete(adapter.agentType);
    if (!queue || queue.length === 0) return;
    console.info(
      `[routing-adapter] replaying ${queue.length} deferred hook event(s) for late-registered agent "${adapter.agentType}"`,
    );
    for (const entry of queue) {
      try {
        if (this.deferredReplayHandler) {
          this.deferredReplayHandler(entry.tmuxName, entry.rawJson, entry.sequence, entry.options);
        } else if (entry.options) {
          adapter.injectHookEvent(entry.tmuxName, entry.rawJson, entry.sequence, entry.options);
        } else {
          adapter.injectHookEvent(entry.tmuxName, entry.rawJson, entry.sequence);
        }
      } catch (err) {
        console.error(
          `[routing-adapter] failed to replay deferred hook event for ${entry.tmuxName} (${adapter.agentType}):`,
          err,
        );
      }
    }
  }

  getEffectiveHookSettings(tmuxName: string): EffectiveHookSettings | undefined {
    return this.resolve(tmuxName).getEffectiveHookSettings(tmuxName);
  }

  private resolve(tmuxName: string): AgentAdapter {
    const task = this.taskStore.findTaskBySession(tmuxName);
    const session = task?.sessions.find((item) => item.tmuxSession === tmuxName);
    if (!session) {
      // A provider can emit hooks while its launch() call is still waiting for
      // the first UserPromptSubmit. Adapters register their TaskStore session
      // after that handshake, so the task-based lookup is intentionally empty
      // during this window. The generated hook settings already identify the
      // owning adapter, and using them here prevents a non-default provider
      // (notably Grok's camelCase payloads) from being parsed by Claude's
      // snake_case decoder or from losing the launch confirmation event.
      const inFlightAdapter = this.registry.getAll().find((candidate) =>
        candidate.getActiveHookSettings?.(tmuxName) !== undefined,
      );
      if (inFlightAdapter) return inFlightAdapter;

      // Persisted settings are only a restart-time fallback. They share a
      // directory across providers, so use them only when no active launch
      // claims the session; normal live sessions are resolved by TaskStore.
      const persistedAdapter = this.registry.getAll().find((candidate) =>
        candidate.getEffectiveHookSettings(tmuxName) !== undefined,
      );
      return persistedAdapter ?? this.registry.getDefault();
    }
    return this.registry.get(session.agentType);
  }
}
