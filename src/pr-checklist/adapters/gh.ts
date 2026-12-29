// PR Checklist Contract — GitHub command adapter (P3).
//
// Pure string→struct extraction of the PR body and base ref from a raw
// `gh pr create …` invocation. The local hook (pr-workflow-gate.sh) forwards the
// raw command via `--from-command`; keeping the fragile shell-flag parsing here
// (not in bash) turns hook integration into pure-function tests (boundary-critic).
//
// The body is only *statically* verifiable when it is a literal `--body`/`-b`
// string, a `--body-file`/`-F` path that is a real file, or a `cat` heredoc
// substitution (`--body "$(cat <<'EOF' … EOF)"`, resolved by a pre-pass over the
// raw command — see `resolveHeredocBodies`). `--fill`/`--fill-*`, a missing body
// flag, `--body-file -` (stdin), and any other shell expansion (`$(…)`,
// backticks, `${…}`) are **unverifiable**. The first two set `templateRequired`
// so the CLI can still fail them when the repo ships a marker template; the rest
// are only reported as attest-unverified (printed, never a silent pass).

import { randomBytes } from 'node:crypto';

/** What the raw command yields for the body. */
export type GhBodySource =
  | { kind: 'file'; path: string }
  | { kind: 'inline'; text: string }
  | {
      kind: 'unverifiable';
      reason: string;
      /**
       * True when the body is one gh builds itself (`--fill*`) or that the command
       * does not provide at all. Such a body can never contain the template's
       * checklist, so the caller should fail it when the repo template declares
       * markers (rather than merely noting it as unverified).
       */
      templateRequired?: boolean;
    };

export interface GhExtract {
  /** Explicit `--base`/`-B` ref, or null (caller defaults, e.g. to `main`). */
  base: string | null;
  /** Explicit `--repo`/`-R` target (`owner/repo`), or null (gh infers it from the cwd). */
  repo: string | null;
  /** Literal `--title`/`-t` value, or null when absent or containing `$` or a backtick (a possible expansion — not checkable). */
  title: string | null;
  bodySource: GhBodySource;
}

/** Shell control tokens that end the `gh pr create` argument run. */
const CONTROL = new Set(['&&', '||', '|', ';', '&', '>', '>>', '<', '|&']);

/** A value carries a shell expansion we cannot resolve statically. */
function hasExpansion(value: string): boolean {
  return /\$\(|`|\$\{/.test(value);
}


/**
 * `--body|-b` (plain or `=`-joined) followed by a `$(cat <<DELIM` opener, with
 * or without an enclosing double quote. Group 1 = flag + separator, 2 = opening
 * quote, 3 = `-` (tab-stripping `<<-`), 4/5/6 = single-quoted / double-quoted /
 * bare delimiter. The opener must end at a newline: anything else after the
 * delimiter (a pipe, extra args) is not a plain `cat` of the heredoc.
 */
const HEREDOC_OPENER =
  /(?<![\w-])(--body=|--body[ \t]+|-b=|-b[ \t]+)(")?\$\([ \t]*cat[ \t]+<<(-)?[ \t]*(?:'([A-Za-z_][\w.-]*)'|"([A-Za-z_][\w.-]*)"|([A-Za-z_][\w.-]*))[ \t]*\r?\n/g;

/**
 * Pre-pass over the RAW command (before `tokenize`, which mis-splits on a `"` or
 * an unbalanced `)` inside heredoc text): replace each statically resolvable
 * `--body "$(cat <<'EOF' … EOF)"` after `gh pr create` with a single-quoted
 * placeholder token and return the literal heredoc text keyed by that
 * placeholder. Anything that is not exactly a `cat` heredoc with a terminator
 * line and the closing `)` is left untouched (it then stays unverifiable). The
 * text is only ever parsed for checklist marker rows — never executed or echoed.
 */
function resolveHeredocBodies(command: string): { command: string; bodies: Map<string, string> } {
  const bodies = new Map<string, string>();
  // Per-call nonce: a literal `--body <placeholder>` typed by the author must not
  // be able to alias a heredoc the pre-pass replaced.
  const nonce = randomBytes(8).toString('hex');
  const start = command.search(/\bgh\s+pr\s+create\b/);
  if (start < 0) return { command, bodies };

  let out = command.slice(0, start);
  let pos = start;
  HEREDOC_OPENER.lastIndex = start;
  let m: RegExpExecArray | null;
  while ((m = HEREDOC_OPENER.exec(command)) !== null) {
    const delim = m[4] ?? m[5] ?? m[6];
    const stripTabs = m[3] === '-';
    const bodyStart = m.index + m[0].length;

    // Find the terminator line (exact match; `<<-` ignores leading tabs).
    let lineStart = bodyStart;
    let terminatorStart = -1;
    let terminatorEnd = -1;
    while (lineStart <= command.length) {
      const nl = command.indexOf('\n', lineStart);
      const lineEnd = nl < 0 ? command.length : nl;
      let line = command.slice(lineStart, lineEnd).replace(/\r$/, '');
      if (stripTabs) line = line.replace(/^\t+/, '');
      if (line === delim) {
        terminatorStart = lineStart;
        terminatorEnd = lineEnd;
        break;
      }
      if (nl < 0) break;
      lineStart = nl + 1;
    }
    // No terminator anywhere after this opener means none exists for any later
    // opener either — stop (also keeps adversarial input linear).
    if (terminatorStart < 0) break;

    // After the terminator: the substitution's closing `)` (and `"` if opened).
    const close = /^\s*\)/.exec(command.slice(terminatorEnd));
    if (!close) continue;
    let end = terminatorEnd + close[0].length;
    if (m[2]) {
      if (command[end] !== '"') continue;
      end += 1;
    }

    const text = command.slice(bodyStart, terminatorStart).replace(/\r?\n$/, '');
    const placeholder = `__KOOKR_HEREDOC_${nonce}_${bodies.size}__`;
    bodies.set(placeholder, text);
    out += `${command.slice(pos, m.index)}${m[1]}'${placeholder}'`;
    pos = end;
    HEREDOC_OPENER.lastIndex = end;
  }
  return { command: out + command.slice(pos), bodies };
}

/**
 * Split a command line into tokens, honoring single/double quotes. Unquoted
 * shell-control operators become their own tokens. Command substitutions are
 * preserved verbatim inside a token so `hasExpansion` can flag them (we do not
 * try to evaluate them).
 */
export function tokenize(command: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let has = false; // current token has content (even if empty-quoted)
  let quote: '"' | "'" | null = null;

  const push = () => {
    if (has) tokens.push(cur);
    cur = '';
    has = false;
  };

  for (let i = 0; i < command.length; i += 1) {
    const c = command[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (quote === '"' && c === '\\' && '"\\$`'.includes(command[i + 1] ?? '')) {
        // Inside double quotes a backslash escapes only these four characters; keep
        // an escaped `"` from ending the string (it would leak body text into args).
        cur += command[i + 1];
        i += 1;
      } else cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      has = true;
      continue;
    }
    if (c === '\\' && i + 1 < command.length) {
      cur += command[i + 1];
      has = true;
      i += 1;
      continue;
    }
    // Keep an unquoted `$(…)` substitution whole (balanced parens) so inner
    // spaces don't split it — `hasExpansion` still flags it downstream.
    if (c === '$' && command[i + 1] === '(') {
      let depth = 0;
      let j = i;
      for (; j < command.length; j += 1) {
        if (command[j] === '(') depth += 1;
        else if (command[j] === ')') {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      cur += command.slice(i, j + 1);
      has = true;
      i = j;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      push();
      continue;
    }
    // Two-char operators.
    const two = command.slice(i, i + 2);
    if (['&&', '||', '>>', '|&'].includes(two)) {
      push();
      tokens.push(two);
      i += 1;
      continue;
    }
    if (c === '|' || c === ';' || c === '&' || c === '>' || c === '<') {
      push();
      tokens.push(c);
      continue;
    }
    cur += c;
    has = true;
  }
  push();
  return tokens;
}

/**
 * Return the argument tokens of the first `gh pr create` invocation, or null if
 * the command is not a `gh pr create`. Stops at the first shell-control token so
 * a trailing `&& …` / `| …` does not leak into the args.
 */
function ghPrCreateArgs(tokens: string[]): string[] | null {
  for (let i = 0; i + 2 < tokens.length + 1; i += 1) {
    if (tokens[i] === 'gh' && tokens[i + 1] === 'pr' && tokens[i + 2] === 'create') {
      const args: string[] = [];
      for (let j = i + 3; j < tokens.length; j += 1) {
        if (CONTROL.has(tokens[j])) break;
        args.push(tokens[j]);
      }
      return args;
    }
  }
  return null;
}

/**
 * The `--repo`/`-R` target as a bare `owner/repo`, or null when it is absent,
 * given more than once (gh would use the last; we refuse to guess), carries a
 * shell expansion, or is not a recognisable repo reference. Accepts gh's
 * `[HOST/]OWNER/REPO` and URL forms by dropping the host. Callers treat null as
 * "unknown target", never as "foreign".
 */
function repoTarget(args: string[]): string | null {
  const values: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--repo' || a === '-R') values.push(args[i + 1] ?? '');
    else if (a.startsWith('--repo=')) values.push(a.slice('--repo='.length));
    else if (a.startsWith('-R=')) values.push(a.slice('-R='.length));
    else if (a.startsWith('-R') && !a.startsWith('--')) values.push(a.slice(2));
  }
  if (values.length !== 1 || hasExpansion(values[0])) return null;
  const cleaned = values[0]
    .replace(/^(?:https?|ssh|git):\/\//i, '')
    .replace(/^[^/@\s]+@/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  const segments = cleaned.split('/');
  const slug = segments.length === 3 ? segments.slice(1) : segments;
  if (slug.length !== 2 || !slug.every((s) => /^[A-Za-z0-9_.-]+$/.test(s))) return null;
  return slug.join('/');
}

/** Collect all values of `--long` / `-s` (plain, `=`, or attached short form). Stops at `--`. */
function flagValues(args: string[], long: string, short: string): { values: string[]; expanded: boolean } {
  const values: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--') break;
    if (a === long || a === short) {
      values.push(args[i + 1] ?? '');
      i += 1;
    } else if (a.startsWith(`${long}=`)) {
      values.push(a.slice(long.length + 1));
    } else if (a.startsWith(`${short}=`)) {
      values.push(a.slice(short.length + 1));
    } else if (a.startsWith(short) && !a.startsWith('--')) {
      values.push(a.slice(short.length));
    }
  }
  return { values, expanded: values.some(hasExpansion) };
}

function hasFlag(args: string[], names: string[]): boolean {
  for (const a of args) {
    if (a === '--') break;
    if (names.some((n) => a === n || a.startsWith(`${n}=`))) return true;
  }
  return false;
}

/**
 * Extract base + body source from a raw `gh pr create …` command. Returns null
 * only when the command is not a `gh pr create` at all (caller: no-op).
 */
export function extractFromGhCommand(rawCommand: string): GhExtract | null {
  const { command, bodies } = resolveHeredocBodies(rawCommand);
  const args = ghPrCreateArgs(tokenize(command));
  if (args === null) return null;

  // gh (pflag) uses the LAST occurrence of repeated flags; refuse to guess so a
  // clean first value can never mask a different submitted value (#4670).
  const baseFlag = flagValues(args, '--base', '-B');
  const base = baseFlag.values.length === 1 && !baseFlag.expanded ? baseFlag.values[0]! : null;
  const repo = repoTarget(args);
  // Any `$` or backtick may be something the shell expands (`--title "$TITLE"`,
  // `` `git log -1 --format=%s` ``); the text on the command is then not the
  // real title, so it is not checked at all.
  // gh keeps the LAST of a repeated --title; we refuse to guess (as for -R).
  const titleFlag = flagValues(args, '--title', '-t');
  const title =
    titleFlag.values.length !== 1 || /[$`]/.test(titleFlag.values[0]!) ? null : titleFlag.values[0]!;

  const file = flagValues(args, '--body-file', '-F');
  const body = flagValues(args, '--body', '-b');
  if (file.values.length > 0 && body.values.length > 0) {
    return {
      base,
      repo,
      title,
      bodySource: {
        kind: 'unverifiable',
        reason: 'both --body/-b and --body-file/-F supplied (ambiguous)',
        templateRequired: true,
      },
    };
  }
  if (file.values.length > 1) {
    return {
      base,
      repo,
      title,
      bodySource: {
        kind: 'unverifiable',
        reason: 'repeated --body-file/-F flag (ambiguous)',
        templateRequired: true,
      },
    };
  }
  if (body.values.length > 1) {
    return {
      base,
      repo,
      title,
      bodySource: {
        kind: 'unverifiable',
        reason: 'repeated --body/-b flag (ambiguous)',
        templateRequired: true,
      },
    };
  }

  if (file.values.length === 1) {
    const fileValue = file.values[0]!;
    if (fileValue === '-') {
      return { base, repo, title, bodySource: { kind: 'unverifiable', reason: '--body-file -: body read from stdin' } };
    }
    if (file.expanded) {
      return { base, repo, title, bodySource: { kind: 'unverifiable', reason: '--body-file path contains a shell expansion' } };
    }
    return { base, repo, title, bodySource: { kind: 'file', path: fileValue } };
  }

  if (body.values.length === 1) {
    const bodyValue = body.values[0]!;
    const heredoc = bodies.get(bodyValue);
    if (heredoc !== undefined) return { base, repo, title, bodySource: { kind: 'inline', text: heredoc } };
    if (body.expanded) {
      return { base, repo, title, bodySource: { kind: 'unverifiable', reason: '--body contains a shell expansion ($(…)/`…`)' } };
    }
    return { base, repo, title, bodySource: { kind: 'inline', text: bodyValue } };
  }

  // gh derives the body itself (commit messages) — it can never carry the repo
  // template's checklist, so the caller fails it when a marker template exists.
  if (hasFlag(args, ['--fill', '--fill-first', '--fill-verbose'])) {
    return {
      base,
      repo,
      title,
      bodySource: { kind: 'unverifiable', reason: '--fill: body generated by gh from commits', templateRequired: true },
    };
  }

  // --web hands the body to the GitHub UI, which prefills the template itself.
  if (hasFlag(args, ['--web', '-w'])) {
    return { base, repo, title, bodySource: { kind: 'unverifiable', reason: '--web: body composed in the browser' } };
  }

  // No body flag: gh opens an editor / infers — the checklist cannot be on the command.
  return {
    base,
    repo,
    title,
    bodySource: {
      kind: 'unverifiable',
      reason: 'no --body/--body-file/--fill: body not on the command line',
      templateRequired: true,
    },
  };
}
