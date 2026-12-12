// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  UNSENT_DRAFT_RETENTION_MS,
  UNSENT_DRAFTS_CLEARED_EVENT,
  clearUnsentTerminalDraftsForTask,
  discardRecoverableTerminalDrafts,
  findRecoverableTerminalDraft,
  loadUnsentTerminalDraft,
  saveUnsentTerminalDraft,
} from './unsent-terminal-drafts.js';

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('unsent terminal drafts', () => {
  it('offers back a draft typed in an earlier session of the task (the task was closed, then reopened)', () => {
    saveUnsentTerminalDraft('task-1', 'kookr-old', 'Peux-tu aussi ajouter', 1_000);

    expect(findRecoverableTerminalDraft('task-1', 'kookr-new')).toMatchObject({
      taskId: 'task-1',
      sessionName: 'kookr-old',
      text: 'Peux-tu aussi ajouter',
    });
  });

  it('does not offer the draft of another session of the task that is still live, and keeps it when discarding', () => {
    saveUnsentTerminalDraft('task-1', 'kookr-other-live', 'en cours ailleurs', 5_000);
    saveUnsentTerminalDraft('task-1', 'kookr-ended', 'fermé en écrivant', 4_000);
    const live = (name: string) => name === 'kookr-other-live';

    expect(findRecoverableTerminalDraft('task-1', 'kookr-view', live)).toMatchObject({ sessionName: 'kookr-ended' });
    discardRecoverableTerminalDrafts('task-1', 'kookr-view', live);
    expect(findRecoverableTerminalDraft('task-1', 'kookr-view', () => false)).toMatchObject({
      sessionName: 'kookr-other-live',
    });
  });

  it('limits the drop to one session when asked, keeping the drafts of ended sessions recoverable', () => {
    saveUnsentTerminalDraft('task-1', 'kookr-live', 'dans la session ouverte', 1_000);
    saveUnsentTerminalDraft('task-1', 'kookr-ended', 'fermé en écrivant', 1_000);

    clearUnsentTerminalDraftsForTask('task-1', { sessionName: 'kookr-live' });

    expect(loadUnsentTerminalDraft('task-1', 'kookr-live')).toBe('');
    expect(findRecoverableTerminalDraft('task-1', 'kookr-live')).toMatchObject({ sessionName: 'kookr-ended' });
  });

  it('drops only drafts written before a delivery from elsewhere', () => {
    saveUnsentTerminalDraft('task-1', 'kookr-old', 'avant', 1_000);
    saveUnsentTerminalDraft('task-1', 'kookr-newer', 'après', 9_000);

    clearUnsentTerminalDraftsForTask('task-1', { savedAtOrBeforeMs: 5_000 });

    expect(findRecoverableTerminalDraft('task-1', 'kookr-view')).toMatchObject({ sessionName: 'kookr-newer' });
  });

  it('drops every stored draft of the task when the prompt is sent elsewhere, and says so', () => {
    saveUnsentTerminalDraft('task-1', 'kookr-old', 'envoyé par la boîte de réponse', 1_000);
    saveUnsentTerminalDraft('task-2', 'kookr-x', 'autre tâche', 1_000);
    const heard: unknown[] = [];
    const listener = (e: Event) => heard.push((e as CustomEvent).detail);
    window.addEventListener(UNSENT_DRAFTS_CLEARED_EVENT, listener);

    clearUnsentTerminalDraftsForTask('task-1');
    window.removeEventListener(UNSENT_DRAFTS_CLEARED_EVENT, listener);

    expect(findRecoverableTerminalDraft('task-1', 'kookr-new')).toBeNull();
    expect(findRecoverableTerminalDraft('task-2', 'kookr-new')).not.toBeNull();
    expect(heard).toEqual([{ taskId: 'task-1' }]);
  });

  it('does not offer the draft of the session still on screen (its text is still in the prompt)', () => {
    saveUnsentTerminalDraft('task-1', 'kookr-live', 'en cours', 1_000);
    expect(findRecoverableTerminalDraft('task-1', 'kookr-live')).toBeNull();
  });

  it('typing in the new session never overwrites the draft waiting to be recovered', () => {
    saveUnsentTerminalDraft('task-1', 'kookr-old', 'le long prompt perdu', 1_000);
    saveUnsentTerminalDraft('task-1', 'kookr-new', 'autre chose', 2_000);

    expect(findRecoverableTerminalDraft('task-1', 'kookr-new')?.text).toBe('le long prompt perdu');
  });

  it('forgets a session draft once it is submitted or erased', () => {
    saveUnsentTerminalDraft('task-1', 'kookr-old', 'brouillon', 1_000);
    saveUnsentTerminalDraft('task-1', 'kookr-old', '', 2_000);
    expect(findRecoverableTerminalDraft('task-1', 'kookr-new')).toBeNull();
  });

  it('returns the most recent of several earlier sessions, and never another task\'s draft', () => {
    saveUnsentTerminalDraft('task-1', 'kookr-a', 'ancien', 1_000);
    saveUnsentTerminalDraft('task-1', 'kookr-b', 'récent', 2_000);
    saveUnsentTerminalDraft('task-2', 'kookr-c', 'autre tâche', 3_000);

    expect(findRecoverableTerminalDraft('task-1', 'kookr-d')?.text).toBe('récent');
    expect(findRecoverableTerminalDraft('task-3', 'kookr-d')).toBeNull();
  });

  it('restore/dismiss clears every earlier-session draft but keeps the current session one', () => {
    saveUnsentTerminalDraft('task-1', 'kookr-a', 'ancien', 1_000);
    saveUnsentTerminalDraft('task-1', 'kookr-b', 'récent', 2_000);
    saveUnsentTerminalDraft('task-1', 'kookr-now', 'actuel', 3_000);

    discardRecoverableTerminalDrafts('task-1', 'kookr-now');

    expect(findRecoverableTerminalDraft('task-1', 'kookr-now')).toBeNull();
    expect(findRecoverableTerminalDraft('task-1', 'kookr-later')?.text).toBe('actuel');
  });

  it('drops entries past the retention window on the next save', () => {
    saveUnsentTerminalDraft('task-1', 'kookr-old', 'très vieux', 0);
    saveUnsentTerminalDraft('task-2', 'kookr-x', 'neuf', UNSENT_DRAFT_RETENTION_MS + 1);

    expect(findRecoverableTerminalDraft('task-1', 'kookr-new')).toBeNull();
  });

  it('works without storage: saving and reading never throw', () => {
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw new Error('blocked'); });

    expect(() => saveUnsentTerminalDraft('task-1', 'kookr-old', 'x')).not.toThrow();
    expect(findRecoverableTerminalDraft('task-1', 'kookr-new')).toBeNull();
    expect(() => discardRecoverableTerminalDrafts('task-1', 'kookr-new')).not.toThrow();
  });

  it('a failing write (quota) is swallowed', () => {
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    expect(() => saveUnsentTerminalDraft('task-1', 'kookr-old', 'x')).not.toThrow();
  });
});
