---
name: architecture-drift-signals
group: design-analysis
description: Language-agnostic, multi-root signals for detecting AI-induced architecture drift — file-size distribution (FP001), layer-boundary violations (FP002), circular dependencies (FP006), drift-score formula, and compact per-stack offline commands.
keywords: architecture drift, AI-generated code, layer boundary, circular dependency, god module, file size distribution, drift ratio, structural entropy, dependency graph, AI chaos index, fan-in, fan-out, oversized file, LOC threshold, multi-root, polyglot
related: monorepo-architecture, safe-refactoring, dependency-injection-patterns, domain-driven-design
---

# Architecture Drift Signals

How AI-generated codebases degrade — and how to measure it across any language and one or more source roots (`srcRoots`). Drift is **cumulative**: no single commit breaks the design, but over hundreds of sessions boundaries dissolve because every local change took the shortest path.

## Why Drift Compounds

| Code | Root cause | Mechanism |
|------|-----------|-----------|
| RC01 | **Local optimization** | Each session puts logic in the most convenient file, leaking domain rules into UI/routes and I/O into core. |
| RC02 | **Dependency-graph corruption** | Cycles, cross-layer imports, and hub modules widen blast radius and accelerate further corruption. |
| RC03 | **Structural entropy** | Rising remediation cost nudges future changes back toward the convenient hotspot. |

## The Three Detection Signals

Measure over the **union of all supplied `srcRoots`**, excluding tests, fixtures, generated code, build outputs, and vendor trees.

### FP001 — File-size distribution (drift fingerprint)

Oversized files reveal where sessions repeatedly appended logic instead of placing it behind clean boundaries.

- Bucket every production source file across all `srcRoots`: `<100` (healthy), `100–300` (acceptable), `300–500` (warning), `>500` LOC (drift signal).
- `drift_ratio_pct = 100 * (files_over_500_loc / total_files)`.
- Pull the **top-10 largest files** across all roots as drift hotspots and read them first.

| Drift ratio (% files > 500 LOC) | Severity | Interpretation |
|---------------------------------|----------|----------------|
| 0–5% | Healthy | Boundaries intact |
| 5–15% | Watch | Early drift; a few hotspots forming |
| 15–30% | **Significant** | Boundaries eroding; folders no longer reflect logic |
| > 30% | **Critical** | Architecture dissolved; folder names mislead |

### FP002 — Layer-boundary violations

Every repo orders dependencies **outer → inner** (with a thin shared contract/types tier). Substitute the repo's own names, or infer them from directory layout when `layeringRules` is empty:

```
UI / CLI / entry points  →  server / orchestration  →  adapters / I/O  →  core / domain
                                                                               ↓
                                                                   (shared: types/contracts)
```

Check both **within-root** and **cross-root** internal edges. Classify findings as:

| Finding | Severity |
|---------|----------|
| Any inner → outer runtime/link-time import (e.g., `core → server/UI`) | Critical (isolation broken) |
| Any adapter/I/O → UI/entry-point runtime import | Critical |
| Direct DB, network, HTTP, or transport calls inside core/domain | Critical |
| Domain/business logic embedded in UI components or view templates | Critical (testability broken) |
| Outer-adjacent inversion (e.g., `server → UI`) | Major |
| Type-only cross-layer edge (`import type`, `if TYPE_CHECKING:`) | Minor (no runtime coupling) |

### FP006 — Circular dependencies & hubs

Build one directed graph over all `srcRoots` using the offline extraction commands in the Stack Appendix below (never run network installs such as `npx --yes`).

| Count | Severity | Interpretation |
|-------|----------|----------------|
| 0 cycles | Healthy | DAG intact |
| 1–2 cycles | Major | Isolation compromised in those clusters |
| ≥ 3 cycles | **Critical** | Blast radius is unpredictable |
| File with > 15 imports/includes | Watch | Potential hub coupling many domains |
| File with fan-in > 10 | Watch | God module; change magnet |

## Stack Appendix (offline-only commands)

Pick the row(s) matching the languages in `srcRoots`. Always run locally; treat optional third-party tools as **only if already installed** (never `npx --yes` or `pip install`).

| Stack | Extensions (exclude tests/gen) | Import / Include Extraction | Cycle Check (offline) | Static Gate & Ratchet Checks |
|-------|-------------------------------|-----------------------------|-----------------------|------------------------------|
| **TS / JS** | `.ts .tsx .js .jsx .mjs .cjs` (skip `.test.*`, `.spec.*`, `__fixtures__`, `dist/`) | `rg -n -e 'from\s+["\x27]' -e 'import\s*\(' -e 'require\('` on internal relative/alias paths; separate `import type` | Use local `node_modules/.bin/madge --circular` **only if already installed**; else DFS over extracted edges | `tsc --noEmit`, local `eslint` config; audit `eslint-disable` / `@ts-ignore` / `@ts-expect-error` counts |
| **Python** | `.py` (skip `test_*.py`, `*_test.py`, `tests/`, `__pycache__/`, `.venv/`) | Stdlib `python3 -c` using `ast.parse` on `Import`/`ImportFrom` (skip `if TYPE_CHECKING:` for runtime graph) | DFS over `ast` graph (or local `lint-imports` if installed) | `ruff check`, `mypy`/`pyright` scope in `pyproject.toml`; audit `[tool.ruff.lint.per-file-ignores]`, `# noqa`, `# type: ignore` |
| **C / C++ / CUDA** | `.c .h .cc .cpp .hpp .inc .cu .cuh` (skip `build/`, `third_party/`, `vendor/`) | `rg -n '^\s*#\s*include\s*"'` across all roots; verify `.c`/`.cu`/`.h`/`.inc` declaration/definition parity | DFS over local `#include "..."` graph (flag mutual header includes lacking forward decls) | Compiler `-Wall -Wextra` (plus `-Wconversion` if used); check native vs WASM/CUDA build-flag or macro drift |
| **Go** | `.go` (skip `*_test.go`, `vendor/`, generated `*.pb.go`) | `GOFLAGS=-mod=readonly GOPROXY=off go list -e -f '{{.ImportPath}} -> {{.Imports}}' ./...` (module-prefixed edges) | `go list` rejects package cycles; inspect cross-package hubs + DFS if analyzing file-level clusters | `go vet ./...`, `golangci-lint` (if installed); audit `//nolint` suppressions |
| **Rust** | `.rs` (skip `target/`, inline `#[cfg(test)]` blocks) | `cargo metadata --no-deps --offline` for crate edges; `rg -n -e '^\s*(pub\s+)?use\s+crate' -e '^\s*(pub\s+)?use\s+super' -e '^\s*(pub\s+)?use\s+self'` for intra-crate | DFS over `use` / `mod` graph; crate cycles rejected by `cargo` | `cargo clippy` (if installed); audit `#[allow(...)]` scope and workspace-wide lint settings |
| **Generic fallback** | Repo source exts (skip tests, build, vendor, lockfiles) | `rg -n` for language import/include/use/require keywords resolved to local files | Inline Python DFS over extracted `(src, dst)` pairs | Inspect `Makefile`, build scripts, and pre-push/local test runners for missing checks or blanket suppressions |

Example multi-root **FP001** LOC scan (adapt `-name` patterns from the Stack Appendix):

```bash
# Example: pass one or more roots via ROOTS="src viewer sim"
: "${ROOTS:?set ROOTS}"
for r in $ROOTS; do find "$r" -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.py' -o -name '*.c' -o -name '*.h' -o -name '*.cu' \); done \
  | grep -Ev '(\.test\.|\.spec\.|(^|/)test_|_test\.|__fixtures__|__tests__|__pycache__|/tests/|/dist/|/build/|/vendor/|(^|/)node_modules/|(^|/)\.venv/|(^|/)third_party/|(^|/)target/)' \
  | sort -u | tr '\n' '\0' | xargs -0 wc -l \
  | awk 'NF>=2 && $2!="total"{n++; if($1>500)c++; print} END{printf "total=%d >500=%d ratio=%.1f%%\n", n, c, (n?100*c/n:0) > "/dev/stderr"}' \
  | sort -rn | head -10
```

## Drift Score (synthesis)

Preserve these exact weights so scores stay comparable across runs and repos:

```
drift_score = 40 * min(drift_ratio_pct / 30, 1.0)      # FP001 weight: 40
            + 35 * layer_violations_severity_factor     # FP002 weight: 35
            + 25 * cycle_severity_factor                # FP006 weight: 25

where:
  layer_violations_severity_factor = min(critical_violations / 5, 1.0)
  cycle_severity_factor           = min(cycle_count / 3, 1.0)
```

| Score | Band | Recommendation |
|-------|------|----------------|
| 0–15 | Healthy | Monitor; no action |
| 16–40 | Watch | Address top-3 hotspots within the next few PRs |
| 41–70 | **Stabilize** | Stop adding features to hotspots; break cycles; enforce local boundary gates |
| 71–100 | **Cap & Grow** | Freeze legacy zone; build new features in isolated modules with enforced boundaries |

## Drift Trajectory

```
Early    Folder layout matches intent. Drift ratio ~0%.
Watch    First cross-layer leaks appear. Drift ratio ~5%.
Mid      Hotspots reach ~400 LOC. First cycles form unnoticed.
Late     Naming diverges; folder layout lies about ownership.
Debt     Drift ratio >15%, multiple cycles, logic scattered across UI/routes.
```

## Remediation Sequence

1. **Measure** — run FP001/FP002/FP006 over all `srcRoots`, compute the score, list hotspots.
2. **Stabilize** — fix top layer violations, break critical cycles, add local lint/typecheck/import-boundary gates (do **not** propose re-enabling intentionally disabled remote CI).
3. **Cap & Grow** — freeze legacy hotspots; add new capabilities in isolated modules with enforced boundaries.

## How to use this skill

- **Agents**: `architecture-drift-detector`, `architecture-smell-scanner`, `dependency-graph-analyzer`, and `module-interface-auditor` share this rubric and Stack Appendix so findings and scores stay consistent.
- **Pre-PR / Periodic**: flag any PR pushing a file past 500 LOC or adding a cycle; track the drift score over time.
