import { describe, expect, test } from 'vitest';
import {
  beginFlush,
  completeSendAttempt,
  createInitialQueuedComposerState,
  enqueueMessage,
  getReadyToSendItem,
  holdItem,
  resumeItem,
  syncSafetyContext,
  type ComposerSafetyContext,
} from './queued-composer-machine.js';

const SAFE: ComposerSafetyContext = { permissionBlocked: false, compacting: false, connected: true };
const PERMISSION: ComposerSafetyContext = { permissionBlocked: true, compacting: false, connected: true };
const COMPACTING: ComposerSafetyContext = { permissionBlocked: false, compacting: true, connected: true };
const DISCONNECTED: ComposerSafetyContext = { permissionBlocked: false, compacting: false, connected: false };

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('queued-composer-machine', () => {
  test('generates UUIDv7 clientMsgId and progresses queued -> flushing (3s) -> sent', () => {
    let state = createInitialQueuedComposerState();
    state = enqueueMessage(state, 'Run parity check', SAFE, 1_000);
    expect(state.items).toHaveLength(1);
    const id = state.items[0]!.clientMsgId;
    expect(id).toMatch(UUID_V7_RE);
    expect(state.items[0]!.state).toBe('queued');

    state = beginFlush(state, SAFE, 1_000, 3_000);
    expect(state.items[0]!.state).toBe('flushing');
    expect(state.items[0]!.flushAtMs).toBe(4_000);
    expect(getReadyToSendItem(state, SAFE, 3_999)).toBeNull();
    expect(getReadyToSendItem(state, SAFE, 4_000)?.clientMsgId).toBe(id);

    state = completeSendAttempt(state, id, true, SAFE, 4_000);
    expect(state.items[0]!.state).toBe('sent');
    expect(state.sentIds).toContain(id);

    // Duplicate clientMsgId is ignored
    const deduped = enqueueMessage(state, 'Run parity check', SAFE, 5_000, id);
    expect(deduped.items).toHaveLength(1);
  });

  test('never auto-flushes into permission, compaction, or disconnected states and pulls flushing -> held', () => {
    for (const [blockedCtx, expectedReason] of [
      [PERMISSION, 'permission'],
      [COMPACTING, 'compaction'],
      [DISCONNECTED, 'disconnected'],
    ] as const) {
      let state = createInitialQueuedComposerState();
      state = enqueueMessage(state, 'Check logs', SAFE, 1_000);
      state = beginFlush(state, SAFE, 1_000, 3_000);
      expect(state.items[0]!.state).toBe('flushing');

      state = syncSafetyContext(state, blockedCtx);
      expect(state.items[0]!.state).toBe('held');
      expect(state.items[0]!.holdReason).toBe(expectedReason);
      expect(state.items[0]!.flushAtMs).toBeUndefined();
      expect(getReadyToSendItem(state, blockedCtx, 10_000)).toBeNull();

      // Resume refuses to bypass active safety gate
      state = resumeItem(state, state.items[0]!.clientMsgId, blockedCtx);
      expect(state.items[0]!.state).toBe('held');
      expect(state.items[0]!.holdReason).toBe(expectedReason);

      // Clearing safety gate returns item to queued (ready to count down again)
      state = syncSafetyContext(state, SAFE);
      expect(state.items[0]!.state).toBe('queued');
      expect(state.items[0]!.holdReason).toBeUndefined();
    }
  });

  test('manual holds stay held when safety gates clear, and failed sends never drop messages', () => {
    let state = createInitialQueuedComposerState();
    state = enqueueMessage(state, 'Important steering', SAFE, 1_000);
    const id = state.items[0]!.clientMsgId;

    state = holdItem(state, id);
    expect(state.items[0]!.holdReason).toBe('manual');
    state = syncSafetyContext(state, SAFE);
    expect(state.items[0]!.state).toBe('held');

    state = resumeItem(state, id, SAFE);
    state = beginFlush(state, SAFE, 2_000, 3_000);
    state = completeSendAttempt(state, id, false, SAFE, 5_000, 'socket busy');
    expect(state.items[0]!.state).toBe('held');
    expect(state.items[0]!.text).toBe('Important steering');
    expect(state.items[0]!.lastError).toBe('socket busy');
    expect(state.sentIds).toHaveLength(0);
  });
});
