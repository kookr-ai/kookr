---
name: reviewer-distillation
group: reviewer-distillation
description: Phases of the reviewer-distillation playbook (select, prepare, predict, judge, mutate, meta) — blind-predict PR review comments, score them against real reviews, and improve the reviewer skill
keywords: reviewer, distillation, select, prepare, predict, judge, mutate, meta, blind, experiment
related: [find-best-reviewers, autonomous-review-loop]
---

# Reviewer distillation

The `reviewer-distillation` playbook measures and improves how well an AI reviewer predicts what human reviewers say. Each iteration picks merged PRs with substantive human reviews, has a blind reviewer predict the comments from the diff alone, has a separate judge score the predictions against the real reviews, and then rewrites the reviewer skill from the scores. This skill holds the instructions for each phase of that loop.

Read only the file for the phase you are running.

| Phase | When it runs | Read |
|---|---|---|
| Select | Start of each iteration: pick the next batch of merged PRs with substantive human reviews | [references/select.md](references/select.md) |
| Prepare | After select: write the isolated context file (for the reviewer) and the ground-truth reviews file (for the judge only) per PR | [references/prepare.md](references/prepare.md) |
| Predict | Per PR after prepare: spawn a fresh reviewer subagent that predicts the review comments blind | [references/predict.md](references/predict.md) |
| Judge | Per PR after predict: spawn a fresh judge subagent that scores predictions against the real reviews | [references/judge.md](references/judge.md) |
| Mutate | After the batch is aggregated: spawn a mutator that rewrites the reviewer skill from the scores | [references/mutate.md](references/mutate.md) |
| Meta | When the loop stalls: improve the mutator or judge instructions themselves | [references/meta.md](references/meta.md) |

Isolation matters: the reviewer must never see the reviews file, and the judge runs in its own conversation without access to the mutation history or the aggregates, so it cannot tell which prompt version produced a prediction. Each phase file says which files its subagent may read.

## Shared state and tools

- `~/.claude/<repoSlug>-reviewer-distillation/` (`{stateDir}` in the phase files): `state.json`, `context/`, `predictions/`, `reviews/`, `scores/`, `mutations/` and `aggregates/`.
- `{skillDir}` in the phase files is this skill's own directory, `${CLAUDE_SKILL_DIR}`. Claude Code fills that variable in only in this file, not in the reference files, so substitute the path yourself before running a command or sending a prompt that contains `{skillDir}`.
- The citation gate, `verify-citations.mjs` in this skill's `scripts/` directory, is run by the judge phase on the judge's output.
