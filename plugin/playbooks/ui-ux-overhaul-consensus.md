---
name: UI/UX Overhaul Consensus
description: Audit a live web app read-only across breakpoints and panels, iterate 10 ranked overhaul proposals across 4 persistent specialist agents for 5 rounds (locking the Top 3 and tracking Kendall's W), render HD before/after mockups, and publish an interactive Open Artifact plus a 3-wave blueprint spec ready for implementation.
repo-tags: [github]
tags: [workflow, ui, ux, design, audit, consensus]
checklist:
  - "Verified targetUrl is reachable and audited it strictly read-only across all requested viewports and panels (no destructive clicks or repo edits)"
  - "Captured retina before-screenshots plus DOM telemetry (overlaps, hit targets, font scale, z-index, contrast, overflow, CLS, console errors, and axe violations)"
  - "Drafted proposalCount non-overlapping proposals grounded in captured evidence and ranked them 1..proposalCount (deduping against priorArtifactPath when provided)"
  - "Spawned specialistCount distinct persistent specialist subagents and ran all rounds of independent critique and blind full ranking ballots"
  - "Locked only the top lockedTopCount proposals between rounds while upgrading, fusing, or replacing the remaining proposals, computing exact Borda totals and Kendall's W each round"
  - "Rendered HD (@2x) before/after visual mockups for every final proposal using realistic data shapes from the live audit"
  - "Published an interactive HTML Open Artifact with ranking table, bump chart, Kendall's W trend, ballot explorer, before/after comparisons, and screenshot gallery, and saved blueprint-spec.md"
  - "Honored executeWaves={{executeWaves}} (default false stops at the artifact and blueprint spec; true launches cohesive wave PRs, 1 PR per wave)"
parameters:
  - name: repoFullName
    description: "Target repository (owner/repo). Blank uses the launch project / current git remote."
    required: false
    type: select
    source: tracked-projects
    defaultFrom: git-remote
  - name: targetUrl
    description: "Running read-only URL of the app to audit (e.g. http://127.0.0.1:4800/ or http://localhost:3000/)."
    required: true
    default: ""
  - name: proposalCount
    description: "Number of non-overlapping UI/UX overhaul proposals to draft and rank."
    required: true
    default: "10"
  - name: lockedTopCount
    description: "How many top-ranked proposals stay locked between rounds while only the remaining proposals are replaced or upgraded."
    required: true
    default: "3"
  - name: specialistCount
    description: "Number of distinct specialist subagents kept across all rounds."
    required: true
    default: "4"
  - name: rounds
    description: "Number of iterative critique-and-ballot rounds."
    required: true
    default: "5"
  - name: viewports
    description: "Comma-separated WxH viewports to capture and measure."
    required: true
    default: "390x844,1280x720,1440x900,1920x1080"
  - name: priorArtifactPath
    description: "Optional path to a previous overhaul artifact or blueprint-spec.md so this run credits resolved fixes and targets only net-new issues or regressions."
    required: false
    default: ""
  - name: executeWaves
    description: "If 'true', proceed after the artifact and blueprint are finalized to implement the waves (1 cohesive PR per wave). Default 'false' stops at the deliverable for review."
    required: true
    default: "false"
    type: select
    options:
      - label: "Design & blueprint only (default)"
        value: "false"
      - label: "Also execute implementation waves (1 PR per wave)"
        value: "true"
---

## Objective

Run a structured, evidence-backed UI/UX overhaul ideation cycle against `{{targetUrl}}` (`{{repoFullName}}`). Instead of logging individual bugs sequentially (as an interactive UX dogfooding loop does), this playbook captures a complete visual and telemetry snapshot of the live product, drives `{{specialistCount}}` persistent specialist agents through `{{rounds}}` consensus-ranking rounds, and ships two inspectable deliverables:

1. An **interactive HTML Open Artifact** showing every proposal with HD `@2x` before/after visuals, round-by-round Borda ballots, a bump chart, Kendall's `W` concordance trend, architecture/keyboard references, and the full live-audit screenshot gallery.
2. A **durable `blueprint-spec.md`** grouping the `{{proposalCount}}` final proposals into cohesive implementation waves (`1` PR per wave — no micro-PR churn).

Use this playbook when you want a holistic redesign roadmap with strong cross-discipline agreement before touching code; use a UX dogfooding loop when you want to test real write workflows step-by-step and file/fix discrete friction bugs immediately.

## Hard Rules

- **Strictly read-only audit on the live app.** Navigate routes, tabs, dialogs, drawers, menus, and popovers; never click destructive actions, mutate production data, or modify the running checkout.
- **Ground every claim in live evidence.** Every problem statement, severity, and mockup must cite a captured screenshot and measured DOM/accessibility telemetry from `{{targetUrl}}`. Do not invent defects or cite stale source files.
- **Respect `priorArtifactPath` when set.** List which prior proposals actually landed on the live build, do not re-propose solved defects, and focus this round on remaining gaps, newly introduced surfaces, and regressions.
- **Keep the same specialist panel across all rounds.** Reuse each subagent's conversation across rounds (`send_message`) so critique builds cumulative judgment instead of resetting context each round.
- **Verify exact math every round.** Compute Borda points (`proposalCount` for rank 1 down to `1` for last place), assert the sum across all ballots equals `specialistCount × proposalCount × (proposalCount + 1) / 2`, and compute Kendall's `W = 12S / (m²(n³ - n))` (where `m = specialistCount`, `n = proposalCount`, `S = Σ(R_j - R̄)²`).
- **Keep mockups honest and crisp.** Render `@2x` before/after visuals using realistic data shapes observed on the live app (never fake `$0.00`, placeholder lorem ipsum, or unbuilt promises disguised as live metrics).
- **Default to stopping at the blueprint (`executeWaves = false`).** Only open implementation PRs when `executeWaves` is explicitly `true` (or the operator approves execution afterward).

## Parameters

- **Repository:** `{{repoFullName}}`
- **Target URL:** `{{targetUrl}}`
- **Proposals / Lock / Specialists / Rounds:** `{{proposalCount}}` proposals · lock Top `{{lockedTopCount}}` · `{{specialistCount}}` specialists · `{{rounds}}` rounds
- **Viewports:** `{{viewports}}`
- **Prior artifact (optional):** `{{priorArtifactPath}}`
- **Execute waves:** `{{executeWaves}}`

## Phases

### Phase 1 — Live Read-Only Audit & Telemetry Capture

1. Verify `{{targetUrl}}` responds `200` and record the running version or commit SHA if exposed (e.g., `/api/health`, meta tag, or footer SHA).
2. If `{{priorArtifactPath}}` is provided, read its proposals and note which items should now be verified as resolved versus still present.
3. Drive headless Chromium (Playwright; cap parallel browsers to avoid host pressure) with `deviceScaleFactor: 2` across every viewport in `{{viewports}}`. Navigate every reachable route, primary tab, secondary tab, modal, drawer, popover, command palette, empty state, and error/degraded state **read-only**.
4. Save PNG screenshots to `<artifact-root>/assets/before/` with descriptive names (e.g., `01-inbox-1440x900.png`, `14-settings-tabs-1440x900.png`).
5. Capture structured DOM & accessibility telemetry per key surface and viewport:
   - Horizontal overflow (`scrollWidth > clientWidth`) and viewport chrome height ratio (especially mobile).
   - Interactive button/link hit targets (`<28px`, `<32px` desktop, `<44px` coarse/mobile).
   - Computed font-size distribution and contrast failures.
   - Bounding-box collisions among visible interactive controls and fixed/floating overlays.
   - `z-index` layer inventory and stylesheet size/bloat (`!important`, raw numeric z-index).
   - Cumulative Layout Shift (CLS) on initial load, console/page errors, failed network requests, and `@axe-core/playwright` serious/critical violations.
   - Qualitative friction notes: truncated labels, duplicate controls, misleading status text, missing empty-state guidance, client-only persistence pretending to be durable, and unkeyboardable flows.
6. Confirm you left the live app and target repository untouched.

### Phase 2 — Round 0 Draft (`{{proposalCount}}` Proposals)

1. Synthesize the screenshots and telemetry into exactly `{{proposalCount}}` **non-overlapping** UI/UX overhaul proposals (`I-01`..`I-10`, or up to `{{proposalCount}}`). Each proposal needs:
   - Title, concise user problem anchored to specific screenshots + telemetry numbers, concrete architectural/UI mechanism, exit criteria, and rough scope/wave tier.
   - Zero duplicate scope across proposals (if two overlap, fuse them and introduce a distinct gap).
2. Cast an initial Round 0 ordering (ranks `1..{{proposalCount}}`) based on severity, blast radius, and engineering leverage.

### Phase 3 — Assemble `{{specialistCount}}` Persistent Specialist Subagents

Spawn `{{specialistCount}}` read-only specialist subagents (all viewing the live telemetry summary and relevant `assets/before/` screenshots — adjust roles to fit the product domain when `{{specialistCount}}` differs from 4):

1. **Principal Product Designer & Information Architect** — routes, navigation clarity, density, hierarchy, cognitive load, and mobile framing.
2. **Staff Interaction Engineer** — keyboard loops, command bus, latency, triage speed, focus/Escape stacks, and multi-step flows.
3. **Design Systems & Accessibility Lead** — CSS architecture, tokens, type ramp, hit targets, WCAG contrast, ARIA semantics, responsive grids, and automated visual/axe gates.
4. **Domain, Trust & Observability Architect** — truthful status/metrics, verification receipts, error recovery, state durability, safety gates, and rollback posture.

### Phase 4 — `{{rounds}}` Iterative Consensus Rounds

For each round `r = 1 .. {{rounds}}`:

1. **Blind critique & ballot:** Send the current proposal set (with IDs, titles, mechanisms, and locked flags) plus the previous round's concise changelog to **all** `{{specialistCount}}` specialists simultaneously. Each must return:
   - Concrete critiques of weak, overlapping, underspecified, or low-leverage proposals (grounded in the live evidence).
   - Replacement or fusion proposals specifically for the **unlocked bottom `proposalCount - lockedTopCount`** slots.
   - A complete blind ranking ballot of all `{{proposalCount}}` IDs (no ties).
2. **Score & record:** Compute exact Borda totals, mean rank, standard deviation, and Kendall's `W`. Assert the total Borda points match the formula in Hard Rules. Record each agent's ballot, locked set, note, and rank trajectory.
3. **Lock Top `{{lockedTopCount}}`, evolve bottom `proposalCount - lockedTopCount`:**
   - Keep the top `{{lockedTopCount}}` proposals unchanged in the next round.
   - Upgrade, fuse, or replace **only** the remaining proposals using the strongest specialist critiques — eliminating scope overlap and sharpening concrete mechanisms and measurable exit gates.
4. **Final hardening pass (last round):** Before the final ranking, explicitly harden the set for shared data contracts, idempotency/rollback safety, keyboard chord collision freedom, responsive edge cases (`390px` touch targets & safe areas), and honest scope (no fake client-only enforcement).

### Phase 5 — Render HD `@2x` Before/After Visual Mockups

1. Build clean HTML/CSS mockup artboards (one per final proposal, e.g., `1440×900` rendered at `deviceScaleFactor: 2` → `2880×1800` PNGs) matching the app's refined visual language and displaying **real data shapes** from Phase 1.
2. Save them to `<artifact-root>/assets/after/mock-I01.png`..`mock-I10.png` and inspect key captures visually to verify crisp typography, zero clipping, zero overlaps, and unmistakable before-vs-after improvement.

### Phase 6 — Publish Interactive Open Artifact & Durable `blueprint-spec.md`

1. Publish an interactive HTML Open Artifact (`page` type via Open Artifacts) with:
   - **Overview & Live Telemetry:** running commit/URL, Kendall's `W` progression (`R1 → R{{rounds}}`), headline DOM/axe/target/CLS metrics, and (if `priorArtifactPath` was set) a brief summary of what changed since the prior overhaul.
   - **Final Consensual Ranking table:** Borda score, mean, SD, wave filter buttons, clickable rows jumping to each proposal card.
   - **Multi-Round Evolution:** interactive bump chart of rank trajectories, Kendall's `W` chart, and round-by-round agent ballot explorer with notes and locked badges.
   - **HD Proposals gallery:** one card per proposal with Before / After toggle + fullscreen zoom, problems, concrete mechanisms, and exit gates.
   - **Architecture & Chord Reference:** wave plan, shared contracts/truth rules, and collision-free keyboard map.
   - **Full Live Audit gallery:** categorized view of every captured `assets/before/` screenshot with lightbox inspection.
2. Visually snapshot the live Open Artifact page to verify zero broken images, clean contrast, and working layout.
3. Write a durable `blueprint-spec.md` (under `~/.kookr/playbook-state/<run-id>/blueprint-spec.md` or the operator's chosen plan directory) organizing the `{{proposalCount}}` proposals into cohesive implementation waves (`1` PR per wave — normally 3 waves: foundations/collisions/shell → core workflows/proof/authoring → observability/safety/polish), with exact exit criteria, rollback posture, and keyboard map.

### Phase 7 — Report & Optional Wave Execution

- Present the live Open Artifact `view_url`, local artifact directory, `blueprint-spec.md` path, final ranking table (with `W` gain), and headline live findings.
- When `executeWaves` is `false` (default), stop here and ask whether to launch Wave 1 (1 cohesive PR per wave in fresh worktrees, with Playwright/axe gates and fresh-context independent review).
- When `executeWaves` is `true`, execute the waves sequentially in fresh worktrees (`1` PR per wave), reusing parallel subagents for disjoint slices and verifying every wave against the playbook's DOM/axe/CLS exit gates and independent review before moving to the next wave.

## Anti-Patterns

- **Re-proposing already fixed issues** because you skipped checking `{{targetUrl}}` or `{{priorArtifactPath}}`.
- **Fresh unrelated subagents every round** instead of persistent specialists that remember prior critiques and ballots.
- **Mutating the Top `{{lockedTopCount}}` mid-iteration**, breaking the convergence constraint.
- **Unverified Borda/Kendall math** or fabricated telemetry numbers.
- **Low-res text-only mockups** or generic wireframes divorced from the app's real layouts and data shapes.
- **Splitting execution into dozens of micro-PRs** instead of cohesive wave PRs.
- **Clicking destructive buttons** on a live production instance during Phase 1.
