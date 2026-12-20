/**
 * Guard for the "ship finished features switched on" rule (issue #3936).
 *
 * A finished feature ships on by default. A switch that defaults to off is
 * allowed only when turning the feature on is hard to undo or reaches outside
 * the host, and then its row in `docs/reference/environment-variables.md`
 * says which reason applies, with a fixed phrase this guard can find:
 *
 *   Off by default: deletes or migrates data …
 *   Off by default: spends money …
 *   Off by default: sends data to a third party …
 *   Off by default: needs a credential or service …
 *
 * The guard reads every four-column table row of that document, decides
 * whether the row documents a feature switch whose default is off (see
 * `hasOffDefault` for how far that reaches: boolean switches, not rows that
 * carry a key, URL, number or list), and fails
 * on such a row unless it carries the phrase or is one of the switches that
 * were already off when the rule was written (`GRANDFATHERED_DEFAULT_OFF`).
 * Kill switches (settings that turn something off, or dry-run knobs) are
 * never flagged: the rule allows them.
 */

export const DEFAULT_ON_DOC_FILE = 'docs/reference/environment-variables.md';

/** The one-line reason of rule 2: a fixed phrase naming one of its four cases. */
export const OFF_BY_DEFAULT_REASON =
  /\boff by default:\s*(?:deletes or migrates data|spends money|sends (?:data |something )?to a third party|needs a credential or service)/i;

/**
 * Feature switches that were already off by default when the rule landed
 * (16 Nov 2026). Issue #3937 turned the finished ones on; those left here stay
 * off for a reason recorded in its pull request (#3945). The last group was
 * already off too; the wider check of issue #3942 is what first recognised
 * them as switches. Do not add names here for a new switch: it ships on, or
 * its row says why not.
 * Removing a name once its switch is on (or has its reason) is welcome; a name
 * whose row is no longer off by default is reported as stale, not as a failure.
 */
export const GRANDFATHERED_DEFAULT_OFF: ReadonlySet<string> = new Set([
  'KOOKR_ALLOW_NON_LOOPBACK',
  'KOOKR_ALLOW_WEAK_API_TOKEN',
  'KOOKR_EMISSION_OVERRIDE_SECRET',
  'KOOKR_LOG_TASK_SAVE_METRICS',
  'KOOKR_TERMINAL_ATTACH_FULL_RING',
  'KOOKR_TERMINAL_ATTACH_ALWAYS_HISTORY',
  'KOOKR_OPENCODE_ENABLED',
  'KOOKR_OPENCODE_FAST_BOOT',
  'KOOKR_OPENCODE_CONTAINERS',
  'KOOKR_HERMES_FLEET',
  'KOOKR_HERMES_DELEGATION',
  'KOOKR_PLUGIN_AUTO_UPDATE',
  'KOOKR_BYPASS_ALL_PERMISSIONS',
  'KOOKR_SPAWN_AUTO_IDEMPOTENCY',
  'KOOKR_VERIFY_FLAKY_RERUN',
  'KOOKR_TERMINAL_HOST',
  'KOOKR_CONTEXT_ADVISORY_ENABLED',
  'KOOKR_REMOTE_CHAT_ALLOW_CODEX',
  'KOOKR_HOSTED_RELAY_ENABLED',
  'KOOKR_STT',
  'KOOKR_STT_CORPUS',
  'KOOKR_TTS',
  'KOOKR_LUCY_EARS',
  'KOOKR_ALERT_CPU_PERCENT',
  'KOOKR_ALERT_MEMORY_PERCENT',
  'KOOKR_ALERT_EVENT_LOOP_DELAY_MS',
  'KOOKR_MAX_HOST_LOAD_PER_CPU',
  'KOOKR_FINDING_REVIEW_ENABLED',
  'KOOKR_FINDING_REVIEW_SAMPLER_ENABLED',
  // Recognised by the wider check of issue #3942: safety overrides and
  // acknowledgements.
  'KOOKR_OPENCODE_ALLOW_ANY_VERSION',
  'KOOKR_WEBHOOK_ALLOW_PRIVATE',
  'KOOKR_HOSTED_RELAY_OPS_GATES_MET',
  'KOOKR_RELAY_ALLOW_INSECURE_BIND',
]);

export interface EnvVarRow {
  name: string;
  defaultValue: string;
  accepted: string;
  effect: string;
  /** 1-based line number in the document. */
  line: number;
}

export interface DefaultOnIssue {
  name: string;
  line: number;
  defaultValue: string;
}

export interface DefaultOnResult {
  /** Rows read from the document. */
  checked: number;
  /** Off-by-default feature switches with no reason and no grandfathering. */
  issues: DefaultOnIssue[];
  /** Grandfathered names whose row is gone or no longer off by default. */
  stale: string[];
}

/**
 * Split a markdown table row into cells, honouring `\|` escapes. Returns the
 * cells between the outer pipes.
 */
function splitRow(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && line[i + 1] === '|') {
      current += '|';
      i++;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  // Drop the empty strings before the first pipe and after the last one.
  return cells.slice(1, -1);
}

/** Every `| \`KOOKR_X\` | default | accepted | effect |` row of the document. */
export function parseEnvVarRows(markdown: string): EnvVarRow[] {
  const rows: EnvVarRow[] = [];
  markdown.split('\n').forEach((line, index) => {
    if (!line.startsWith('| `KOOKR_')) return;
    const cells = splitRow(line);
    if (cells.length !== 4) return;
    const match = cells[0].match(/^`(KOOKR_[A-Z0-9_]+)`$/);
    if (!match) return;
    rows.push({
      name: match[1],
      defaultValue: cells[1],
      accepted: cells[2],
      effect: cells[3],
      line: index + 1,
    });
  });
  return rows;
}

function normalize(cell: string): string {
  return cell.replace(/[`*]/g, '').trim().toLowerCase();
}

/**
 * A kill switch turns something off (`*_DISABLED`, `KOOKR_DISABLE_*`,
 * "`true` to halt") or makes it act less (`*_DRY_RUN`). The rule allows these.
 */
export function isKillSwitch(row: EnvVarRow): boolean {
  if (/(^KOOKR_DISABLE_|_DISABLE_|_DISABLED?$|_DRY_RUN$)/.test(row.name)) return true;
  const accepted = normalize(row.accepted);
  return /\bto (disable|halt|suppress)\b/.test(accepted) && !/\bto enable\b/.test(accepted);
}

/**
 * A default cell that leaves the variable unset: `unset`, `not set` or `0`
 * (but not a number such as `0.5` or `00`).
 */
const UNSET_DEFAULT = /^(unset|not set|0(?![\d.]))\b/;

/** Values that turn a boolean switch on. */
const TRUTHY_VALUES: ReadonlySet<string> = new Set(['1', 'true', 'yes', 'on']);

/** Values that turn a boolean switch off. */
const FALSY_VALUES: ReadonlySet<string> = new Set(['0', 'false', 'no', 'off']);

/** Accepted-values words that name a boolean switch without listing literals. */
const BOOLEAN_KEYWORDS: ReadonlySet<string> = new Set(['boolean', 'bool']);

/**
 * True when the accepted-values cell describes a boolean on/off switch and
 * includes a way to turn it on.
 *
 * Accepts truthy-only cells (`` `1` ``, `` `1` / `true` / `yes` ``), full
 * boolean pairs (`` `on` / `off` ``, `` `true` / `false` ``, `` `1` / `0` ``,
 * `` `yes` / `no` ``), or `boolean`/`bool`. Rejects disable-only cells such as
 * `` `0` `` or `` `false` / `off` `` so default-on kill switches are not read
 * as off-by-default features.
 */
function acceptsBooleanSwitchValues(accepted: string): boolean {
  const tokens = normalize(accepted)
    .replace(/\.$/, '')
    .split(/\s*(?:[/,|]|\bor\b)\s*/)
    .filter((token) => token !== '');
  if (tokens.length === 0) return false;
  const allBoolean = tokens.every(
    (token) => TRUTHY_VALUES.has(token) || FALSY_VALUES.has(token) || BOOLEAN_KEYWORDS.has(token),
  );
  const canTurnOn = tokens.some(
    (token) => TRUTHY_VALUES.has(token) || BOOLEAN_KEYWORDS.has(token),
  );
  return allBoolean && canTurnOn;
}

/**
 * Matches an accepted-values cell that pairs a truthy boolean token with
 * enabling wording, such as `` `1` to enable ``, `` `true` enables ``,
 * `` `1`/`true` to opt in ``, or `` `1` = on ``. Requiring a boolean token
 * keeps value-carrying cells (such as "Comma-separated provider tags to enable")
 * from being mistaken for an on/off switch.
 */
const TRUTHY_ENABLE_PHRASE =
  /(?<![\d.])\b(?:1|true|yes|on)(?:\s+(?:to enable|enables?|to opt in)\b|\s*=\s*on\b)/;

/**
 * Matches an accepted-values cell that indicates a boolean or presence switch
 * when paired with an Effect starting with "Opt-in" — even when the cell also
 * carries prose such as `` `true` / `false` (case-insensitive) ``,
 * ``Set to `1` ``, or `Any non-empty value`. Keeps list-valued and numeric
 * configuration rows out of the opt-in check.
 */
const OPT_IN_SWITCH_ACCEPTED =
  /(?<![\d.])\b(?:1|true|yes|on|boolean|bool)\b(?![\d.])|\bany non-empty value\b/;

/**
 * True when the row's default leaves a feature switch off.
 *
 * Only rows that are actually switches (or explicitly declare `(off)` /
 * `(disabled)` in the Default cell) are treated as off by default. With a bare
 * `unset`, `not set`, or `0` default, a row counts as an off switch only when
 * it is named as a switch (`*_ENABLED`, `KOOKR_ENABLE_*`), its accepted values
 * are boolean switch values (`on`/`off`, `true`/`false`, `1`/`0`, `yes`/`no`,
 * `boolean`, or truthy-only variants), its Effect starts with "Opt-in" while
 * its accepted values name a boolean literal or presence flag ("any non-empty
 * value"), or its accepted values pair a truthy boolean literal with enabling
 * wording ("`1` to enable", "`1` = on").
 *
 * Value-carrying configuration rows (an API key, token, URL, ID, numeric cap,
 * or list such as a comma-separated provider list) are never flagged solely
 * because their Default is `unset` and their Effect starts with "Opt-in" or
 * says "Enables".
 */
export function hasOffDefault(row: EnvVarRow): boolean {
  const def = normalize(row.defaultValue);
  if (/^(off|disabled|false)\b/.test(def)) return true;
  if (/^(unset|not set|0(?![\d.]))\s*\([^)]*\b(off|disabled)\b[^)]*\)/.test(def)) return true;
  if (/^(unset|not set)\s*\(\s*(?:treated as\s+|defaults? to\s+)?(?:on|enabled|true)(?:\s+by default)?\s*\)/.test(def)) return false;
  if (!UNSET_DEFAULT.test(def)) return false;
  if (/^unset\b|^not set\b/.test(def) && /(^KOOKR_ENABLE_|_ENABLED$)/.test(row.name)) return true;
  if (acceptsBooleanSwitchValues(row.accepted)) return true;
  const accepted = normalize(row.accepted);
  if (/^opt[- ]in\b/.test(normalize(row.effect)) && OPT_IN_SWITCH_ACCEPTED.test(accepted)) return true;
  // A bare unset or `0` default is off when a truthy boolean accepted value turns it on.
  return TRUTHY_ENABLE_PHRASE.test(accepted);
}

/** A documented feature switch whose default is off. */
export function isDefaultOffFeatureSwitch(row: EnvVarRow): boolean {
  return hasOffDefault(row) && !isKillSwitch(row);
}

export function checkDefaultOn(
  markdown: string,
  grandfathered: ReadonlySet<string> = GRANDFATHERED_DEFAULT_OFF,
): DefaultOnResult {
  const rows = parseEnvVarRows(markdown);
  const issues: DefaultOnIssue[] = [];
  const offNames = new Set<string>();
  for (const row of rows) {
    if (!isDefaultOffFeatureSwitch(row)) continue;
    offNames.add(row.name);
    if (OFF_BY_DEFAULT_REASON.test(row.effect)) continue;
    if (grandfathered.has(row.name)) continue;
    issues.push({ name: row.name, line: row.line, defaultValue: row.defaultValue });
  }
  const stale = [...grandfathered].filter((name) => !offNames.has(name)).sort();
  return { checked: rows.length, issues, stale };
}

export function formatDefaultOnIssues(result: DefaultOnResult, docFile = DEFAULT_ON_DOC_FILE): string {
  const lines = [
    `${result.issues.length} feature switch(es) in ${docFile} default to off without saying why:`,
    ...result.issues.map((issue) => `  - ${issue.name} (line ${issue.line}, default: ${issue.defaultValue})`),
    '',
    'A finished feature ships switched on (CLAUDE.md, issue #3936). Either make the',
    'default on and keep the variable as a kill switch, or, when turning it on is hard',
    'to undo or reaches outside the host, add one of these phrases to the Effect cell:',
    '  Off by default: deletes or migrates data …',
    '  Off by default: spends money …',
    '  Off by default: sends data to a third party …',
    '  Off by default: needs a credential or service …',
  ];
  return lines.join('\n');
}
