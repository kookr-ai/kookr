/**
 * "Ask Lucy": a small button that opens her panel with the task in front of the operator attached to their next
 * request (issue #4368). Not shown to a read-only viewer: her answers draw on every task, so the route is
 * owner-only.
 */
import { askLucyWithContext, type AskLucyRequest } from '../store/lucy-ask-context.js';
import { useViewerSession } from '../viewer-session.js';

export function AskLucyButton({ request, className = 'btn-xs', label = 'Ask Lucy', title, testId = 'ask-lucy', onAsked }: {
  request: AskLucyRequest;
  className?: string;
  label?: string;
  title?: string;
  testId?: string;
  /** Called after the request is made (a panel that covers her text box closes itself here, after the press has been handled). */
  onAsked?: () => void;
}) {
  const { isViewer } = useViewerSession();
  if (isViewer) return null;
  return (
    <button
      type="button"
      className={className}
      title={title ?? 'Ask Lucy about this task'}
      data-testid={testId}
      onClick={(e) => { e.stopPropagation(); askLucyWithContext(request); onAsked?.(); }}
    >
      {label}
    </button>
  );
}
