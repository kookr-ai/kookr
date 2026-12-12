import type { TurnState } from '../shared/protocol.js';

const CTRL_C = '\u0003';
const CTRL_U = '\u0015';
const BACKSPACE = '\b';
const DELETE = '\u007f';

// xterm.onData forwards more than user keystrokes — it also emits replies
// xterm generates on its own behalf in response to *agent* queries or DOM focus
// changes, none of which represent local input. Examples seen on real Claude
// Code / Codex sessions: focus tracking (`ESC [ I` / `ESC [ O` from DECSET 1004),
// Primary/Secondary Device Attribute replies (`ESC [ ? 1 ; 2 c`, `ESC [ > 0 ; … c`),
// Device Status Reports (`ESC [ … n`), Cursor Position Reports (`ESC [ row ; col R`),
// SGR mouse events, and bracketed-paste markers around xterm's native paste.
//
// Treating any of those bytes as draft input masks empty-Enter navigation: the
// draft looks non-empty even though the user hasn't typed anything. The first
// concrete symptom was `ESC [ I` on click; the deeper one is `ESC [ ? 1 ; 2 c`
// which xterm sends as soon as the agent issues `ESC [ c` (Primary DA query) at
// session start, so the draft is polluted before the user ever interacts.
//
// Strip the known xterm-emitted report sequences before accumulating; leave
// keystroke-driven CSI sequences (arrow keys, function keys) alone so
// up-arrow-recall + Enter still submits to the agent.
const TERMINAL_REPORT_PATTERN = new RegExp(
  [
    '\\x1b\\[[IO]',                  // focus tracking (DECSET 1004)
    '\\x1b\\[[?>][0-9;]*c',          // DA1 / DA2 replies (private prefix, final 'c')
    '\\x1b\\[\\??[0-9;]*n',          // DSR replies (status / cursor-status, final 'n')
    '\\x1b\\[[0-9]+;[0-9]+R',        // Cursor Position Report (final 'R')
    '\\x1b\\[<[0-9]+;[0-9]+;[0-9]+[Mm]', // SGR mouse press/release
    '\\x1b\\[20[01]~',               // bracketed-paste open/close markers
  ].join('|'),
  'g',
);

export function stripTerminalReports(data: string): string {
  return data.replace(TERMINAL_REPORT_PATTERN, '');
}

export function updateTerminalInputDraft(draft: string, data: string): string {
  let next = draft;
  const cleaned = stripTerminalReports(data);
  for (const char of cleaned) {
    if (char === '\r' || char === '\n' || char === CTRL_C || char === CTRL_U) {
      next = '';
    } else if (char === DELETE || char === BACKSPACE) {
      next = next.slice(0, -1);
    } else {
      next += char;
    }
  }
  return next;
}

// A selected menu row: a TUI selection marker (❯ › ▶ ▸ — deliberately NOT the
// ASCII ">", which is a common markdown blockquote in agent output) followed by
// a numbered/lettered option, e.g. "❯ 2. Dark mode" or "› 1. Yes, continue".
// The idle composer (marker alone, or marker + dim placeholder like `Try "…"`)
// has no digit/letter-then-delimiter after the marker, so it does not match.
const MENU_SELECTION_ROW_RE = /^\s*[❯›▶▸]\s*[0-9a-z][.)]\s*\S/i;
// Footer hint that Enter confirms a selection rather than submits a prompt.
// Claude: "Enter to select · Esc to cancel"; Codex: "Press enter to continue".
// `\bpress enter\b` is intentionally broad — if it false-positives on agent
// prose containing that phrase, the only effect is forwarding Enter to the
// agent instead of navigating, which is a safe degrade (no menu choice lost).
const MENU_FOOTER_RE = /\benter to (?:select|continue|confirm|submit|choose)\b|\bpress enter\b/i;
const COMPOSER_ROW_RE = /^\s*[❯›](?:\s+(.*?))?\s*$/;
const COMPOSER_PLACEHOLDER_RE = /^Try\s+["“]|^[─━╌\-—]+$/i;

const TAIL_ROWS = 15;

/** The slice of xterm's `IBufferLine` / `IBufferCell` that `readTerminalRow` needs. */
export interface TerminalRowLike {
  readonly length: number;
  translateToString(trimRight?: boolean): string;
  getCell(x: number): { getChars(): string; isDim(): number } | undefined;
}

/**
 * One buffer row as text for the menu and composer checks.
 *
 * Claude Code draws its suggested next prompt as dim text after the `❯` in the
 * idle input box (captured on v2.1.346: `❯ ESC[2madd a subtract function…`).
 * Plain text cannot tell that suggestion from a typed draft, so on a composer
 * row the dim cells are blanked and the row reads as an empty input box (#4045). The marker keeps its text even when dim.
 * Typed text is never dim. Menu rows (`❯ 2. Dark mode`) and every other row are
 * returned as-is: dim is common in hints and footers the menu check relies on.
 */
export function readTerminalRow(line: TerminalRowLike | undefined): string {
  if (!line) return '';
  const plain = line.translateToString(true);
  if (MENU_SELECTION_ROW_RE.test(plain) || !COMPOSER_ROW_RE.test(plain)) return plain;
  let text = '';
  let seenMarker = false;
  for (let x = 0; x < line.length; x += 1) {
    const cell = line.getCell(x);
    if (!cell) break;
    const chars = cell.getChars();
    // The marker itself stays even when an agent draws it dim.
    const isMarker = !seenMarker && (chars === '❯' || chars === '›');
    if (isMarker) seenMarker = true;
    text += !isMarker && cell.isDim() ? ' ' : chars === '' ? ' ' : chars;
  }
  return text.trimEnd();
}

/**
 * The last rows the agent drew, for the menu and composer checks below.
 *
 * A terminal buffer always holds at least one full screen, so its last rows are
 * the bottom of the screen, not the end of the output. Until a session has
 * printed a screenful, the menu or composer sits partway down with blank rows
 * beneath it. The tail therefore ends at the last non-blank row.
 *
 * `rowCount` counts every buffer row, scrollback included; `screenRows` is the
 * height of the live screen. The tail never reaches above the live screen: the
 * scrollback holds what the agent showed before — an old menu, perhaps — which
 * says nothing about what Enter would do now. So blank rows are skipped only
 * within the live screen, and a short redraw after a clear yields only the
 * redrawn rows. A pane shorter than 15 rows yields at most a screenful.
 */
export function terminalContentTail(
  rowCount: number,
  screenRows: number,
  readRow: (index: number) => string,
): string {
  const screenHeight = Number.isInteger(screenRows) && screenRows > 0 ? screenRows : TAIL_ROWS;
  const screenStart = Math.max(0, rowCount - screenHeight);
  let end = rowCount;
  while (end > screenStart && readRow(end - 1).trim() === '') end -= 1;
  if (end === screenStart) return '';
  const rows: string[] = [];
  for (let i = Math.max(screenStart, end - TAIL_ROWS); i < end; i += 1) rows.push(readRow(i));
  return rows.join('\n');
}

export function looksLikeInteractiveMenu(tail: string): boolean {
  return tail.split('\n').some((line) => MENU_SELECTION_ROW_RE.test(line) || MENU_FOOTER_RE.test(line));
}

// The text in the last composer row (`❯ …`), or null when the tail has none.
// Placeholder text such as `Try "…"` reads as an empty composer.
function lastComposerDraft(tail: string): string | null {
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const match = COMPOSER_ROW_RE.exec(lines[i] ?? '');
    if (!match) continue;
    const draft = match[1]?.trim() ?? '';
    return COMPOSER_PLACEHOLDER_RE.test(draft) ? '' : draft;
  }
  return null;
}

/**
 * What the screen check saw at the bottom of the terminal when Enter was
 * pressed with nothing typed:
 * - `menu`: a selection menu, so Enter goes to the agent;
 * - `draft`: text in the agent's input box, so Enter goes to the agent;
 * - `input_box`: the agent's idle, empty input box, so Enter moves to the next task;
 * - `unrecognized`: none of these, so Enter also moves to the next task.
 *
 * Only the last two can lead to an advance. An `unrecognized` screen is where a
 * menu the check does not know would be misread as an idle terminal, so
 * `emptyEnterAdvances` also consults the agent's turn state there (#3568).
 */
export type EmptyEnterScreen = 'menu' | 'draft' | 'input_box' | 'unrecognized';

/** The screen-check results that let an empty Enter move to the next task. */
export type EmptyEnterAdvanceScreen = Exclude<EmptyEnterScreen, 'menu' | 'draft'>;

export function classifyEmptyEnterScreen(tail: string): EmptyEnterScreen {
  if (looksLikeInteractiveMenu(tail)) return 'menu';
  const draft = lastComposerDraft(tail);
  if (draft === null) return 'unrecognized';
  return draft.length > 0 ? 'draft' : 'input_box';
}

/**
 * Whether an empty Enter in the terminal moves to the next task, given what the
 * screen check saw and the agent's turn state (from hook events).
 *
 * The turn state is a second, independent signal: while a Claude Code question
 * is unanswered (`waiting_for_input`), Enter on a screen the check cannot read
 * goes to the agent, so a question menu drawn in a layout or wording the screen
 * check does not know is answered rather than skipped.
 *
 * It is never the only gate. If the operator dismisses the question with Esc,
 * no hook event may mark the end of the wait, so the turn state can stay
 * `waiting_for_input` until the next prompt. The idle, empty input box on
 * screen therefore still advances whatever the turn state says.
 */
export function emptyEnterAdvances(
  screen: EmptyEnterScreen,
  turnState: TurnState | null | undefined,
): screen is EmptyEnterAdvanceScreen {
  if (screen === 'input_box') return true;
  if (screen === 'unrecognized') return turnState !== 'waiting_for_input';
  return false;
}
