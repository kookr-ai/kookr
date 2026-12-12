/**
 * "Ask Lucy": a small button that opens her panel with the task in front of the operator attached to their next
 * request (issue #4368). Not shown to a read-only viewer: her answers draw on every task, so the route is
 * owner-only.
 */
import { askLucyWithContext, type AskLucyRequest } from '../store/lucy-ask-context.js';
import { useViewerSession } from '../viewer-session.js';

export function AskLucyButton({ request, className = 'btn-xs', label = 'Ask Lucy', title, testId = 'ask-lucy' }: {
  request: AskLucyRequest;
  className?: string;
  label?: string;
  title?: string;
  testId?: string;
}) {
  const { isViewer } = useViewerSession();
  if (isViewer) return null;
  return (
    <button
      type="button"
      className={className}
      title={title ?? 'Ask Lucy about this task'}
      data-testid={testId}
      onClick={(e) => { e.stopPropagation(); askLucyWithContext(request); }}
    >
      {label}
    </button>
  );
}
