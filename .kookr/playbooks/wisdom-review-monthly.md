---
name: Wisdom Review (monthly)
description: Start the monthly blind review of the wisdom store on the operator's Telegram (10 entries and 3 proverb controls, one tap each) and on the dashboard (issue #4316, M4). One command; one review per month; it never writes the wisdom store.
tags: [wisdom, review, scheduled]
cwd: $HOME/git/kookr
checklist:
  - Ran `kookr wisdom-review start` once and reported its output (created, already exists, still open, nothing to review, or a store error)
  - Did not read, list or show any wisdom entry, and did not read the review record
  - Did not send any other message to the operator
---

## Objective

Start this month's review. The Kookr server picks up to 10 store entries and 3
proverb controls, shuffles them, and sends one Telegram message per item with
three buttons (helpful, neutral, wrong or odd); the dashboard shows the same
review behind a banner. The review is blind: you, the agent, must not look at
which entries were chosen.

## Steps

1. Run exactly:

   ```bash
   kookr wisdom-review start
   ```

   It asks the running server (`POST /api/wisdom-review/start`) and prints one
   outcome:
   - `Review <month> created …`: sent; done.
   - `… already exists …` or `… is still open …`: nothing to do; done.
   - `No eligible entry …`: no review this month (it does not count as skipped); done.
   - `The wisdom store could not be read …` (exit 4): report the error text as it is.
   - `no Kookr server reachable` (exit 3): report it; do not retry in a loop.
2. Put the output in your completion summary.

## Rules

- Never run `wisdom list`, `wisdom show` or open `~/.kookr/wisdom` or
  `~/.kookr/wisdom-reports/reviews/`: the review is blind, and the selection is
  the server's job.
- Run `start` once. Do not pass `--dry-run` from the schedule.
- Do not message the operator in any other way (no `kookr ask`).
