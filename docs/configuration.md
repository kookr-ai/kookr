# Configuration

Kookr starts with optional features disabled. For local configuration, copy `.env.example` to `.env` and uncomment only the values you need.

The complete variable reference is [Environment Variables](reference/environment-variables.md). This page explains the common choices.

## Server

### Leave CPU capacity for the desktop

On Linux, set `KOOKR_AGENT_CPU_LIST` to a shared CPU list for agent processes:

```bash
KOOKR_AGENT_CPU_LIST=0-15
```

Choose a list appropriate to your machine with `lscpu -e=CPU,CORE`; exclude
whole physical cores where possible. The example allocates sixteen logical
CPUs, so it is suitable only when the host has additional CPUs to spare.
Every new agent and its ordinary child processes inherit the same affinity.
Kookr's server and terminal transport remain unrestricted. This limits where
agents can run, not their CPU time within that allocation; a process that
explicitly changes its own affinity can escape it.

This setting requires the Linux `taskset` command and is unset by default.
Restart Kookr after configuring it. Existing sessions retain their old affinity;
restarting the server does not relaunch them. Unset the variable on macOS.
Kookr's test suite also defaults to four workers so concurrent verification runs
do not each allocate workers for the whole workstation.

### Address and port

Most users can keep the defaults:

```bash
KOOKR_HOST=127.0.0.1
KOOKR_PORT=4800
```

`pnpm dev` overrides the backend port to `4801` so it does not collide with a stable production-style instance on `4800`.

Interactive local starts open the dashboard URL once in the default browser. Set `KOOKR_OPEN_BROWSER=0` to keep the printed URL only (scripted `prod:update` restarts, CI, or a non-TTY stdin already skip). `pnpm dev` watch respawns also skip so they do not stack tabs.

State directory:

- Port `4800`: `~/.kookr/`
- Other ports: `~/.kookr-<port>/`

When a task completes, Kookr keeps the tail of its terminal output on disk so you can still read what the agent did last — through `GET /api/tasks/:id/tail` or any external tool that polls it. These tails live under `{stateDir}/task-tails/` for 7 days by default. Tune with:

```bash
KOOKR_TASK_TAIL_RETENTION_DAYS=7
# KOOKR_TASK_TAIL_DIR=/custom/path/task-tails
# KOOKR_TASK_TAIL_MAX_BYTES=262144
```

## AI Suggestions

AI task naming, response suggestions, and remote-chat rephrase run through a
configurable LLM provider. Set any one provider key to enable them:

```bash
GROQ_API_KEY=gsk_...
GEMINI_API_KEY=...
ANTHROPIC_API_KEY=sk-ant-...
KOOKR_OPENROUTER_API_KEY=sk-or-...   # or OPENROUTER_API_KEY
```

By default (`KOOKR_LLM_PROVIDER` unset, i.e. `auto`), Kookr chains every
configured provider for fallback in the order `GROQ > GEMINI > ANTHROPIC >
OPENROUTER`. Requesty and Baseten are not part of `auto`; select either
explicitly when you want helper LLM calls routed through that gateway. To pin a
single provider:

```bash
KOOKR_LLM_PROVIDER=openrouter        # openrouter | requesty | baseten | groq | gemini | anthropic | auto
KOOKR_LLM_MODEL=deepseek/deepseek-v4.1-flash-1214
KOOKR_LLM_BASE_URL=https://openrouter.ai/api/v1
```

**OpenRouter** is an OpenAI-compatible paid provider; Kookr defaults it to
`deepseek/deepseek-v4.1-flash-1214` and sends every request with
`reasoning: {enabled: false}` and no `provider` field: the routing rule on the
OpenRouter account chooses the upstream, and Kookr never pins one. Hidden
reasoning is off because this model otherwise spends short `max_tokens`
budgets on reasoning and returns no text. `KOOKR_OPENROUTER_API_KEY` is preferred over
`OPENROUTER_API_KEY` so a separate OpenRouter credit limit can be scoped to
Kookr. `KOOKR_LLM_MODEL` and `KOOKR_LLM_BASE_URL` apply to the OpenRouter
provider. See [Environment Variables](reference/environment-variables.md#llm-provider)
for the full list.

**Requesty** is an OpenAI-compatible paid gateway and is explicit-only:

```bash
KOOKR_LLM_PROVIDER=requesty
KOOKR_REQUESTY_API_KEY=req_...       # or REQUESTY_API_KEY
KOOKR_REQUESTY_MODEL=openai/gpt-4o-mini
```

Requesty model ids use provider prefixes such as `openai/gpt-4o-mini`.
`KOOKR_REQUESTY_MODEL` applies only to Requesty; `KOOKR_LLM_MODEL` and
`KOOKR_LLM_BASE_URL` remain OpenRouter-only.

**Baseten** exposes OpenAI-compatible Model APIs and is explicit-only:

```bash
KOOKR_LLM_PROVIDER=baseten
KOOKR_BASETEN_API_KEY=...             # or BASETEN_API_KEY
KOOKR_BASETEN_MODEL=deepseek-ai/DeepSeek-V4.1-Flash-Fast
```

Baseten defaults to model `deepseek-ai/DeepSeek-V4.1-Flash-Fast` at
`https://inference.baseten.co/v1` (override with `KOOKR_BASETEN_BASE_URL`).
`KOOKR_BASETEN_API_KEY` is preferred over `BASETEN_API_KEY` so a Kookr-scoped
credential can be kept separate. `KOOKR_BASETEN_MODEL` applies only to Baseten.
`KOOKR_BASETEN_REASONING_EFFORT` (`none`, `low`, `high`, ...) sets how much the
model reasons before answering; leave it unset for the model's default.

Without any provider key, Kookr still works. It falls back to truncated prompt
names and omits AI suggestions.

> These LLM provider settings are independent of the local speech-to-text and
> text-to-speech models. Voice transcription and synthesis are configured
> separately under [Speech IO](reference/environment-variables.md#speech-io)
> (`KOOKR_STT*`, `KOOKR_TTS*`, `WHISPER_*`) and are not affected by
> `KOOKR_LLM_PROVIDER`.

## Lucy and DeepSeek Flash

Lucy's operator conversation (`POST /api/lucy/turn`, typed chat, Telegram chat,
and Talk when launching is on) runs on DeepSeek Flash through either **Baseten**
or **OpenRouter**. Set either API key in `.env` and restart Kookr — the
conversation enables itself automatically (`KOOKR_LUCY_OPERATOR=0` disables it):

```bash
# Default when both keys are set: Baseten (recommended)
KOOKR_BASETEN_API_KEY=...              # or BASETEN_API_KEY
# Optional overrides:
# KOOKR_BASETEN_MODEL=deepseek-ai/DeepSeek-V4.1-Flash-Fast
# KOOKR_BASETEN_BASE_URL=https://inference.baseten.co/v1

# Alternative: OpenRouter
# KOOKR_OPENROUTER_API_KEY=sk-or-...   # or OPENROUTER_API_KEY
# KOOKR_LUCY_OPERATOR_PROVIDER=openrouter
# KOOKR_LUCY_OPERATOR_MODEL=deepseek/deepseek-v4.1-flash-1214
# KOOKR_LUCY_OPERATOR_PROVIDERS=any
```

**Baseten vs OpenRouter.** Baseten is the default when `KOOKR_BASETEN_API_KEY`
(or `BASETEN_API_KEY`) is set because an OpenRouter account guardrail can block
a model or upstream provider in a way Kookr cannot override. OpenRouter stays a
valid fallback when only its key is set, or when you explicitly pick
`KOOKR_LUCY_OPERATOR_PROVIDER=openrouter` (with `KOOKR_LUCY_OPERATOR_PROVIDERS`
available as an opt-in upstream allow-list on OpenRouter only).

**Tuning reasoning.** `KOOKR_LUCY_OPERATOR_REASONING` defaults to `medium` and
accepts `none`, `low`, `medium`, or `high` (sent as `reasoning_effort` on
Baseten and `reasoning.effort` on OpenRouter). Lower it to `none` or `low` for
faster, cheaper answers to simple status questions; raise it to `high` when you
want extra checking before tool calls.

**Related switches.** `KOOKR_LUCY_LAUNCH=0` turns off task launch and action
proposals (keeping Lucy look-only). `KOOKR_TELEGRAM_LUCY=0` sends free-text
Telegram messages back to the rephrase-to-spawn flow instead of Lucy.

### Monthly Cost Guide

Most of Lucy's day-to-day supervision surface calls **no** language model at all
(`$0/month`): the 3-column Desk UI, bubble decision cards, opening briefings,
task-event notices, permission cards, and `read_pr` (reads cached in-memory
GitHub state).

Only interactive turns call DeepSeek Flash. Measured turns in
[Lucy operator](reference/lucy-operator.md#measured-when-it-was-built) ranged
from **`$0.00003` to `$0.00024` per turn** (roughly `$0.00012` average), so
even active daily use stays well under `$20/month`:

| Usage pattern | Turns / day | Estimated monthly spend |
| --- | --- | --- |
| Light check-ins | ~20–50 | `~$0.07–$0.36` |
| Regular daily supervision | ~100–300 | `~$0.36–$2.16` |
| Heavy multi-hour chatting | ~1,000 | `~$3.60` (well under `$20/month`) |

On-demand look-ups (`read_task_changes`, `read_spend`, `read_questions`,
`read_task_output`) are bounded in character count and invoked only when Lucy
needs them. Exact figures vary with conversation length, reasoning level, and
provider pricing.

To inspect your actual spend and latency:

- **`GET /api/diagnostic`** — check the `lucyOperator` block for cumulative
  turns, endings, model calls, tokens, cost, and average timings since startup.
- **`~/.kookr/lucy-interactions.jsonl`** — inspect per-turn `operator_turn`
  entries (model, provider, tokens, `costUsd`, and timings; rotated at 10 MB).

See [Using Lucy](user-guide.md#using-lucy) for day-to-day workflows and
[Lucy operator](reference/lucy-operator.md) for full tool, trust, and
measurement details.

## Agent Binaries

Override agent binaries when they are not on `PATH`:

```bash
KOOKR_AGENT_BIN=claude
KOOKR_CODEX_BIN=codex
KOOKR_GROK_BIN=grok
```

Kookr injects its toolkit plugin into spawned Claude Code sessions by default. Override or disable that path with:

```bash
KOOKR_PLUGIN_DIR=/path/to/plugin
KOOKR_PLUGIN_DIR=
```

An empty `KOOKR_PLUGIN_DIR` disables plugin injection for hermetic sessions.

## Per-project configuration

Per-project settings live in `~/.kookr/project-configs.json` (or
`~/.kookr-<port>/` when not on port `4800`). They are written by the dashboard,
`POST /api/projects/configs`, and the `setProjectConfig` WebSocket message.
All three paths run through `sanitizeProjectConfig` before persistence.

| Field | Type | Semantics |
| --- | --- | --- |
| `project` | string (required) | Project id, e.g. `github.com/owner/repo` or a local project key |
| `tracked` | boolean | Whether the project is tracked in the sidebar |
| `dailyPrLimit` | non-negative integer | Max PRs per calendar day. Manual value **overrides** the fallback defaults in `rate-limits.json` (see [Data Directory](reference/data-directory.md)). Omitted when unset. Invalid values (`Infinity`, `NaN`, negatives, fractions) are **dropped**, not clamped, so a bad write cannot silence the rate-limit fallback |
| `weeklyPrLimit` | non-negative integer | Max PRs per calendar week. Same reject-and-drop rules as `dailyPrLimit` |
| `budgetWarnUsd` | finite number ≥ 0 | Per-task cost warning threshold in USD. **`0` disables** budget alerts for this project. Negatives are clamped to `0`; non-finite values are dropped. Overrides the global `KOOKR_BUDGET_WARN_USD` when set |
| `notes` | string | Free-form operator notes. Values longer than 2000 characters are **truncated** on write |
| `localPath` | string | Absolute local checkout path (first-write wins on task start) |
| `webhook` | object | Optional `{ enabled?: boolean, minSeverity?: 'info' \| 'warning' \| 'critical' }` routing override |
| `autoSyncOnManualLaunch` | boolean | Opt-in, defaults to `false`/unset. When `true`, a human-triggered (`ui`/`cli`) launch whose cwd canonicalizes to `localPath` runs `git fetch origin` + `git pull --rebase` against that checkout before the task starts; a sync failure is reported as a launch-note warning rather than blocking the launch. Never applies to scheduled or other automated launches. Requires `localPath` to be an absolute path |
| `automationEnabled` | boolean | Omitted or `true` = autonomous launches for this project are allowed. Explicit `false` pauses them (same skip-next-fire effect as SAFE MODE, scoped to the project). Does not flip `schedule.enabled`. Written from the project drawer or `POST /api/projects/configs`. |
| `automationPausedSince` | ISO string | Set by the store on the true→false edge; cleared when unpaused. Not a client-writable field. |

Schedules match a project from their working directory, except `kb-scout-reflection.md` which follows `github.com/jeanibarz/kb-scout-evol`. The queue-feeder is Lucy work on purpose and pauses with Lucy. Two config rows that share `localPath` share one pause.

See [Data Directory](reference/data-directory.md) for file location and
[API Reference](reference/api.md#projects) for the HTTP body shape.

## Permission Bypass

Permission bypass is off by default. Enable it only for controlled local runs:

```bash
KOOKR_BYPASS_ALL_PERMISSIONS=true
```

When enabled, Kookr launches spawned agents with provider-specific bypass flags:

- Claude Code: `--dangerously-skip-permissions`
- Codex CLI: `--dangerously-bypass-approvals-and-sandbox`

These remove important safeguards. Prefer normal permission prompts for day-to-day work.

## Speech IO

Speech-to-text (STT) and text-to-speech (TTS) are optional.

Bundled services:

```bash
KOOKR_STT=true
KOOKR_TTS=true
```

Bundled TTS uses `KOOKR_TTS_DEVICE=auto` by default. On hosts with the
NVIDIA Docker runtime, Kookr applies the GPU compose override so Pocket TTS
can use CUDA; otherwise it stays on CPU. Set `KOOKR_TTS_DEVICE=cpu` or
`KOOKR_TTS_DEVICE=gpu` to force either mode.

Advanced Pocket TTS voice-quality knobs (read by the Python sidecar at model
load; defaults `0.7` / `1` / `-4.0` / unset):

```bash
TTS_MODEL_TEMPERATURE=0.7
TTS_MODEL_LSD_STEPS=1
TTS_MODEL_EOS_THRESHOLD=-4.0
# TTS_MODEL_NOISE_CLAMP=   # optional; empty/unset uses model default
```

External services:

```bash
KOOKR_STT_URL=ws://127.0.0.1:8003
KOOKR_TTS_URL=http://127.0.0.1:8004
```

The bundled STT stack downloads a Whisper model on first boot. Defaults are roughly `150 MB` for CPU (`base`) or about `3 GB` for GPU (`large-v3`).

Useful overrides:

```bash
KOOKR_STT_DEVICE=auto
KOOKR_STT_DEVICE=cpu
KOOKR_STT_DEVICE=gpu
KOOKR_STT_HEALTH_TIMEOUT_S=600
```

### Speech sidecars and production restart

Bundled STT/TTS Docker containers **outlive the Kookr Node process** on routine
SIGTERM / `pnpm prod:restart` / `pnpm prod:update`. Warm restarts reuse healthy
sidecars without `docker compose down` / cold model load.

| Goal | Command |
|---|---|
| Restart Node only (leave GPU speech warm) | `pnpm prod:restart` or `pnpm prod:update` |
| Stop Node and leave sidecars running | `pnpm prod:stop` (prints a GPU hint) |
| Stop Node **and** free GPU / remove speech containers (STT, TTS, and Lucy's ears when `KOOKR_LUCY_EARS=true`) | `pnpm prod:stop --with-sidecars` |

Bundled STT startup detects changes to the selected backend, model, or vocabulary
and applies them when Kookr restarts. Device, image, and port changes are not
fully covered by the reuse fingerprint. After changing those Compose inputs,
run `pnpm prod:stop --with-sidecars`, then start again.

**External URL mode** (`KOOKR_STT_URL` / `KOOKR_TTS_URL`): Kookr does not own
those containers. `prod:stop --with-sidecars` skips compose down for stacks that
are only URL-configured so foreign containers are not clobbered.

**Docker `restart: unless-stopped`:** after detach, sidecars can return on a
Docker or host reboot even while Kookr is down. That is intentional for warm
speech survival; reclaim with `pnpm prod:stop --with-sidecars` when you need the
GPU free.

Recording the demo video also requires a color emoji font and `ffmpeg >=5.0`; Docker is needed only when recording with bundled TTS.

## Telegram Remote Chat

Telegram is disabled unless all required allowlists are present:

```bash
KOOKR_TELEGRAM_BOT_TOKEN=...
KOOKR_TELEGRAM_ALLOWED_USERS=123456789
KOOKR_REMOTE_CHAT_PROJECTS=/path/to/project-a,/path/to/project-b
```

Set a phone-reachable dashboard origin when Telegram messages should open the
Kookr dashboard from another device:

```bash
KOOKR_REMOTE_CHAT_DASHBOARD_URL=https://kookr.example.com
```

A free-text or voice message to the bot is answered by Lucy, who reads the live board of the projects
above and can look at a task; she starts nothing from that chat. Send `/spawn <request>` to have it
rephrased into a task you confirm, or `/task <project> <prompt>` to skip the model. To make every free-text
message take the rephrase path again, set `KOOKR_TELEGRAM_LUCY=0`.

Use dry run mode to validate parsing without launching tasks:

```bash
KOOKR_REMOTE_CHAT_DRY_RUN=1
```

Use the panic switch to disable the integration even if other variables are set:

```bash
KOOKR_REMOTE_CHAT_DISABLED=1
```

## Outbound Finding Webhooks

Set a generic HTTP receiver URL to POST each new attention finding as JSON:

```bash
KOOKR_WEBHOOK_URL=https://example.com/kookr-findings
# KOOKR_WEBHOOK_ALLOW_PRIVATE=1   # lab LAN/loopback only; metadata/link-local still blocked
KOOKR_WEBHOOK_MIN_SEVERITY=warning
KOOKR_WEBHOOK_SECRET=change-me
```

`KOOKR_WEBHOOK_URL` must be an `http` or `https` URL with no embedded credentials.
By default only public hosts are accepted: localhost, private/CGNAT ranges,
link-local, and cloud-metadata hostnames are rejected at config read (webhook
stays disabled; a warning is logged). Set `KOOKR_WEBHOOK_ALLOW_PRIVATE=1`
(also `true` / `yes` / `on`) to allow loopback and private-LAN receivers for
lab use; cloud metadata hosts and link-local addresses remain blocked even with
the opt-in.

`KOOKR_WEBHOOK_MIN_SEVERITY` is optional and accepts `info`, `warning`, or `critical`.
Repeated re-enqueues of the same finding fingerprint are deduplicated until the
finding resolves; see [Delivery behavior](#delivery-behavior) for the full
receiver contract.

Per-project routing can override whether the outbound finding webhook fires and
the minimum severity for that project:

```json
{
  "project": "github.com/kookr-ai/kookr",
  "webhook": {
    "enabled": true,
    "minSeverity": "critical"
  }
}
```

If a project omits `webhook`, Kookr falls back to `KOOKR_WEBHOOK_MIN_SEVERITY`.
If `webhook.enabled` is `false`, findings for that project are not posted. The
webhook receiver URL and signing secret remain env-only; project settings store
only `enabled` and `minSeverity`.

### Payload body schema

Each POST body is a single JSON object versioned by `schemaVersion`. The current
version string is `kookr.finding.webhook.v1` (the source of truth is
`WEBHOOK_PAYLOAD_SCHEMA_VERSION` and `WebhookFindingPayload` in
[`src/integrations/webhook/index.ts`](../src/integrations/webhook/index.ts)).
Receivers should switch on `schemaVersion` and `event`, ignore unknown fields
for forward compatibility, and treat every optional field as possibly absent.

Top-level fields:

| Field | Type | Always present | Meaning |
| --- | --- | --- | --- |
| `schemaVersion` | string | yes | Payload contract version. Currently the literal `kookr.finding.webhook.v1`. |
| `event` | string | yes | Event discriminator. Currently the literal `finding.admitted` (a finding entered the active attention queue). |
| `fingerprint` | string | yes | Stable dedupe key for this finding. Repeated values are the same logical finding; treat delivery as an idempotent no-op. |
| `sentAt` | string | yes | ISO 8601 timestamp of when Kookr sent this POST. |
| `dashboardUrl` | string | no | Absolute dashboard link. Present only when a dashboard base URL is configured. When the finding maps to a known task, this is the per-task deep link (`/?task=<id>`); otherwise it is the configured base URL. |
| `finding` | object | yes | The finding details (see below). |
| `task` | object | no | The originating task (see below). Present only when the finding maps to a known task. |

`finding` object:

| Field | Type | Always present | Meaning |
| --- | --- | --- | --- |
| `agentId` | string | yes | Session/agent identifier the finding was raised for. |
| `type` | string | yes | Anomaly type (see [Findings Reference](reference/findings.md)), e.g. `needs_input`, `stale_agent`. |
| `severity` | string | yes | One of `info`, `warning`, `critical`. |
| `explanation` | string | yes | Human-readable, per-instance explanation of the finding. Credential-shaped substrings are replaced with `[REDACTED]`. |
| `detectedAt` | string | yes | ISO 8601 timestamp of when the anomaly was detected. |
| `count` | number | no | Occurrence count for repeated anomalies, when applicable. |
| `subType` | string | no | Finer classification for some types, e.g. `stop` or `ask_user_question`. |
| `confidence` | string | no | Detection confidence: `high`, `medium`, or `low`. |
| `eventId` | string | no | Correlation id, matching the `correlationId` accepted by the delivery-trace endpoint. |

`task` object:

| Field | Type | Always present | Meaning |
| --- | --- | --- | --- |
| `id` | string | yes | Task identifier. |
| `name` | string | no | Human-friendly task name, when set. Credential-shaped substrings are replaced with `[REDACTED]`. |
| `prompt` | string | yes | The task's prompt text. Credential-shaped substrings are replaced with `[REDACTED]`. |
| `cwd` | string | yes | Working directory the task runs in. |
| `status` | string | yes | Task status: one of `open`, `pending`, `inProgress`, `completed`, `terminated`, `cancelled`. |

Example body:

```json
{
  "schemaVersion": "kookr.finding.webhook.v1",
  "event": "finding.admitted",
  "fingerprint": "sess-42:needs_input:abc123",
  "sentAt": "2026-01-15T09:24:31.000Z",
  "dashboardUrl": "http://127.0.0.1:4801/?task=task-99",
  "finding": {
    "agentId": "sess-42",
    "type": "needs_input",
    "severity": "warning",
    "explanation": "Agent is asking a question and waiting for a reply.",
    "detectedAt": "2026-01-15T09:24:30.000Z",
    "subType": "ask_user_question",
    "confidence": "high",
    "eventId": "evt-7f3c"
  },
  "task": {
    "id": "task-99",
    "name": "Refactor auth module",
    "prompt": "Refactor the auth module to use the new token store.",
    "cwd": "/path/to/project",
    "status": "inProgress"
  }
}
```

### Delivery behavior

Kookr posts each new finding with the retry defaults from
`DEFAULT_MAX_ATTEMPTS` and `DEFAULT_INITIAL_RETRY_DELAY_MS`: 3 attempts with
exponential backoff starting at 1 second, then 2 seconds before the final
attempt. Each attempt uses `DEFAULT_REQUEST_TIMEOUT_MS` (10 seconds) via
`AbortController`; timed-out POSTs count as failed attempts and are retried
while budget remains. Network errors and non-2xx responses outside the 4xx
range are retried until the attempt budget is exhausted.

Any 4xx response from the receiver is treated as permanent for that finding
delivery and stops retrying immediately. Kookr sends the request with
`redirect: 'manual'`, so receiver redirects are not followed. A 3xx response is
evaluated as the response Kookr received and is retried according to the same
non-4xx failure path.

Duplicate suppression is keyed by `agentId:fingerprint`. After a **successful**
POST, later re-enqueues with the same key are suppressed until the finding
resolves and Kookr clears that fingerprint. After a **permanent delivery
failure** (retries exhausted or 4xx), Kookr releases the dedupe key and holds
re-delivery for `DEFAULT_FAILURE_COOLDOWN_MS` (30 seconds) so a still-active
finding can be re-POSTed without hot-looping. Receivers should still treat
repeated `fingerprint` values as idempotent no-ops, because operator restarts
or cooldown-driven retries may replay the same logical finding.

Delivery outcome counters are exported on `GET /metrics` as
`kookr_webhook_deliveries_total{outcome="success|failed|dropped"}` (see
[API Reference](reference/api.md#get-metrics)).

Delivery decisions are visible through the owner diagnostics endpoint:

```bash
curl http://127.0.0.1:4801/api/diagnostics/delivery-trace
curl 'http://127.0.0.1:4801/api/diagnostics/delivery-trace?correlationId=<event-id>'
```

The trace is a bounded in-memory tail. It records server-observable finding
queue admission/suppression decisions and outbound webhook attempts/results,
including webhook routing suppressions such as disabled project routing,
minimum severity, and duplicate delivery fingerprint hashes. Browser desktop
notification display, hosted relay/web-push outcomes, and Telegram inbound
audit are not included until those channels report server-visible delivery
outcomes.

`KOOKR_WEBHOOK_SECRET` is optional. When set, Kookr signs each POST with:

```text
X-Kookr-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, t + "." + body)>
```

For rotation, set a comma-separated list such as `new-secret,old-secret`. Kookr
signs with the first configured secret; receivers should verify the signature
against any currently accepted secret and reject timestamps outside a short
replay window, for example five minutes.

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyKookrWebhook(body: string, header: string, secrets: string[]): boolean {
  const parts = Object.fromEntries(header.split(',').map((part) => part.split('=', 2)));
  const timestamp = Number(parts.t);
  if (!Number.isFinite(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > 300) return false;
  if (!/^[0-9a-f]{64}$/i.test(parts.v1 ?? '')) return false;

  return secrets.some((secret) => {
    const expected = createHmac('sha256', secret)
      .update(`${parts.t}.${body}`)
      .digest('hex');
    return timingSafeEqual(Buffer.from(parts.v1 ?? '', 'hex'), Buffer.from(expected, 'hex'));
  });
}
```

## Production-Style Instance

`pnpm prod:setup` creates a sibling `../kookr-prod` worktree. The dev checkout's `.env` is symlinked into that worktree, so runtime configuration stays in one place.

After editing `.env`:

```bash
pnpm prod:restart
```

After pulling or building new code:

```bash
pnpm prod:update
```

## Full Reference

See [Environment Variables](reference/environment-variables.md) for every supported `KOOKR_*`, speech, Telegram, and diagnostic variable.
