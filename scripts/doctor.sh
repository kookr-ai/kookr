#!/usr/bin/env bash
# doctor.sh — preflight checks for a Kookr development/runtime environment.
#
# Runs every known compatibility probe and prints a one-screen summary.
# Exits 0 when everything required is OK; non-zero when any required check
# fails. Optional checks (GPU, .env, voice tooling) report status without
# affecting the exit code so a healthy minimal install still passes.
#
# Usage:
#   pnpm run doctor
#   scripts/doctor.sh
#
# Output is copy-pasteable into a GitHub issue. On any FAIL the script
# prints the exact command to fix it.
#
# Out of scope (per issue #9):
#   - Auto-fixing detected problems (just report)
#   - Windows checks (Linux + macOS only — see CLAUDE.md)

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# Defines probe_codex_plugin_dir and _probe_run_with_timeout. The latter bounds
# a command with GNU timeout, Homebrew gtimeout, a perl alarm, or no limit, so
# probes still work on stock macOS, which ships no GNU timeout (issue #4194).
. "$REPO_ROOT/scripts/lib/probe-codex-plugin-dir.sh"

# ANSI colors only when stdout is a TTY. Stripped output stays clean for
# pipes, CI logs, and copy-paste into issues.
if [ -t 1 ]; then
  C_RESET=$'\033[0m'
  C_RED=$'\033[31m'
  C_GREEN=$'\033[32m'
  C_YELLOW=$'\033[33m'
  C_DIM=$'\033[2m'
else
  C_RESET=""
  C_RED=""
  C_GREEN=""
  C_YELLOW=""
  C_DIM=""
fi

FAILS=0
WARNS=0
# Lines printed after the table — one per failure with the exact fix command.
FIX_LINES=()

# print_row LABEL VALUE STATUS [DETAIL]
#
# STATUS is OK / FAIL / WARN / INFO. The LABEL column is fixed-width so
# values line up regardless of length.
print_row() {
  local label="$1"
  local value="$2"
  local status="$3"
  local detail="${4:-}"
  local color
  case "$status" in
    OK)   color="$C_GREEN" ;;
    FAIL) color="$C_RED" ;;
    WARN) color="$C_YELLOW" ;;
    *)    color="$C_DIM" ;;
  esac
  printf "%-22s %-20s ${color}%-4s${C_RESET}  %s\n" "$label" "$value" "$status" "$detail"
}

# add_fix MESSAGE
add_fix() {
  FIX_LINES+=("$1")
}

# Compare semantic versions. Returns 0 if "$1" >= "$2".
version_ge() {
  # Use sort -V (GNU + BSD on macOS Sonoma+ both support it) to pick the
  # higher of the two; if "$2" is the smaller one, "$1" >= "$2".
  [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | head -n1)" = "$2" ]
}

echo
echo "Kookr doctor — environment preflight"
echo "Repo: $REPO_ROOT"
echo

# ---------------------------------------------------------------------------
# Required: Node.js
# ---------------------------------------------------------------------------
if command -v node >/dev/null 2>&1; then
  NODE_VERSION="$(node --version 2>/dev/null | sed 's/^v//')"
  if version_ge "$NODE_VERSION" "22.12.0"; then
    print_row "Node.js" "v$NODE_VERSION" "OK" "(>= 22.12)"
  else
    print_row "Node.js" "v$NODE_VERSION" "FAIL" "need >= 22.12"
    add_fix "Node.js >= 22.12 required. Install via nvm/asdf or distro package — see README Quick Start."
    FAILS=$((FAILS + 1))
  fi
else
  print_row "Node.js" "missing" "FAIL" "command not found"
  add_fix "Install Node.js >= 22.12. Linux: curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt-get install -y nodejs. macOS: brew install node@22"
  FAILS=$((FAILS + 1))
fi

# ---------------------------------------------------------------------------
# Required: pnpm
# ---------------------------------------------------------------------------
if command -v pnpm >/dev/null 2>&1; then
  PNPM_VERSION="$(pnpm --version 2>/dev/null)"
  if version_ge "$PNPM_VERSION" "10.0.0"; then
    print_row "pnpm" "$PNPM_VERSION" "OK" "(>= 10)"
  else
    print_row "pnpm" "$PNPM_VERSION" "FAIL" "need >= 10"
    add_fix "pnpm >= 10 required. Run: corepack enable (runs the version pinned in package.json), or: sudo npm install -g pnpm@10"
    FAILS=$((FAILS + 1))
  fi
else
  print_row "pnpm" "missing" "FAIL" "command not found"
  add_fix "Install pnpm. Recommended: corepack enable (runs the version pinned in package.json). Or: sudo npm install -g pnpm@10"
  FAILS=$((FAILS + 1))
fi

# ---------------------------------------------------------------------------
# Required: git
# ---------------------------------------------------------------------------
if command -v git >/dev/null 2>&1; then
  GIT_VERSION="$(git --version 2>/dev/null | awk '{print $3}')"
  print_row "git" "$GIT_VERSION" "OK"
else
  print_row "git" "missing" "FAIL" "command not found"
  add_fix "Install git. Linux: sudo apt-get install -y git. macOS: xcode-select --install"
  FAILS=$((FAILS + 1))
fi

# ---------------------------------------------------------------------------
# Required: build tools (cc, make)
# (git is already verified above; build-dtach.sh requires cc + make + git.)
# ---------------------------------------------------------------------------
MISSING_BUILD=()
for tool in cc make; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    MISSING_BUILD+=("$tool")
  fi
done
if [ "${#MISSING_BUILD[@]}" -eq 0 ]; then
  print_row "build tools" "cc, make" "OK"
else
  print_row "build tools" "missing: ${MISSING_BUILD[*]}" "FAIL"
  add_fix "Install build tools. Linux: sudo apt-get install -y build-essential. macOS: xcode-select --install"
  FAILS=$((FAILS + 1))
fi

# ---------------------------------------------------------------------------
# Required: python3 (node-gyp builds node-pty from source; node-gyp needs python3)
# ---------------------------------------------------------------------------
if command -v python3 >/dev/null 2>&1; then
  PYTHON_VERSION="$(python3 --version 2>&1 | awk '{print $2}')"
  print_row "python3" "$PYTHON_VERSION" "OK" "(node-gyp / node-pty)"
else
  print_row "python3" "missing" "FAIL" "node-gyp needs it"
  add_fix "Install python3 — node-pty compiles via node-gyp, which requires it. Linux: sudo apt-get install -y python3. macOS: ships with Xcode CLT (xcode-select --install)."
  FAILS=$((FAILS + 1))
fi

# ---------------------------------------------------------------------------
# Required: setsid (Linux only). Kookr spawns dtach masters via `setsid -f`
# so they outlive the server. macOS has no setsid; the backend detects that
# and spawns dtach directly (see local-dtach-backend.ts buildDtachSpawn), so
# its absence is expected and fine there.
# ---------------------------------------------------------------------------
if [ "$(uname -s)" = "Darwin" ]; then
  print_row "setsid" "n/a (macOS)" "INFO" "not needed; dtach spawned directly"
elif command -v setsid >/dev/null 2>&1; then
  print_row "setsid" "available" "OK" "(dtach session detach)"
else
  print_row "setsid" "missing" "FAIL" "needed to launch agents"
  add_fix "Install setsid (util-linux). Debian/Ubuntu: sudo apt-get install -y util-linux. Without it, agent task launch fails with 'dtach socket did not appear'."
  FAILS=$((FAILS + 1))
fi

# ---------------------------------------------------------------------------
# Required: dtach binary (vendored, built by `pnpm install` via prepare hook)
# ---------------------------------------------------------------------------
DTACH_BIN="$REPO_ROOT/vendor/dtach/dtach"
if [ -x "$DTACH_BIN" ]; then
  print_row "dtach binary" "vendor/dtach/dtach" "OK"
else
  print_row "dtach binary" "vendor/dtach/dtach" "FAIL" "not built"
  add_fix "Build the vendored dtach: pnpm build:dtach (or rerun pnpm install)"
  FAILS=$((FAILS + 1))
fi

# ---------------------------------------------------------------------------
# Required on macOS: node-pty's `spawn-helper` must be executable. pnpm strips
# the executable bit off the prebuilt binary; `pnpm install` re-applies it via
# `fix:native-perms`. Without it, every agent terminal launch fails with
# "posix_spawnp failed." (Linux does not use spawn-helper, so this is skipped.)
# ---------------------------------------------------------------------------
if [ "$(uname -s)" = "Darwin" ]; then
  case "$(uname -m)" in
    arm64) PTY_ARCH_DIR="darwin-arm64" ;;
    x86_64) PTY_ARCH_DIR="darwin-x64" ;;
    *) PTY_ARCH_DIR="" ;;
  esac
  PTY_HELPER=""
  if [ -n "$PTY_ARCH_DIR" ]; then
    PTY_HELPER="$(find "$REPO_ROOT/node_modules" -path "*node-pty*${PTY_ARCH_DIR}*" -name spawn-helper 2>/dev/null | head -n1)"
  fi
  if [ -z "$PTY_HELPER" ]; then
    print_row "node-pty helper" "not found" "WARN" "spawn-helper missing (run pnpm install)"
    WARNS=$((WARNS + 1))
  elif [ -x "$PTY_HELPER" ]; then
    print_row "node-pty helper" "executable" "OK" "(agent PTY spawn)"
  else
    print_row "node-pty helper" "not executable" "FAIL" "agent launch fails (posix_spawnp)"
    add_fix "node-pty spawn-helper lacks the executable bit (pnpm strips it). Fix: pnpm fix:native-perms (or rerun pnpm install). File: $PTY_HELPER"
    FAILS=$((FAILS + 1))
  fi
fi

# ---------------------------------------------------------------------------
# Required when explicitly configured: startup env + agent binary preflight
#
# Uses the same src/server/config-preflight.ts module as server startup so bad
# KOOKR_AGENT_BIN / KOOKR_CODEX_BIN values and documented env-var constraint
# violations are visible before first launch.
# Missing default agent commands are WARN only: a minimal install may use one
# agent type without installing the other.
# ---------------------------------------------------------------------------
if [ -d "$REPO_ROOT/node_modules" ]; then
  CONFIG_PREFLIGHT_OUTPUT="$(
    cd "$REPO_ROOT" && node --import tsx --eval '
      import("./src/server/config-preflight.ts").then(async (ns) => {
        // tsx on Node 22 (the documented `brew install node@22` on macOS) can
        // expose this module'\''s named exports only under `.default`, while
        // Node 24 exposes them at the top level. Accept either shape so the
        // preflight does not spuriously report "runConfigPreflight is not a
        // function" on a supported Node version.
        const mod = typeof ns.runConfigPreflight === "function" ? ns : (ns.default ?? ns);
        try { process.loadEnvFile(); } catch {}
        const result = await mod.runConfigPreflight(process.env);
        console.log(mod.formatConfigPreflightCliOutput(result));
        process.exit(mod.hasFatalConfigPreflightIssues(result) ? 2 : result.issues.length > 0 ? 1 : 0);
      }).catch((err) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(2);
      });
    ' 2>&1
  )"
  CONFIG_PREFLIGHT_STATUS=$?
  CONFIG_PREFLIGHT_FIRST_LINE="$(printf '%s\n' "$CONFIG_PREFLIGHT_OUTPUT" | head -n1 | tr '\t' ' ')"
  case "$CONFIG_PREFLIGHT_STATUS" in
    0)
      print_row "startup config" "env + agents" "OK" "${CONFIG_PREFLIGHT_FIRST_LINE#OK }"
      ;;
    1)
      if printf '%s\n' "$CONFIG_PREFLIGHT_OUTPUT" | grep -q '^WARN	'; then
        print_row "startup config" "env + agents" "WARN" "${CONFIG_PREFLIGHT_FIRST_LINE#WARN }"
        add_fix "Startup config warning(s): $(printf '%s' "$CONFIG_PREFLIGHT_OUTPUT" | tr '\n' ' ')"
        WARNS=$((WARNS + 1))
      else
        print_row "startup config" "env + agents" "WARN" "preflight probe failed"
        add_fix "Could not run startup config preflight. Run from a fully installed checkout: pnpm install && pnpm doctor. Output: $CONFIG_PREFLIGHT_OUTPUT"
        WARNS=$((WARNS + 1))
      fi
      ;;
    2)
      print_row "startup config" "env + agents" "FAIL" "${CONFIG_PREFLIGHT_FIRST_LINE#FAIL }"
      add_fix "Fix startup configuration: $(printf '%s' "$CONFIG_PREFLIGHT_OUTPUT" | tr '\n' ' ')"
      FAILS=$((FAILS + 1))
      ;;
    *)
      print_row "startup config" "env + agents" "WARN" "preflight probe failed"
      add_fix "Could not run startup config preflight. Run from a fully installed checkout: pnpm install && pnpm doctor. Output: $CONFIG_PREFLIGHT_OUTPUT"
      WARNS=$((WARNS + 1))
      ;;
  esac
else
  print_row "startup config" "env + agents" "INFO" "skip until pnpm install"
fi

# ---------------------------------------------------------------------------
# Optional: Docker (only required for KOOKR_STT / KOOKR_TTS voice features)
# ---------------------------------------------------------------------------
DOCKER_OK=0
if command -v docker >/dev/null 2>&1; then
  DOCKER_VERSION="$(docker --version 2>/dev/null | awk '{print $3}' | tr -d ',')"
  # `docker info` exits non-zero if the daemon is not reachable. Probe it
  # without asking for output we don't need. Bound the wait: a hung daemon
  # (common on Linux when dockerd is stopped but the CLI still resolves)
  # would otherwise stall doctor and any test that shells out to it.
  if _probe_run_with_timeout 3 docker info >/dev/null 2>&1; then
    print_row "Docker" "$DOCKER_VERSION" "OK"
    DOCKER_OK=1
  else
    print_row "Docker" "$DOCKER_VERSION" "WARN" "daemon not running"
    add_fix "Docker is installed but the daemon is not reachable. Start Docker Desktop, or: sudo systemctl start docker. Required only for KOOKR_STT / KOOKR_TTS."
    WARNS=$((WARNS + 1))
  fi
else
  print_row "Docker" "not installed" "INFO" "optional (voice features)"
fi

# ---------------------------------------------------------------------------
# Optional: Docker Compose v2 (subcommand on modern installs)
# ---------------------------------------------------------------------------
if [ "$DOCKER_OK" -eq 1 ]; then
  if docker compose version >/dev/null 2>&1; then
    COMPOSE_VERSION="$(docker compose version --short 2>/dev/null || echo unknown)"
    print_row "Docker Compose" "v$COMPOSE_VERSION" "OK"
  else
    print_row "Docker Compose" "missing" "WARN" "needed for voice features"
    add_fix "Install Docker Compose v2. It ships with Docker Desktop and recent Docker Engine builds. See https://docs.docker.com/compose/install/"
    WARNS=$((WARNS + 1))
  fi
fi

# ---------------------------------------------------------------------------
# Optional: NVIDIA GPU (default STT profile uses CUDA)
# ---------------------------------------------------------------------------
if command -v nvidia-smi >/dev/null 2>&1; then
  GPU_NAME="$(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | head -n1)"
  if [ -n "$GPU_NAME" ]; then
    print_row "NVIDIA GPU" "detected" "OK" "($GPU_NAME)"
  else
    print_row "NVIDIA GPU" "nvidia-smi present" "WARN" "no device reported"
  fi
else
  print_row "NVIDIA GPU" "not detected" "INFO" "STT default needs CUDA; CPU fallback available (see README)"
fi

# ---------------------------------------------------------------------------
# Optional: Codex CLI fork capability (--plugin-dir)
#
# Stock @openai/codex does not advertise --plugin-dir. Kookr's
# CodexCliAdapter silently skips toolkit injection in that case (with a
# one-time console.warn at first launch). Surface the gap on demand here.
# Mirrors the runtime probe in src/adapters/probe-agent-binary.ts —
# see scripts/lib/probe-codex-plugin-dir.sh for the shared contract.
# Passing the repo .env probes the binary a server started here would use.
# ---------------------------------------------------------------------------
# (probe-codex-plugin-dir.sh is sourced near the top of this script.)
probe_codex_plugin_dir "$REPO_ROOT/.env"
CODEX_VERSION_DISPLAY="unknown"
if [ "$PROBE_RESULT" != "not-installed" ]; then
  CODEX_VERSION_DISPLAY="$(_probe_run_with_timeout 2 "$PROBE_CODEX_BIN" --version 2>/dev/null \
    | head -n1 | awk '{print $NF}' 2>/dev/null || echo unknown)"
  [ -z "$CODEX_VERSION_DISPLAY" ] && CODEX_VERSION_DISPLAY="unknown"
fi
case "$PROBE_RESULT" in
  ok)
    print_row "Codex --plugin-dir" "$CODEX_VERSION_DISPLAY" "OK" "(kookr-fork)"
    ;;
  missing-flag)
    print_row "Codex --plugin-dir" "$CODEX_VERSION_DISPLAY" "WARN" "stock build — toolkit not injected"
    add_fix "Codex sessions launched by Kookr will NOT see kookr-toolkit. Run: pnpm codex:rebuild   (requires the kookr-fork at \$CODEX_SRC, default ~/git/codex; see jeanibarz/codex#52)"
    WARNS=$((WARNS + 1))
    ;;
  not-installed)
    if [ "${PROBE_TIMED_OUT:-0}" = "1" ]; then
      print_row "Codex --plugin-dir" "unknown" "INFO" "probe timed out — re-run pnpm run doctor"
    else
      print_row "Codex CLI" "not installed" "INFO" "optional (Codex agent type)"
    fi
    ;;
  *)
    # Defensive default — if a future probe state is added but a doctor
    # update is forgotten, surface that as an unknown state rather than a
    # silently dropped row.
    print_row "Codex --plugin-dir" "$PROBE_RESULT" "WARN" "unknown probe state"
    ;;
esac

# ---------------------------------------------------------------------------
# Optional: free TCP ports
# Try `ss` first (Linux), fall back to `lsof` (macOS / minimal containers).
# A port being held isn't fatal — KOOKR_PORT can override 4800. Report as WARN.
# ---------------------------------------------------------------------------
port_in_use() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -lntH 2>/dev/null | awk '{print $4}' | grep -qE "[:.]${port}\$"
  elif command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1
  else
    return 2
  fi
}

check_port() {
  local port="$1"
  local label="$2"
  local fix="$3"
  port_in_use "$port"
  case $? in
    0)
      print_row "Port $port" "in use" "WARN" "$label"
      add_fix "Port $port is in use. $fix"
      WARNS=$((WARNS + 1))
      ;;
    1)
      print_row "Port $port" "free" "OK" "$label"
      ;;
    *)
      print_row "Port $port" "unknown" "INFO" "install ss or lsof to probe"
      ;;
  esac
}

check_port 4800 "default backend" "Override with KOOKR_PORT=<n> or KOOKR_PORT=auto (issue #13)."
check_port 5173 "Vite dev server" "Stop the existing dev server, or run pnpm dev:frontend -- --port <n>."

# ---------------------------------------------------------------------------
# Optional: .env file (informational only)
# ---------------------------------------------------------------------------
ENV_FILE="$REPO_ROOT/.env"
if [ -f "$ENV_FILE" ]; then
  # Summarize a few well-known feature flags without leaking the full file.
  ENV_FLAGS=()
  for key in KOOKR_STT KOOKR_TTS KOOKR_BYPASS_ALL_PERMISSIONS; do
    val="$(grep -E "^${key}=" "$ENV_FILE" 2>/dev/null | tail -n1 | cut -d= -f2-)"
    if [ -n "$val" ]; then
      ENV_FLAGS+=("$key=$val")
    fi
  done
  if [ "${#ENV_FLAGS[@]}" -gt 0 ]; then
    print_row ".env file" "present" "OK" "(${ENV_FLAGS[*]})"
  else
    print_row ".env file" "present" "OK" "(no flags set)"
  fi
else
  print_row ".env file" "not present" "INFO" "optional; copy .env.example to enable voice/Telegram/etc."
fi

# ---------------------------------------------------------------------------
# Optional: data-directory disk headroom, tasks.sqlite freelist, orphan Chrome
# (advisory only — never auto-kills or deletes anything; umbrella #4557)
# ---------------------------------------------------------------------------
KOOKR_DATA_DIR="${KOOKR_DIR:-$HOME/.kookr}"
DISK_PROBE_DIR="$KOOKR_DATA_DIR"
[ -d "$DISK_PROBE_DIR" ] || DISK_PROBE_DIR="$HOME"
if command -v df >/dev/null 2>&1 && [ -d "$DISK_PROBE_DIR" ]; then
  DISK_USED_PCT="$(df -P "$DISK_PROBE_DIR" 2>/dev/null | awk 'NR==2 { gsub(/%/, "", $5); print $5 }')"
  if [[ "$DISK_USED_PCT" =~ ^[0-9]+$ ]]; then
    DISK_FREE_PCT=$((100 - DISK_USED_PCT))
    if [ "$DISK_FREE_PCT" -lt 15 ]; then
      print_row "data-dir disk" "${DISK_FREE_PCT}% free" "WARN" "$DISK_PROBE_DIR"
      add_fix "Low free disk on $DISK_PROBE_DIR (${DISK_FREE_PCT}% free). Run: kookr maintenance prune --dry-run"
      WARNS=$((WARNS + 1))
    else
      print_row "data-dir disk" "${DISK_FREE_PCT}% free" "OK" "$DISK_PROBE_DIR"
    fi
  fi
fi

TASKS_SQLITE="$KOOKR_DATA_DIR/tasks.sqlite"
if [ -f "$TASKS_SQLITE" ] && command -v python3 >/dev/null 2>&1; then
  SQLITE_PROBE="$(
    python3 - "$TASKS_SQLITE" <<'PY' 2>/dev/null || true
import sqlite3, sys, urllib.parse
path = urllib.parse.quote(sys.argv[1])
conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=2.0)
try:
    page_count = conn.execute("PRAGMA page_count").fetchone()[0]
    freelist_count = conn.execute("PRAGMA freelist_count").fetchone()[0]
    page_size = conn.execute("PRAGMA page_size").fetchone()[0]
finally:
    conn.close()
print(f"{page_count} {freelist_count} {page_size}")
PY
  )"
  if [ -n "$SQLITE_PROBE" ]; then
    read -r SQL_PAGES SQL_FREE SQL_PSIZE <<<"$SQLITE_PROBE"
    if [[ "$SQL_PAGES" =~ ^[0-9]+$ ]] && [[ "$SQL_FREE" =~ ^[0-9]+$ ]] && [ "$SQL_PAGES" -gt 0 ]; then
      SQL_MB=$(( (SQL_PAGES * SQL_PSIZE) / 1048576 ))
      SQL_FREE_PCT=$(( (SQL_FREE * 100) / SQL_PAGES ))
      if [ "$SQL_PAGES" -ge 256 ] && [ "$SQL_FREE_PCT" -ge 50 ]; then
        print_row "tasks.sqlite" "${SQL_MB} MiB (${SQL_FREE_PCT}% free)" "WARN" "freelist bloated"
        add_fix "tasks.sqlite is ${SQL_FREE_PCT}% empty (${SQL_MB} MiB). Compact it via Diagnostics -> Maintenance & Repair -> Run Cleanup, or offline with sqlite3 '$TASKS_SQLITE' 'VACUUM;'."
        WARNS=$((WARNS + 1))
      else
        print_row "tasks.sqlite" "${SQL_MB} MiB (${SQL_FREE_PCT}% free)" "OK"
      fi
    fi
  fi
fi

if [ -d /proc ] && command -v python3 >/dev/null 2>&1; then
  ORPHAN_CHROMES="$(
    python3 - <<'PY' 2>/dev/null || true
import os, re, time
chrome_re = re.compile(r"(?:^|/)(?:google-chrome(?:-[a-z]+)?|chromium(?:-browser)?|chrome(?:-headless-shell)?|headless_shell)$", re.I)
btime = None
try:
    with open("/proc/stat", "r", encoding="utf-8") as f:
        for line in f:
            if line.startswith("btime "):
                btime = float(line.split()[1])
                break
except OSError:
    pass
now = time.time()
found = []
for name in os.listdir("/proc"):
    if not name.isdigit():
        continue
    pid = int(name)
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            raw = f.read().decode("utf-8", errors="ignore")
    except OSError:
        continue
    if not raw:
        continue
    tokens = [t for t in raw.split("\0") if t]
    if not tokens or not chrome_re.search(tokens[0]):
        continue
    if any(t.startswith("--type=") for t in tokens):
        continue
    if not any(t in ("--use-angle=swiftshader", "--use-angle=swiftshader-webgl") for t in tokens):
        continue
    age_s = None
    if btime is not None:
        try:
            with open(f"/proc/{pid}/stat", "r", encoding="utf-8") as f:
                stat = f.read()
            rp = stat.rfind(")")
            if rp > 0:
                fields = stat[rp + 2:].split()
                age_s = max(0.0, now - (btime + float(fields[19]) / 100.0))
        except (OSError, IndexError, ValueError):
            pass
    deleted_cwd = False
    try:
        cwd = os.readlink(f"/proc/{pid}/cwd")
        deleted_cwd = not os.path.exists(cwd)
    except OSError:
        pass
    if (deleted_cwd and (age_s is None or age_s >= 60)) or (age_s is not None and age_s >= 3600):
        found.append(f"{pid}({'deleted-cwd' if deleted_cwd else f'{age_s/3600:.1f}h'})")
if found:
    print(f"{len(found)} " + ",".join(found[:8]))
PY
  )"
  if [ -n "$ORPHAN_CHROMES" ]; then
    read -r ORPHAN_COUNT ORPHAN_SAMPLE <<<"$ORPHAN_CHROMES"
    print_row "orphan browsers" "${ORPHAN_COUNT} suspected" "WARN" "$ORPHAN_SAMPLE"
    add_fix "Suspected orphaned SwiftShader headless Chrome root process(es): $ORPHAN_SAMPLE. Inspect before killing manually (never auto-killed)."
    WARNS=$((WARNS + 1))
  else
    print_row "orphan browsers" "0 suspected" "OK" "(swiftshader check)"
  fi
fi

# ---------------------------------------------------------------------------
# Summary + actionable fixes
# ---------------------------------------------------------------------------
echo
if [ "$FAILS" -eq 0 ] && [ "$WARNS" -eq 0 ]; then
  printf "${C_GREEN}All checks passed.${C_RESET}\n"
  exit 0
fi

if [ "$FAILS" -eq 0 ]; then
  printf "${C_YELLOW}Required checks passed; %d optional warning(s).${C_RESET}\n" "$WARNS"
else
  printf "${C_RED}%d required check(s) failed${C_RESET}" "$FAILS"
  if [ "$WARNS" -gt 0 ]; then
    printf "${C_YELLOW}; %d warning(s)${C_RESET}" "$WARNS"
  fi
  printf ".\n"
fi

if [ "${#FIX_LINES[@]}" -gt 0 ]; then
  echo
  echo "Suggested fixes:"
  for line in "${FIX_LINES[@]}"; do
    printf "  - %s\n" "$line"
  done
fi

[ "$FAILS" -eq 0 ]
