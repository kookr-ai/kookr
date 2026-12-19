#!/usr/bin/env bash
# Installer for Kookr's in-repo Claude Code hooks and companion skills.
#
# Hooks installed today (live under `hooks/` because they require explicit
# user-global hook installation and support runtimes where plugin hooks are not
# injected):
#   - oss-stale-scout-gate.sh — blocks gh pr create that references a
#     closed upstream issue. (PreToolUse / Bash)
#   - pr-workflow-gate.sh — blocks gh pr create until the pre-pr-review
#     skill has produced a producer-token state file proving pre-PR checks ran.
#     (PreToolUse / Bash)
#   - gh-pr-merge-gate.sh — blocks direct PR merges in Kookr-managed
#     sessions (KOOKR_TASK_ID set) when KOOKR_MERGE_REQUIRE_REVIEW is on;
#     steers agents to `pnpm merge` / scripts/kookr-merge.sh (issue #1968).
#     Registered twice — once for `Bash(gh pr merge*)` and once for
#     `Bash(gh api*)` — so a `gh api --method PUT .../pulls/<n>/merge` call
#     also reaches the hook (issue #2944). (PreToolUse / Bash)
#   - oss-contribution-gate.sh — rate-limits external OSS PRs (default
#     1/day/repo) and enforces the blocked-repo list. Reads
#     ~/.kookr/rate-limits.json. (PreToolUse / Bash)
#   - post-merge-keyword-scan.sh — when the user prompt mentions a merge,
#     scans open PRs in the cwd repo and surfaces ones needing rebase.
#     (UserPromptSubmit)
#   - kb-context-inject.sh — kb relevance prompt hook (nudge | RFC 018 inject).
#     OFF by default; inert unless KOOKR_KB_CONTEXT_INJECT is nudge|inject
#     (or legacy 1/true/on/yes → inject). (UserPromptSubmit)
#
# Skills installed today:
#   - pre-pr-review — the companion skill for pr-workflow-gate.sh. It lives
#     in the bundled toolkit plugin and is symlinked to
#     ~/.claude/skills/pre-pr-review/ so Claude Code loads it from any repo
#     (the hook fires globally, so the skill must be reachable globally).
#
# Usage:
#   bash scripts/install-hooks.sh              # install / refresh all
#   bash scripts/install-hooks.sh --uninstall  # remove all
#
# What it does:
#   1. For each hook listed below, creates a symlink under ~/.claude/hooks/
#      pointing at hooks/<name>.sh in this repo. Re-running overwrites the
#      symlink (safe; `ln -sf`).
#   2. Idempotently adds the PreToolUse registration block to
#      ~/.claude/settings.json via jq. Never duplicates an existing entry.
#   3. For each skill listed below, creates a symlink under
#      ~/.claude/skills/ pointing at .claude/skills/<name>/ in this repo.
#   4. Verifies the installation by running `bash -n` on each hook and
#      printing a short summary.
#
# This script is intentionally a shell script (not a Makefile target) so it
# works identically whether you're in the main checkout or any worktree,
# and so it can be re-run after a `git pull` without side effects.
#
# See: docs/hooks-setup.md

set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST_DIR="$HOME/.claude/hooks"
SKILL_DEST_DIR="$HOME/.claude/skills"
SETTINGS="$HOME/.claude/settings.json"

# Each entry: "hook_name<TAB>event<TAB>matcher<TAB>if_condition"
# event is the Claude Code event type (PreToolUse, PostToolUse,
#   UserPromptSubmit, Stop, Notification, etc.).
# matcher is the tool-name matcher (Bash, Edit, Write, etc.); leave empty
#   for events without a tool matcher (UserPromptSubmit, Stop).
# if_condition is the optional `if` filter (e.g. "Bash(gh pr create*)");
#   leave empty to fire on every matched event.
HOOKS=(
  $'oss-stale-scout-gate.sh\tPreToolUse\tBash\tBash(gh pr create*)'
  $'pr-workflow-gate.sh\tPreToolUse\tBash\tBash(gh pr create*)'
  $'oss-contribution-gate.sh\tPreToolUse\tBash\tBash(gh pr create*)'
  $'gh-pr-merge-gate.sh\tPreToolUse\tBash\tBash(gh pr merge*)'
  # Second registration of the same hook for the `gh api` merge verb
  # (issue #2944). register_hook dedups on command+if, so both coexist; the
  # symlink is installed once per hook name (install loop dedups by name).
  $'gh-pr-merge-gate.sh\tPreToolUse\tBash\tBash(gh api*)'
  $'post-merge-keyword-scan.sh\tUserPromptSubmit\t\t'
  $'kb-context-inject.sh\tUserPromptSubmit\t\t'
)

# Project-scope skill symlinks are intentionally empty. Globally-loaded
# companion skills live under PLUGIN_ASSETS so install-hooks works from the
# post-PR #263 toolkit layout.
SKILLS=()

# Each entry: "<source-relative-to-repo>\t<dest-relative-to-$HOME>"
# Plugin-distributed assets that several skills/playbooks read by user-global
# path. The symlink makes those `cat ~/.claude/...` lookups resolve to the
# bundled plugin copy, which avoids forcing every plugin skill to encode a
# resolver for legacy user-global companion paths.
PLUGIN_ASSETS=(
  $'plugin/reviewer-specialists\t.claude/reviewer-specialists'
  $'plugin/skills/pre-pr-review\t.claude/skills/pre-pr-review'
  $'plugin/skills/pr-contribution-excellence\t.claude/skills/pr-contribution-excellence'
)

warn() { printf 'WARNING: %s\n' "$*" >&2; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

cmd="${1:-install}"

# Guard: never run from a worktree pointing at a branch that isn't merged.
# The user-global symlink would then point at experimental code.
current_branch=$(git -C "$REPO_DIR" symbolic-ref -q --short HEAD 2>/dev/null || echo "")
toplevel=$(git -C "$REPO_DIR" rev-parse --show-toplevel 2>/dev/null || echo "")
common_dir=$(git -C "$REPO_DIR" rev-parse --git-common-dir 2>/dev/null || echo "")
# If the common dir is not inside the current toplevel, we're in a worktree.
if [ -n "$toplevel" ] && [ -n "$common_dir" ]; then
  resolved_common=$(cd "$REPO_DIR" && cd "$common_dir" && pwd -P 2>/dev/null || echo "")
  resolved_top=$(cd "$toplevel" && pwd -P 2>/dev/null || echo "")
  case "$resolved_common" in
    "$resolved_top"/.git|"$resolved_top"/.git/) ;;
    *)
      warn "You appear to be running from a git worktree (not the main checkout)."
      warn "Installing from a worktree means the symlink will point at files in the"
      warn "  worktree branch, not main. If you continue, switch to the main checkout"
      warn "  after merging and re-run this script to repoint the symlink."
      warn "Current repo: $REPO_DIR"
      warn "Current branch: ${current_branch:-<detached>}"
      ;;
  esac
fi

ensure_jq() {
  command -v jq >/dev/null 2>&1 || die "jq is required. Install it (apt / brew / ...) and retry."
}

install_symlink() {
  local name="$1"
  local src="$REPO_DIR/hooks/$name"
  local dest="$DEST_DIR/$name"

  [ -f "$src" ] || die "Source hook not found: $src"
  bash -n "$src" || die "Source hook has syntax errors: $src"

  mkdir -p "$DEST_DIR"
  if [ -e "$dest" ] && [ ! -L "$dest" ]; then
    warn "Refusing to overwrite non-symlink at $dest. Move it aside and re-run."
    return 1
  fi
  ln -sf "$src" "$dest"
  printf '  symlink  %-40s -> %s\n' "$dest" "$src"
}

install_skill_symlink() {
  local name="$1"
  local src="$REPO_DIR/.claude/skills/$name"
  local dest="$SKILL_DEST_DIR/$name"

  [ -d "$src" ] || die "Source skill not found: $src"
  [ -f "$src/SKILL.md" ] || die "Skill missing SKILL.md: $src"

  mkdir -p "$SKILL_DEST_DIR"
  # If the destination is an existing non-symlink directory the user created
  # or installed some other way, leave it alone rather than clobber real files.
  if [ -e "$dest" ] && [ ! -L "$dest" ]; then
    warn "Refusing to overwrite non-symlink at $dest. Move it aside and re-run."
    return 1
  fi
  # -n keeps ln from dereferencing an existing symlink-to-dir target.
  ln -sfn "$src" "$dest"
  printf '  skill    %-40s -> %s\n' "$dest" "$src"
}

uninstall_skill_symlink() {
  local name="$1"
  local dest="$SKILL_DEST_DIR/$name"
  if [ -L "$dest" ]; then
    rm -f "$dest"
    printf '  removed  %s\n' "$dest"
  elif [ -e "$dest" ]; then
    warn "Not a symlink, leaving alone: $dest"
  fi
}

install_plugin_asset_symlink() {
  local src_rel="$1"
  local dest_rel="$2"
  local src="$REPO_DIR/$src_rel"
  local dest="$HOME/$dest_rel"

  [ -d "$src" ] || die "Source plugin asset not found: $src"

  mkdir -p "$(dirname "$dest")"
  if [ -e "$dest" ] && [ ! -L "$dest" ]; then
    warn "Refusing to overwrite non-symlink at $dest. Move it aside and re-run."
    return 1
  fi
  ln -sfn "$src" "$dest"
  printf '  asset    %-40s -> %s\n' "$dest" "$src"
}

uninstall_plugin_asset_symlink() {
  local dest_rel="$1"
  local dest="$HOME/$dest_rel"
  if [ -L "$dest" ]; then
    rm -f "$dest"
    printf '  removed  %s\n' "$dest"
  elif [ -e "$dest" ]; then
    warn "Not a symlink, leaving alone: $dest"
  fi
}

print_global_assets() {
  local row name event matcher if_cond src_rel dest_rel skill seen=""
  for row in "${HOOKS[@]}"; do
    IFS=$'\t' read -r name event matcher if_cond <<<"$row"
    # A hook may appear more than once (registered under multiple `if`
    # filters); it is a single symlink, so emit its asset row once.
    case " $seen " in *" $name "*) continue ;; esac
    seen="$seen $name"
    printf '%s\t%s\t%s\n' "$name" "hooks/$name" ".claude/hooks/$name"
  done
  # SKILLS is intentionally empty; `${arr[@]+"${arr[@]}"}` keeps the loop safe
  # under `set -u` on macOS bash 3.2, where a bare `"${SKILLS[@]}"` over an empty
  # array raises "SKILLS[@]: unbound variable" and breaks the toolkit status.
  for skill in ${SKILLS[@]+"${SKILLS[@]}"}; do
    printf '%s\t%s\t%s\n' "$skill" ".claude/skills/$skill" ".claude/skills/$skill"
  done
  for row in "${PLUGIN_ASSETS[@]}"; do
    IFS=$'\t' read -r src_rel dest_rel <<<"$row"
    printf '%s\t%s\t%s\n' "$dest_rel" "$src_rel" "$dest_rel"
  done
}

# Follow symlinks by hand (stock macOS has no realpath or full-resolve readlink) so a
# dotfiles-managed settings.json stays a link: the atomic replace below then
# swaps the link's target instead of replacing the link with a regular file.
resolve_link() {
  local p="$1" t hops=0
  while [ -L "$p" ] && [ "$hops" -lt 40 ]; do
    t=$(readlink "$p")
    case "$t" in
      /*) p="$t" ;;
      *)  p="$(dirname "$p")/$t" ;;
    esac
    hops=$((hops + 1))
  done
  printf '%s' "$p"
}

# Run jq over the settings file and swap the result in atomically. A failed jq
# (usually a settings file that is not valid JSON) must stop the installer:
# `jq > tmp && mv` alone would skip the mv but let the caller go on to report
# success. The temp file lives next to the settings file so the mv is a rename
# on one filesystem, and it is removed on failure; the settings file is left
# untouched.
update_settings() {
  local file="$1"
  shift
  local tmp
  tmp=$(mktemp "${file}.XXXXXX") || die "Could not create a temporary file next to $file."
  if ! jq "$@" "$file" > "$tmp" || [ ! -s "$tmp" ]; then
    rm -f "$tmp"
    die "Could not update $file: it is blank or not valid JSON. Fix or move it aside and re-run."
  fi
  mv "$tmp" "$file"
}

register_hook() {
  local name="$1"
  local event="$2"
  local matcher="$3"
  local if_cond="$4"
  local dest="$DEST_DIR/$name"

  # Build the entry we want to ensure exists. `if` is a reserved word in jq,
  # so we set the "if" key via index assignment instead of object-literal syntax.
  local entry
  if [ -n "$if_cond" ]; then
    entry=$(jq -n \
      --arg matcher "$matcher" \
      --arg cmd "$dest" \
      --arg ifc "$if_cond" \
      '{matcher: $matcher, hooks: [{type: "command", command: $cmd} | .["if"] = $ifc]}')
  else
    entry=$(jq -n \
      --arg matcher "$matcher" \
      --arg cmd "$dest" \
      '{matcher: $matcher, hooks: [{type: "command", command: $cmd}]}')
  fi

  # A missing or empty file is seeded; jq on an empty file prints nothing and
  # exits 0, which would otherwise look like a successful no-op.
  local file
  file=$(resolve_link "$SETTINGS")
  [ -s "$file" ] || printf '{"hooks":{}}\n' > "$file"

  # Idempotently add the entry under hooks.<event> (create if missing).
  # Dedup key is (command, if): one hook script may be registered under several
  # `if` filters (e.g. gh-pr-merge-gate.sh for both `gh pr merge*` and
  # `gh api*`, issue #2944), so keying on command alone would drop the second.
  # Note: jq's `//` has lower precedence than `==`, so the equality needs its
  # own parens or `"" == $cmd` evaluates first and the `//` short-circuits
  # on any non-null command.
  update_settings "$file" --argjson entry "$entry" --arg cmd "$dest" --arg event "$event" --arg ifc "$if_cond" '
    .hooks = (.hooks // {})
    | .hooks[$event] = (.hooks[$event] // [])
    | if any(.hooks[$event][]?;
              (((.hooks // [])[0].command) // "") == $cmd
              and (((.hooks // [])[0]["if"]) // "") == $ifc)
      then .
      else .hooks[$event] += [$entry]
      end
  '

  printf '  settings registered: event=%s matcher=%s if=%s cmd=%s\n' \
    "$event" "${matcher:-<none>}" "${if_cond:-<none>}" "$dest"
}

unregister_hook() {
  local name="$1"
  local event="$2"
  local dest="$DEST_DIR/$name"
  local file
  file=$(resolve_link "$SETTINGS")
  # Nothing registered in a missing or empty file.
  [ -s "$file" ] || return 0
  update_settings "$file" --arg cmd "$dest" --arg event "$event" '
    if (.hooks[$event] // null) then
      .hooks[$event] |= map(select(
        (((.hooks // [])[0].command) // "") != $cmd
      ))
    else . end
  '
  printf '  settings unregistered: event=%s cmd=%s\n' "$event" "$dest"
}

case "$cmd" in
  --print-global-assets|print-global-assets)
    print_global_assets
    ;;
  install)
    ensure_jq
    printf 'Installing Kookr hooks from %s\n' "$REPO_DIR"
    linked=""
    for row in "${HOOKS[@]}"; do
      IFS=$'\t' read -r name event matcher if_cond <<<"$row"
      # Install the symlink once per hook name; a hook registered under
      # multiple `if` filters (issue #2944) still resolves to one script.
      case " $linked " in
        *" $name "*) ;;
        *) install_symlink "$name"; linked="$linked $name" ;;
      esac
      register_hook "$name" "$event" "$matcher" "$if_cond"
    done
    for skill in ${SKILLS[@]+"${SKILLS[@]}"}; do
      install_skill_symlink "$skill"
    done
    for row in "${PLUGIN_ASSETS[@]}"; do
      IFS=$'\t' read -r src_rel dest_rel <<<"$row"
      install_plugin_asset_symlink "$src_rel" "$dest_rel"
    done
    printf '\nDone.\n\nVerify with:\n'
    printf '  ls -l %s/\n' "$DEST_DIR"
    printf '  ls -l %s/\n' "$SKILL_DEST_DIR"
    printf '  jq .hooks %s\n' "$SETTINGS"
    printf '  pnpm test:hooks\n'
    ;;
  --uninstall|uninstall)
    ensure_jq
    printf 'Uninstalling Kookr hooks\n'
    unlinked=""
    for row in "${HOOKS[@]}"; do
      IFS=$'\t' read -r name event matcher if_cond <<<"$row"
      # Remove the symlink once per hook name; unregister_hook drops every
      # registration for this command, so re-calling it is a harmless no-op.
      case " $unlinked " in
        *" $name "*) ;;
        *)
          if [ -L "$DEST_DIR/$name" ] || [ -f "$DEST_DIR/$name" ]; then
            rm -f "$DEST_DIR/$name"
            printf '  removed  %s\n' "$DEST_DIR/$name"
          fi
          unlinked="$unlinked $name"
          ;;
      esac
      unregister_hook "$name" "$event"
    done
    for row in "${PLUGIN_ASSETS[@]}"; do
      IFS=$'\t' read -r src_rel dest_rel <<<"$row"
      uninstall_plugin_asset_symlink "$dest_rel"
    done
    for skill in ${SKILLS[@]+"${SKILLS[@]}"}; do
      uninstall_skill_symlink "$skill"
    done
    printf '\nDone.\n'
    ;;
  *)
    die "Usage: $0 [install|--uninstall]"
    ;;
esac
