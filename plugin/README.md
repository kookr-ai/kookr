# Kookr Toolkit — Claude Code Plugin

Skills and review subagents shipped with [Kookr](https://github.com/kookr-ai/kookr) for use with Claude Code in any project.

## Install

```
claude
> /plugin marketplace add kookr-ai/kookr
> /plugin install kookr-toolkit@kookr
```

After installation, the toolkit is available in every Claude Code session on your machine.

## Update

```
> /plugin marketplace update kookr
```

## What's included

**Code patterns:** `typescript-type-safety`, `error-handling-patterns`, `async-flow-control`, `dependency-injection-patterns`, `domain-driven-design`, `monorepo-architecture`, `requirements-engineering`, `state-machine-workflow-patterns`, `process-lifecycle-patterns`, `realtime-state-sync`, `event-driven-messaging-patterns`, `logging-design-patterns`, `shell-subprocess-safety`, `safe-refactoring`, `testing-patterns`, `playwright-e2e-patterns`, `websocket-dashboard`.

**Workflow:** `git-commit-discipline`, `tdd-workflow`, `token-efficiency`, `agent-efficiency-retrofit`, `claude-code-metrics-analysis`, `hook-driven-workflow-enforcement`, `e2e-agent-testing`, `github-issue-workflow`, `github-labels` (kookr-ai/kookr issue and PR label taxonomy), `github-trending-repos`, `placement-picker` (decide where a new rule, skill, hook, or memory belongs), `ui-mockup-variants` (offer design mockup variants before implementing any UI change), `adversarial-swarm-analysis` (cast conflicting expert roles, run them blind and in parallel, attack their consensus, synthesize a verdict that keeps the disagreement), `parallel-subagent-experiments` (for a hard, open research or design problem, spawn parallel subagents each pursuing a different literature-grounded approach, demonstrate with numbers, and treat cross-approach convergence as a robustness result), `agent-fleet-orchestration` (decide whether to split a task across subagents by its shape, pick lead and worker models from measured cost, write briefs that keep cheap workers honest, and verify results instead of voting), `bug-hunt-swarm` (lean, repo-agnostic guide for running a time-boxed parallel bug-hunt swarm, deduplicating against existing issues, and locally reproducing bugs before filing).

**Writing and design review:** `clear-technical-writing` (docstrings, comments, PR bodies, and docs a cold reader can follow), `accessible-findings` (make a findings write-up — PR description, results report, journal entry — understandable to a newcomer without weakening a claim: per-figure explanation template, element checklists, and accuracy guardrails that forbid trading truth for clarity), `communication-quality-review` (review a paper/article as an expert first reader through one of ~12 communication lenses — fan out across subagents to iterate a document to clear, concise, rigor-preserving excellence), `launch-video-production` (produce a short narrated motion-graphics film locally with a fleet of agents: blind expert panel, timed storyboard, HTML scenes rendered frame by frame, local narration and synthesized sound, simulated viewers and a fact-check before draft two; ships a reusable render and audio kit), `launch-distribution` (publish a finished launch asset on the operator's own accounts through their signed-in browser: read-only recon, a researcher per platform with dated sources, one writer, a blind fact-checker, an approval page, then platform schedulers plus a one-time Kookr task), `readme-excellence` (criticize and rewrite a project README to the standard of the best READMEs and its launch film, with evidence: ranked principles from a 38-README corpus, an honesty gate, the GitHub-vs-npm two-renderers rule, a launch-alignment beat table, and a lens catalogue for blind `readme-critic` fan-out), `rfc-iterative-review` (draft an RFC, run parallel critic subagents, iterate over rounds), `mbse-system-modeling` (generate or update multi-level architecture documentation), `architecture-drift-signals` (score structural health from file-size, layering, and dependency-graph signals), `requirements-engineering`.

**Autonomous loops and merge safety:** `automation-design` (design simple feedback loops and refine them from failures and verified outcomes across projects), `autonomous-review-loop` (bounded implement-and-correct cycles with durable accounting), `autonomous-watch-loop` (long-lived poll-and-act janitor tasks), `asking-the-operator` (ask the operator a multiple-choice question over Telegram with `kookr ask` and act on the answer: when to ask, how to write options, how not to spam), `self-continuation-task` (sequential task chains where each run spawns the next), `independent-merge-review` (fresh-context exact-head verdict: hard merge gate on kookr-ai/kookr; advisory evidence where the repo documents independent review as advisory — issue #3027), `disk-reclaim` (free disk space when Kookr's disk-critical 503 or ENOSPC hits: classifies worktrees, `node_modules`, caches and Kookr data into SAFE / REVIEW tiers, reclaims SAFE automatically and asks the operator about the rest), `notebook-role-reuse` (spawn an agent that reuses an existing Agent Notebook shelf — load its lessons, write back before returning; discover shelves with `nb list`).

**Reflection:** `self-reflect` (root-cause a mistake, then implement a structural fix), `task-feedback-reflect` (act on a thumbs-up/down on a completed task), `task-snapshot-reflect` (analyze a live or finished task from an immutable snapshot).

**Agent design research (hubs):** four router skills that each point to short, evidence-based guides loaded only when needed, so they add four entries to the skill listing instead of twenty-two. `agent-evaluation` (is a score gap real, which gate accepts agent output, mergeability beyond green tests, trustworthy experiment, self-evolution and prompt-optimization loops), `agent-safety` (injected instructions in untrusted content, containing unsafe actions, predicting before hard-to-undo actions), `agent-memory-and-learning` (memory policy, post-task lessons, continual learning, agentic retrieval, skill-library design, adapting cheap workers), `agent-loop-design` (tool surface, inference budget and efficiency, long-horizon planning, failure recovery, latent vs text reasoning, internal-model signals).

**Claude Code configuration:** `claude-code-hooks` (all hook event types, payloads, and matchers), `claude-code-permissions` (permission modes, rule syntax, and settings precedence).

**Kookr operations:** Kookr-specific skills that are useful from any working
directory, such as task spawning, task supervision, CLI/API workflows, and
`playbook-authoring` (write or revise a Kookr playbook and its scheduling). These
belong in the plugin because it is the distributed toolkit surface: Kookr
injects it into spawned agents regardless of cwd, and regular Claude Code
sessions can also see it when the plugin is installed or synced locally.

**OSS contribution:** `oss-fork-manager`, `oss-pr-lessons` (one skill; its plan, critic, threshold and distill phases are reference files), `oss-pr-notebook-lessons` (helper scripts for the `oss-pr-lessons-to-notebooks` and `oss-pr-lessons-local-model` playbooks: fetch closed pull requests, write lessons to the agent notebooks, distill them into general shelves and archive the repository shelves; for the local-model route, mine with a model served on the machine into a staging folder, then consolidate and archive what was staged), `pr-review-triage`, `pr-contribution-excellence` (bundled with per-repo distilled patterns under `repo/`), `find-best-reviewers`, `rust-lang-rust-{tests,pre-push}`.

**Playbooks (`plugin/playbooks/`):** ready-to-run task templates Kookr can launch on a schedule or on demand — architecture upkeep (`architecture-health-check`, `architecture-doc-sync`, `architecture-refactor-rfc`, `architecture-refactor-phase`, `pre-refactor-assessment`, `api-consistency-audit`, `doc-implementation-gap-analysis`), issue and backlog flow (`issue-triage`, `repository-idea-scout`, `repository-pruning-scout`, `issue-proposal-refinement`, `parallel-issue-batch` — **Deliver GitHub Issues**, the front door for delivering issues: numbers / filter / natural-language selector, an optional approvable plan, and parallel children routed for efficiency, `implement-github-issue` — the single-issue engine it and Ralph/self-continuation chains use, `goal-supervisor` — always-on director that keeps operator-stated goals progressing: unblocks stuck tasks, sweeps and merges its own open PRs (on goal repos PR Watch does not cover), spawns weighted goal-fitting work, and auto-triggers idea-scout when a goal has no ready issues, `umbrella-decompose`, `product-onboarding-improvement-cycle` — gated first-time-user onboarding audit that drafts activation issues for approval, `product-improvement-autoloop` — its non-gated escalation that auto-files, implements the repo-groundable issues behind an independent-review merge gate, routes media/host-verification work to a needs-human label, and self-continues until gaps converge, `codebase-improvement-fleet` — parallel five-lens codebase audit (onboarding/DX, backend performance, frontend UI/UX, error handling/resilience, and architecture/security) against a fresh worktree that verifies top findings against real code and tests, ships the highest-ROI low-risk fixes with regression tests, and routes larger items to a prioritized backlog or follow-up issues, `bug-hunt-swarm` — time-boxed, repo-agnostic swarm of read-only bug hunters that deduplicates against open/recent issues, locally reproduces every candidate against HEAD, and files only verified bugs as issues), OSS contribution (`oss-contribution-pipeline`, `oss-bug-triage`, `oss-bug-fix`, `oss-bug-pr`, `oss-pr-lessons`, `oss-pr-lessons-to-notebooks` — mines many repositories per run into agent-notebook lessons, then distills them into general shelves and archives the repository shelves, `oss-pr-lessons-local-model` — does the mining with a model served on the machine for a set number of hours, into a staging folder, then consolidates the staged lessons into general shelves with Claude agents and archives them), and merge/verification safety (`independent-verification-lane`, `pr-merge-rebase-watchdog`, `pr-watch` — the review task a repository's PR Watch schedule launches (`kookr pr-watch enable`): reviews one open pull request security first, then merges it pinned to the reviewed commit or leaves one comment, behind a launch breaker, `incident-close-out-gate`, `test-quality-improvement`, `session-self-reflect`, `capitalize-wisdom`, `wisdom-distill` — the weekly, gated distillation of fleet lessons into the wisdom store), task supervision (`task-supervisor` — attaches to running worker tasks via `kookr supervise`, drives them to completion until a deadline, and escalates only on a dead end, destructive action, spending, or credential wall), and document quality (`article-communication-review` — fan out lens-focused reviewers over rounds to drive a paper to communication excellence without weakening its claims), and UI/UX overhaul planning (`ui-ux-overhaul-consensus` — repo-agnostic alternative to a UX dogfooding loop: audits a live web app read-only across breakpoints, runs 4 persistent specialist agents for 5 iterative Borda/Kendall's `W` ranking rounds locking the Top 3, renders HD `@2x` before/after mockups, and publishes an interactive Open Artifact plus a cohesive 3-wave `blueprint-spec.md`). See [Playbooks Reference](../docs/reference/playbooks.md) for the file format.

**Reviewer specialists (`plugin/reviewer-specialists/`):** narrow prompt templates (`conventions-specialist`, `correctness-specialist`, `deadcode-specialist`, `test-specialist`, `docs-drift-specialist`, `a11y-specialist`) consumed by the bundled `pre-pr-review` skill. Each ends with the same shared Notebook Protocol block as the agent definitions (one shelf, `code-review`, read at both layers; kept in step by `scripts/apply-notebook-protocol.mjs`).

**OSS contribution hooks (not in the marketplace plugin):** the PreToolUse / PostToolUse hooks (`pr-workflow-gate`, `oss-stale-scout-gate`, `oss-contribution-gate`, `oss-contribution-gate-posttool`) live in the Kookr repo's `hooks/` and `scripts/` dirs, not under `plugin/`, because they require explicit user-global hook installation and support runtimes where plugin hooks are not injected. Clone the Kookr repo and run the install scripts (see next section) to wire them.

**Reviewer distillation experiment:** `reviewer-distillation` (one skill; its select, prepare, predict, judge, mutate and meta phases are reference files).

**Codex PR analysis:** `codex-pr-lessons` (one skill; its plan, critic, threshold and distill phases are reference files).

**Review subagents (20):** `ambition-amplifier`, `api-surface-auditor`, `architecture-drift-detector`, `architecture-smell-scanner`, `assumption-archaeologist`, `boundary-critic`, `clear-writing-reviewer`, `delivery-pragmatist`, `dependency-graph-analyzer`, `design-experimenter`, `design-minimalist`, `failure-mode-analyst`, `macos-compat-reviewer`, `module-interface-auditor`, `operability-reviewer`, `readme-critic`, `socratic-challenger`, `state-machine-verifier`, `test-fixer`, `test-quality-reviewer`.

**Task-role agents (4):** `repo-cartographer`, `repro-builder`, `patch-author`, `change-verifier` — capability-shaped specialists an orchestrator delegates to.

**Product agents (2):** `product-owner`, `user-test-simulator` — a generic product owner that commissions a first-time-user journey, prioritizes what blocks activation, and drafts approval-ready onboarding issues (never auto-files), and the docs-first user-test simulator it commissions. Composed by the `product-onboarding-improvement-cycle` playbook.

**Every specialized agent carries its own bounded, voted [Agent Notebook](../docs/reference/agent-notebook.md)** (`nb` CLI) — each agent opens two layers of its shelf, the project shelf `<shelf>@$KOOKR_REPO_SLUG` (true only in this repo) and the domain shelf `<shelf>` (true in any repo), and writes new lessons to the narrowest layer that is true; one shared Notebook Protocol block, copied from the `notebook-role-reuse` skill, says how (`product-owner` and `user-test-simulator` have no notebook). A notebook (a *shelf*) is capped tiny by design (see [caps](../docs/reference/agent-notebook.md)), surfaced at session start as a bounded index (at most 60 shelves / 8 KB; the agent opens the shelves that fit) and maintained in a once-per-session end-of-task retrospective (upvote / downvote / remove-incorrect / add / merge). kookr dogfoods its own published [`agent-notebook`](https://www.npmjs.com/package/agent-notebook) npm package for the `nb` CLI itself.

## One-time setup for the OSS extension

A few skills (`oss-pr-lessons`, `codex-pr-lessons`, `reviewer-distillation`) and the `oss-contribute` playbook read companion files from `~/.claude/skills/pr-contribution-excellence/` and `~/.claude/reviewer-specialists/`. These paths are not auto-populated by the marketplace install. From a Kookr checkout:

```
git clone https://github.com/kookr-ai/kookr.git
bash kookr/scripts/install-hooks.sh
```

`install-hooks.sh` symlinks:

- `~/.claude/skills/pr-contribution-excellence` → `<kookr>/plugin/skills/pr-contribution-excellence`
- `~/.claude/reviewer-specialists` → `<kookr>/plugin/reviewer-specialists`
- `~/.claude/hooks/{pr-workflow-gate,oss-stale-scout-gate,oss-contribution-gate,post-merge-keyword-scan}.sh` → `<kookr>/hooks/*`

and registers each hook in `~/.claude/settings.json`. Run `bash kookr/scripts/install-oss-tracking-hook.sh` to also wire the `oss-contribution-gate-posttool.sh` tracking hook. See [`docs/hooks-setup.md`](../docs/hooks-setup.md) for the full hook table, scope-list semantics, and uninstall recipe.

## Maintainer dev workflow

Skills are in `<kookr>/plugin/skills/`, agents in `<kookr>/plugin/agents/`. To iterate on the plugin from the Kookr source tree:

```
claude --plugin-dir ~/git/kookr/plugin
> /reload-plugins   # picks up edits without restart
```

Kookr's `ClaudeCodeAdapter` already injects `--plugin-dir` automatically for every spawned Claude Code agent, so any Kookr-spawned task sees the toolkit regardless of the consumer's plugin install state. Non-spawned Claude Code sessions can also use the same skills when the plugin is installed from the marketplace or synced into the user's Claude Code skill/plugin directories.

Content under `plugin/` is the canonical distributed toolkit content. It may
reach agents through Kookr's `--plugin-dir` injection, Claude Code plugin
installation, or local sync/symlink setup. It may contain both general-purpose
engineering guidance and Kookr-specific operational guidance when that guidance
is useful outside the Kookr source repository.

The project-scope `.claude/skills/` and `.claude/agents/` directories are for
skills and agents whose natural cwd is the Kookr repository itself, such as
editing Kookr source, tests, hooks, release scripts, or repo-local architecture
docs. Do not keep Kookr runtime-operation skills there if agents need them while
working in other repositories.

## Versioning

Installed-plugin users only receive updates when `plugin.json#version` changes, so every change to bundled plugin content under `plugin/**` (skills, agents, hooks, playbooks, reviewer specialists, README, and so on, but not `plugin/.claude-plugin/plugin.json` itself) must reach `main` with a higher version. While the repository has an integration branch (`.kookr/delivery-gate.json`), the integration train adds that bump: one commit per promotion, so pull requests leave the version alone. Without an integration branch, each pull request bumps the version itself and the repo's pre-push hook enforces it.

## License

Apache-2.0 — see [the Kookr repo](https://github.com/kookr-ai/kookr).
