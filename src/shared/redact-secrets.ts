/**
 * Best-effort secret scrubbing for short, user/agent-authored free text that
 * gets broadcast to dashboard clients (task feedback notes, agent signal notes,
 * projected activity events).
 *
 * This matches a FIXED set of known token/credential prefixes, key-value
 * credential snippets, and PEM blocks.
 * It does NOT detect bare passwords, env-var values, or unknown credential
 * formats — treat it as a guardrail, not a guarantee. Callers that handle
 * higher-risk input should prefer an enum/structured field over free text.
 */
/**
 * Prefixed token and credential patterns shared across all redaction surfaces
 * (free-text dashboard notes, `/api/health` fatal error messages, external LLM
 * review inputs). Kept separate from header/key-value patterns so structured
 * callers that preserve header names (e.g. `Authorization: Bearer <redacted>`)
 * can still compose the full canonical token list without drift.
 */
const PREFIXED_SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g, // OpenAI / Anthropic style API key (also matches sk-ant-)
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, // Stripe live/test secret, publishable, and restricted keys
  /\bAKIA[A-Z0-9]{16}\b/g, // AWS access key
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g, // GitHub fine-grained PAT
  /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g, // GitHub classic PAT / OAuth / App / refresh tokens
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, // JWT
  /\bxox[bpa]-[A-Za-z0-9-]{16,}\b/g, // Slack bot / user / legacy app token
  /\bxapp-[A-Za-z0-9-]{16,}\b/g, // Slack app-level token
  /\bAIza[A-Za-z0-9_-]{20,}\b/g, // Google API key
  /(?:\b|(?<=\bbot))\d{8,10}:[A-Za-z0-9_-]{35}\b/g, // Telegram bot token (standalone or inside /bot<token>/ API URLs)
  /\bglpat-[A-Za-z0-9_-]{16,}\b/g, // GitLab PAT
  /\bhf_[A-Za-z0-9]{16,}\b/g, // HuggingFace token
  /\bnpm_[A-Za-z0-9]{16,}\b/g, // npm token
  /\bpypi-[A-Za-z0-9_-]{16,}\b/g, // PyPI token
  /\bdckr_pat_[A-Za-z0-9_-]{16,}\b/g, // Docker PAT
  /\bya29\.[A-Za-z0-9_-]+\b/g, // Google OAuth token
  // Discord incoming-webhook address: whoever holds it can post, so the path is the credential
  /\bdiscord(?:app)?\.com\/api\/(?:v\d{1,2}\/)?webhooks\/\d{15,21}\/[A-Za-z0-9_-]{20,}/gi,
];

const HEADER_AND_KV_SECRET_PATTERNS: RegExp[] = [
  /\b(?:[A-Za-z0-9_-]*(?:api[_-]?key|token|secret|password))\s*[:=]\s*[^\s&]+/gi, // key-value credentials
  // HTTP Authorization header values (Bearer, Basic, raw tokens — whole header)
  /\bAuthorization\s*[:=]\s*[^\r\n]+/gi,
  // Bare Bearer tokens outside an Authorization: prefix
  /\bBearer\s+[^\s"'\\]+/gi,
  // Cookie / Set-Cookie header values (session tokens in log lines)
  /\b(?:Set-)?Cookie\s*[:=]\s*[^\r\n]+/gi,
];

/**
 * URL userinfo: `scheme://user:pass@host` (preserves scheme and host).
 * Explicit quantifier bounds keep worst-case matching strictly linear O(N)
 * even on adversarial inputs like 200k dotted characters (`a.a.a...`).
 */
const URL_USERINFO_PATTERN = /\b([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/@:]{0,256}:[^\s/@]{0,1024}@/gi;

const PEM_BEGIN = '-----BEGIN ';
const PEM_END = '-----END ';
const PEM_DASHES = '-----';

/** Index just past a run of [A-Z ] starting at `from` (== from when the run is empty). */
function skipPemLabel(s: string, from: number): number {
  let i = from;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (!((c >= 65 && c <= 90) || c === 32)) break;
    i++;
  }
  return i;
}

/**
 * Redact `-----BEGIN X-----` ... `-----END X-----` blocks with indexOf scans
 * instead of a lazy `[\s\S]+?` regex, which backtracks quadratically on many
 * BEGIN headers with no END. Unterminated blocks are left untouched (as the
 * old regex did). Each position is visited a bounded number of times.
 */
function redactPemBlocks(s: string, replacement = '[REDACTED]'): string {
  let out = '';
  let last = 0;
  let from = 0;
  for (;;) {
    const begin = s.indexOf(PEM_BEGIN, from);
    if (begin === -1) break;
    const labelStart = begin + PEM_BEGIN.length;
    const labelEnd = skipPemLabel(s, labelStart);
    if (labelEnd === labelStart || !s.startsWith(PEM_DASHES, labelEnd)) {
      from = begin + 1;
      continue;
    }
    const bodyStart = labelEnd + PEM_DASHES.length;
    // Find the first well-formed END terminator after the body start.
    let end = -1;
    let search = bodyStart + 1; // body needs at least one char
    for (;;) {
      const e = s.indexOf(PEM_END, search);
      if (e === -1) break;
      const eLabelStart = e + PEM_END.length;
      const eLabelEnd = skipPemLabel(s, eLabelStart);
      if (eLabelEnd > eLabelStart && s.startsWith(PEM_DASHES, eLabelEnd)) {
        end = eLabelEnd + PEM_DASHES.length;
        break;
      }
      search = e + 1;
    }
    // No terminator anywhere after this point means none for later BEGINs either.
    if (end === -1) break;
    out += s.slice(last, begin) + replacement;
    last = end;
    from = end;
  }
  return last === 0 ? s : out + s.slice(last);
}

/**
 * Redact known prefixed tokens (API keys, PATs, AWS keys, Telegram bot tokens,
 * JWTs, etc.) and PEM blocks without altering structured headers like
 * `Authorization: Bearer <redacted>`.
 */
export function redactPrefixedSecretsAndPem(s: string, replacement = '[REDACTED]'): string {
  let out = s;
  for (const re of PREFIXED_SECRET_PATTERNS) out = out.replace(re, replacement);
  return redactPemBlocks(out, replacement);
}

export function redactSecrets(s: string, replacement = '[REDACTED]'): string {
  let out = s.includes('://')
    ? s.replace(URL_USERINFO_PATTERN, `$1${replacement}@`)
    : s;
  for (const re of PREFIXED_SECRET_PATTERNS) out = out.replace(re, replacement);
  for (const re of HEADER_AND_KV_SECRET_PATTERNS) out = out.replace(re, replacement);
  return redactPemBlocks(out, replacement);
}

/** Returns true if `s` contains any credential shape matched by {@link redactSecrets}. */
export function containsSecret(s: string): boolean {
  return redactSecrets(s) !== s;
}

export function isSecretFieldName(name: string): boolean {
  return /(?:api[_-]?key|token|secret|password)/i.test(name);
}
