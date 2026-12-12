---
name: Weekly Wisdom Distillation
description: Once a week, turn fleet experience (KB lessons, notebook domain shelves, the _wisdom tier) into gated entries of the wisdom store, and leave a report for the operator. Guards go into the report, never into an issue.
deliveryPreAuthorized: false
autoCloseOnSignal: true
parameters:
  - name: dryRun
    description: "yes: apply nothing and write the dry-run report only (use for a first manual run)"
    required: false
    default: "no"
    type: select
    options:
      - label: "No: apply what passes the gate"
        value: "no"
      - label: "Yes: dry run"
        value: "yes"
checklist:
  - Ran `kookr wisdom-distill collect`, or stopped on "already ran" or "locked"
  - Drafted at most 20 candidates from the pool into drafts.json, each one a guard or a judgment
  - Ran `kookr wisdom-distill run` and it printed the path of the week's report
  - Reported the counts and the report path, filed no issue and sent no message
---

## Objective

Distil this ISO week's fleet experience into new entries of the private wisdom
store (`~/.kookr/wisdom`). You do the one step that needs judgment: reading the
source pool and drafting candidates. `kookr wisdom-distill` does everything
else, deterministically: it collects the sources, checks every candidate
against the gate, applies at most 5 entries with `wisdom apply`, and writes the
report that the operator's weekly digest reads.

Dry run requested: **{{dryRun}}**. When it is `yes`, add `--dry-run` to both
`kookr wisdom-distill` commands below.

This playbook makes no change to any repository: no branch, no commit, no pull
request.

### Which playbook

- **This one** writes to the **wisdom store**, through `wisdom apply` and a
  small AI-only gate. It runs on a schedule, once a week, over what the whole
  fleet recorded.
- `capitalize-wisdom` writes **knowledge-base notes** (`kb remember`) about
  what one body of work taught. Use it at the end of an experiment or a long
  investigation, not here.

The store and its rules are described in Kookr's
`docs/reference/wisdom-store.md`, section "Weekly distillation".

## Phase 1: Collect

```bash
kookr wisdom-distill collect
```

- `already ran: ...`, exit 0: this week already has a report. Stop here, and
  say so in one line. Never delete or edit a report to run again.
- `locked: ...`, exit 3: another run is in progress. Stop.
- Otherwise it prints the path of the pool (`pool.json`) and the path where
  your drafts go (`drafts.json`), both under `~/.kookr/wisdom-reports/.work/`.

## Phase 2: Draft

Read `pool.json`. Its `items` are short lessons, each with:

- `id`: what you cite (`L…` KB lesson, `N…` notebook entry, `W…` `_wisdom` document);
- `task`: the Kookr task that recorded it, **only when that is known**;
- `text`.

Its `existing` list holds the claims already in the store.

Look for judgment that **recurs**: the same lesson learned in different tasks,
said in different words. A one-off incident is not wisdom yet.

Sort each recurring lesson into one of two outcomes:

- A **guard** is a mechanical, checkable rule that a script or a hook could
  enforce, such as "refuse a commit that adds a file over 5 MB". Write
  `{"outcome": "guard", "title": "<the rule, one line>", "sources": [<ids>]}`.
  It goes into the report only. Do not file an issue for it: the repository is
  public and the sources are private.
- A **judgment** needs weighing the situation, so it becomes an entry:

```json
{
  "outcome": "judgment",
  "kind": "technique",
  "claim": "One general sentence, at most 300 characters.",
  "applies_when": "The situation, in the words someone would use to describe it.",
  "fails_when": "A real situation where following the claim is the wrong call.",
  "opposite": { "text": "The competing advice a sensible engineer would give.", "cue": "The observable fact that picks between the two." },
  "triggers": ["commit"],
  "tags": ["testing"],
  "sources": ["N012", "N031", "L004"],
  "slug": "narrow-test-before-full-suite"
}
```

Rules for a judgment. The run rejects a candidate that breaks one, so a broken
candidate is wasted:

- **Sources.** Cite at least 3 items that each support the claim, from at
  least 2 different `task` values. An item without a `task` counts as a source
  but adds no task, and all `W…` items together count as one source. Never cite
  an item that does not support the claim just to reach the count.
- **kind.** `technique` is a testable how-to. `value` is a preference weighed
  against others; it is reported but not applied yet, because applying a value
  needs value probes (a later slice). Never draft `core`.
- **General.** No repository names, issue or PR numbers, file paths or tool
  versions in claim, applies_when, fails_when or opposite. Those are
  repo-specific notes, not wisdom.
- **Real conditions.** fails_when and opposite must be real situations and
  real advice: not "never", "n/a" or a restatement of the claim.
- **slug** (optional): a short kebab-case name for the entry, 2 to 7 words, lower case, starting with a letter (`narrow-test-before-full-suite`). The entry's id becomes `w-<slug>`. Name the idea, not the repository. A slug that is malformed or already used is ignored and the entry gets a numbered id.
- **triggers**: one or more of `commit`, `pr-create`, `merge`, `reply`, `plan`,
  `triage`, `review`, `any`.
- **tags**: words of 3 letters or more that would appear in a description of
  the situation (`lookup` matches claim, applies_when and tags).
- **Not already there.** Skip anything that `existing` already says.
- **Nothing private.** No secrets, personal data or names. Do not copy item
  text verbatim when it carries any.

Draft **at most 20** candidates. Fewer, stronger candidates are better: the run
applies at most 5. If nothing recurs this week, write an empty `candidates`
list.

Write the drafts with the Write tool to the `drafts.json` path that collect
printed:

```json
{ "drafter_model": "<your exact model id, for example claude-opus-5-5>", "candidates": [ ... ] }
```

`drafter_model` must be your real model id. The gate uses it to pick a blind
checker from a different model family, and it refuses to apply anything when
it cannot tell your family.

## Phase 3: Run the gate

```bash
kookr wisdom-distill run
```

For each judgment it checks, in order: the source rule, `wisdom validate
--strict` on a temp copy of the store, and a blind check by a model of another
family that sees only claim, applies_when, fails_when and opposite. A technique
that passes is applied as `status: active`, with an approval record naming the
gate results and both models. It applies nothing when `pause.json` is present
in the reports directory, or when no checker of another family can be reached
("gate unavailable").

- Exit 0: it prints the report path and the counts.
- Exit 3: the run lost its lock (it went stale and another run took it). Stop.
- Exit 1 with `stale collect`: the lock was taken in a week before last week. Run `collect` again.
- Exit 1: print the error and stop. Do not retry with edited reports or pools.

## Phase 4: Report

End with a short summary: the week, the report path, and the counts of
applied, values, rejected and guards, plus any line from `errors`. Do not
paste claims into any GitHub issue, pull request or comment. Send no message
to the operator: the weekly digest delivers the report.

## Idempotency

- One report per ISO week (UTC). A second run in a week that has one stops at
  collect with "already ran", and the report is never overwritten.
- A dry run writes `distill-<YYYY>-W<ww>.dry-run.json` and does not count as the
  week's run. Its report lists the candidates that passed under `would_apply`,
  not under `rejected`.
- Entries already applied by a run that crashed before its report are kept in
  the week's journal and count toward the 5.

## Anti-patterns

- Editing the store by hand, or calling `wisdom apply` yourself. The run is the
  only writer here, and the write guard blocks direct edits to the store.
- Inventing a `task` label, or citing unrelated items to pass the source rule.
- Filing an issue for a guard, or quoting a private source anywhere public.
- Rerunning after "already ran" by deleting the report.
