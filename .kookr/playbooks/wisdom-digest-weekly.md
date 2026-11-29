---
name: Wisdom Digest (weekly)
description: Spool the weekly wisdom digest, one low-priority info signal that reaches the operator's Telegram, summing up the latest distillation report, the pause state and the monthly review (issue #4316, M4). One command; it never writes the wisdom store.
tags: [wisdom, digest, scheduled, read-only]
cwd: $HOME/git/kookr
checklist:
  - Ran `kookr wisdom-review digest` once and reported its one-line output (spooled, or already spooled this week)
  - Did not read or write ~/.kookr/wisdom, and wrote nothing but the digest signal and its state file
  - Did not send any other message to the operator
---

## Objective

Push this week's wisdom digest to the operator. The operator's rule: information
comes to them; they do not go looking for it. The digest is one operator signal
of kind `info` from source `wisdom-digest`, which the Telegram allowlist lets
through at the default `decisions` level (it never goes to Discord).

## Steps

1. Run exactly:

   ```bash
   kookr wisdom-review digest
   ```

   It reads `$KOOKR_WISDOM_REPORTS_DIR` (default `~/.kookr/wisdom-reports/`): the
   latest `distill-<YYYY>-W<ww>.json`, `pause.json` and `reviews/`. A missing or
   unreadable report still produces a digest that says so. It spools one signal
   per ISO week: a second run the same week prints "already spooled" and does
   nothing. Both outcomes are a success.
2. Put its output line in your completion summary.

## Rules

- Do not pass `--force`: a rerun must not send the digest twice.
- Do not edit the digest, the reports or the review records, and do not read the
  wisdom store. If the command fails (exit code other than 0), report the error
  text as it is; do not try another way to send the digest.
- Do not message the operator in any other way (no `kookr ask`).
