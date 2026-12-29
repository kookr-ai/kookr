#!/usr/bin/env bash
# kb relevance hook — Claude Code UserPromptSubmit
#
# Two modes, selected by KOOKR_KB_CONTEXT_INJECT:
#   nudge  — run ONE fast, ungated `kb search` on substantive turns and, when
#            the top hit is clearly close, append a one-line non-blocking
#            suggestion that the agent run `kb` itself. No LLM judge, fast.
#   inject — the original RFC 018 M2 path: `kb search --gate` + inject the gated
#            context (slower, judge-dependent; 1/true/on/yes also select this).
# stdout → injected into the turn; stderr → the debug echo.
#
# OFF BY DEFAULT. Inert unless the var names a mode. Opt in per-session with
# `KOOKR_KB_CONTEXT_INJECT=nudge` (recommended) or `=inject`.
#
# Design: fail-open. The gate never blocks retrieval and a hook crash must
# never break the turn — every path exits 0. The real logic lives in the
# tested TS module src/core/kb-context-injection.ts.
#
# Runtime deps (only when enabled): `node` + `tsx` (resolved from the repo's
# node_modules — run `pnpm install` in the repo this hook symlinks back to)
# and the `kb` CLI on PATH. A missing dep degrades to "inject nothing".
#
# See: docs/hooks-setup.md, RFC 018 §11.

set -u

# Fast env gate — exit before spawning node when the hook is opted out.
# Case-folded so the accepted set matches the TS hookMode() predicate.
# tr instead of bash-4 lowercase parameter expansion (errors on macOS bash 3.2).
_kbci_optin="${KOOKR_KB_CONTEXT_INJECT:-}"
_kbci_optin=$(printf '%s' "$_kbci_optin" | tr '[:upper:]' '[:lower:]')
case "$_kbci_optin" in
  nudge | inject | 1 | true | on | yes) ;;
  *) exit 0 ;;
esac

mkdir -p "$HOME/.kookr" 2>/dev/null || true
ERR_LOG="$HOME/.kookr/hook-errors.log"

log_err() {
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) ERROR kb-context-inject: ${1:-unknown}" \
    >> "$ERR_LOG" 2>/dev/null || true
}

INPUT=$(cat)
[ -z "$INPUT" ] && exit 0

# Resolve this script through its install symlink to the repo it lives in,
# so the TS entry point is found whether run from ~/.claude/hooks/ or in-repo.
# Portable symlink loop (no GNU readlink -f — macOS BSD readlink lacks -f). portability-ok
SELF="${BASH_SOURCE[0]}"
_kbci_hops=0
while [ -L "$SELF" ] && [ "$_kbci_hops" -lt 40 ]; do
  _kbci_dir=$(cd "$(dirname "$SELF")" 2>/dev/null && pwd -P) || break
  _kbci_target=$(readlink "$SELF" 2>/dev/null) || break
  case "$_kbci_target" in
    /*) SELF="$_kbci_target" ;;
    *) SELF="$_kbci_dir/$_kbci_target" ;;
  esac
  _kbci_hops=$((_kbci_hops + 1))
done
REPO_DIR=$(cd "$(dirname "$SELF")/.." 2>/dev/null && pwd -P) || { log_err "repo dir unresolved"; exit 0; }
ENTRY="$REPO_DIR/src/core/kb-context-injection-hook-run.ts"
[ -f "$ENTRY" ] || { log_err "entry not found: $ENTRY"; exit 0; }

command -v node >/dev/null 2>&1 || { log_err "node not on PATH"; exit 0; }

# stdout passes through to Claude Code (injected context); stderr passes
# through as the collapsed debug channel (gate_verdict echo). The TS entry
# always exits 0; the `||` only catches a node/tsx startup failure.
printf '%s' "$INPUT" | (cd "$REPO_DIR" && node --import tsx "$ENTRY") \
  || log_err "hook runner exited non-zero"

exit 0
