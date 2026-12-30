/**
 * Human-intent formatters for default dashboard surfaces (I-08).
 *
 * Raw tool names (`read_file 21-settings-hooks.png`), compressed fleet tallies
 * (`1c 1/0/0 · 5715384 checks`), and full 40-character git SHAs add decoding
 * overhead on summary cards. These helpers translate them into concise English
 * and compact tabular figures while keeping details available on drill-down.
 */

const TOOL_VERB_MAP: Readonly<Record<string, string>> = {
  read_file: 'Inspecting',
  read: 'Inspecting',
  view_file: 'Inspecting',
  edit_file: 'Editing',
  edit: 'Editing',
  multiedit: 'Editing',
  write_file: 'Writing',
  write: 'Writing',
  run_command: 'Running command',
  bash: 'Running command',
  shell: 'Running command',
  grep: 'Searching',
  glob: 'Searching',
  search: 'Searching',
  list_dir: 'Listing',
  ls: 'Listing',
  search_web: 'Searching web',
  websearch: 'Searching web',
  web_fetch: 'Fetching',
  webfetch: 'Fetching',
  invoke_subagent: 'Delegating to',
  agent: 'Delegating to',
  task: 'Delegating to',
};

function formatOneDecimalTrimmed(value: number): string {
  const fixed = value.toFixed(1);
  return fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed;
}

/**
 * Format large counts compactly for tabular slots (for example,
 * `5715384` -> `'5.7M'`, `1200` -> `'1.2K'`, `1000` -> `'1K'`).
 */
export function humanizeCompactNumber(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  if (abs < 1_000) return `${sign}${Math.round(abs)}`;
  if (abs < 1_000_000) return `${sign}${formatOneDecimalTrimmed(abs / 1_000)}K`;
  if (abs < 1_000_000_000) return `${sign}${formatOneDecimalTrimmed(abs / 1_000_000)}M`;
  return `${sign}${formatOneDecimalTrimmed(abs / 1_000_000_000)}B`;
}

function simplifyTargetArg(arg: string): string {
  const trimmed = arg.trim();
  if (!trimmed) return '';
  // Collapse deeply nested absolute paths to their basename so cards stay legible.
  const segments = trimmed.split('/').filter(Boolean);
  if (trimmed.startsWith('/') && segments.length >= 3) {
    return segments[segments.length - 1];
  }
  return trimmed;
}

/**
 * Convert a raw tool-call string into readable intent prose (for example,
 * `'read_file 21-settings-hooks.png'` -> `'Inspecting 21-settings-hooks.png'`).
 */
export function humanizeToolCall(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'Working';

  const firstSpace = trimmed.search(/\s/);
  const toolToken = firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace);
  const rest = firstSpace === -1 ? '' : trimmed.slice(firstSpace + 1).trim();
  const mappedVerb = TOOL_VERB_MAP[toolToken.toLowerCase()];

  if (mappedVerb) {
    const target = simplifyTargetArg(rest);
    return target ? `${mappedVerb} ${target}` : mappedVerb;
  }

  // Fallback: replace snake_case tool tokens without discarding context.
  const readableTool = toolToken.replace(/_/g, ' ');
  const sentenceTool = readableTool.charAt(0).toUpperCase() + readableTool.slice(1);
  return rest ? `${sentenceTool} ${rest}` : sentenceTool;
}

/**
 * Convert terse child/check summaries into readable prose (for example,
 * `'1c 1/0/0 · 5715384 checks'` -> `'1 child (1 waiting) · 5.7M checks'`).
 */
export function humanizeCheckSummary(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';

  let result = trimmed.replace(
    /\b(\d+)c\s+(\d+)\/(\d+)\/(\d+)\b/g,
    (_match, childrenStr: string, waitingStr: string, runningStr: string, failedStr: string) => {
      const children = Number(childrenStr);
      const waiting = Number(waitingStr);
      const running = Number(runningStr);
      const failed = Number(failedStr);
      const noun = children === 1 ? 'child' : 'children';
      const states: string[] = [];
      if (waiting > 0) states.push(`${waiting} waiting`);
      if (running > 0) states.push(`${running} running`);
      if (failed > 0) states.push(`${failed} failed`);
      return states.length > 0
        ? `${children} ${noun} (${states.join(', ')})`
        : `${children} ${noun}`;
    },
  );

  result = result.replace(/\b(\d+)\s+(checks?)\b/gi, (_match, countStr: string) => {
    const count = Number(countStr);
    const noun = count === 1 ? 'check' : 'checks';
    return `${humanizeCompactNumber(count)} ${noun}`;
  });

  return result;
}

/** Truncate a git commit SHA to its canonical 7-character short form. */
export function formatShortSha(sha: string): string {
  const trimmed = sha.trim();
  if (!trimmed) return '';
  return trimmed.slice(0, 7);
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Map an elapsed duration in milliseconds to a coarse triage age bucket. */
export function formatAgeBucketLabel(ageMs: number): string {
  const safeAge = Number.isFinite(ageMs) && ageMs > 0 ? ageMs : 0;
  if (safeAge < 15 * MINUTE_MS) return '<15m';
  if (safeAge < HOUR_MS) return '1h';
  if (safeAge < DAY_MS) return 'Today';
  if (safeAge < 2 * DAY_MS) return 'Yesterday';
  if (safeAge < 7 * DAY_MS) return 'This week';
  return 'Older';
}
