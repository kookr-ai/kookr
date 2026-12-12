import { describe, expect, test } from 'vitest';
import { COMMAND_SECTION_LABELS, COMMAND_SECTION_ORDER, groupActionsBySection, type CommandAction } from './command-palette-model.js';

describe('the Lucy section of the command palette (issue #4363)', () => {
  test('is labelled, sits after the task section, and groups its actions', () => {
    expect(COMMAND_SECTION_LABELS.lucy).toBe('Lucy');
    expect(COMMAND_SECTION_ORDER.slice(0, 2)).toEqual(['task', 'lucy']);
    const actions: CommandAction[] = [
      { id: 'settings', label: 'Settings', section: 'session', run: () => {} },
      { id: 'lucy-open', label: 'Open Lucy', section: 'lucy', run: () => {} },
      { id: 'lucy-brief', label: 'Brief me', section: 'lucy', run: () => {} },
    ];
    expect(groupActionsBySection(actions).map((group) => [group.label, group.actions.map((a) => a.id)])).toEqual([
      ['Lucy', ['lucy-open', 'lucy-brief']],
      ['Session', ['settings']],
    ]);
  });
});
