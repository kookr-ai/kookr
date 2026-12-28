export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  /**
   * Billing vendor the `costUsd` estimate was priced against. Tags the record
   * so cross-vendor spend is not conflated — e.g. a `codex-cli` task priced
   * against an OpenAI model reports `provider: 'openai'` even though the rest
   * of the dashboard is Anthropic-billed (issue #1307). Absent on legacy rows
   * and on aggregates that mix vendors.
   */
  provider?: 'openai' | 'anthropic' | 'deepseek';
  /**
   * Model name the `costUsd` estimate was priced against (e.g. `gpt-5.3-codex`).
   * For Claude Code tasks it is the first model the transcript reports, kept
   * verbatim (e.g. `claude-opus-4-7-20260424`); a session that switched models
   * still prices each message at its own model's rates.
   */
  model?: string;
  /**
   * Whether transcript-derived pricing used a known model row (exact key or
   * longest-prefix) vs silent Sonnet substitution (`fallback`).
   */
  pricingQuality?: 'exact' | 'fallback';
}
