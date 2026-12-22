import type { AgentEvent, AgentState } from '../../shared/protocol.js';

/** Hard cap on retained events per agent in the browser (10x the server window). */
export const MAX_CLIENT_ACTIVITY_EVENTS = 500;

function trimEventTail(events: AgentEvent[]): AgentEvent[] {
  return events.length > MAX_CLIENT_ACTIVITY_EVENTS
    ? events.slice(events.length - MAX_CLIENT_ACTIVITY_EVENTS)
    : events;
}

function eventKey(event: AgentEvent): string {
  return JSON.stringify(event);
}

function eventSeq(event: AgentEvent): number | undefined {
  return typeof event.eventSeq === 'number' ? event.eventSeq : undefined;
}

function containsExistingEventSeqSubsequence(existing: AgentEvent[], incoming: AgentEvent[]): boolean {
  if (existing.length === 0) return incoming.length > 0;
  if (incoming.length < existing.length) return false;
  const existingSeqs = existing.map(eventSeq);
  const incomingSeqs = incoming.map(eventSeq);
  if (existingSeqs.some((seq) => seq === undefined) || incomingSeqs.some((seq) => seq === undefined)) {
    return false;
  }

  for (let start = 0; start <= incomingSeqs.length - existingSeqs.length; start++) {
    let matches = true;
    for (let i = 0; i < existingSeqs.length; i++) {
      if (incomingSeqs[start + i] !== existingSeqs[i]) {
        matches = false;
        break;
      }
    }
    if (matches) return true;
  }
  return false;
}

function containsExistingJsonSubsequence(existing: AgentEvent[], incoming: AgentEvent[]): boolean {
  if (existing.length === 0) return incoming.length > 0;
  if (incoming.length < existing.length) return false;
  const existingKeys = existing.map(eventKey);
  const incomingKeys = incoming.map(eventKey);
  for (let start = 0; start <= incomingKeys.length - existingKeys.length; start++) {
    let matches = true;
    for (let i = 0; i < existingKeys.length; i++) {
      if (incomingKeys[start + i] !== existingKeys[i]) {
        matches = false;
        break;
      }
    }
    if (matches) return true;
  }
  return false;
}

function findOverlap(existing: AgentEvent[], incoming: AgentEvent[]): number {
  const max = Math.min(existing.length, incoming.length);
  if (max === 0) return 0;

  // Fast path: match numeric eventSeq suffixes without JSON.stringify.
  const existingTailSeqs = existing.slice(existing.length - max).map(eventSeq);
  const incomingHeadSeqs = incoming.slice(0, max).map(eventSeq);
  const allSeqsPresent = existingTailSeqs.every((seq) => seq !== undefined)
    && incomingHeadSeqs.every((seq) => seq !== undefined);
  if (allSeqsPresent) {
    for (let length = max; length > 0; length--) {
      let matches = true;
      for (let i = 0; i < length; i++) {
        if (existingTailSeqs[max - length + i] !== incomingHeadSeqs[i]) {
          matches = false;
          break;
        }
      }
      if (matches) return length;
    }
    return 0;
  }

  // Fallback for legacy seq-less events: serialize each candidate once (O(max)).
  const existingKeys = existing.slice(existing.length - max).map(eventKey);
  const incomingKeys = incoming.slice(0, max).map(eventKey);
  for (let length = max; length > 0; length--) {
    let matches = true;
    for (let i = 0; i < length; i++) {
      if (existingKeys[max - length + i] !== incomingKeys[i]) {
        matches = false;
        break;
      }
    }
    if (matches) return length;
  }
  return 0;
}

export function mergeActivityEvents(previous: AgentState | undefined, incoming: AgentState): AgentEvent[] {
  if (!previous) return trimEventTail(incoming.events);

  const existingEvents = previous.events;
  const incomingEvents = incoming.events;

  if (containsExistingEventSeqSubsequence(existingEvents, incomingEvents)) {
    return trimEventTail(incomingEvents);
  }

  const hasCompleteSeqs = existingEvents.every((event) => eventSeq(event) !== undefined)
    && incomingEvents.every((event) => eventSeq(event) !== undefined);
  if (!hasCompleteSeqs && containsExistingJsonSubsequence(existingEvents, incomingEvents)) {
    return trimEventTail(incomingEvents);
  }

  const overlap = findOverlap(existingEvents, incomingEvents);
  if (overlap === incomingEvents.length) return trimEventTail(existingEvents);
  return trimEventTail([...existingEvents, ...incomingEvents.slice(overlap)]);
}

export function mergeActivityAgent(previous: AgentState | undefined, incoming: AgentState): AgentState {
  return {
    ...incoming,
    events: mergeActivityEvents(previous, incoming),
    ...(incoming.activityMeta === undefined && previous?.activityMeta !== undefined
      ? { activityMeta: previous.activityMeta }
      : {}),
  };
}
