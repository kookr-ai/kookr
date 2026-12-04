/**
 * Antigravity CLI (`agy`) interactive readiness, workspace-trust auto-dismiss,
 * and busy/blocking startup-UI guards.
 *
 * Grounded in live `agy 1.5.23` PTY captures under `LocalDtachBackend`:
 * 1. On first launch in an untrusted workspace, `agy` paints:
 *      "Accessing workspace: ... Do you trust the contents of this project?"
 *      "> Yes, I trust this folder"
 *      "  No, exit"
 *    Unlike Claude Code (where "No, exit" is pre-selected), Antigravity
 *    pre-selects "> Yes, I trust this folder", so a single Enter confirms it.
 * 2. Once the composer is ready, `agy` paints its banner and bottom footer
 *    carrying `? for shortcuts` and `shift+tab to cycle` (with horizontal box
 *    rules framing the prompt input).
 * 3. While generating or running a tool, the footer switches to `esc to cancel`
 *    and the status line renders `Generating...` or `Running command...`.
 */
import { stripTerminalControls } from './agent-launch-context.js';
import { ENTER_BYTES } from './keystroke.js';
import type { TerminalInputWriterPort } from '../core/ports/terminal-input-writer-port.js';
import type { SessionId } from './terminal-backend.js';

const paneDecoder = new TextDecoder('utf-8', { fatal: false });

/** Compact a pane so cursor-positioned fragments still match dialog labels. */
export function compactAgyPane(display: string): string {
  return stripTerminalControls(display).replace(/\s+/g, '').toLowerCase();
}

/** Composer-only chrome never painted by the trust dialog (ring-buffer safe). */
const AGY_COMPOSER_MARKERS: readonly string[] = [
  '?forshortcuts',
  'shift+tabtocycle',
];

/** Substrings indicating an authentication / sign-in blocker screen. */
const AGY_BLOCKING_AUTH_MARKERS: readonly string[] = [
  'sign in with google',
  'sign in to continue',
  'authentication required',
  'please authenticate',
  'open this url in your browser',
  'login required',
];

/**
 * True when the captured PTY bytes show Antigravity's workspace-trust prompt
 * and composer chrome has NOT yet been painted after it (ring-buffer safe).
 */
export function isAgyWorkspaceTrustBlocking(rawBytes: Uint8Array): boolean {
  const compact = compactAgyPane(paneDecoder.decode(rawBytes));
  if (!compact.includes('yes,itrustthisfolder') && !compact.includes('doyoutrustthecontentsofthisproject')) {
    return false;
  }
  if (AGY_COMPOSER_MARKERS.some((marker) => compact.includes(marker))) {
    return false;
  }
  return true;
}

/**
 * True when Antigravity's interactive composer chrome is visible and no
 * blocking trust dialog is active.
 */
export function isAgyComposerReady(rawBytes: Uint8Array): boolean {
  const compact = compactAgyPane(paneDecoder.decode(rawBytes));
  return AGY_COMPOSER_MARKERS.some((marker) => compact.includes(marker));
}

/**
 * Return a human-readable reason when the captured display shows a blocking
 * authentication screen (not the composer), else `null`.
 */
export function detectAgyBlockingStartupUI(display: string): string | null {
  const clean = stripTerminalControls(display).toLowerCase();
  const compact = clean.replace(/\s+/g, '');
  if (AGY_COMPOSER_MARKERS.some((marker) => compact.includes(marker))) {
    return null;
  }
  for (const marker of AGY_BLOCKING_AUTH_MARKERS) {
    if (clean.includes(marker)) {
      return `Antigravity CLI showed an authentication screen ("${marker}") instead of the ready composer`;
    }
  }
  return null;
}

/**
 * Confirm Antigravity's workspace-trust dialog. Because `> Yes, I trust this
 * folder` is pre-selected by default, a single Enter confirms trust.
 */
export async function dismissAgyWorkspaceTrustDialog(
  sessionId: SessionId,
  options: { inputWriter: TerminalInputWriterPort },
): Promise<void> {
  await options.inputWriter.writeInput(sessionId, ENTER_BYTES, {
    reason: 'agy-workspace-trust-enter',
  });
}

/**
 * True when the pane shows Antigravity is actively working on a turn so a
 * prompt-delivery retry Enter must not be sent.
 */
export function isAgyBusyOrResponding(display: string): boolean {
  const clean = stripTerminalControls(display);
  const tail = clean.slice(-1200);
  if (/\besc\s+to\s+cancel\b/i.test(tail)) return true;
  if (/\bGenerating\.{1,3}/i.test(tail)) return true;
  if (/\bRunning\s+command\.{1,3}/i.test(tail)) return true;
  if (/\bThinking\.{1,3}/i.test(tail)) return true;
  return false;
}

export const AGY_PANE_EXCERPT_MAX_CHARS = 800;

/** Tail excerpt of an Antigravity pane for launch failure diagnostics. */
export function formatAgyPaneExcerpt(
  display: string,
  maxChars: number = AGY_PANE_EXCERPT_MAX_CHARS,
): string {
  const text = stripTerminalControls(display).replace(/\r/g, '').trim();
  if (!text) return '(empty)';
  return text.length <= maxChars ? text : text.slice(text.length - maxChars);
}
