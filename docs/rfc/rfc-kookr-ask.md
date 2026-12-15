# RFC: `kookr ask` — agent-to-operator multiple-choice questions over Telegram

**Status:** Built. Amended 2026-11-12: the dashboard is a second answer channel (see "Dashboard channel").
**Date:** 2026-11-09
**Author:** Jean Ibarz (with Claude)

---

## Problem

Kookr's Telegram integration only carries traffic one way for *commands*: the
operator can spawn tasks and reply to notifications, and Kookr pushes
permission-block alerts and outcome notifications. There is no way for a running
agent (or a supervisor agent) to **ask the operator a question with options and
get the answer back**. `kookr signal completion-ready` is the only agent→user
signal and carries no question; `kookr reply` goes user→agent. Operators are
often away from the terminal and need to unblock agents from a phone.

## Requirements

1. An agent runs `kookr ask --question … --option … [--option …]` and the
   operator receives a Telegram message with one inline button per option.
2. The operator's choice (button tap, or a free-text reply to the message) is
   recorded once and delivered to the asking task's live session as an ordinary
   terminal reply, so it works for any agent type (Claude Code, Codex, Grok,
   opencode).
3. The CLI is non-blocking by default (prints the ask id); `--wait` polls until
   answered/expired and prints the chosen label with distinct exit codes.
4. Only allowlisted Telegram users can answer on Telegram (since 2026-11-12 the
   owner can also answer in the dashboard, see "Dashboard channel"); callbacks are HMAC-bound to
   (ask id, option index, per-ask nonce); stale, duplicate, forged, wrong-chat
   callbacks are rejected and audited.
5. Feature is inert unless Telegram is configured. No new outbound hosts, no
   tokens in argv or logs, question/context text is credential-scrubbed.
6. Task liveness: an answer for a task that is gone is not delivered blindly;
   the operator is told on Telegram. Expiry edits the message and notifies the task.

## Design

### Contract (`src/shared/contracts/asks.ts`)

```ts
type AskState = 'pending' | 'answered' | 'expired' | 'cancelled';
interface AskRecord {
  id: string;            // 12 hex chars (fits Telegram's 64-byte callback_data)
  taskId: string;
  question: string; context?: string; options: string[]; allowText: boolean;
  state: AskState; createdAt: number; expiresAt: number;
  nonce: string;         // per-ask random, mixed into the callback HMAC; never sent to Telegram
  idempotencyKey?: string;
  delivery?: { chatId: number; messageId: number };   // the Telegram message
  answer?: { kind: 'option'; index: number; label: string } | { kind: 'text'; text: string };
  answeredAt?: number; answeredBy?: number;
  resolution?: 'answered' | 'expired' | 'cancelled' | 'task_gone' | 'delivery_failed' | 'dismissed';
  sessionId?: string;    // the task's live session (tmux name) at ask time; see "Session pinning"
  taskDelivery?: 'delivered' | 'failed' | 'skipped';
}
```

### Store + service (`src/server/asks/`)

* `ask-store.ts`: durable JSON at `<kookrDir>/asks/asks.json`, mode 0600, atomic
  write (tmp + rename), serialised through a promise chain. Terminal asks are
  pruned after 7 days. A per-install HMAC secret lives in `<kookrDir>/asks/secret`
  (32 random bytes, mode 0600, created on first use).
* `ask-service.ts`: owns the state machine and all policy. Injected ports:
  `notifier` (Telegram), `taskLiveness(taskId)`, `deliverToTask(taskId, text, sessionId?)`,
  `liveSession(taskId)`, `sessionContinues(taskId, sessionId)`, `now()`. Methods: `create`, `get`, `list`, `cancel`, `answer`, `findByMessage`,
  `sweepExpired`, `callbackData(ask, idx)`.
* State machine: `pending → answered | expired | cancelled`. Every transition is
  a compare-and-set on `state === 'pending'` inside the store's serialised
  section, so concurrent taps yield exactly one winner; losers get
  `already_answered`.
* Limits (constants, not env vars): ≤4 options (Telegram rows stay legible),
  label ≤48 chars, question ≤600, context ≤1500, ≤3 pending per task with a
  timeout of 2 h or less and ≤10 with a longer one (counted separately since
  issue #3966, so opinion requests left open for days never block a short
  question), ≤6 asks per task per hour, ≤20 asks/hour globally, timeout default 30 min, max 7 days (24 h before issue #3926).
* Idempotency: `(taskId, idempotencyKey)` returns the existing **pending** ask
  (HTTP 200, `deduped: true`) instead of creating a second Telegram message; an
  answered/expired ask with the same key does not block a new one.
* Scrubbing: question/context pass through `redactAskSecrets` (built on the
  shared `redactSecrets` span scrubber plus compound secret assignments such as
  `AWS_SECRET_ACCESS_KEY=...`/`SECRET_KEY=...`, quoted secret pairs, Stripe key
  prefixes, and unterminated PEM private-key blocks). Only matched credential
  spans (known key prefixes such as `sk-`/`sk_live_`/`ghp_`/`xoxb-`/`AKIA`,
  PEM private keys, auth/cookie headers, and `key=value`/`key: value` secret
  assignments) are replaced in place with `[REDACTED]`, leaving surrounding
  prose readable; the response lists `redacted: [...]` for any field whose text
  changed. Bare words such as `tokens`, `password`, or `secret` pass through
  untouched (including option labels like "Rotate token" and link URLs/labels),
  except when a secret keyword is immediately followed by `:` or `=` (which is
  treated as a key-value assignment and masks the following value). An option
  label containing a credential-like span is rejected (422 `redacted_option`),
  and a link URL/label containing one is rejected (400 `invalid`). Telegram's
  shared `redactCredentials` helper (used for the audit log and other alerts)
  is unchanged.
* Liveness on answer: the service asks `taskLiveness`; if the task is gone or
  terminal the answer is still recorded (`answered`, `taskDelivery: skipped`,
  issue #3926), **nothing is typed into any session**, and the Telegram message
  is edited to say so. Records from before #3926 may hold `cancelled/task_gone`.
* "Don't answer": the dashboard card of a task's question has a "Don't answer"
  link, for a question the operator will not answer. It is the `answerAsk`
  socket message with `decline: true` (owner only, audited as
  `choice: decline`). The ask closes as `cancelled/dismissed`, the Telegram
  message is edited to say so (its reminders go with it), and the task gets
  `Operator chose not to answer ask <id>. Do not wait for an answer: decide by
  yourself and carry on.` typed into its session (like the expiry notice, also
  when a `kookr ask --wait` poll is attached, which prints the same
  instruction and exits 6). Kookr's own
  questions refuse it (`not_declinable`) and show no link: each applies its
  default when it closes.
* Session pinning (issue #3548): the ask records `sessionId`, the task's live
  session when the question was asked. The answer is typed only while the live
  session is that one or continues its conversation: crash recovery and an
  operator Reopen resume the conversation in a new session (Claude Code
  `--resume <id> --fork-session`, opencode `--session <id>`), the adapter records
  the conversation it resumed (`resumedConversationId`), and the chain is
  followed back. A fresh relaunch, which never saw the question, gets nothing:
  the answer is recorded with `taskDelivery: skipped` and the operator is told. While no
  session is live at all, the answer is recorded as before and its delivery,
  still bound to the pin, fails. The expiry notice follows the same rule. An
  idempotent re-ask from the new session re-pins the pending ask to it. Asks
  without `sessionId` (older records) keep the unpinned behaviour. Agent types
  that do not resume (Codex, Grok) always relaunch fresh.
* Delivery text: `Operator answered ask <id>: <label>` (or `… (free text): <text>`),
  via the existing `TelegramTaskBridge.sendText` → `submitMessage` path.
* Expiry: a 30 s unref'd sweeper plus lazy check on read. On expiry the message
  is edited to "expired" and the task is told `Ask <id> expired with no answer`.
  Sweeper also runs once at boot so restarts do not leave pending asks forever.

### HTTP API

`POST /api/asks`, `GET /api/asks` (`?taskId=&state=`), `GET /api/asks/:id`,
`POST /api/asks/:id/cancel`, and since 2026-11-12 `POST /api/asks/:id/speak`
(Lucy's spoken version of a pending question; changes nothing on the ask).
Documented in `docs/reference/api.md`. There is deliberately **no** HTTP answer
route. When this was written the only answer channel was the authenticated
Telegram path; the dashboard socket is now a second one (see "Dashboard
channel", which also says what that does to the trust boundary).
When Telegram is not configured, `POST` returns `503 { code: "not_configured" }`
and creates nothing (flag-off behaviour unchanged, pinned by a test).

### Telegram

* `TelegramHandle` gains `sendAsk` / `editAsk` (the notifier). The chat is
  `origin[taskId]` if the task was remote-spawned, else the first user in
  `KOOKR_TELEGRAM_ALLOWED_USERS` (a private chat id equals the user id).
* Message: `❓ Task <name/id> asks:\n<question>\n\n<context>`; one button per
  option; footer "Or reply to this message with text" when `allowText`.
* Callback data `ask:<id>:<idx>:<mac>`, `mac = HMAC-SHA256(secret,
  id|idx|nonce)` truncated to 16 hex chars, compared in constant time.
* `handleCallback` checks, in order: allowlisted sender, rate limit, strict
  pattern `^ask:[0-9a-f]{12}:[0-3]:[0-9a-f]{16}$`, ask lookup (the MAC needs the
  ask's nonce, so lookup comes first), MAC, `state === pending`, callback's
  message chat+id equals `ask.delivery`, private chat. Then `service.answer`.
  The message is edited to show the chosen option (keyboard removed) and the
  callback is answered with a toast. The branch returns before the legacy
  `callback_invalid` audit, which logs raw callback data: no ask audit event
  may contain callback data or the MAC.
* Free text: a reply-to on the ask's message (allowlisted sender, same chat)
  is an answer of kind `text`, checked before the generic notification reply
  routing. A reply to an ask message that is no longer pending is answered with
  a hint ("this question is already closed") and never falls through to the
  spawn flow. Text starting with `/` is a command, not an answer (use the
  buttons for such options).
* Target chat: `origin[taskId]` for a remote-spawned task, else the first user
  in `KOOKR_TELEGRAM_ALLOWED_USERS` (insertion order). The choice is arbitrary
  with several allowed users but safe: answers from any other chat are
  rejected as `wrong_chat`.
* Audit kinds: `ask_sent`, `ask_answered`, `ask_rejected` (reason: forged,
  stale, duplicate, wrong_chat, unauthorized, task_gone), `ask_expired`,
  `ask_delivery_failed`. Question text is never put in the audit log.

### CLI (`src/cli/kookr-ask.ts`, dispatched from `bin/kookr.js`)

```
kookr ask --question "<text>" --option "<label>" [--option …] [--context "<text>"]
          [--timeout <dur>] [--task-id <uuid>] [--no-other] [--wait[=<s>]] [--json]
```

Default task is `KOOKR_TASK_ID`. The idempotency key is derived from a hash of
(task, question, options, context), so one network retry — or the agent re-running
the command after a tool timeout — is a no-op while the ask is pending. Without `--wait`: prints the ask id,
exit 0. With `--wait`: polls `GET /api/asks/:id?wait=1` (2 s) until terminal and
prints the label. The `wait=1` marker tells the server a waiter is attached: an
answer arriving within 10 s of such a poll is not typed into the session, and is
typed only as a fallback if no marked poll reads it within 15 s (issue #3824). Exit codes: 0 answered/created, 2 user error, 3 no server,
4 server rejected, 5 expired, 6 cancelled, 7 not configured, 8 the
`--wait=<s>` window elapsed with the ask still pending. `--wait` with no
value waits until the ask's own expiry.

### Agent guidance

A plugin skill `asking-the-operator` (when to ask, 2–4 concrete options, one
open ask at a time, don't spam, prefer `--wait` only when nothing else can
proceed) with a `plugin.json` version bump. Documented in `docs/reference/`.

## Dashboard channel (amendment, 2026-11-12)

The operator asked for the same question to be asked by Lucy, the avatar panel
in the dashboard, with the state kept in step: answer in Kookr and Telegram
says so, answer on Telegram and Lucy knows. This reverses one recorded choice
("the only answer channel is the authenticated Telegram path") and builds the
deferred dashboard panel. What changed, and what did not:

* **One record, two transports.** There is no second store to synchronise. The
  ask service gains `answerFromDashboard`, which skips the Telegram-only checks
  (button MAC, chat and message binding) and then runs the same closing steps
  as `answer`: expiry, state, task liveness, the compare-and-set, typing the
  answer into the task, editing the Telegram message. Two answers at the same
  moment therefore still give exactly one winner. The record keeps
  `answeredVia` (`telegram` or `dashboard`) and `resolvedAt`.
* **Change events.** `onChange` announces every question sent (`created`, once
  its Telegram message exists), every question that left `pending`
  (`resolved`), and for an answered one whether the answer could be typed into
  the task (`updated`). The server pushes the whole current list (pending, plus closed
  in the last 10 minutes) to dashboard sockets as `operatorAsks`, on connect
  and on each event, so a reload or a reconnect converges without replay.
* **Still no HTTP answer route, but the boundary did move.** The dashboard
  answers over the dashboard WebSocket (`answerAsk`). That socket is
  authenticated exactly like `/api/*`: a bearer token or session cookie when
  the server requires one, and on a loopback-only server without a token any
  local process that is not a cross-origin browser page. Viewers are refused
  twice (the read-only inbound gate, then an explicit owner check). So the
  socket is **not** a stronger boundary than an HTTP route would have been. What
  keeping the route out buys is small and stated plainly: self-answering is not
  one `curl` away and is not part of the documented HTTP API.
  What changed: before, only a Telegram tap could write the authoritative
  record (`GET /api/asks/:id`, what `--wait` prints). Now a same-user process
  that opens the owner socket can write it too. Such a process could already
  type "Operator answered ask …" into the task's session with `kookr reply`, and
  an agent that wants to skip a question can simply not ask it, so this is
  accepted for a single-operator machine. A per-task credential, which would
  close it, still does not exist. Every answer sent over the socket, accepted
  or refused, is written to `<kookrDir>/audit.jsonl` (`ask.dashboardAnswer`),
  and the Telegram message says "Already answered in Kookr", so an answer the
  operator did not give is visible in two places.
* **Owner only.** `operatorAsks` is sent to owner connections only, not through
  the shared fan-out that also reaches all-scope viewers: a question can quote
  anything a task sees.
* **Telegram stays mandatory.** The service still exists only with a bot token
  and `create` still fails without a notifier, so every question has a Telegram
  message and boot reconciliation ("pending with no delivery is a crash") stays
  true. A question is announced to the dashboard only after that message exists.
* **Telegram wording.** A dashboard answer edits the message to "✅ Already
  answered in Kookr: <choice>. Nothing more is needed here." A late tap or
  reply gets "You already answered this one in Kookr."
* **Speech.** `POST /api/asks/:id/speak` returns Lucy's spoken version (who
  asks, the question, the choices; never the context). It records nothing on
  the ask. The browser decides whether to play it (once, one tab, not on
  reload, not with sound off or Do Not Disturb).
* **Not built: answering by voice.** With hands-free talk on, Lucy is told
  which questions are waiting and where closed ones were answered, but cannot
  record a spoken answer: a misheard word would send an irreversible decision
  to a task. It needs a read-back and an explicit confirmation, and is tracked
  as a follow-up.

Proof: `scripts/ask-live-proof.ts` (API level, including the two-channel race)
and `scripts/ask-lucy-browser-proof.ts` (the card in a real browser, with
screenshots). User-facing description: `docs/reference/lucy-live.md`,
"Questions from tasks".

## Slices

1. RFC (this doc). 2. Contract + store + service + routes + docs (no Telegram,
tested with a fake notifier). 3. CLI. 4. Telegram notifier + callback + text
reply + wiring + audit. 5. Skill/doc + live proof with the fake Telegram server.
Each slice ships through the full gate and an independent exact-head review.
Slices 2–3 are inert on their own (503 without a notifier), so any prefix is
safe to ship.

## Files to change

`src/shared/contracts/asks.ts`, `src/server/asks/*`, `src/server/routes/ask-routes.ts`
(+ `routes.ts` / `index.ts` wiring), `src/shared/contracts/telegram.ts`,
`src/integrations/telegram/{index,audit}.ts`, `src/server/bootstrap/start-remote-chat-trigger.ts`,
`src/cli/kookr-ask.ts`, `bin/kookr-ask.js`, `bin/kookr.js`, `docs/reference/{api,cli}.md`,
`plugin/skills/asking-the-operator/SKILL.md`, `plugin/.claude-plugin/plugin.json`.

## Edge cases

* Server restart while pending: store reloads; sweeper expires overdue asks;
  the old Telegram buttons still verify (secret persisted).
* Telegram send fails: ask becomes `cancelled/delivery_failed`, API returns 502.
* Double tap / two phones: CAS gives one winner; the other gets "already answered".
* Task completes while pending: next answer hits the liveness check; the
  sweeper does not cancel eagerly (kept simple).
* Task live but delivery throws: answer is still recorded (`taskDelivery:
  failed`) and the operator is told; `--wait` still returns the label.
* Operator replies with text but `allowText` false: ignored with a hint.
* Callback from the right user but a different chat/message: `wrong_chat`.

## Alternatives considered

* **HTTP answer endpoint** — rejected; lets the asking agent self-answer. Still
  rejected after the dashboard channel was added: the dashboard answers over the
  owner's WebSocket instead.
* **Telegram `getUpdates` in the CLI** — rejected; the server already owns the
  single poller (lock-protected) and the token must not reach agents.
* **Reusing `sentNotifications` for correlation** — rejected for buttons (needs
  the nonce/MAC and durable state with a 7 day life vs 24 h), but the free-text
  path mirrors it.
* **Blocking-only CLI** — rejected; agents usually have other work to do.
* **Dashboard pending-ask panel** — deferred at first; built on 2026-11-12 as
  cards in Lucy's panel (see "Dashboard channel").

## Verification

`node --import tsx scripts/ask-live-proof.ts [--evidence <file.md>]` is the
hermetic end-to-end proof (not part of `pnpm test`): a real server in a temp
HOME with Telegram pointed at the in-process fake server, a real task whose
stand-in agent runs the real `kookr ask` CLI, a simulated button press, and
checks that the answer reaches the task's terminal, forged/unauthorised taps
change nothing, `--wait` prints the label, an unanswered ask expires (exit 5),
and with Telegram unconfigured nothing is written (exit 7).

## Critic feedback incorporated

Round 1 (failure-mode-analyst, design-minimalist, delivery-pragmatist; one round
only because the operator asked for autonomous delivery, so the usual 3 rounds
and the consensus attack were not run — recorded as a deliberate scope cut).

Incorporated:

* Boot reconciliation: a `pending` ask with no `delivery` can only be a crash
  between "stored" and "sent"; it is cancelled (`delivery_failed`) at start.
* Idempotency matches only a **pending** ask. The CLI default key is a hash of
  (task, question, options) so an agent re-running the command after a tool
  timeout does not post a second message; an explicit key overrides it.
* Expiry notices to the task are sent only when fresh (<5 min after expiry) and
  only if the task is non-terminal, so a restart does not type a burst of stale
  notices into sessions that moved on.
* Callback order: allowlist → rate limit → strict pattern
  `^ask:[0-9a-f]{12}:[0-3]:[0-9a-f]{16}$` → lookup → MAC → state → chat/message
  binding → private-chat check; each failure has its own audit reason. The ask
  branch sits before the legacy spawn-confirmation `hash:y|n` fallthrough.
* The Telegram send path and the callback handler ship in the same slice, so no
  prefix of the delivery plan sends buttons that do nothing.
* Docs are assigned per slice: `api.md` with the routes, `cli.md` with the CLI,
  the skill + `plugin.json` bump only after the Telegram slice. No env vars are
  added (limits are constants). `KOOKR_REMOTE_CHAT_DISABLED=1` is the kill
  switch; reverting leaves asks that simply expire.
* `asks.json` carries `schemaVersion`; unknown fields are tolerated.
* Free-text answers are capped at 1000 chars.

Rejected / accepted as limits (stated in the RFC rather than engineered away):

* **Trust boundary.** The answer reaches the agent as terminal text, which is
  the requirement (works for any agent type). Anything that can type into that
  session, or read `<kookrDir>/asks/` as the same OS user, can forge the same
  string; the HMAC protects the Telegram side only. The authoritative record is
  the server's `GET /api/asks/:id` (what `--wait` prints). The skill tells
  agents so. Not engineered away: a same-user agent is already inside the
  trust boundary (it can run `kookr reply` and edit files too).
* **API is not per-task scoped** (no per-task credential exists today); the API
  is loopback/bearer protected like the rest of `/api/*`.
* **Session pinning** was deferred here and has since shipped (issue #3548,
  see "Liveness on answer" above).
* **Double delivery with `--wait`** (typed notice + stdout) was accepted here and
  has since been removed (issue #3824): while a `--wait` poll is attached the
  answer is only printed, and typed as a fallback when no poll reads it. The
  server learns of a waiter from its first poll, which the CLI sends as soon
  as the ask is created or deduped; after a server restart every pending ask
  counts as waited on for one attach window, so an answer to an ask nobody
  waits on is typed up to 15 s late in the first seconds after a restart
  (issue #4040). What remains: an answer given within the one request round
  trip between the Telegram message being sent and that first poll is still
  typed and printed (marking the waiter at `POST /api/asks` would close it, at
  the cost of an API change); a CLI killed after its last poll received the answer but before it
  printed it gets neither, and an answer left for a waiter when the server
  restarts more than 5 minutes later is never typed (it is still recorded). The
  expiry notice is still typed while a `--wait` is attached; it carries no
  answer to act on twice.
* HMAC + nonce kept despite the minimalist's note: the operator asked for
  per-install-signed callbacks, and the stored message binding alone would not
  stop a forged callback replayed from another chat of the same user.
* Cut list/cancel routes, extra counters: kept — required by the operator brief.

Ambition vs minimalism: no ambition-amplifier was run; scope follows the brief.
