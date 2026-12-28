/**
 * Antigravity CLI (`agy`) transcript usage and last-message scanner.
 *
 * Antigravity persists per-step records into
 * `~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl`
 * (and compact `transcript.jsonl`). Each model response line has the shape:
 *
 *   {"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE",
 *    "model":"gemini-4-carbon-low","input_tokens":2129,"cache_read_tokens":7158,
 *    "output_tokens":108,"content":"..."}
 *
 * Empirical verification against `agy -p --output-format json` confirmed:
 * - `input_tokens` on each `PLANNER_RESPONSE` line is ALREADY uncached prompt
 *   tokens (sum across steps === CLI summary `usage.input_tokens`);
 * - `cache_read_tokens` and `output_tokens` sum directly across steps;
 * - Deduplicating by `step_index` prevents double-counting if a step is
 *   re-emitted as it transitions to `DONE`.
 *
 * `AgyCliAdapter` invokes this scanner on `Stop` and `stop()` only when
 * `externalTokenTracking` is false (standalone callers) to keep
 * `TaskStore.tokenUsage` populated; the Kookr server meters `agy-cli` parent
 * and subagent transcripts incrementally via `TokenTracker`. The adapter still
 * uses `readLastAgyAssistantMessage` to populate `Stop.lastMessage` (since
 * Antigravity's Stop hook payload does not embed the final assistant text).
 */
import { createReadStream, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { TokenUsage } from '../core/types.js';
import { estimateCost, lookupPricingWithEffortFallback } from '../core/pricing-tables.js';

const PLANNER_RESPONSE_MARKER = '"PLANNER_RESPONSE"';
const DEFAULT_LAST_MESSAGE_MAX_BYTES = 256 * 1024;
const DEFAULT_REPLAY_LAST_MESSAGE_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_LAST_MESSAGE_MAX_CHARS = 2_000;
const DEFAULT_STEP_LOOKUP_MAX_BYTES = 1024 * 1024;

export interface AgyTranscriptUsage {
  /** Uncached prompt tokens summed across deduplicated PLANNER_RESPONSE steps. */
  inputTokens: number;
  /** Output tokens summed across deduplicated PLANNER_RESPONSE steps. */
  outputTokens: number;
  /** Cached prompt read tokens summed across deduplicated PLANNER_RESPONSE steps. */
  cacheReadTokens: number;
  /** Dominant model name observed across steps, or null. */
  model: string | null;
  /** Number of deduplicated model-response steps aggregated. */
  stepCount: number;
}

interface RawAgyTranscriptStep {
  step_index?: unknown;
  type?: unknown;
  created_at?: unknown;
  model?: unknown;
  input_tokens?: unknown;
  output_tokens?: unknown;
  cache_read_tokens?: unknown;
  content?: unknown;
}

interface StepCounters {
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

function toNonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Aggregate token usage from an Antigravity `transcript.jsonl` or
 * `transcript_full.jsonl` file. Returns `null` when the file is missing or
 * contains no `PLANNER_RESPONSE` usage records.
 */
export async function readAgyTranscriptUsage(transcriptPath: string): Promise<AgyTranscriptUsage | null> {
  const byStep = new Map<string, StepCounters>();
  let fallbackIdx = 0;

  let rl: ReturnType<typeof createInterface> | undefined;
  try {
    const stream = createReadStream(transcriptPath, { encoding: 'utf8' });
    rl = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.includes(PLANNER_RESPONSE_MARKER)) continue;
      let parsed: RawAgyTranscriptStep;
      try {
        parsed = JSON.parse(line) as RawAgyTranscriptStep;
      } catch {
        continue;
      }
      if (parsed.type !== 'PLANNER_RESPONSE') continue;
      const inputTokens = toNonNegInt(parsed.input_tokens);
      const outputTokens = toNonNegInt(parsed.output_tokens);
      const cacheReadTokens = toNonNegInt(parsed.cache_read_tokens);
      if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0) continue;

      const key =
        typeof parsed.step_index === 'number' && Number.isFinite(parsed.step_index)
          ? `step:${parsed.step_index}`
          : `anon:${fallbackIdx++}`;
      const model = typeof parsed.model === 'string' && parsed.model.length > 0 ? parsed.model : null;
      byStep.set(key, { model, inputTokens, outputTokens, cacheReadTokens });
    }
  } catch {
    // Missing or unreadable transcript file is non-fatal.
  } finally {
    rl?.close();
  }

  if (byStep.size === 0) return null;

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  const modelTotals = new Map<string, number>();

  for (const step of byStep.values()) {
    inputTokens += step.inputTokens;
    outputTokens += step.outputTokens;
    cacheReadTokens += step.cacheReadTokens;
    if (step.model) {
      const weight = step.inputTokens + step.outputTokens + step.cacheReadTokens;
      modelTotals.set(step.model, (modelTotals.get(step.model) ?? 0) + weight);
    }
  }

  let dominantModel: string | null = null;
  let bestWeight = -1;
  for (const [model, weight] of modelTotals) {
    if (weight > bestWeight) {
      dominantModel = model;
      bestWeight = weight;
    }
  }

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    model: dominantModel,
    stepCount: byStep.size,
  };
}

/**
 * Convert aggregated Antigravity usage into Kookr's shared {@link TokenUsage}
 * contract. Uses exact pricing if the model matches a published vendor row
 * (e.g., an Anthropic model routed via Antigravity), else records `costUsd: 0`
 * (subscription plan, matching Grok Build's honest-zero convention).
 */
export function mapAgyUsageToTokenUsage(usage: AgyTranscriptUsage): TokenUsage {
  let costUsd = 0;
  if (usage.model) {
    const pricing = lookupPricingWithEffortFallback(usage.model);
    if (pricing) {
      costUsd = estimateCost(usage.inputTokens, usage.outputTokens, 0, usage.cacheReadTokens, pricing);
    }
  }
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: 0,
    costUsd,
    ...(usage.model ? { model: usage.model } : {}),
  };
}

/**
 * Walk complete JSONL lines from the end of `transcriptPath` within a bounded
 * trailing byte window. Returning a defined value from `visit` stops early and
 * returns that value; otherwise returns `null`.
 */
function findInTranscriptTail<T>(
  transcriptPath: string,
  maxBytes: number,
  visit: (line: string) => T | undefined,
): T | null {
  let fd: number | null = null;
  try {
    fd = openSync(transcriptPath, 'r');
    const stat = fstatSync(fd);
    if (stat.size === 0) return null;

    // Walk backward in bounded chunks so recent lookups stay small while
    // historical timestamp-bounded replay lookups can reach earlier turns.
    const chunkSize = Math.min(DEFAULT_LAST_MESSAGE_MAX_BYTES, maxBytes);
    let chunkEnd = stat.size;
    let scannedBytes = 0;
    let carry: Buffer = Buffer.alloc(0);

    while (chunkEnd > 0 && scannedBytes < maxBytes) {
      const stepSize = Math.min(chunkEnd, chunkSize, maxBytes - scannedBytes);
      const readStart = chunkEnd - stepSize;
      const buffer = Buffer.allocUnsafe(stepSize);
      const bytesRead = readSync(fd, buffer, 0, stepSize, readStart);
      if (bytesRead <= 0) break;

      const slice = bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);
      const chunk = carry.length > 0 ? Buffer.concat([slice, carry]) : slice;
      scannedBytes += bytesRead;
      chunkEnd = readStart;
      carry = Buffer.alloc(0);

      let lineEnd = chunk.length;
      for (let i = chunk.length - 1; i >= -1; i--) {
        if (i >= 0 && chunk[i] !== 0x0a) continue;
        const lineStart = i + 1;
        const rawEnd = lineEnd;
        lineEnd = i;
        if (rawEnd <= lineStart) continue;
        // Carry the leading segment into the previous chunk when more file
        // remains so lines crossing a chunk boundary are reconstructed intact.
        if (chunkEnd > 0 && lineStart === 0) {
          carry = Buffer.from(chunk.subarray(0, rawEnd));
          continue;
        }

        const lineBuf =
          chunk[rawEnd - 1] === 0x0d
            ? chunk.subarray(lineStart, rawEnd - 1)
            : chunk.subarray(lineStart, rawEnd);
        const text = lineBuf.toString('utf8').trim();
        if (!text) continue;
        const result = visit(text);
        if (result !== undefined) return result;
      }
    }
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

/**
 * Read the tail of an Antigravity transcript JSONL file and extract the last
 * non-empty `PLANNER_RESPONSE` assistant `content` string. When
 * `maxCreatedAtMs` is set (restart replay), skips steps without a valid
 * `created_at` timestamp or emitted after that cutoff so newer turns never leak
 * into older replayed stops.
 */
export function readLastAgyAssistantMessage(
  transcriptPath: string,
  options: { maxBytes?: number; maxChars?: number; maxCreatedAtMs?: number } = {},
): string | null {
  const hasCutoff = options.maxCreatedAtMs !== undefined;
  if (hasCutoff && !Number.isFinite(options.maxCreatedAtMs)) return null;
  const maxCreatedAtMs = hasCutoff ? options.maxCreatedAtMs : undefined;
  const maxBytes = Math.max(
    1,
    options.maxBytes ??
      (maxCreatedAtMs !== undefined ? DEFAULT_REPLAY_LAST_MESSAGE_MAX_BYTES : DEFAULT_LAST_MESSAGE_MAX_BYTES),
  );
  const maxChars = Math.max(1, options.maxChars ?? DEFAULT_LAST_MESSAGE_MAX_CHARS);

  return findInTranscriptTail(transcriptPath, maxBytes, (text) => {
    if (!text.includes(PLANNER_RESPONSE_MARKER)) return undefined;
    let parsed: RawAgyTranscriptStep;
    try {
      parsed = JSON.parse(text) as RawAgyTranscriptStep;
    } catch {
      return undefined;
    }
    if (parsed.type !== 'PLANNER_RESPONSE') return undefined;
    if (maxCreatedAtMs !== undefined) {
      const createdAtMs = typeof parsed.created_at === 'string' ? Date.parse(parsed.created_at) : Number.NaN;
      if (!Number.isFinite(createdAtMs) || createdAtMs > maxCreatedAtMs) return undefined;
    }
    if (typeof parsed.content !== 'string') return undefined;
    const cleaned = parsed.content.replace(/\r\n/g, '\n').trim();
    if (!cleaned) return undefined;
    return cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned;
  });
}

/**
 * Look up the `type` (e.g. `USER_INPUT`, `PLANNER_RESPONSE`, `SYSTEM_MESSAGE`)
 * of a specific `step_index` in the tail of an Antigravity transcript JSONL
 * file. Scanning backwards returns the latest emitted record when a step is
 * updated in place. Returns `null` when the file is unreadable or the step is
 * outside the tail window.
 */
export function readAgyTranscriptStepType(
  transcriptPath: string,
  stepIndex: number,
  options: { maxBytes?: number } = {},
): string | null {
  if (!Number.isSafeInteger(stepIndex) || stepIndex < 0) return null;
  const maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_STEP_LOOKUP_MAX_BYTES);
  const stepIndexPattern = new RegExp(`"step_index"\\s*:\\s*${stepIndex}(?![0-9.eE])`);

  return findInTranscriptTail(transcriptPath, maxBytes, (text) => {
    if (!stepIndexPattern.test(text)) return undefined;
    let parsed: RawAgyTranscriptStep;
    try {
      parsed = JSON.parse(text) as RawAgyTranscriptStep;
    } catch {
      return undefined;
    }
    if (parsed.step_index !== stepIndex) return undefined;
    return typeof parsed.type === 'string' && parsed.type.length > 0 ? parsed.type : undefined;
  });
}
