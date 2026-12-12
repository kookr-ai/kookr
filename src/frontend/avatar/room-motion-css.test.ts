import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(join(__dirname, '..', 'styles.css'), 'utf8');

/** The text of the first `@media (prefers-reduced-motion: reduce) { ... }` block after `marker`. */
function reducedMotionBlockAfter(marker: string): string {
  const start = css.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const media = css.indexOf('@media (prefers-reduced-motion: reduce)', start);
  expect(media).toBeGreaterThan(-1);
  return css.slice(media, css.indexOf('\n}', media));
}

describe('the room switch under reduced motion (#4279)', () => {
  it('switches off the conversation\'s entering animation with a selector as specific as the rule that sets it', () => {
    const block = reducedMotionBlockAfter('@keyframes avatar-room-enter');
    // A bare `.avatar-desk-conversation > *` has fewer classes than the rule that sets the animation and loses.
    for (const child of ['.avatar-thread', '.avatar-composer']) {
      expect(block).toContain(`.avatar-dock[data-room-switch="enter"] .avatar-desk-conversation > ${child}`);
    }
    expect(block).toContain('animation: none');
  });
});
