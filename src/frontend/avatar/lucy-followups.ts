/**
 * The suggestion buttons under Lucy's words, worked out on the page from what the board shows and from which
 * look-ups she used. No model is asked: the same board gives the same buttons, at no cost.
 *
 * A button is a fixed sentence. Task names and other text from the board are never put into one.
 */
import type { AgentState } from '../../shared/contracts/agent-state.js';
import { isActiveStatus } from '../../shared/contracts/task-status.js';
import type { TaskGitHub } from '../store/store-types.js';

/** The most buttons offered at once. */
export const MAX_FOLLOWUPS = 3;

/** What the welcome offers when the board has nothing to point at. */
export const STATIC_WELCOME_CHIPS: readonly string[] = ['Brief me', 'What needs me right now?', 'What can you do?'];

const NEEDS_ME = 'What needs me right now?';
const OPEN_PRS = 'Which open PRs are ready to merge?';
const RUNNING = 'What is running right now?';
const STUCK = 'Is anything stuck?';
const BRIEF = 'Brief me';

export interface FollowupInput {
  agents: readonly AgentState[];
  githubState: Readonly<Record<string, Pick<TaskGitHub, 'prs'>>>;
  /** Names of the look-ups used in the turn just answered; none for the welcome. */
  tools?: readonly string[];
  /** The sentence the operator just sent: it is not offered back. */
  asked?: string;
}

/** Up to {@link MAX_FOLLOWUPS} sentences worth offering now; empty when the board and the turn give no reason. */
export function computeFollowups({ agents, githubState, tools = [], asked }: FollowupInput): string[] {
  const live = agents.filter((agent) => agent.taskId && (agent.taskStatus === undefined || isActiveStatus(agent.taskStatus)));
  const waiting = live.filter((agent) => agent.anomaly && !agent.suppressed).length;
  const openPrs = Object.values(githubState).some((github) => github.prs.some((pr) => pr.status === 'open'));
  const used = new Set(tools);

  const chips: string[] = [];
  if (waiting > 0) chips.push(NEEDS_ME);
  if (openPrs) chips.push(OPEN_PRS);
  if (live.length > waiting) chips.push(RUNNING);
  if (used.has('read_task_output') || used.has('read_task')) chips.push(STUCK);
  if (live.length > 0 || openPrs) chips.push(BRIEF);

  const skip = asked?.trim().toLowerCase();
  const seen = new Set<string>();
  return chips
    .filter((chip) => {
      if (seen.has(chip) || chip.toLowerCase() === skip) return false;
      seen.add(chip);
      return true;
    })
    .slice(0, MAX_FOLLOWUPS);
}

/** The empty thread's buttons: the board's own, or the fixed three when the board has nothing live. */
export function welcomeChips(input: Omit<FollowupInput, 'tools' | 'asked'>): readonly string[] {
  const chips = computeFollowups(input);
  if (chips.length === 0) return STATIC_WELCOME_CHIPS;
  // Fill up to three with the fixed ones, so the welcome keeps offering "What can you do?".
  return [...new Set([...chips, ...STATIC_WELCOME_CHIPS])].slice(0, MAX_FOLLOWUPS);
}
