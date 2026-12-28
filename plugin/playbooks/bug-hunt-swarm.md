---
name: Bug Hunt Swarm
description: Lead a time-boxed swarm of read-only bug-hunting agents across any repository, deduplicate and locally reproduce every finding against current HEAD, and file only verified non-duplicate issues (guided by the lean bug-hunt-swarm skill).
repo-tags: [github]
tags: [workflow, testing, audit, security, bug-hunt]
checklist:
  - "Refreshed origin/{{baseBranch}} and kept target repository read-only (repros isolated in temp dirs)"
  - "Snapshotted open/recent issues and active PRs as a duplicate-exclusion list before launching hunters"
  - "Partitioned the codebase into non-overlapping territories plus a cross-cutting seam hunter within {{maxAgents}} agents and {{timeBudgetMinutes}} minutes"
  - "Independently deduplicated and re-ran local reproductions against current HEAD before filing"
  - "Honored dryRun={{dryRun}} — filed issues only when false, with severity, file:line, root cause, repro output, and fix direction"
  - "Reported validated count, rejected/unverified count, and issue URLs"
parameters:
  - name: repoFullName
    description: "Target repository (owner/repo). Blank uses the launch project / current git remote."
    required: false
    type: select
    source: tracked-projects
    defaultFrom: git-remote
  - name: baseBranch
    description: "Remote base branch to audit."
    required: false
    default: "main"
  - name: maxAgents
    description: "Maximum parallel bug-hunting subagents."
    required: true
    default: "10"
  - name: timeBudgetMinutes
    description: "Hard wall-clock budget for the hunt (minutes)."
    required: true
    default: "20"
  - name: focusAreas
    description: "Optional comma-separated focus note or subpaths (blank = whole repository)."
    required: false
    default: ""
  - name: dryRun
    description: "Validate and report findings without creating GitHub issues."
    required: true
    default: "false"
    type: select
    options:
      - label: "File verified issues (default)"
        value: "false"
      - label: "Dry run (report only, no issues filed)"
        value: "true"
---

## Objective

Use the [[bug-hunt-swarm]] skill to run a parallel, time-boxed bug hunt on `{{repoFullName}}` (base `origin/{{baseBranch}}`), validate every candidate bug locally, and file only proven, non-duplicate issues.

## Parameters

- **Repository:** `{{repoFullName}}` (`origin/{{baseBranch}}`)
- **Swarm cap:** up to `{{maxAgents}}` parallel subagents
- **Time budget:** at most `{{timeBudgetMinutes}}` minutes total (reserve enough margin for leader re-validation and filing)
- **Focus:** `{{focusAreas}}` (when blank, partition the full repository)
- **Dry run:** `{{dryRun}}`

## Execution

1. Fetch `origin/{{baseBranch}}` and work from current HEAD read-only (isolate any scratch repros in temp dirs).
2. Gather open issues, recently closed bug issues/PRs, and open PRs to prevent duplicates.
3. Launch up to `{{maxAgents}}` specialized read-only hunters across non-overlapping areas plus a cross-cutting seam/mutation hunter, sharing the exclusion list and demanding local reproductions from each hunter. Only the lead files issues.
4. Collect reports before the deadline, deduplicate across hunters and existing issues, and locally re-verify every finding you intend to report.
5. When `dryRun` is `false`, file verified bugs (high-severity individually, related low-severity grouped cleanly by subsystem) with exact `path:line`, root cause, repro evidence, and fix direction. Leave `{{repoFullName}}` clean and unmodified.
6. End with a summary: issue URLs (or dry-run table), total validated vs. rejected/unverified, and any concise note on how to keep [[bug-hunt-swarm]] sharper and leaner for the next run.
