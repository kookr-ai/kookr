/**
 * A slide-over inside Lucy's Desk that shows one task (issue #4362): what it changed, its pull request and
 * what it did, without leaving the Desk, so Decisions and Fleet stay on screen (it covers the right side, the conversation mostly).
 *
 * It reuses the dashboard's own panels (Changes, Pull request, Activity), loaded only when the first task is
 * inspected. It deliberately has no terminal: a live terminal is one attachment per task, and the dashboard
 * (kept loaded under the Desk) owns it. "Open in dashboard" is the way to the terminal; it leaves the Desk
 * exactly as opening a task always did.
 *
 * Escape or Close dismisses it and hands focus back to whatever opened it. Nothing here changes a task.
 */
import { Suspense, useEffect, useRef, useState, type ComponentType, type LazyExoticComponent } from 'react';
import { splitOwnPullRequests } from '../../shared/task-own-pull-requests.js';
import { lazyWithReload } from '../lazy-with-reload.js';
import { AskLucyButton } from '../components/AskLucyButton.js';
import { useEscapeToClose } from '../hooks/useEscapeToClose.js';
import { useKookrStore } from '../store/useStore.js';
import type { ChangesPanel as ChangesPanelComponent } from '../components/ChangesPanel.js';

type LazyModule = Record<string, unknown> & { default?: Record<string, unknown> };
function pick<T>(module: unknown, name: string): T {
  const m = module as LazyModule;
  return (m[name] ?? m.default?.[name]) as T;
}

const ChangesPanel = lazyWithReload(() => import('../components/ChangesPanel.js').then((m) => ({
  default: pick<ComponentType<unknown>>(m, 'ChangesPanel'),
}))) as unknown as LazyExoticComponent<typeof ChangesPanelComponent>;
const GitHubPanel = lazyWithReload(() => import('../components/GitHubPanel.js').then((m) => ({ default: pick<typeof m.GitHubPanel>(m, 'GitHubPanel') })));
const ActivityPanel = lazyWithReload(() => import('../components/ActivityPanel.js').then((m) => ({ default: pick<typeof m.ActivityPanel>(m, 'ActivityPanel') })));

export type InspectorTab = 'activity' | 'changes' | 'pr';
export const INSPECTOR_TABS: ReadonlyArray<{ id: InspectorTab; label: string }> = [
  { id: 'activity', label: 'Activity' },
  { id: 'changes', label: 'Changes' },
  { id: 'pr', label: 'Pull request' },
];

export function DeskTaskInspector({ taskId, onClose, onPopOut }: {
  taskId: string;
  onClose: () => void;
  /** Leave the Desk and show the task in the dashboard (the terminal is there). */
  onPopOut: (taskId: string) => boolean;
}) {
  const agent = useKookrStore((state) => state.agents.find((a) => a.taskId === taskId));
  const gh = useKookrStore((state) => state.githubState[taskId]);
  const [tab, setTab] = useState<InspectorTab>('activity');
  const [popFailed, setPopFailed] = useState(false);
  const rootRef = useRef<HTMLElement | null>(null);
  // Escape closes the topmost visible layer. This joins the shared layer stack (a dialog opened later sits above it),
  // so it works wherever focus is, and no dashboard handler underneath the Desk can take the key first.
  useEscapeToClose(onClose);

  // Focus moves in, so Escape works from the first moment. A different task remounts this (keyed), so it starts on Activity.
  useEffect(() => { rootRef.current?.focus(); }, []);

  const ownPrs = splitOwnPullRequests(gh?.prs ?? [], { branch: agent?.gitBranch, createdAt: agent?.taskCreatedAt }).own;
  const name = agent?.taskName ?? agent?.agentId ?? taskId;

  return (
    <aside
      ref={rootRef}
      tabIndex={-1}
      className="avatar-desk-inspector"
      role="complementary"
      aria-label={`Task: ${name}`}
      data-testid="avatar-desk-inspector"
    >
      <header className="avatar-desk-inspector-head">
        <h2 className="avatar-desk-inspector-title" title={name}>{name}</h2>
        {agent?.taskId && (
          // Closes after the press: her text box sits under this panel, and the task is already attached.
          <AskLucyButton
            className="avatar-desk-inspector-btn"
            request={{ taskId: agent.taskId, taskName: name }}
            testId="avatar-desk-inspector-ask"
            onAsked={onClose}
          />
        )}
        <button type="button" className="avatar-desk-inspector-btn" onClick={() => setPopFailed(!onPopOut(taskId))} data-testid="avatar-desk-inspector-popout">
          Open in dashboard
        </button>
        <button type="button" className="avatar-desk-inspector-btn" onClick={onClose} aria-label="Close inspector" data-testid="avatar-desk-inspector-close">
          Close
        </button>
      </header>
      {popFailed && <p className="avatar-desk-inspector-empty" role="status">This task is not shown in the dashboard right now.</p>}
      <div className="avatar-desk-inspector-tabs" role="group" aria-label="Task views">
        {INSPECTOR_TABS.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            className="avatar-desk-inspector-tab"
            aria-pressed={tab === id}
            onClick={() => setTab(id)}
            data-testid={`avatar-desk-inspector-tab-${id}`}
          >
            {id === 'pr' && ownPrs.length > 1 ? `Pull requests (${ownPrs.length})` : label}
          </button>
        ))}
      </div>
      <div className="avatar-desk-inspector-body">
        {!agent ? (
          <p className="avatar-desk-inspector-empty">This task is no longer on the board.</p>
        ) : (
          <Suspense fallback={null}>
            {tab === 'activity' && (
              <ActivityPanel
                agentId={agent.agentId}
                events={agent.events}
                description={agent.description}
                cwd={agent.cwd}
                activityMeta={agent.activityMeta}
                taskId={agent.taskId}
                isActive={agent.turnState === 'running'}
                userInputDeliveries={agent.userInputDeliveries}
              />
            )}
            {tab === 'changes' && <ChangesPanel key={taskId} taskId={taskId} />}
            {tab === 'pr' && (gh && (gh.prs.length > 0 || gh.issues.length > 0)
              ? <GitHubPanel prs={gh.prs} issues={gh.issues} ownPrs={ownPrs} />
              : <p className="avatar-desk-inspector-empty">No pull request or issue is linked to this task yet.</p>)}
          </Suspense>
        )}
      </div>
    </aside>
  );
}
