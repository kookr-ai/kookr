import { open, stat } from 'node:fs/promises';
import { statSync } from 'node:fs';
import type { TokenUsage } from './types.js';
import {
  resolvePricing,
  estimateCost,
  lookupPricingWithEffortFallback,
} from './pricing-tables.js';

/** Transcript JSONL schema handled by {@link TokenTracker}. */
export type TranscriptFormat = 'claude' | 'agy';

/** Transcript ownership role for attributing growth to parent vs child liveness. */
export type TranscriptRole = 'parent' | 'child' | 'unknown';

export interface TranscriptRegisterOptions {
  /** Transcript schema. Defaults to `'claude'`. */
  format?: TranscriptFormat;
  /** Ownership role. Defaults to `'unknown'` (treated as `'parent'` until upgraded). */
  role?: TranscriptRole;
  /** Owning Kookr tmux session name for session-scoped liveness updates. */
  tmuxSession?: string;
  /** Path-free child key (`canonicalChildKey` or `event.agentId`) when `role === 'child'`. */
  canonicalChildKey?: string;
}

/**
 * A transcript file that has grown since the last `scanAll`, but whose new bytes
 * have not yet been parsed. Emitted by {@link TokenTracker.scanGrowth} so the
 * watchdog can treat in-flight streaming as a freshness signal even before the
 * final `usage` block lands.
 */
export interface TranscriptGrowth {
  taskId: string;
  bytesGained: number;
  role: TranscriptRole;
  tmuxSession?: string;
  canonicalChildKey?: string;
}

/** Per-transcript attributed delta emitted by `scanAll` and `scanTaskWithDeltas`. */
export interface TranscriptDelta {
  taskId: string;
  role: TranscriptRole;
  tmuxSession?: string;
  canonicalChildKey?: string;
  bytesGained: number;
  usageChanged: boolean;
}

/**
 * Shape of transcript JSONL entries that carry cost/token data.
 *
 * Real Claude Code format (v2.1+):
 *   assistant entries have usage inside message.usage
 *   No cost_usd or result entries — cost is estimated from tokens.
 *
 * Legacy/fixture format:
 *   assistant entries may have top-level cost_usd and usage
 *   result entries may have total_cost_usd and usage
 */
interface TranscriptCostEntry {
  type?: string;
  role?: string;
  model?: string;
  // Legacy top-level fields
  cost_usd?: number;
  total_cost_usd?: number;
  usage?: UsageBlock;
  // Real format: message wrapper
  message?: {
    id?: string;
    role?: string;
    model?: string;
    usage?: UsageBlock;
  };
}

interface UsageBlock {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

interface UsageBucket {
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

interface MessageUsage {
  model: string | null;
  usage: UsageBlock;
}

interface TokenTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

interface AgyStepUsage {
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

interface RawAgyTranscriptEntry {
  step_index?: unknown;
  type?: unknown;
  model?: unknown;
  input_tokens?: unknown;
  output_tokens?: unknown;
  cache_read_tokens?: unknown;
}

interface TranscriptState {
  taskId: string;
  format: TranscriptFormat;
  role: TranscriptRole;
  tmuxSession?: string;
  canonicalChildKey?: string;
  /**
   * False until the first `scanOneNow` finishes (and reset to `false` on file
   * truncation/rotation) so historical bytes metered during catch-up never emit
   * bogus liveness deltas.
   */
  hasCompletedInitialScan: boolean;
  /**
   * Byte offset into the on-disk transcript up to which `scanOne` has parsed
   * complete records. The incremental reader seeks here and reads only the
   * newly-appended bytes, so a multi-MB transcript is never re-read in full
   * on an unchanged tick (issue #1620 / #1371). Advanced only past a trailing
   * newline so a mid-write partial line is re-read once it finishes rather
   * than being split across scans.
   */
  parseByteOffset: number;
  /**
   * Last on-disk byte size observed by `scanOne`/`scanGrowth`. Used by
   * `scanGrowth` to detect file growth via `fs.stat` without re-reading, and
   * seeded to the file's current size at {@link TokenTracker.register} so
   * pre-existing bytes are not reported as fresh growth on the first tick.
   * Tracked in bytes (not JS-string code units) because `fs.stat` returns
   * bytes and any non-ASCII content (em-dashes, smart quotes, emoji) would
   * otherwise make the freshness probe misfire.
   */
  byteOffset: number;
  /** Usage is grouped by the model named on each assistant entry. */
  tokenBuckets: Map<string | null, UsageBucket>;
  /** Explicit cost from cost_usd fields (legacy format). */
  explicitCostUsd: number;
  /** Authoritative total from result entry (legacy format). */
  totalCostUsd: number | null;
  /** Models observed in first-seen order, used by the legacy getModel surface. */
  models: Set<string>;
  /**
   * Per-`message.id` latest-seen usage block. Claude Code writes one JSONL line
   * per content block (thinking / text / tool_use) of a single API response,
   * and each line carries the same `message.id` with progressive, monotonically
   * growing usage. We keep only the final value per id — on a repeat, the prior
   * contribution is subtracted and the new one added.
   */
  perMsgUsage: Map<string, MessageUsage>;
  /**
   * Signature of the last assistant entry that had usage but no `message.id`.
   * Preserves the pre-v2.1 consecutive-dedup behavior for legacy transcripts
   * where per-content-block duplicates shared identical usage blocks.
   */
  lastLegacySignature: string | null;
  /**
   * Per-`step_index` latest-seen usage for Antigravity (`agy`) transcripts, so
   * a step re-emitted as it reaches `DONE` replaces its prior counters instead
   * of double-counting.
   */
  agySteps: Map<string, AgyStepUsage>;
  /** Monotonic fallback key counter for Antigravity steps missing `step_index`. */
  agyFallbackIdx: number;
}

function updateBucket(
  state: TranscriptState,
  model: string | null,
  usage: UsageBlock,
  factor: 1 | -1,
): void {
  const key = model;
  let bucket = state.tokenBuckets.get(key);
  if (!bucket) {
    // A duplicate may arrive after an authoritative result cleared the old
    // buckets; a decrement must not recreate a negative bucket.
    if (factor === -1) return;
    bucket = {
      model,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    state.tokenBuckets.set(key, bucket);
  }
  bucket.inputTokens += factor * toPositiveFinite(usage.input_tokens);
  bucket.outputTokens += factor * toPositiveFinite(usage.output_tokens);
  bucket.cacheReadTokens += factor * toPositiveFinite(usage.cache_read_input_tokens);
  bucket.cacheWriteTokens += factor * toPositiveFinite(usage.cache_creation_input_tokens);
}

/**
 * Claude Code writes locally generated assistant entries (an interrupted turn,
 * an API error notice) with the placeholder model `<synthetic>`. It names no
 * model that ran, so it never counts as the observed model.
 */
const PLACEHOLDER_MODEL = '<synthetic>';

function rememberModel(state: TranscriptState, model: string | undefined): void {
  if (model && model !== PLACEHOLDER_MODEL) state.models.add(model);
}

function firstObservedModel(state: TranscriptState): string | null {
  const firstModel = state.models.values().next();
  return firstModel.done ? null : firstModel.value;
}

function totalTokenCounts(state: TranscriptState): TokenTotals {
  const totals: TokenTotals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  for (const bucket of state.tokenBuckets.values()) {
    totals.inputTokens += bucket.inputTokens;
    totals.outputTokens += bucket.outputTokens;
    totals.cacheReadTokens += bucket.cacheReadTokens;
    totals.cacheWriteTokens += bucket.cacheWriteTokens;
  }
  return totals;
}

function totalUsage(state: TranscriptState): UsageBlock {
  const totals = totalTokenCounts(state);
  return {
    input_tokens: totals.inputTokens,
    output_tokens: totals.outputTokens,
    cache_read_input_tokens: totals.cacheReadTokens,
    cache_creation_input_tokens: totals.cacheWriteTokens,
  };
}

function usageMatchesTotals(usage: UsageBlock, totals: UsageBlock): boolean {
  return (usage.input_tokens == null || usage.input_tokens === totals.input_tokens)
    && (usage.output_tokens == null || usage.output_tokens === totals.output_tokens)
    && (usage.cache_read_input_tokens == null || usage.cache_read_input_tokens === totals.cache_read_input_tokens)
    && (usage.cache_creation_input_tokens == null || usage.cache_creation_input_tokens === totals.cache_creation_input_tokens);
}

function toPositiveFinite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function isZeroBucket(bucket: UsageBucket): boolean {
  return bucket.inputTokens === 0
    && bucket.outputTokens === 0
    && bucket.cacheReadTokens === 0
    && bucket.cacheWriteTokens === 0;
}

function bucketWeight(bucket: UsageBucket): number {
  return bucket.inputTokens + bucket.outputTokens + bucket.cacheReadTokens + bucket.cacheWriteTokens;
}

function dominantModel(weights: Map<string, number>): string | null {
  let bestModel: string | null = null;
  let bestWeight = -1;
  for (const [model, weight] of weights) {
    if (weight > bestWeight) {
      bestModel = model;
      bestWeight = weight;
    }
  }
  return bestModel;
}

/**
 * Tracks token usage across Claude Code and Antigravity CLI (`agy`) transcript
 * JSONL files. Reads incrementally (offset-based) to avoid re-parsing entire
 * files, and aggregates per-task across all sessions and subagent transcripts.
 */
export class TokenTracker {
  /** transcript path → incremental state */
  private transcripts = new Map<string, TranscriptState>();
  /** task id → transcript paths */
  private taskToTranscripts = new Map<string, Set<string>>();
  /**
   * transcript path → tail of its scan queue. Scans of one path run one at a
   * time: two overlapping scans (scanAll on the timer, scanTask on an event)
   * would both read from the same parseByteOffset and count the appended
   * lines twice (issue #4355).
   */
  private scanQueues = new Map<string, Promise<void>>();

  /**
   * Number of times {@link scanOne} has actually read bytes off disk. A
   * stat-first no-op tick does NOT increment this. Exposed so tests can assert
   * that an unchanged transcript is not re-read every 5s (issue #1620), and to
   * feed the forthcoming `KOOKR_MEMORY_LEDGER` read-churn signal (#1612/#1621).
   */
  readCount = 0;
  /**
   * Cumulative count of characters decoded from incremental reads. This is the
   * ledger's `cumulativeReadChars` signal: before this fix it grew by the whole
   * file size on every tick; now it grows only by freshly-appended content.
   */
  cumulativeReadChars = 0;

  /** Register a transcript file for a task. */
  register(transcriptPath: string, taskId: string, options?: TranscriptRegisterOptions): void {
    const incomingRole: TranscriptRole = options?.role ?? 'unknown';
    const existing = this.transcripts.get(transcriptPath);
    if (existing) {
      // Allow upgrading 'unknown' -> 'parent' | 'child', never downgrading
      // 'child' -> 'parent'. Fill missing session/child keys without resetting
      // scan offsets or hasCompletedInitialScan.
      if (existing.role === 'unknown' && incomingRole !== 'unknown') {
        existing.role = incomingRole;
      }
      if (!existing.tmuxSession && options?.tmuxSession) {
        existing.tmuxSession = options.tmuxSession;
      }
      if (existing.role === 'child' && !existing.canonicalChildKey && options?.canonicalChildKey) {
        existing.canonicalChildKey = options.canonicalChildKey;
      }
      return;
    }
    // Seed byteOffset to the file's current size so scanGrowth treats
    // pre-existing bytes as "already accounted for" rather than as fresh
    // growth on the first tick. The transcript may not exist yet — that's
    // fine, byteOffset stays 0 and subsequent writes register as growth.
    let initialByteOffset = 0;
    try { initialByteOffset = statSync(transcriptPath).size; } catch { /* file not created yet */ }
    this.transcripts.set(transcriptPath, {
      taskId,
      format: options?.format ?? 'claude',
      role: incomingRole,
      ...(options?.tmuxSession ? { tmuxSession: options.tmuxSession } : {}),
      ...(options?.canonicalChildKey ? { canonicalChildKey: options.canonicalChildKey } : {}),
      hasCompletedInitialScan: false,
      parseByteOffset: 0,
      byteOffset: initialByteOffset,
      tokenBuckets: new Map(),
      explicitCostUsd: 0,
      totalCostUsd: null,
      models: new Set(),
      perMsgUsage: new Map(),
      lastLegacySignature: null,
      agySteps: new Map(),
      agyFallbackIdx: 0,
    });
    let paths = this.taskToTranscripts.get(taskId);
    if (!paths) {
      paths = new Set<string>();
      this.taskToTranscripts.set(taskId, paths);
    }
    paths.add(transcriptPath);
  }

  /** Unregister a transcript (e.g. session stopped). */
  unregister(transcriptPath: string): void {
    const state = this.transcripts.get(transcriptPath);
    if (!state) return;

    this.transcripts.delete(transcriptPath);
    const paths = this.taskToTranscripts.get(state.taskId);
    if (!paths) return;
    paths.delete(transcriptPath);
    if (paths.size === 0) {
      this.taskToTranscripts.delete(state.taskId);
    }
  }

  /**
   * Unregister every transcript belonging to a task. Called when a task reaches
   * a terminal state so its transcripts — including subagent (sidechain)
   * transcripts registered under the parent task id, which the per-session
   * `unregister` path never touched — stop being re-scanned every 5s
   * (issue #1620, change d). Idempotent: unknown task ids are a no-op.
   */
  unregisterTask(taskId: string): void {
    const paths = this.taskToTranscripts.get(taskId);
    if (!paths) return;
    for (const path of paths) {
      this.transcripts.delete(path);
    }
    this.taskToTranscripts.delete(taskId);
  }

  /** Scan all registered transcripts for new cost data and return attributed deltas. */
  async scanAll(): Promise<TranscriptDelta[]> {
    const deltas: TranscriptDelta[] = [];
    for (const [path, state] of this.transcripts) {
      const outcome = await this.scanOne(path, state);
      if (outcome.delta) deltas.push(outcome.delta);
    }
    return deltas;
  }

  /**
   * Stat each registered transcript and report any whose on-disk size exceeds
   * the last byte offset consumed by {@link scanAll}. Skips transcripts that
   * have not completed their initial catch-up scan so restart/truncation never
   * emits bogus freshness deltas.
   *
   * Call this BEFORE `scanAll` on the same tick so `scanAll` does not advance
   * `state.byteOffset` past the growth this probe is supposed to observe.
   */
  async scanGrowth(): Promise<TranscriptGrowth[]> {
    const growths: TranscriptGrowth[] = [];
    for (const [path, state] of this.transcripts) {
      if (!state.hasCompletedInitialScan) continue;
      const s = await stat(path).catch(() => null);
      if (!s) continue;
      if (s.size > state.byteOffset) {
        growths.push({
          taskId: state.taskId,
          bytesGained: s.size - state.byteOffset,
          role: state.role,
          ...(state.tmuxSession ? { tmuxSession: state.tmuxSession } : {}),
          ...(state.canonicalChildKey ? { canonicalChildKey: state.canonicalChildKey } : {}),
        });
      }
    }
    return growths;
  }

  /** Scan only transcripts belonging to a specific task. Returns true if usage changed. */
  async scanTask(taskId: string): Promise<boolean> {
    return (await this.scanTaskWithDeltas(taskId)).changed;
  }

  /** Scan one task's transcripts and return both `changed` and attributed deltas. */
  async scanTaskWithDeltas(taskId: string): Promise<{ changed: boolean; deltas: TranscriptDelta[] }> {
    let changed = false;
    const deltas: TranscriptDelta[] = [];
    for (const path of this.taskToTranscripts.get(taskId) ?? []) {
      const state = this.transcripts.get(path);
      if (!state) continue;
      const outcome = await this.scanOne(path, state);
      if (outcome.usageChanged) changed = true;
      if (outcome.delta) deltas.push(outcome.delta);
    }
    return { changed, deltas };
  }

  /** Get aggregated token usage for a task (across all its sessions). */
  getUsage(taskId: string): TokenUsage | undefined {
    let found = false;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let costUsd = 0;
    let pricingQuality: TokenUsage['pricingQuality'];
    let hasUnpricedAgy = false;
    let model: string | null = null;
    const agyModelWeights = new Map<string, number>();

    for (const path of this.taskToTranscripts.get(taskId) ?? []) {
      const state = this.transcripts.get(path);
      if (!state) continue;
      found = true;

      if (state.format === 'agy') {
        for (const bucket of state.tokenBuckets.values()) {
          if (isZeroBucket(bucket)) continue;
          inputTokens += bucket.inputTokens;
          outputTokens += bucket.outputTokens;
          cacheReadTokens += bucket.cacheReadTokens;
          cacheWriteTokens += bucket.cacheWriteTokens;
          if (bucket.model) {
            agyModelWeights.set(
              bucket.model,
              (agyModelWeights.get(bucket.model) ?? 0) + bucketWeight(bucket),
            );
          }
          // Antigravity runs subscription-plan models without published API
          // rates alongside routed Anthropic models: exact match (with effort
          // suffix stripped) bills normally; misses record honest-zero cost
          // instead of falling back to Claude Sonnet pricing.
          const pricing = bucket.model ? lookupPricingWithEffortFallback(bucket.model) : null;
          if (pricing) {
            costUsd += estimateCost(
              bucket.inputTokens, bucket.outputTokens,
              bucket.cacheWriteTokens, bucket.cacheReadTokens, pricing,
            );
            if (pricingQuality !== 'fallback') pricingQuality = 'exact';
          } else {
            hasUnpricedAgy = true;
          }
        }
        continue;
      }

      model ??= firstObservedModel(state);
      for (const bucket of state.tokenBuckets.values()) {
        inputTokens += bucket.inputTokens;
        outputTokens += bucket.outputTokens;
        cacheReadTokens += bucket.cacheReadTokens;
        cacheWriteTokens += bucket.cacheWriteTokens;
        // Honesty flag follows the same resolve path as cost (exact/prefix vs Sonnet).
        // Prefix-priced dated ids (e.g. claude-opus-4-8-2026…) are non-fallback.
        if (pricingQuality !== 'fallback') {
          const match = resolvePricing(bucket.model ?? '').match;
          pricingQuality = match === 'fallback' ? 'fallback' : 'exact';
        }
      }

      // Use explicit cost if available (legacy format), otherwise estimate from tokens
      if (state.totalCostUsd != null) {
        costUsd += state.totalCostUsd;
      } else if (state.explicitCostUsd > 0) {
        costUsd += state.explicitCostUsd;
      } else {
        for (const bucket of state.tokenBuckets.values()) {
          const pricing = resolvePricing(bucket.model ?? '').pricing;
          costUsd += estimateCost(
            bucket.inputTokens, bucket.outputTokens,
            bucket.cacheWriteTokens, bucket.cacheReadTokens, pricing,
          );
        }
      }
    }

    if (!found) return undefined;
    const resolvedModel = model ?? dominantModel(agyModelWeights);
    const resolvedPricingQuality =
      pricingQuality === 'fallback' ? 'fallback' : hasUnpricedAgy ? undefined : pricingQuality;
    return {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      costUsd,
      // Same as getModel: the first model Claude transcripts report (or the
      // dominant model across Antigravity steps), verbatim (#3559).
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(resolvedPricingQuality ? { pricingQuality: resolvedPricingQuality } : {}),
    };
  }

  /** Get all task IDs that have registered transcripts. */
  getTrackedTaskIds(): string[] {
    return Array.from(this.taskToTranscripts.keys());
  }

  /**
   * First model observed across the task's registered transcripts, verbatim
   * (`<synthetic>` placeholders skipped). For Antigravity transcripts, picks
   * the highest-token-weight model across steps. It answers "which model did
   * this task run on": `getUsage` carries it as `TokenUsage.model`, and the
   * cost-comparison surface shows it per Claude row and checks it for the R17
   * pricing-staleness banner.
   */
  getModel(taskId: string): string | null {
    const agyModelWeights = new Map<string, number>();
    let agyFirstModel: string | null = null;
    for (const path of this.taskToTranscripts.get(taskId) ?? []) {
      const state = this.transcripts.get(path);
      if (!state) continue;
      if (state.format === 'agy') {
        agyFirstModel ??= firstObservedModel(state);
        for (const bucket of state.tokenBuckets.values()) {
          if (!bucket.model || isZeroBucket(bucket)) continue;
          agyModelWeights.set(
            bucket.model,
            (agyModelWeights.get(bucket.model) ?? 0) + bucketWeight(bucket),
          );
        }
        continue;
      }
      const model = firstObservedModel(state);
      if (model) return model;
    }
    return dominantModel(agyModelWeights) ?? agyFirstModel;
  }

  private scanOne(
    path: string,
    state: TranscriptState,
  ): Promise<{ usageChanged: boolean; delta: TranscriptDelta | null }> {
    const previous = this.scanQueues.get(path) ?? Promise.resolve();
    const run = previous.then(() => this.scanOneNow(path, state));
    // The queue never holds a rejection, so one failed scan does not fail the next.
    const tail = run.then(() => undefined, () => undefined);
    this.scanQueues.set(path, tail);
    void tail.then(() => {
      if (this.scanQueues.get(path) === tail) this.scanQueues.delete(path);
    });
    return run;
  }

  /** Scan one transcript. Call only through {@link scanOne}, which serializes per path. */
  private async scanOneNow(
    path: string,
    state: TranscriptState,
  ): Promise<{ usageChanged: boolean; delta: TranscriptDelta | null }> {
    let size: number;
    try {
      size = (await stat(path)).size;
    } catch {
      return { usageChanged: false, delta: null }; // File doesn't exist yet or is unreadable
    }

    const prevByteOffset = state.byteOffset;
    let wasInitialScan = !state.hasCompletedInitialScan;

    // Stat-first guard (issue #1620, change b): when the file has not grown
    // past what we already parsed, skip the read entirely. A full `readFile`
    // of an unchanged multi-MB transcript on every 5s tick was the dominant
    // RSS allocation-churn driver. Keep the freshness baseline in lockstep so
    // scanGrowth doesn't re-fire on the unchanged file.
    if (size === state.parseByteOffset) {
      state.byteOffset = size;
      state.hasCompletedInitialScan = true;
      const bytesGained = Math.max(0, size - prevByteOffset);
      const delta: TranscriptDelta | null = !wasInitialScan && bytesGained > 0
        ? {
            taskId: state.taskId,
            role: state.role,
            ...(state.tmuxSession ? { tmuxSession: state.tmuxSession } : {}),
            ...(state.canonicalChildKey ? { canonicalChildKey: state.canonicalChildKey } : {}),
            bytesGained,
            usageChanged: false,
          }
        : null;
      return { usageChanged: false, delta };
    }

    let start = state.parseByteOffset;
    if (size < state.parseByteOffset) {
      // Truncation / rotation: the file shrank below what we'd consumed. Re-read
      // from the top and reconstruct this transcript's totals from scratch, so a
      // rotated file (new content at the same path) is accounted cleanly instead
      // of being *added* on top of the pre-truncation totals. Every parse-derived
      // accumulator is reset — not just the byte offset and per-message
      // bookkeeping — otherwise the surviving lines would double-count.
      start = 0;
      state.parseByteOffset = 0;
      state.hasCompletedInitialScan = false;
      wasInitialScan = true;
      state.tokenBuckets.clear();
      state.explicitCostUsd = 0;
      state.totalCostUsd = null;
      state.models.clear();
      state.perMsgUsage.clear();
      state.lastLegacySignature = null;
      state.agySteps.clear();
      state.agyFallbackIdx = 0;
    }

    // Read only the appended bytes ([start, size)) from the byte offset, never
    // the whole file (closes #1371's class). fs.read with an explicit position
    // does not move a shared cursor, so concurrent scans stay correct.
    let buffer: Buffer;
    try {
      const handle = await open(path, 'r');
      try {
        const length = size - start;
        const buf = Buffer.allocUnsafe(length);
        const { bytesRead } = await handle.read(buf, 0, length, start);
        buffer = buf.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    } catch {
      return { usageChanged: false, delta: null }; // File vanished or became unreadable between stat and read.
    }

    // Only consume up to the final newline: a trailing partial line is a
    // mid-write fragment that must not be split across scans. A newline byte
    // (0x0A) is never a UTF-8 continuation byte, so cutting there is always a
    // valid char boundary — decoding the consumed slice can't split a
    // multi-byte character.
    const lastNewline = buffer.lastIndexOf(0x0a);
    if (lastNewline === -1) {
      // No complete line yet — leave parseByteOffset unchanged so these bytes
      // are re-read once the line finishes. Advance the freshness baseline.
      state.byteOffset = size;
      if (size === 0) state.hasCompletedInitialScan = true;
      const bytesGained = Math.max(0, size - prevByteOffset);
      const delta: TranscriptDelta | null = !wasInitialScan && bytesGained > 0
        ? {
            taskId: state.taskId,
            role: state.role,
            ...(state.tmuxSession ? { tmuxSession: state.tmuxSession } : {}),
            ...(state.canonicalChildKey ? { canonicalChildKey: state.canonicalChildKey } : {}),
            bytesGained,
            usageChanged: false,
          }
        : null;
      return { usageChanged: false, delta };
    }

    const before = totalTokenCounts(state);
    const consumable = buffer.subarray(0, lastNewline + 1);
    const newContent = consumable.toString('utf-8');
    state.parseByteOffset = start + consumable.length;
    state.byteOffset = size;

    this.readCount += 1;
    this.cumulativeReadChars += newContent.length;

    const lines = newContent.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      // A valid JSON line need not be an object (`null`, `42`, `"x"`, `[]`).
      if (!isJsonObject(parsed)) continue;

      if (state.format === 'agy') {
        this.processAgyEntry(state, parsed as RawAgyTranscriptEntry);
      } else {
        this.processEntry(state, parsed as TranscriptCostEntry);
      }
    }

    state.hasCompletedInitialScan = true;
    const after = totalTokenCounts(state);
    const usageChanged =
      after.inputTokens !== before.inputTokens
      || after.outputTokens !== before.outputTokens
      || after.cacheReadTokens !== before.cacheReadTokens
      || after.cacheWriteTokens !== before.cacheWriteTokens;
    const bytesGained = Math.max(0, size - prevByteOffset);
    const delta: TranscriptDelta | null = !wasInitialScan && (bytesGained > 0 || usageChanged)
      ? {
          taskId: state.taskId,
          role: state.role,
          ...(state.tmuxSession ? { tmuxSession: state.tmuxSession } : {}),
          ...(state.canonicalChildKey ? { canonicalChildKey: state.canonicalChildKey } : {}),
          bytesGained,
          usageChanged,
        }
      : null;
    return { usageChanged, delta };
  }

  private processAgyEntry(state: TranscriptState, entry: RawAgyTranscriptEntry): void {
    if (entry.type !== 'PLANNER_RESPONSE') return;
    const inputTokens = toPositiveFinite(entry.input_tokens);
    const outputTokens = toPositiveFinite(entry.output_tokens);
    const cacheReadTokens = toPositiveFinite(entry.cache_read_tokens);
    if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0) return;

    const key =
      typeof entry.step_index === 'number' && Number.isFinite(entry.step_index)
        ? `step:${entry.step_index}`
        : `anon:${state.agyFallbackIdx++}`;
    const model = typeof entry.model === 'string' && entry.model.length > 0 ? entry.model : null;
    const previous = state.agySteps.get(key);
    if (previous) {
      updateBucket(
        state,
        previous.model,
        {
          input_tokens: previous.inputTokens,
          output_tokens: previous.outputTokens,
          cache_read_input_tokens: previous.cacheReadTokens,
          cache_creation_input_tokens: 0,
        },
        -1,
      );
    }
    state.agySteps.set(key, { model, inputTokens, outputTokens, cacheReadTokens });
    rememberModel(state, model ?? undefined);
    updateBucket(
      state,
      model,
      {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cache_read_input_tokens: cacheReadTokens,
        cache_creation_input_tokens: 0,
      },
      1,
    );
  }

  private processEntry(state: TranscriptState, entry: TranscriptCostEntry): void {
    const entryType = entry.type ?? entry.role;

    // Assistant messages: accumulate per-turn token usage
    if (entryType === 'assistant') {
      // Detect model from message.model (real format)
      const messageModel = entry.message?.model;
      rememberModel(state, messageModel);

      // Real format carries usage under message.usage; legacy fixtures put it at top level.
      const usage = entry.message?.usage ?? entry.usage;
      const msgId = entry.message?.id;
      if (usage) {
        const previous = msgId ? state.perMsgUsage.get(msgId) : undefined;
        const model = messageModel ?? previous?.model ?? null;
        if (msgId) {
          // Real format: multiple content blocks from one API response share a
          // message.id with progressive usage updates. Keep the latest value
          // per id — replacing the prior contribution rather than adding to it.
          if (previous) {
            updateBucket(state, previous.model, previous.usage, -1);
          }
          state.perMsgUsage.set(msgId, { model, usage });
          state.lastLegacySignature = null;
        } else {
          // No message.id (legacy transcript). Preserve the pre-v2.1
          // consecutive-signature dedup so older on-disk logs don't suddenly
          // start over-counting content-block duplicates.
          const sig = `${model ?? ''}:${toPositiveFinite(usage.input_tokens)}:${toPositiveFinite(usage.output_tokens)}:${toPositiveFinite(usage.cache_read_input_tokens)}:${toPositiveFinite(usage.cache_creation_input_tokens)}`;
          if (sig === state.lastLegacySignature) return;
          state.lastLegacySignature = sig;
        }
        updateBucket(state, model, usage, 1);
      }

      // Legacy format: top-level cost_usd
      if (typeof entry.cost_usd === 'number' && Number.isFinite(entry.cost_usd) && entry.cost_usd >= 0) {
        state.explicitCostUsd += entry.cost_usd;
      }
    }

    // Result entry (legacy format): authoritative session total
    if (entryType === 'result') {
      if (typeof entry.total_cost_usd === 'number' && Number.isFinite(entry.total_cost_usd) && entry.total_cost_usd >= 0) {
        state.totalCostUsd = entry.total_cost_usd;
      }
      // A result entry marks an authoritative boundary. Drop per-msg
      // bookkeeping unconditionally so any subsequent assistant entry that
      // reuses an earlier msg_id can't subtract against stale state.
      state.perMsgUsage.clear();
      state.lastLegacySignature = null;
      // If result carries usage totals, override accumulated values
      const usage = entry.usage;
      if (usage) {
        // Result usage is an authoritative absolute total. Legacy result
        // entries may omit individual counters, so preserve the accumulated
        // value for each omitted field before replacing the buckets.
        const previous = totalUsage(state);
        const mergedUsage: UsageBlock = {
          input_tokens: usage.input_tokens ?? previous.input_tokens,
          output_tokens: usage.output_tokens ?? previous.output_tokens,
          cache_read_input_tokens: usage.cache_read_input_tokens ?? previous.cache_read_input_tokens,
          cache_creation_input_tokens: usage.cache_creation_input_tokens ?? previous.cache_creation_input_tokens,
        };
        const activeModels = new Set(
          [...state.tokenBuckets.values()].map((bucket) => bucket.model),
        );
        const preserveModelBuckets = entry.model == null
          && activeModels.size > 1
          && usageMatchesTotals(usage, previous);
        if (!preserveModelBuckets) {
          // When a mixed-model result disagrees with the model buckets but has
          // no model of its own, keep the total unattributed rather than
          // inventing first-model pricing.
          const model = entry.model
            ?? (activeModels.size === 1
              ? [...activeModels][0]
              : activeModels.size === 0 ? firstObservedModel(state) : null);
          state.tokenBuckets.clear();
          updateBucket(state, model, mergedUsage, 1);
        }
        rememberModel(state, entry.model);
      }
    }
  }
}

// Re-export pricing helpers for backward compat — callers historically imported these from
// `./token-tracker`. New code SHOULD import from `./pricing-tables` directly; in particular,
// the cost-comparison surface uses `lookupPricing` (strict null) instead of `getPricing`.
export { estimateCost, getPricing, resolvePricing, type ModelPricing } from './pricing-tables.js';

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
