---
name: Codebase Improvement Fleet
description: Fan out a parallel fleet of specialized read-only auditors across onboarding/DX, backend performance, frontend UI/UX, error handling/resilience, and architecture/security against a fresh worktree, verify their top findings against real code and tests, implement the highest-ROI low-risk fixes with regression tests, and route larger items to deduped follow-up issues
repo-tags: [github]
tags: [workflow, audit, quality]
deliveryPreAuthorized: true
autoCloseOnSignal: true
parameters:
  - name: repoFullName
    description: "Target repository (owner/repo). Blank uses the launch project / current git remote."
    required: false
    type: select
    source: tracked-projects
    defaultFrom: git-remote
  - name: baseBranch
    description: "Remote base branch to fetch and cut the fresh audit/implementation worktree from."
    required: false
    default: "main"
  - name: focusAreas
    description: "Comma-separated auditor lenses to launch. Default runs all five: onboarding,performance,frontend-ux,error-handling,architecture."
    required: false
    default: "onboarding,performance,frontend-ux,error-handling,architecture"
  - name: maxFixesPerPr
    description: "Hard cap on distinct Small/Low-risk improvements to implement in one PR so the diff stays cohesive, reviewable, and fast to verify."
    required: false
    default: "8"
  - name: fileFollowUpIssues
    description: "Whether to file deduped GitHub issues for verified Medium/Large findings that exceed the single-PR budget."
    required: false
    default: "false"
    type: select
    options:
      - label: "Report in summary only (default)"
        value: "false"
      - label: "File deduped follow-up issues"
        value: "true"
  - name: maxFollowUpIssues
    description: "Maximum follow-up GitHub issues to file when fileFollowUpIssues is true."
    required: false
    default: "5"
  - name: mergeAfterImplementation
    description: "Whether to merge the PR autonomously after local verification and an exact-head independent review pass (when repo policy allows)."
    required: false
    default: "true"
    type: select
    options:
      - label: "Merge after green gates + independent review (default)"
        value: "true"
      - label: "Open PR only (leave for human merge)"
        value: "false"
checklist:
  - "Refreshed origin/{{baseBranch}} and created a fresh worktree; all auditors inspected that fresh tree, not a stale checkout"
  - "Fetched open GitHub issues and recent commits upfront and passed them as an exclusion list to every auditor"
  - "Ran specialized read-only auditors in parallel with the strict file:line evidence contract"
  - "Independently read every shortlisted finding's source lines and existing unit tests before editing"
  - "Implemented up to {{maxFixesPerPr}} verified high-ROI Small/Low-risk fixes with targeted regression tests for each"
  - "Ran targeted tests, typechecks, production build, and repo static validators locally before pushing"
  - "Completed independent merge review and delivery according to {{mergeAfterImplementation}} and repo policy"
---

## Objective

Systematically uncover and ship the highest-value, concrete improvements across `{{repoFullName}}` by running a parallel fleet of specialized read-only codebase auditors, verifying their best evidence directly against current code and tests, shipping the highest-ROI low-risk fixes in one clean PR with regression tests, and surfacing larger structural items without bloating the PR.

Unlike docs-first user simulation (`product-improvement-autoloop`) or single-axis structural scans (`architecture-health-check`), this playbook audits **live implementation paths end-to-end** across five complementary engineering lenses and carries the best low-risk fixes straight through verified delivery.

## Parameters & Guardrails

- **Repository:** `{{repoFullName}}` (base: `origin/{{baseBranch}}`)
- **Focus lenses:** `{{focusAreas}}`
- **Implementation cap:** at most `{{maxFixesPerPr}}` distinct fixes in the PR (prefer 1–2 top wins per active lens; keep diffs tight and reviewable — do not turn one run into a 50-file mega-refactor).
- **Follow-up routing:** `fileFollowUpIssues={{fileFollowUpIssues}}` (cap `{{maxFollowUpIssues}}`). Never silently drop verified Medium/Large findings; either file deduped issues or include a concise evidence-backed backlog table in the final summary.
- **Delivery:** `mergeAfterImplementation={{mergeAfterImplementation}}`. Never merge without local verification and an exact-head independent review pass on hard-gate repositories.

## Phases

### Phase 1 — Fresh Worktree & Pre-Flight Context (Zero Stale Evidence)

1. Refresh the remote base and cut a fresh worktree from `origin/{{baseBranch}}`:
   ```bash
   git fetch origin "{{baseBranch}}"
   git worktree add "../<repo>-fleet-audit-<short-id>" -b "feat/fleet-audit-<short-id>" "origin/{{baseBranch}}"
   ```
   Do **not** inspect or edit a pre-existing main checkout — it may be hundreds of commits behind `origin/{{baseBranch}}`.
2. In the background, install dependencies in the fresh worktree (e.g. `pnpm install --frozen-lockfile` or the repo's package manager) so the test runner and typechecker are warm by the time the auditors return.
3. Build the pre-flight deduplication list before launching auditors:
   - Recent commits: `git -C <worktree> log --oneline -30`
   - Open issues (up to 60): `gh issue list --repo "{{repoFullName}}" --state open --limit 60 --json number,title,labels`
   - Top-level source layout (`src/`, `bin/`, `scripts/`, etc.) so each auditor receives exact target paths.

### Phase 2 — Launch the Parallel Auditor Fleet

Spawn one read-only research subagent per active lens in `{{focusAreas}}` **in parallel**. Give every auditor:
- The **absolute path of the fresh worktree** (with an explicit rule to read ONLY from that path).
- The **open-issue exclusion list** from Phase 1 so no agent wastes effort rediscovering tracked work.
- The **Strict Evidence Contract** below.

#### Auditor Lenses

1. **`onboarding` — Onboarding, First-Run & CLI DX**
   - Startup/preflight checks, CLI entrypoints, `doctor`/health commands, `.env`/config discovery, global or outside-repo invocations (`process.cwd()` vs package root), first-run empty states, docs-vs-runtime drift.
2. **`performance` — Backend & Hot-Path Performance**
   - Synchronous I/O (`readFileSync`, `writeFileSync`, `statSync`, `execFileSync`) on HTTP, WebSocket, or periodic timer paths; redundant full-fleet `JSON.stringify` or N+1 queries; O(N²) loops; unbounded Maps/Sets/arrays that never evict terminated/archived entities.
3. **`frontend-ux` — Frontend UI/UX & Render Performance**
   - Unbounded polling loops (especially after 4xx/config-disabled responses or in hidden tabs); global keyboard shortcut leaks behind open modals; silent failed user mutations (ignored send/fetch errors or stuck optimistic state); missing panel/modal error boundaries; broad store subscriptions causing O(M×N) selector scans or full-panel re-renders.
4. **`error-handling` — Error Handling & Resource Resilience**
   - Corrupt persistence files wiped on routine shutdown/restart; unhandled `EventEmitter` / `FSWatcher` `'error'` events; un-cancellable timers (by-value handle capture or missing `stopped` guard); unbounded `fetch()` / subprocess hangs in serial loops; async stop-vs-await resurrection races.
5. **`architecture` — Architecture, Concurrency & Security Consistency**
   - Drifted duplicate implementations of security-critical logic (e.g. secret redaction, auth/scope checks, status sets); read-modify-write lost-update races; lifecycle races (`create` vs `kill`/`close`); layer boundary violations or unsafe casts hiding runtime mismatches.

#### Strict Evidence Contract (Include Verbatim in Every Auditor Prompt)

Return **at most 4–5 highest-value verified findings**. Skip stylistic nitpicks and speculative refactors. Every finding MUST contain:
1. **Title & concrete impact** (latency, memory, data loss, security leak, or user-visible breakage).
2. **Exact `file:line` paths** inside the fresh worktree and a brief quote of the actual code read.
3. **Surgical proposed fix** (specific behavior change, not vague advice).
4. **Scope & Risk:** `Small` (1–3 files) / `Medium` (4–8 files) / `Large` (>8 files) and `Low` / `Medium` / `High` risk.

### Phase 3 — Synthesize, Independently Verify, and Route

Wait for all launched auditors to finish, then:

1. **Rank findings using three signals:**
   - **Multi-auditor convergence:** bugs independently discovered by 2+ auditors jump to the top (almost always high-signal real defects).
   - **Impact severity:** silent data loss, credential leaks, deterministic resource leaks, hot-path event-loop stalls, and broken onboarding/UI safety outrank minor cleanups.
   - **Blast radius:** prefer `Small` + `Low`-risk fixes for immediate PR implementation.
2. **Verify before editing (mandatory):**
   - For every shortlisted finding, read the actual target lines **and** the module's existing unit tests in the fresh worktree.
   - Drop or narrow any change that conflicts with an intentional documented contract or existing test invariant (for example, an explicit CLI output contract or a specialized scrubber with tailored rules).
   - Check module format (`CommonJS` vs `ESM`), existing helper patterns, and test fixture conventions before writing code.
3. **Route each verified finding cleanly:**
   - **Implement now (up to `{{maxFixesPerPr}}`):** select the highest-ROI `Small`/`Low`-risk wins across the active lenses (aim for balanced coverage across lenses rather than all fixes in one subsystem).
   - **Follow-up backlog:** verified `Medium`/`Large` or higher-risk findings go into the final summary (and, when `fileFollowUpIssues=true`, into up to `{{maxFollowUpIssues}}` deduped GitHub issues with `file:line` evidence and proposed scope).

### Phase 4 — Implement With Mandatory Regression Tests

Apply the selected fixes in logical batches inside the fresh worktree:

1. **One regression test per fix.** Every bug fix or optimization must ship with a test that fails before the fix and passes after (e.g., cache hit verification, zero-call spy on skipped serialization, HTTP 409 poll stop, modal shortcut blocking, corrupt-file persistence refusal, timer/watcher stop-race test, secret redaction test).
2. **Test hygiene guardrails:**
   - Split synthetic secret literals in tests (e.g. `['github', '_pat_...'].join('')`) so secret scanners never flag fixtures.
   - Keep filesystem and git operations strictly inside `mkdtemp` directories.
   - Preserve backwards compatibility for existing callers and lightweight test mocks (e.g. optional parameters, defensive checks like `typeof watcher.on === 'function'`).

### Phase 5 — Local Verification

Run every applicable local gate in the fresh worktree before committing:

1. All targeted unit tests for every modified and newly added file (plus close callers when shared contracts changed).
2. All typechecks (`build:server`, `check:e2e`, `check:frontend`, or the repo's equivalents) and production build (`build:frontend` / `build`).
3. Repo-specific static checks (import cycles, shell portability if `.sh` files changed, skill/playbook/doc validators if applicable).
4. Inspect `git status -s` and `git diff --stat` to confirm no stray artifacts, debug leftovers, or unintended edits.

### Phase 6 — Review & Delivery

1. Commit cleanly on the feature branch with a clear cold-reader commit message (intent first, grouped by improvement area, verification commands and counts).
2. Follow the repository's delivery workflow:
   - Run an exact-head independent merge review on `HEAD` (respecting the repo's required reviewer lane and review-state marker rules).
   - Fix any blocking review findings on a new commit and re-run targeted tests + fix-check review.
   - Push the branch and open the PR using the repository's PR template with complete verification evidence and cold-reader prose.
   - If `mergeAfterImplementation=true` and repo policy permits autonomous merge, merge via the repo's sanctioned merge command (e.g. `kookr merge <PR> --repo {{repoFullName}}` when configured) and report the merged commit or staging handoff.
   - If `fileFollowUpIssues=true`, file up to `{{maxFollowUpIssues}}` deduped follow-up issues for the remaining verified Medium/Large findings.
3. End with a clear summary covering: what was shipped (grouped by lens), verification evidence, PR/merge status, and the prioritized table of verified deferred findings.

## Anti-Patterns

- **Never audit a stale checkout.** Always cut a fresh worktree from `origin/{{baseBranch}}` before spawning auditors; stale files produce phantom findings and wasted cycles.
- **Never skip reading existing tests before editing.** Auditors optimize for finding defects and can miss intentional contract tests; verifying tests first prevents churn.
- **Never pack 25 fixes into one PR.** Respect `{{maxFixesPerPr}}`; a focused 6–10 fix PR lands cleanly on the first review, whereas a sprawling diff stalls in review or breaks unrelated tests.
- **Never ship a fix without a regression test.** Every behavioral or performance improvement must be pinned by a deterministic unit test.
- **Never duplicate already-open issues.** Always pass the live open-issue list into every auditor prompt and re-check before filing follow-ups.
