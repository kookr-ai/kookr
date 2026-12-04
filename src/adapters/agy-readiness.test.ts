import { describe, test, expect, vi } from 'vitest';
import {
  detectAgyBlockingStartupUI,
  dismissAgyWorkspaceTrustDialog,
  formatAgyPaneExcerpt,
  isAgyBusyOrResponding,
  isAgyComposerReady,
  isAgyWorkspaceTrustBlocking,
} from './agy-readiness.js';
import { ENTER_BYTES } from './keystroke.js';

const enc = new TextEncoder();

describe('agy-readiness', () => {
  const trustPrompt = [
    'Accessing workspace:',
    '/tmp/work',
    'Do you trust the contents of this project?',
    '> Yes, I trust this folder',
    '  No, exit',
  ].join('\n');

  const composerScreen = [
    'Antigravity CLI 1.5.23',
    '────────────────────────────────────────',
    '? for shortcuts   Gemini 4 Carbon (Low)',
    'Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
  ].join('\n');

  test('detects workspace trust dialog until composer chrome paints after it (ring-buffer safe)', () => {
    expect(isAgyWorkspaceTrustBlocking(enc.encode(trustPrompt))).toBe(true);
    expect(isAgyComposerReady(enc.encode(trustPrompt))).toBe(false);

    // Once composer appends into the ring buffer, trust is no longer blocking
    const afterDismiss = enc.encode(`${trustPrompt}\n${composerScreen}`);
    expect(isAgyWorkspaceTrustBlocking(afterDismiss)).toBe(false);
    expect(isAgyComposerReady(afterDismiss)).toBe(true);
  });

  test('dismissAgyWorkspaceTrustDialog sends a single Enter (Yes is pre-selected)', async () => {
    const writeInput = vi.fn().mockResolvedValue(undefined);
    await dismissAgyWorkspaceTrustDialog('kookr-agy-1', {
      inputWriter: { writeInput } as unknown as Parameters<typeof dismissAgyWorkspaceTrustDialog>[1]['inputWriter'],
    });
    expect(writeInput).toHaveBeenCalledTimes(1);
    expect(writeInput).toHaveBeenCalledWith('kookr-agy-1', ENTER_BYTES, {
      reason: 'agy-workspace-trust-enter',
    });
  });

  test('detects blocking auth screens and ignores them once composer chrome is visible', () => {
    expect(detectAgyBlockingStartupUI('Sign in with Google to continue')).toContain('sign in with google');
    expect(detectAgyBlockingStartupUI(`Sign in with Google\n${composerScreen}`)).toBeNull();
    expect(detectAgyBlockingStartupUI(composerScreen)).toBeNull();
  });

  test('detects busy/responding TUI chrome vs idle composer', () => {
    expect(isAgyBusyOrResponding('esc to cancel  auto · Gemini 4 Carbon')).toBe(true);
    expect(isAgyBusyOrResponding('⣷  Generating...')).toBe(true);
    expect(isAgyBusyOrResponding('⣯  Running command...')).toBe(true);
    expect(isAgyBusyOrResponding(composerScreen)).toBe(false);
  });

  test('formatAgyPaneExcerpt strips ANSI and truncates from tail', () => {
    expect(formatAgyPaneExcerpt('')).toBe('(empty)');
    expect(formatAgyPaneExcerpt('\x1b[32mhello\x1b[0m', 10)).toBe('hello');
    expect(formatAgyPaneExcerpt('abcdefghij', 4)).toBe('ghij');
  });
});
