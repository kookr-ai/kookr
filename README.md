<div align="center">

<img src="assets/branding/derived/kookr-ai-logo-trimmed.png" alt="Kookr brand mark" width="192" height="192" />

**A smart attention router for developers running multiple AI coding agents.**

[![CI](https://github.com/kookr-ai/kookr/actions/workflows/ci.yml/badge.svg)](https://github.com/kookr-ai/kookr/actions/workflows/ci.yml) [![Stars](https://img.shields.io/github/stars/kookr-ai/kookr?style=flat&color=yellow)](https://github.com/kookr-ai/kookr/stargazers) [![Last commit](https://img.shields.io/github/last-commit/kookr-ai/kookr)](https://github.com/kookr-ai/kookr/commits/main) [![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue)](#) [![Node.js](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](#) [![License: Apache 2.0](https://img.shields.io/badge/license-Apache_2.0-blue.svg)](LICENSE)

[Getting Started](docs/getting-started.md) · [User Guide](docs/user-guide.md) · [Architecture](docs/architecture.md) · [API](docs/reference/api.md)

</div>

---

You run several Claude Code, Codex CLI, or Grok Build agents in parallel. One loops on the same failing test. Another is waiting on a permission question. A third finished and needs review.

**Kookr watches the agents, explains what needs attention, and routes you to the most urgent one.**

<img src="assets/branding/derived/kookr-screenshot.png" alt="Kookr dashboard with supervisor findings, live agent sessions, and the attention queue" width="960" />

[Watch the narrated demo video on YouTube](https://youtu.be/DHZrO8T_6Xg)

## What Kookr Does

- **Monitors agent sessions in real time** through agent hooks (the event callbacks a
  coding-agent CLI fires when it stops or asks for permission), transcripts, and managed
  terminal sessions.
- **Detects common blockers** such as permission prompts, repeated errors, idle/stopped agents, and stuck work.
- **Routes your attention** to the agent that most needs a human response.
- **Lets you reply from one dashboard** without switching terminals.
- **Includes Lucy, a built-in supervision assistant** with a side column, bubble decision cards when minimised, and a 3-column Desk (`Alt+Shift+L`).
- **Runs locally** on your machine, with optional integrations for AI suggestions, speech, Telegram, GitHub state, schedules, and playbooks.

## Quick Start

```bash
git clone https://github.com/kookr-ai/kookr.git
cd kookr
pnpm install
pnpm prod:setup
pnpm prod:update
```

Open `http://localhost:4800`.

**Just want a look first?** Run `pnpm dev:demo` for a no-install populated dashboard (fake backend on `4801`, Vite on `5173` — open `http://127.0.0.1:5173`). See [Getting Started](docs/getting-started.md#explore-the-dashboard-with-sample-data).

Use the production-style instance for normal Kookr usage. It runs from the sibling `../kookr-prod` worktree, so it stays stable while you edit this checkout or run another dev server to test changes.

Use `pnpm dev` only when you are actively developing Kookr and need hot reload on your modifications. Dev mode runs on `4801` with Vite on `5173`; because it restarts and can break while source changes are being applied, it is a poor supervisor for real agent work. The usual contributor setup is stable Kookr on `4800` plus a separate `pnpm dev` instance for live verification.

Prerequisites: `git`, Node.js `>=22.12`, `pnpm >=10`, and build tools for native modules — including `python3`, which `node-gyp`/`node-pty` need and which `build-essential` does **not** include. Claude Code is only required when you want Kookr to launch Claude Code agents; install it with `curl -fsSL https://claude.ai/install.sh | bash`, then authenticate once with `claude /login` (or export `ANTHROPIC_API_KEY`) so launches can start — see [Claude Code Setup](https://code.claude.com/docs/en/setup).

**Works with Codex CLI** via a maintained fork that adds the Claude-compatible hooks Kookr depends on. See [Codex CLI Setup](docs/codex-cli-setup.md).

**Works with Grok Build** via the official `grok` CLI. Install `@xai-official/grok` and run `grok login --device-code`. See [Getting Started](docs/getting-started.md).

If setup fails, run:

```bash
pnpm run doctor
```

For operating-system install commands and first-agent walkthroughs, see [Getting Started](docs/getting-started.md).

## Microphone dictation (optional)

Kookr can transcribe your microphone locally into a task prompt or reply. Enable
`KOOKR_STT=true` in `.env` and start Kookr. Docker runs Qwen3-ASR 0.6B on an
NVIDIA GPU, or Whisper on CPU. No speech API key or separate desktop dictation
app is required. See [recognition models and vocabulary](docs/reference/speech-recognition.md)
to select Qwen 1.7B, keep Whisper, or customize technical terms.

Choose **Français**, **English**, or **Auto** beside a microphone button. Click
the microphone to start, click again to stop, then review the text appended to
your draft before pressing **Send** or **Launch**. Live recognition appears as
a preview; it does not replace text you are typing or send a command. The
language choice is remembered in that browser and applies to the other voice
controls too.

This works with the agents already available in Kookr because they receive
ordinary text. Microphone permission is required; use localhost or HTTPS.
Audio stays with your configured STT service (local for the bundled setup).
Your agent provider receives the text only when you submit it. See
[speech configuration](docs/reference/environment-variables.md#speech-io) for
CPU/GPU selection, model overrides, and service addresses.

## First Agent

In the dashboard, click **Launch**, choose a working directory, and enter a task prompt (the Manual tab offers a few sample prompts that fill the box without launching). Kookr starts the agent in a persistent `dtach` session — a small Unix tool, in the family of `screen` and `tmux`, that keeps the agent process alive independently of your browser or terminal — then streams that terminal and queues findings when the agent needs attention.

Terminal users can launch a task from any project:

```bash
kookr spawn "review the diff since origin/main and summarize risks"
```

The dashboard **Launch** button needs no extra setup. For terminal launches, put `kookr` on your PATH once with a one-time `pnpm build && pnpm link --global` (see [CLI Reference](docs/reference/cli.md)); otherwise the first `kookr spawn` reports `command not found`.

See [CLI Reference](docs/reference/cli.md) for `kookr spawn`, `kookr status`, and related commands.

## Where To Go Next

| I want to... | Read |
| --- | --- |
| Install Kookr and run the first agent | [Getting Started](docs/getting-started.md) |
| Use the dashboard day to day | [User Guide](docs/user-guide.md) |
| Supervise tasks with Lucy and her 3-column Desk | [Using Lucy](docs/user-guide.md#using-lucy) · [Lucy Operator](docs/reference/lucy-operator.md) |
| Configure optional features and DeepSeek Flash cost | [Configuration](docs/configuration.md#lucy-and-deepseek-flash) |
| Fix setup or runtime issues | [Troubleshooting](docs/troubleshooting.md) |
| Develop Kookr itself | [Development](docs/development.md) |
| Understand test suites and coverage reports | [Testing](docs/testing.md) |
| Understand the system design | [Architecture](docs/architecture.md) |
| See all API endpoints | [API Reference](docs/reference/api.md) |
| Understand playbook discovery | [Playbook Scoping](docs/playbook-scoping.md) |
| Install or inspect the toolkit plugin | [Kookr Toolkit](plugin/README.md) |

## Core Features

- Real-time monitoring for Claude Code, Codex CLI, and Grok Build agents (Codex CLI requires the maintained [`jeanibarz/codex#feat/claude-compat`](docs/codex-cli-setup.md) fork)
- Anomaly detection and prioritized findings
- Quick replies and response suggestions
- Live terminal access through xterm.js and dtach
- Multi-project tracking
- Project, user, and bundled playbooks
- Scheduled tasks
- GitHub PR, CI, and review awareness
- Cost tracking and session reflection
- Optional speech and Telegram integrations

## Why Kookr?

Running one AI coding agent is simple. Running five creates a new coordination problem: you need to know which agent is blocked, which one is wasting budget, and which one can keep working without you.

Kookr is built for that supervision loop:

- **Local-first:** no telemetry, no cloud service required, state stored under `~/.kookr/`.
- **Multi-agent native:** one dashboard for parallel Claude Code, Codex CLI, and Grok Build sessions.
- **Action-oriented:** findings are ordered by urgency and paired with the terminal context you need to respond.
- **Extensible:** hooks, playbooks, skills, and a Claude Code plugin are part of the repo.

## Architecture In One Screen

```text
Browser dashboard
  -> Hono HTTP/WebSocket server
  -> Core monitor, anomaly detector, attention queue, task store
  -> Local dtach backend plus Claude Code / Codex CLI / Grok Build adapters
  -> Managed AI agent sessions
```

Agents run in interactive dtach sessions. Kookr watches hook events, terminal output, transcripts, GitHub state, and task metadata, then turns that signal into a small queue of findings.

Read [Architecture](docs/architecture.md) and [ADR-014](docs/adr/014-local-dtach-backend.md) for the full design.

## Documentation

The top-level README is intentionally short. Detailed documentation lives under [`docs/`](docs/README.md):

- [Features](docs/features.md) - user-facing capabilities
- [Requirements](docs/requirements.md) - structured acceptance criteria
- [Architecture](docs/architecture.md) - system design and module structure
- [System Models](docs/system-models/) - context, containers, sequences, and state machines
- [Roadmap](docs/roadmap.md) - current direction
- [ADRs](docs/adr/README.md) - durable architecture decisions

## Community

- Bug reports and feature requests: [GitHub issues](https://github.com/kookr-ai/kookr/issues)
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md)
- Security disclosures: [GitHub Security Advisories](https://github.com/kookr-ai/kookr/security/advisories/new) and [SECURITY.md](SECURITY.md)
- License: [Apache 2.0](LICENSE)

Kookr collects no telemetry. Optional features that call network services are disabled by default and documented in [Configuration](docs/configuration.md).

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=kookr-ai/kookr&type=Date)](https://star-history.com/#kookr-ai/kookr&Date)

## License

Kookr is licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for required attribution.
One bundled file is the exception: the 3D model used by the optional avatar panel is CC BY-NC 4.0 (non-commercial); see NOTICE.

Copyright 2026 Jean Ibarz.
