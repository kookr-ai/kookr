---
name: bug-hunt-swarm
group: testing
description: Run a time-boxed parallel swarm of read-only bug hunters against any repository, deduplicate and locally validate every finding, and file only proven bugs as issues.
keywords: bug hunt, bug hunting, swarm, find bugs, mutation testing, call graph, validation, repro, security audit, edge cases
related: adversarial-swarm-analysis, agent-fleet-orchestration, github-issue-workflow
---

# Bug Hunt Swarm

Lead a bounded parallel swarm of read-only agents to uncover as many **real, reproducible** bugs as possible in any repository, and report only locally validated, non-duplicate issues.

Keep this guide lean. Treat the lenses below as starting points, not a ceiling — let capable models explore creatively.

## Core Principles

- **Fresh, read-only target.** Audit a current checkout of the default branch (or requested ref) without modifying repo files. Put reproduction scripts in temporary directories.
- **Deduplicate upfront.** Snapshot open issues, recently closed bug issues/PRs, and active PRs first; share that exclusion list with every hunter so effort goes to unfixed bugs.
- **Partition by territory and seam.** Split the codebase into mostly non-overlapping areas up to the agent cap, and reserve at least one cross-cutting hunter for seams between modules.
- **Time-box and report back.** Give each hunter a clear clock budget so findings return with margin left for leader verification. Hunters report candidates to the lead; only the lead files issues.
- **Prove before filing.** Reject speculative smells. Every filed bug must have a concrete local reproduction run by (or re-run by) the lead against current HEAD with observed failing output.
- **Right-size issue filing.** File distinct high-severity root causes individually; batch closely related lower-severity bugs by subsystem so the tracker stays actionable and clean.

## High-Level Hunting Lenses (non-exhaustive)

- **Call graphs & seams:** guards, locks, validation, or contracts enforced on one path and omitted on another.
- **Mutation testing & test blind spots:** critical logic where flipping a condition or boundary leaves tests green; fakes that hide real failures.
- **Concurrency, state & recovery:** races, partial writes, stale state after retries or crashes, and lock semantics.
- **Boundaries & invariants:** empty/zero/negative/non-finite inputs, overflow, duplicates, encoding/locale, and stale caches.
- **Security & untrusted input:** traversal, injection/escaping, secret leaks, auth/origin checks, and algorithmic blowups.
- **Config & tooling:** schema-vs-runtime drift, recent refactors, CLI/script quoting and exit codes.

## Output per Verified Bug

Include a concise `<area>: <what is wrong>` title, severity, exact `path:line`, root cause, minimal local repro command with observed output, suggested fix direction, and a brief duplicate-check note.

## Improving This Skill

After each run, review signal-to-noise (valid bugs, rejected false positives, duplicates, missed bug classes). Update this skill only with durable, repo-agnostic principles — cut anything overly specific so future models keep full freedom.
