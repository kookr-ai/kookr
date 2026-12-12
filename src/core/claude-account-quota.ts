/**
 * Per-account "out of quota" state for automatic Claude account failover
 * (issues #4240, #4233). Pure: no I/O, no clock reads; callers pass the time.
 *
 * When the account a task runs on reports a usage limit, Kookr marks that
 * account out of quota until the limit resets. Failover then skips it as a
 * target, and a task moved off it is moved back once it has reset.
 *
 * The reset time comes from the first-party `stop_failure`'s own message
 * ("You've hit your limit · resets 3pm"). Reading it only dates a pause the
 * first-party error already caused; it is never a trigger by itself. When the
 * message has no time we can read with confidence, the account is held for
 * {@link DEFAULT_OUT_OF_QUOTA_MS} (the length of Claude's 5-hour window).
 */

export const DEFAULT_OUT_OF_QUOTA_MS = 5 * 60 * 60_000;
/** A reset further out than this is not trusted (a mis-parse); the default applies. */
const MAX_PARSED_RESET_MS = 8 * 24 * 60 * 60_000;

export interface OutOfQuotaEntry {
  /** ISO time the account was first marked in this stretch. */
  since: string;
  /** ISO time the account is expected to have quota again. */
  until: string;
}

export interface ClaudeAccountQuotaState {
  version: 1;
  accounts: Record<string, OutOfQuotaEntry>;
}

export function emptyClaudeAccountQuotaState(): ClaudeAccountQuotaState {
  return { version: 1, accounts: {} };
}

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

/**
 * Read a reset time out of Claude Code's limit message, such as
 * "You've hit your 5-hour limit · resets 3pm", "resets 3:15pm" or
 * "resets Mon 9am". Times are read in the host's time zone: a message that
 * names a different zone, a date, or anything else we do not recognise yields
 * undefined, and the caller falls back to the default hold.
 */
export function parseUsageLimitResetMs(
  message: string,
  nowMs: number,
  hostTimeZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone,
): number | undefined {
  const match = /resets?\s+(?:(sun|mon|tue|wed|thu|fri|sat)[a-z]*\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b\s*(?:\(([^)]+)\))?/i.exec(message);
  if (!match) return undefined;
  const [, dayWord, hourText, minuteText, meridiem, zone] = match;
  if (zone !== undefined && zone.trim() !== hostTimeZone) return undefined;
  const hour12 = Number(hourText);
  const minute = minuteText === undefined ? 0 : Number(minuteText);
  if (hour12 < 1 || hour12 > 12 || minute > 59) return undefined;
  const hour = (hour12 % 12) + (meridiem!.toLowerCase() === 'pm' ? 12 : 0);

  const now = new Date(nowMs);
  const at = new Date(nowMs);
  at.setHours(hour, minute, 0, 0);
  if (dayWord !== undefined) {
    const target = DAYS.indexOf(dayWord.slice(0, 3).toLowerCase() as (typeof DAYS)[number]);
    const ahead = (target - now.getDay() + 7) % 7;
    at.setDate(at.getDate() + ahead);
    if (at.getTime() <= nowMs) {
      at.setDate(at.getDate() + 7);
    }
  } else if (at.getTime() <= nowMs) {
    at.setDate(at.getDate() + 1);
  }
  const resetMs = at.getTime();
  return resetMs > nowMs && resetMs - nowMs <= MAX_PARSED_RESET_MS ? resetMs : undefined;
}

/**
 * Mark `account` out of quota until `resetMs` (or the default hold when it is
 * unknown). A later mark never shortens an existing hold.
 */
export function markOutOfQuota(
  state: ClaudeAccountQuotaState,
  account: string,
  nowMs: number,
  resetMs?: number,
): ClaudeAccountQuotaState {
  const untilMs = resetMs !== undefined && resetMs > nowMs ? resetMs : nowMs + DEFAULT_OUT_OF_QUOTA_MS;
  const existing = state.accounts[account];
  const existingUntil = existing === undefined ? 0 : Date.parse(existing.until);
  const active = Number.isFinite(existingUntil) && existingUntil > nowMs;
  const next: OutOfQuotaEntry = {
    since: active && existing ? existing.since : new Date(nowMs).toISOString(),
    until: new Date(active ? Math.max(existingUntil, untilMs) : untilMs).toISOString(),
  };
  return { ...state, accounts: { ...state.accounts, [account]: next } };
}

/** Forget an account's out-of-quota mark (a successful test, or its removal). */
export function clearOutOfQuota(state: ClaudeAccountQuotaState, account: string): ClaudeAccountQuotaState {
  if (!(account in state.accounts)) return state;
  const { [account]: _gone, ...rest } = state.accounts;
  return { ...state, accounts: rest };
}

export function isOutOfQuota(state: ClaudeAccountQuotaState, account: string, nowMs: number): boolean {
  const entry = state.accounts[account];
  return entry !== undefined && Date.parse(entry.until) > nowMs;
}

/** Names of the accounts that are out of quota at `nowMs`. */
export function outOfQuotaAccounts(state: ClaudeAccountQuotaState, nowMs: number): string[] {
  return Object.keys(state.accounts).filter((name) => isOutOfQuota(state, name, nowMs));
}

/** Parse a persisted state file body; anything malformed yields the empty state. */
export function parseClaudeAccountQuotaState(raw: unknown): ClaudeAccountQuotaState {
  const out = emptyClaudeAccountQuotaState();
  if (typeof raw !== 'object' || raw === null) return out;
  const accounts = (raw as { accounts?: unknown }).accounts;
  if (typeof accounts !== 'object' || accounts === null) return out;
  for (const [name, entry] of Object.entries(accounts)) {
    const e = entry as Partial<OutOfQuotaEntry> | null;
    if (e && typeof e.since === 'string' && typeof e.until === 'string' && Number.isFinite(Date.parse(e.until))) {
      out.accounts[name] = { since: e.since, until: e.until };
    }
  }
  return out;
}
