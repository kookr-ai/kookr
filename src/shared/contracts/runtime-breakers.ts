/**
 * Shared types, limits, and secret redaction for runtime spend/loop/CPU
 * circuit-breaker persistence (Wave 3, I-02).
 *
 * Keeping `scrubIncidentText` here lets both the server store and the frontend
 * timeline panel apply the exact same redaction rules before persisting or
 * displaying incident text.
 */

export const MAX_BREAKER_INCIDENTS = 50;
export const MAX_CAP_OVERRIDE_USD = 100_000;

export type BreakerTripReason = 'hard_cap_usd' | 'error_loop' | 'cpu_cooldown';

export type IncidentTimelineSeverity = 'ok' | 'info' | 'warning' | 'critical';

export interface IncidentTimelineStep {
  id: string;
  timestampIso: string;
  label: string;
  detail: string;
  severity: IncidentTimelineSeverity;
}

export interface BreakerIncident {
  id: string;
  targetId: string;
  targetName: string;
  reason: BreakerTripReason | null;
  softWarning: boolean;
  dryRun: boolean;
  enforcedPause: boolean;
  spendUsd: number;
  p90Usd: number | null;
  hardCapUsd: number | null;
  identicalErrorCount: number;
  cpuPercent: number | null;
  auditRef: string;
  trippedAtIso: string;
  timeline: IncidentTimelineStep[];
}

export interface PausedScheduleBreakerRecord {
  reason: BreakerTripReason;
  label: string;
  auditRef: string;
  trippedAtIso: string;
}

export interface PersistedRuntimeBreakerState {
  dryRun: boolean;
  incidents: BreakerIncident[];
  pausedScheduleIds: Record<string, PausedScheduleBreakerRecord>;
  dryRunPreviewedIds: Record<string, true>;
  /**
   * Cumulative per-target USD cap bumps granted during breaker resumes.
   * Advisory/effective breaker cap persisted across reloads so an operator
   * sees the raised cap instead of resetting to the base value on refresh.
   */
  capOverridesUsd: Record<string, number>;
}

const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  // Bearer headers (case-insensitive)
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, replacement: 'Bearer [REDACTED]' },
  // OpenAI / Anthropic / common sk- prefixed API keys
  { pattern: /\bsk-[A-Za-z0-9_-]{8,}\b/g, replacement: '[REDACTED_KEY]' },
  // GitHub personal/fine-grained tokens
  { pattern: /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g, replacement: '[REDACTED_TOKEN]' },
  // Slack tokens
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: '[REDACTED_TOKEN]' },
  // Query / env assignments such as token=..., api_key=..., api-key=..., secret=..., password=...
  {
    pattern: /\b(api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password|secret|token)\s*([:=])\s*(["']?)[^\s,;'"&)]+\3/gi,
    replacement: '$1$2[REDACTED]',
  },
];

/**
 * Redact API keys, bearer headers, and token/password query parameters before
 * storing or displaying Incident Timeline messages or audit summaries.
 */
export function scrubIncidentText(text: string): string {
  let scrubbed = text;
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, replacement);
  }
  return scrubbed;
}
