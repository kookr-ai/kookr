/**
 * Proverb controls for the monthly blind review (issue #4316, slice M4).
 *
 * Three of these are mixed into every review and look exactly like store
 * entries: a claim, when it applies, when it fails. They are well-known
 * public-domain proverbs, so they are plausible but generic. If the store's
 * entries score no better than proverbs, the distillation is not adding
 * judgment, and the review result says so.
 *
 * The list is fixed in code on purpose: a control must not depend on the store
 * or on anything an agent writes. The `applies_when` and `fails_when` lines are
 * written in the same register as entries, so the form gives nothing away.
 * Append to the list; do not reorder it, because review records name a control
 * by its index.
 */

export interface ProverbControl {
  claim: string;
  applies_when: string;
  fails_when: string;
}

export const PROVERB_CONTROLS: readonly ProverbControl[] = [
  {
    claim: 'Measure twice, cut once.',
    applies_when: 'a step is costly or impossible to undo',
    fails_when: 'the step is cheap to redo and waiting costs more than a second try',
  },
  {
    claim: 'A stitch in time saves nine.',
    applies_when: 'a small defect is found early and will grow if left alone',
    fails_when: 'the defect is in code that is about to be deleted',
  },
  {
    claim: 'Too many cooks spoil the broth.',
    applies_when: 'several people change the same piece of work at once without one owner',
    fails_when: 'the work splits into parts that do not touch each other',
  },
  {
    claim: 'Look before you leap.',
    applies_when: 'an action commits you to a path that is hard to leave',
    fails_when: 'the action is reversible and looking takes longer than trying',
  },
  {
    claim: 'Haste makes waste.',
    applies_when: 'speed is bought by skipping the checks that catch mistakes',
    fails_when: 'the deadline is real and a rough answer now beats a polished one later',
  },
  {
    claim: "Don't put all your eggs in one basket.",
    applies_when: 'one failure would take down everything that depends on it',
    fails_when: 'spreading out costs more than the failure it guards against',
  },
  {
    claim: 'The early bird catches the worm.',
    applies_when: 'the first to act gets a resource that runs out',
    fails_when: 'acting first means acting before the facts are known',
  },
  {
    claim: 'An ounce of prevention is worth a pound of cure.',
    applies_when: 'a failure is expensive to repair and cheap to avoid',
    fails_when: 'the failure is rare and prevention would run on every case',
  },
  {
    claim: "Don't count your chickens before they hatch.",
    applies_when: 'a plan depends on an outcome that has not happened yet',
    fails_when: 'the outcome is already certain and waiting only delays the next step',
  },
  {
    claim: 'Many hands make light work.',
    applies_when: 'a task splits into independent pieces',
    fails_when: 'the pieces need constant coordination with each other',
  },
  {
    claim: 'Practice makes perfect.',
    applies_when: 'the same kind of task comes back often',
    fails_when: 'each occurrence is different enough that repetition teaches nothing',
  },
  {
    claim: 'Better safe than sorry.',
    applies_when: 'the downside of a mistake is much larger than the cost of caution',
    fails_when: 'caution blocks every action and the cost of doing nothing grows',
  },
];

/** How many controls a review mixes in. */
export const CONTROLS_PER_REVIEW = 3;

/**
 * Pick `count` control indexes with `random` (uniform in [0, 1)), preferring
 * ones not in `avoid` (last review's), so consecutive months differ.
 */
export function pickControls(random: () => number, avoid: ReadonlySet<number> = new Set(), count = CONTROLS_PER_REVIEW): number[] {
  const all = PROVERB_CONTROLS.map((_, i) => i);
  const fresh = shuffle(all.filter((i) => !avoid.has(i)), random);
  const reused = shuffle(all.filter((i) => avoid.has(i)), random);
  return [...fresh, ...reused].slice(0, count);
}

/** A Fisher-Yates shuffle into a new array. */
export function shuffle<T>(items: readonly T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.min(i, Math.floor(random() * (i + 1)));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}
