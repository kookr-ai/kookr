/**
 * Runs per schedule in the schedule list (`GET /api/schedules` and the pushed
 * `schedules` message), newest last: what the Schedules dialog shows. The full
 * ledger grows by an entry per run and dominated the list; `?ledger=full`
 * returns it.
 */
export const SCHEDULE_LIST_LEDGER_ENTRIES = 3;
