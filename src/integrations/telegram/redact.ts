import { containsSecret } from '../../shared/redact-secrets.js';

/**
 * Conservative credential-shape detector for Telegram-visible and audit-log
 * text. If any pattern matches, the entire body is replaced with a sentinel.
 * False positives are acceptable; false negatives are not.
 *
 * The local pattern adds bare keyword markers (`password`, `token`, ...) on top
 * of the shared token list in `src/shared/redact-secrets.ts`, which is the one
 * place new token families are added. Checking both keeps this detector from
 * falling behind that list (it used to miss Slack, GitLab, Google, npm and
 * Telegram tokens, fine-grained GitHub tokens and passwords inside URLs).
 */
export function redactCredentials(text: string): string {
  const patterns = /(BEGIN [A-Z ]*PRIVATE KEY|password|token|secret|api[_-]?key|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9_]{20,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|Bearer\s+\S+)/i;
  if (!patterns.test(text) && !containsSecret(text)) return text;
  return '<prompt redacted; view in dashboard>';
}
