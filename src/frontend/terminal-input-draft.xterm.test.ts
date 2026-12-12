import { describe, expect, it } from 'vitest';
import { Terminal } from '@xterm/xterm';
import {
  classifyEmptyEnterScreen,
  emptyEnterAdvances,
  looksLikeInteractiveMenu,
  readTerminalRow,
  terminalContentTail,
} from './terminal-input-draft.js';

// Screens captured from Claude Code v2.1.321 in a 120x50 pane, early in a
// session: the output has not filled the screen yet, so every one of them ends
// well above the bottom row. A hand-built row list hides that, which is why
// these go through a real xterm buffer.
const RULE = '─'.repeat(120);
const PROMPT_ECHO = [
  '❯ Ask me which stack to use and whether to proceed. Do not do anything else',
  '  first.',
];

const SCREENS = {
  trustDialog: [
    RULE,
    ' Accessing workspace:',
    '',
    ' /home/dev/project', // portability-ok: captured-screen fixture; generic placeholder path
    '',
    ' Quick safety check: Is this a project you created or one you trust?',
    '',
    ' Security guide',
    '',
    ' ❯ No, exit',
    '   Yes, I trust this folder',
    '',
    ' Enter to confirm · Esc to cancel',
  ],
  singleQuestion: [
    ...PROMPT_ECHO,
    RULE,
    ' ☐ Color',
    '',
    'Which color do you prefer?',
    '',
    '❯ 1. Red (warm)',
    '     A warm, energetic color.',
    '  2. Green (calm)',
    '     A calm, natural color.',
    '  3. Blue (cool)',
    '     A cool, steady color.',
    '  4. Type something.',
    RULE,
    '  5. Chat about this',
    '',
    'Enter to select · ↑/↓ to navigate · Esc to cancel',
  ],
  // Taller than the tail window: the marked row scrolls out of it, so only the
  // footer identifies the menu.
  firstOfTwoQuestions: [
    ...PROMPT_ECHO,
    RULE,
    '←  ☐ Stack  ☐ Proceed  ✔ Submit  →',
    '',
    'Which stack should we use?',
    '',
    '❯ 1. Postgres plus Prisma',
    '     A mature relational database with a type-safe ORM and migration tooling.',
    '     Requires running a Postgres server.',
    '  2. SQLite plus Drizzle',
    '     An embedded, file-based relational database with a lightweight query builder.',
    '     Best for single-node or small-scale apps.',
    '  3. MongoDB plus Mongoose',
    '     A document database with flexible schemas, accessed through an ODM.',
    '     Less natural for heavily relational queries.',
    '  4. DynamoDB plus custom client',
    '     A fully managed AWS key-value and document store.',
    '     Best inside an AWS-centric setup.',
    '  5. Type something.',
    RULE,
    '  6. Chat about this',
    '',
    'Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
  ],
  // The review step has no footer hint: the marked row is the only signal.
  reviewAnswers: [
    ...PROMPT_ECHO,
    '',
    RULE,
    '←  ☒ Stack  ☒ Proceed  ✔ Submit  →',
    '',
    'Review your answers',
    '',
    ' ● Which stack should we use?',
    '   → Postgres plus Prisma',
    ' ● Proceed now?',
    '   → Yes',
    '',
    'Ready to submit your answers?',
    '',
    '❯ 1. Submit answers',
    '  2. Cancel',
  ],
  idleComposer: [
    ...PROMPT_ECHO,
    '',
    "● User answered Claude's questions:",
    '  ⎿  · Which stack should we use? → Postgres plus Prisma',
    '     · Proceed now? → Yes',
    '',
    '● You picked Postgres plus Prisma. What should I build with it?',
    '',
    '✻ Churned for 8s',
    '',
    RULE,
    '❯ ',
    RULE,
    '  ⏵⏵ auto mode on (shift+tab to cycle)',
  ],
} as const;

const SCREEN_ROWS = 50;

async function tailOf(rows: readonly string[], scrollbackRows = 0): Promise<string> {
  const terminal = new Terminal({ cols: 120, rows: SCREEN_ROWS, scrollback: 1000 });
  try {
    const history = Array.from({ length: scrollbackRows }, (_, i) => `earlier output ${i}\r\n`).join('');
    // Clearing the screen mirrors how the agent repaints: old rows stay in
    // scrollback, the live screen starts empty.
    const repaint = scrollbackRows > 0 ? '\x1b[2J\x1b[H' : '';
    await new Promise<void>((resolve) => {
      terminal.write(history + repaint + rows.join('\r\n'), resolve);
    });
    const buffer = terminal.buffer.active;
    return terminalContentTail(
      buffer.length,
      terminal.rows,
      (index) => buffer.getLine(index)?.translateToString(true) ?? '',
    );
  } finally {
    terminal.dispose();
  }
}

describe('menu detection on a screen the session has not filled yet', () => {
  it.each([
    ['folder trust dialog', SCREENS.trustDialog],
    ['single question', SCREENS.singleQuestion],
    ['first of two questions', SCREENS.firstOfTwoQuestions],
    ['answer review step', SCREENS.reviewAnswers],
  ] as const)('recognizes the %s as a menu', async (_name, rows) => {
    expect(rows.length).toBeLessThan(SCREEN_ROWS - 15);
    expect(looksLikeInteractiveMenu(await tailOf(rows))).toBe(true);
  });

  it('still recognizes a menu when earlier output sits in scrollback', async () => {
    expect(looksLikeInteractiveMenu(await tailOf(SCREENS.reviewAnswers, 200))).toBe(true);
  });

  it('reads the idle composer as empty, so Enter still advances', async () => {
    const tail = await tailOf(SCREENS.idleComposer);
    expect(classifyEmptyEnterScreen(tail)).toBe('input_box');
  });
});

// After Esc dismisses a question, Claude Code erases the menu in place (cursor
// up, erase to the end of the screen) and draws the idle input box where it was.
// No hook event may mark the end of the wait, so the turn state can still read
// `waiting_for_input` (#3568). These rows are reconstructed from the captured
// screens above, not captured from a dismissal.
const DISMISSED_QUESTION = [
  '',
  '● User declined to answer questions',
  '  ⎿  Interrupted · What should Claude do instead?',
  '',
  RULE,
  '❯ ',
  RULE,
  '  ⏵⏵ auto mode on (shift+tab to cycle)',
];

async function tailAfterInPlaceRedraw(
  before: readonly string[],
  erasedRows: number,
  after: readonly string[],
): Promise<string> {
  const terminal = new Terminal({ cols: 120, rows: SCREEN_ROWS, scrollback: 1000 });
  try {
    const erase = `\x1b[${erasedRows - 1}A\r\x1b[J`;
    await new Promise<void>((resolve) => {
      terminal.write(before.join('\r\n') + erase + after.join('\r\n'), resolve);
    });
    const buffer = terminal.buffer.active;
    return terminalContentTail(
      buffer.length,
      terminal.rows,
      (index) => buffer.getLine(index)?.translateToString(true) ?? '',
    );
  } finally {
    terminal.dispose();
  }
}

describe('Enter after a question was dismissed with Esc', () => {
  it('reads the redrawn input box, so Enter advances even while the turn state is stale', async () => {
    const menuRows = SCREENS.singleQuestion.length - PROMPT_ECHO.length;
    const tail = await tailAfterInPlaceRedraw(SCREENS.singleQuestion, menuRows, DISMISSED_QUESTION);
    expect(tail).not.toContain('Enter to select');
    expect(classifyEmptyEnterScreen(tail)).toBe('input_box');
    expect(emptyEnterAdvances(classifyEmptyEnterScreen(tail), 'waiting_for_input')).toBe(true);
  });
});

// The idle screen after a turn, captured with `tmux capture-pane -e` from Claude
// Code v2.1.346 (#4045). The input box holds the dim suggested next prompt.
const DIM = '\x1b[2m';
const RESET = '\x1b[0m';
const SUGGESTION_SCREEN = [
  '\x1b[38;5;246m\u273b\x1b[39m \x1b[38;5;246mBrewed for 13s \u00b7 done 7:01 AM\x1b[39m',
  '',
  `\x1b[38;5;244m${RULE}`,
  `\x1b[39m\u276f ${DIM}add a subtract function with a test${RESET}\x1b[39m\x1b[49m`,
  `\x1b[38;5;244m${RULE}`,
  '\x1b[39m  \x1b[1m\x1b[32mjean@host\x1b[0m\x1b[38;5;246m\x1b[49m:\x1b[1m\x1b[34m/work/dir\x1b[0m\x1b[39m\x1b[49m',
  '  \x1b[38;5;220m\u23f5\u23f5 auto mode on\x1b[38;5;246m (shift+tab to cycle)\x1b[39m',
];

async function dimAwareTailOf(screen: readonly string[]): Promise<string> {
  const terminal = new Terminal({ cols: 120, rows: SCREEN_ROWS, scrollback: 1000 });
  try {
    await new Promise<void>((resolve) => {
      terminal.write(screen.join('\r\n'), resolve);
    });
    const buffer = terminal.buffer.active;
    return terminalContentTail(buffer.length, terminal.rows, (index) => readTerminalRow(buffer.getLine(index)));
  } finally {
    terminal.dispose();
  }
}

describe("Claude Code's dim suggested prompt in the idle input box (#4045)", () => {
  it('reads as plain text that looks like a draft, which is why attributes matter', async () => {
    const terminal = new Terminal({ cols: 120, rows: SCREEN_ROWS });
    try {
      await new Promise<void>((resolve) => terminal.write(SUGGESTION_SCREEN.join('\r\n'), resolve));
      const buffer = terminal.buffer.active;
      const plain = terminalContentTail(buffer.length, terminal.rows, (i) => buffer.getLine(i)?.translateToString(true) ?? '');
      expect(classifyEmptyEnterScreen(plain)).toBe('draft');
    } finally {
      terminal.dispose();
    }
  });

  it('classifies the dim suggestion as an empty input box, so Enter advances', async () => {
    expect(classifyEmptyEnterScreen(await dimAwareTailOf(SUGGESTION_SCREEN))).toBe('input_box');
  });

  it('still classifies typed (non-dim) text in the input box as a draft', async () => {
    const typed = SUGGESTION_SCREEN.map((row) => row.replace(DIM, ''));
    expect(classifyEmptyEnterScreen(await dimAwareTailOf(typed))).toBe('draft');
  });

  it('classifies partly typed text followed by a dim remainder as a draft', async () => {
    const screen = SUGGESTION_SCREEN.map((row) => row.replace(`${DIM}add a subtract`, `add a ${DIM}subtract`));
    expect(classifyEmptyEnterScreen(await dimAwareTailOf(screen))).toBe('draft');
  });

  it('keeps typed text a draft when the agent draws the prompt marker dim', async () => {
    const screen = SUGGESTION_SCREEN.map((row) => row.replace(`\u276f ${DIM}add`, `${DIM}\u276f${RESET} add`));
    expect(classifyEmptyEnterScreen(await dimAwareTailOf(screen))).toBe('draft');
  });

  it('keeps a menu row recognized even when its option text is dim', async () => {
    const menu = ['\x1b[39m\u276f 1. ' + DIM + 'Yes' + RESET, '  2. No', '', 'Enter to select \u00b7 Esc to cancel'];
    expect(classifyEmptyEnterScreen(await dimAwareTailOf(menu))).toBe('menu');
  });
});
