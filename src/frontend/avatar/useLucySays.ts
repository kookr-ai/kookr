/**
 * Writes each line Lucy says on her own about a task (`store/lucy-says.ts`) into her thread, as a
 * finished message from her. The first task the line is about is stored on the entry, so the thread
 * can offer to open it. Written only, never spoken.
 *
 * Runs in the dock, which stays mounted while the panel is minimised, so a line that arrives while
 * the operator is not looking is in the thread when they open it.
 */
import { useEffect } from 'react';
import { isLucySaysMutableKind } from '../../shared/contracts/lucy-says.js';
import { appendConversationEntry } from '../store/lucy-conversation.js';
import { onLucySays } from '../store/lucy-says.js';

/** The thread entry id of a `lucy_says` message: the same in every tab that receives it. */
export function lucySaysEntryId(messageId: string): string {
  return `says:${messageId}`;
}

export function useLucySaysThreadSync(): void {
  useEffect(() => onLucySays((message) => {
    const taskId = message.taskIds[0];
    // A single line is of one kind; a grouped one lists the kinds it covers. A kind this bundle does not know is not offered.
    // Fixed requests the server built for this line; the thread shows them under the newest entry only.
    const chips = (Array.isArray(message.chips) ? message.chips : []).filter((chip): chip is string => typeof chip === 'string' && chip.trim() !== '');
    const saysKinds = (message.kind === 'several' ? message.kinds ?? [] : [message.kind]).filter(isLucySaysMutableKind);
    // Every open tab receives the same message: the entry's id comes from the message's, so a thread
    // shared between tabs gets the line once.
    appendConversationEntry({ id: lucySaysEntryId(message.id), kind: 'typed-lucy', status: 'done', text: message.text.trim(), ...(taskId ? { taskId } : {}), ...(saysKinds.length > 0 ? { saysKinds } : {}), ...(chips.length > 0 ? { chips } : {}) });
  }), []);
}
