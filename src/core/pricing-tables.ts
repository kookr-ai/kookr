/**
 * Per-model API pricing in USD per million tokens.
 *
 * Two access functions are exported intentionally:
 *
 * - `lookupPricing(model)` — exact-match-only, returns null on miss or on a
 *   row whose input/output rate is non-positive. Used by the cost-comparison
 *   surface (rfc-cost-comparison-panel.md R18). Caller flags the row as
 *   `dataQuality: 'unknown-pricing'`.
 *
 * - `getPricing(model)` / `resolvePricing(model)` — exact-match → longest
 *   prefix-match → silent Sonnet fallback. `resolvePricing` also returns the
 *   match tier so TokenTracker can label honesty without a second lookup path.
 *
 * The dual API is documented in §Pricing-tables of the RFC.
 */
export interface ModelPricing {
  vendor: 'anthropic' | 'openai' | 'deepseek';
  /** ISO date the rate was verified against the vendor's published pricing. */
  lastVerified: string;
  inputPerMTok: number;
  outputPerMTok: number;
  cacheWritePerMTok: number;
  cacheReadPerMTok: number;
}

/**
 * Pricing rows ship populated or not at all — `lastVerified: 'TBD'` and zero
 * input/output rates are treated as "missing" by `lookupPricing`. Adding a new
 * model REQUIRES populating all four rates and an ISO `lastVerified` date.
 *
 * Anthropic pricing rows are verified against
 *   https://www.anthropic.com/news/claude-opus-4-7
 *   https://www.anthropic.com/news/claude-opus-4-8
 *   https://platform.claude.com/docs/en/about-claude/pricing
 *   https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching
 * Each row's `lastVerified` field records its own verification date.
 *
 * Rows hold the CURRENT published rate, with no date-split history. Cost is
 * recomputed from transcripts, so correcting a row also reprices past
 * sessions that ran under the old rate. This is accepted on purpose: one
 * rate per model keeps lookup simple, and a stale row misprices every new
 * session. The claude-opus-5 row (2026-08-28) and claude-opus-4-6 /
 * claude-haiku-4-5 (2026-11-09, issue #3560) were all corrected this way.
 *
 * OpenAI verified 2026-05-08 against
 *   https://developers.openai.com/api/docs/pricing
 *   https://developers.openai.com/codex/pricing
 *   https://devtk.ai/en/blog/openai-api-pricing-guide-2026/  (cross-check)
 * GPT-6 Astra verified 2026-09-08 against
 *   https://developers.openai.com/api/docs/models/gpt-6-astra
 *
 * The merge gate is the empirically-observed model-name set in the author's
 * last 1500 rollouts: gpt-5.3-codex (69%), gpt-5.4 (31%), gpt-5.4-mini (0.4%).
 * Additional rows are populated proactively so new sessions are priced
 * correctly without a follow-up PR.
 *
 * Cached-input rate for OpenAI = 10% of input rate (matches developer docs
 * convention). GPT-5.6 cache writes are billed at 1.25x input; those rows
 * override the older OpenAI zero-write convention below. Codex's
 * `total_token_usage.input_tokens` includes
 * `cached_input_tokens` — callers must subtract before charging the input rate.
 */
export const MODEL_PRICING: Record<string, ModelPricing> = {
  // Anthropic
  // Fable 5.2/5.1 and Opus/Sonnet 5.6/5.5 bill cache reads below the usual 10%
  // of input (2.5% on Fable 5.2/5.1, 5% on Opus/Sonnet 5.6/5.5) — rates below
  // are the published per-MTok numbers, not derived.
  'claude-fable-5-2':  { vendor: 'anthropic', lastVerified: '2026-11-09', inputPerMTok: 8,    outputPerMTok: 40,  cacheWritePerMTok: 10,     cacheReadPerMTok: 0.20  },
  'claude-fable-5-1':  { vendor: 'anthropic', lastVerified: '2026-11-09', inputPerMTok: 10,   outputPerMTok: 50,  cacheWritePerMTok: 12.5,   cacheReadPerMTok: 0.25  },
  'claude-opus-5-6':   { vendor: 'anthropic', lastVerified: '2026-12-21', inputPerMTok: 4,    outputPerMTok: 20,  cacheWritePerMTok: 5,      cacheReadPerMTok: 0.20  },
  'claude-opus-5-5':   { vendor: 'anthropic', lastVerified: '2026-11-09', inputPerMTok: 4,    outputPerMTok: 20,  cacheWritePerMTok: 5,      cacheReadPerMTok: 0.20  },
  'claude-opus-5':     { vendor: 'anthropic', lastVerified: '2026-08-28', inputPerMTok: 5,    outputPerMTok: 25,  cacheWritePerMTok: 6.25,   cacheReadPerMTok: 0.5   },
  'claude-sonnet-5-6': { vendor: 'anthropic', lastVerified: '2026-12-21', inputPerMTok: 2,    outputPerMTok: 10,  cacheWritePerMTok: 2.5,    cacheReadPerMTok: 0.10  },
  'claude-sonnet-5-5': { vendor: 'anthropic', lastVerified: '2026-11-09', inputPerMTok: 2,    outputPerMTok: 10,  cacheWritePerMTok: 2.5,    cacheReadPerMTok: 0.10  },
  'claude-sonnet-5':   { vendor: 'anthropic', lastVerified: '2026-11-09', inputPerMTok: 2,    outputPerMTok: 10,  cacheWritePerMTok: 2.5,    cacheReadPerMTok: 0.20  },
  // Haiku 5.5 pricing is tiered: the row below is the ≤100K-prompt-token tier;
  // prompts over 100K bill 5x these rates ($0.50/$2.50), which this flat table
  // cannot express. Long-context Haiku 5.5 cost is therefore underestimated.
  'claude-haiku-5-5':  { vendor: 'anthropic', lastVerified: '2026-11-09', inputPerMTok: 0.10, outputPerMTok: 0.50, cacheWritePerMTok: 0.125, cacheReadPerMTok: 0.01  },
  'claude-opus-4-8':   { vendor: 'anthropic', lastVerified: '2026-07-15', inputPerMTok: 5,    outputPerMTok: 25,  cacheWritePerMTok: 6.25,   cacheReadPerMTok: 0.5   },
  'claude-fable-5':    { vendor: 'anthropic', lastVerified: '2026-07-15', inputPerMTok: 10,   outputPerMTok: 50,  cacheWritePerMTok: 12.5,   cacheReadPerMTok: 1     },
  'claude-opus-4-7':   { vendor: 'anthropic', lastVerified: '2026-04-24', inputPerMTok: 5,    outputPerMTok: 25,  cacheWritePerMTok: 6.25,   cacheReadPerMTok: 0.5   },
  'claude-opus-4-6':   { vendor: 'anthropic', lastVerified: '2026-11-09', inputPerMTok: 5,    outputPerMTok: 25,  cacheWritePerMTok: 6.25,   cacheReadPerMTok: 0.50  },
  'claude-sonnet-4-6': { vendor: 'anthropic', lastVerified: '2026-04-24', inputPerMTok: 3,    outputPerMTok: 15,  cacheWritePerMTok: 3.75,   cacheReadPerMTok: 0.30  },
  'claude-haiku-4-5':  { vendor: 'anthropic', lastVerified: '2026-11-09', inputPerMTok: 1,    outputPerMTok: 5,   cacheWritePerMTok: 1.25,   cacheReadPerMTok: 0.10  },

  // OpenAI — merge-gate rows (cover ≥ 99% of author's rollouts)
  'gpt-5.3-codex':     { vendor: 'openai',    lastVerified: '2026-05-08', inputPerMTok: 1.75, outputPerMTok: 14,   cacheWritePerMTok: 0, cacheReadPerMTok: 0.175 },
  'gpt-5.4':           { vendor: 'openai',    lastVerified: '2026-05-08', inputPerMTok: 2.50, outputPerMTok: 15,   cacheWritePerMTok: 0, cacheReadPerMTok: 0.25  },
  'gpt-5.4-mini':      { vendor: 'openai',    lastVerified: '2026-05-08', inputPerMTok: 0.75, outputPerMTok: 4.50, cacheWritePerMTok: 0, cacheReadPerMTok: 0.075 },

  // OpenAI — proactive rows (not merge-blocking; future-proof for new sessions)
  'gpt-6-astra':       { vendor: 'openai',    lastVerified: '2026-09-08', inputPerMTok: 10,   outputPerMTok: 50,   cacheWritePerMTok: 12.5, cacheReadPerMTok: 1     },
  'gpt-5.6-sol':       { vendor: 'openai',    lastVerified: '2026-07-11', inputPerMTok: 5,    outputPerMTok: 30,   cacheWritePerMTok: 6.25, cacheReadPerMTok: 0.50  },
  'gpt-5.6-luna':      { vendor: 'openai',    lastVerified: '2026-07-11', inputPerMTok: 1,    outputPerMTok: 6,    cacheWritePerMTok: 1.25, cacheReadPerMTok: 0.10  },
  'gpt-5.5':           { vendor: 'openai',    lastVerified: '2026-05-08', inputPerMTok: 5,    outputPerMTok: 30,   cacheWritePerMTok: 0, cacheReadPerMTok: 0.50  },
  'gpt-5.5-pro':       { vendor: 'openai',    lastVerified: '2026-05-08', inputPerMTok: 30,   outputPerMTok: 180,  cacheWritePerMTok: 0, cacheReadPerMTok: 3.00  },
  'gpt-5':             { vendor: 'openai',    lastVerified: '2026-05-08', inputPerMTok: 1.25, outputPerMTok: 10,   cacheWritePerMTok: 0, cacheReadPerMTok: 0.125 },
  'gpt-5-mini':        { vendor: 'openai',    lastVerified: '2026-05-08', inputPerMTok: 0.25, outputPerMTok: 2,    cacheWritePerMTok: 0, cacheReadPerMTok: 0.025 },
  'o3':                { vendor: 'openai',    lastVerified: '2026-05-08', inputPerMTok: 2,    outputPerMTok: 8,    cacheWritePerMTok: 0, cacheReadPerMTok: 0.20  },
  'o3-mini':           { vendor: 'openai',    lastVerified: '2026-05-08', inputPerMTok: 1.10, outputPerMTok: 4.40, cacheWritePerMTok: 0, cacheReadPerMTok: 0.11  },

  // DeepSeek Flash (used by Lucy operator, Lucy live, and helper models)
  // Verified 2026-12-28 against published OpenRouter and Baseten pricing.
  // - OpenRouter reports exact `usage.cost` directly; these rows are fallback
  //   estimates when a response omits `costUsd`.
  // - Baseten omits `usage.cost`, so Lucy estimates spend from these rates.
  //   Baseten lists DeepSeek-V4.1-Flash-Fast at $0.60/$2.40 per MTok (the
  //   1214 Fast variant is $0.50/$2.00); we use the conservative $0.60/$2.40
  //   rate so the monthly guardrail does not underestimate Baseten spend.
  'deepseek/deepseek-v4.1-flash-1214':     { vendor: 'deepseek', lastVerified: '2026-12-28', inputPerMTok: 0.02, outputPerMTok: 0.10, cacheWritePerMTok: 0, cacheReadPerMTok: 0.002 },
  'deepseek/deepseek-v4.1-flash-1017':     { vendor: 'deepseek', lastVerified: '2026-12-28', inputPerMTok: 0.04, outputPerMTok: 0.30, cacheWritePerMTok: 0, cacheReadPerMTok: 0.004 },
  'deepseek-ai/DeepSeek-V4.1-Flash-Fast':  { vendor: 'deepseek', lastVerified: '2026-12-28', inputPerMTok: 0.60, outputPerMTok: 2.40, cacheWritePerMTok: 0, cacheReadPerMTok: 0.012 },
};

/**
 * Strict, exact-match lookup for the cost-comparison surface (R18). Returns
 * null when (a) the model has no row, or (b) the row's input or output rate
 * is non-positive (placeholder/free-tier zero). Caller flags the row as
 * `dataQuality: 'unknown-pricing'`.
 *
 * No prefix-match. The merge gate (R8) is "every empirically-observed model
 * name has its own row"; prefix-match's suffix-collision and free-tier-zero
 * failure modes are not worth re-introducing.
 */
export function lookupPricing(model: string): ModelPricing | null {
  const p = MODEL_PRICING[model];
  if (!p) return null;
  if (p.inputPerMTok <= 0 || p.outputPerMTok <= 0) return null;
  return p;
}

/**
 * Exact-match lookup that falls back once to the model id with a trailing
 * reasoning-effort suffix (`-low`, `-medium`, `-high`, `-xhigh`, `-max`)
 * stripped. Returns `null` when neither id has a populated pricing row, so
 * callers that meter subscription harnesses (e.g. Antigravity CLI) record
 * honest-zero cost instead of substituting Claude Sonnet pricing.
 */
export function lookupPricingWithEffortFallback(model: string): ModelPricing | null {
  const baseModel = model.replace(/-(?:low|medium|high|xhigh|max)$/, '');
  return lookupPricing(model) ?? lookupPricing(baseModel);
}

const DEFAULT_PRICING_LEGACY: ModelPricing = MODEL_PRICING['claude-sonnet-4-6'];
const warnedUnknownPricingModels = new Set<string>();

/** How a model id was resolved against {@link MODEL_PRICING}. */
export type PricingMatch = 'exact' | 'prefix' | 'fallback';

export interface ResolvedPricing {
  pricing: ModelPricing;
  match: PricingMatch;
}

/**
 * Resolve a model id to a pricing row and an honesty-tier match label.
 *
 * Order: exact key → longest prefix whose key is a prefix of `model` at a
 * `-` boundary → silent Sonnet default (`fallback`). Longest-prefix avoids
 * binding a more specific dated id (e.g. `gpt-5.5-pro-…`) to a shorter
 * sibling row (`gpt-5.5`) when object-key order would otherwise return
 * first-hit. The `-` boundary keeps a dated snapshot of one model from
 * matching a sibling whose key happens to extend the same string: without it,
 * `claude-fable-5-20260715` (a dated Fable 5) would longest-prefix onto the
 * `claude-fable-5-2` row.
 *
 * Prefer {@link lookupPricing} for surfaces that must not silently substitute
 * Sonnet for unknown OpenAI models.
 */
export function resolvePricing(model: string): ResolvedPricing {
  const exact = MODEL_PRICING[model];
  if (exact) return { pricing: exact, match: 'exact' };

  let bestKey: string | undefined;
  let bestPricing: ModelPricing | undefined;
  for (const [key, pricing] of Object.entries(MODEL_PRICING)) {
    if (!model.startsWith(`${key}-`)) continue;
    if (bestKey === undefined || key.length > bestKey.length) {
      bestKey = key;
      bestPricing = pricing;
    }
  }
  if (bestPricing) return { pricing: bestPricing, match: 'prefix' };

  if (!warnedUnknownPricingModels.has(model)) {
    warnedUnknownPricingModels.add(model);
    console.warn(`[pricing-tables] Unknown pricing model ${JSON.stringify(model)}; using default Sonnet pricing`);
  }
  return { pricing: DEFAULT_PRICING_LEGACY, match: 'fallback' };
}

/**
 * Legacy lookup for the existing TokenTracker call site. Keeps the
 * exact-match → longest-prefix-match → Sonnet-default behavior so the live
 * cost display does not change shape during the refactor that introduces
 * `lookupPricing`. Warns once per unseen model.
 *
 * New callers SHOULD use `lookupPricing` instead — it does not silently
 * substitute Sonnet pricing for unknown OpenAI models, which would corrupt
 * cross-vendor comparisons. Callers that need match-tier honesty should use
 * {@link resolvePricing}.
 */
export function getPricing(model: string): ModelPricing {
  return resolvePricing(model).pricing;
}

/**
 * Estimate USD cost from token counts and a pricing row.
 *
 * Note for OpenAI rollouts: `cached_input_tokens` is a SUBSET of `input_tokens`
 * in Codex's `total_token_usage` (the gross input total includes cached). Pass
 * cached separately and pre-subtract from input on the caller side; this
 * function trusts its inputs and bills each component at its own rate.
 */
export function estimateCost(
  inputTokens: number,
  outputTokens: number,
  cacheWriteTokens: number,
  cacheReadTokens: number,
  pricing: ModelPricing,
): number {
  return (
    (inputTokens / 1_000_000) * pricing.inputPerMTok
    + (outputTokens / 1_000_000) * pricing.outputPerMTok
    + (cacheWriteTokens / 1_000_000) * pricing.cacheWritePerMTok
    + (cacheReadTokens / 1_000_000) * pricing.cacheReadPerMTok
  );
}

/**
 * Estimate USD cost for a model whose provider omitted `costUsd` (e.g. Baseten),
 * using strict exact-match {@link lookupPricing} so unknown models return `null`
 * instead of falling back to Sonnet pricing.
 *
 * `inputTokens` is gross prompt tokens (including any `cachedInputTokens`), matching
 * OpenAI/OpenRouter/Baseten chat-completion usage payloads; cached tokens are
 * subtracted before charging the uncached input rate.
 */
export function estimateModelCost(
  model: string | undefined,
  inputTokens: number,
  outputTokens: number,
  cachedInputTokens = 0,
): number | null {
  if (!model) return null;
  const pricing = lookupPricing(model);
  if (!pricing) return null;
  const safeInput = Number.isFinite(inputTokens) && inputTokens > 0 ? inputTokens : 0;
  const safeOutput = Number.isFinite(outputTokens) && outputTokens > 0 ? outputTokens : 0;
  const safeCached = Number.isFinite(cachedInputTokens) && cachedInputTokens > 0
    ? Math.min(safeInput, cachedInputTokens)
    : 0;
  const cost = estimateCost(safeInput - safeCached, safeOutput, 0, safeCached, pricing);
  return Number.isFinite(cost) && cost >= 0 ? cost : null;
}
