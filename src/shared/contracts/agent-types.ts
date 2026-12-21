/**
 * Every concrete agent type accepted by persisted and runtime contracts.
 *
 * `hermes-fleet` (jeanibarz/hermes-fleet#15) is a first-class *identity* used for cross-system
 * interop — the activity-ledger envelope's `provider` and the independent-review
 * verdict lane — so Hermes activity no longer needs a placeholder provider. It is
 * deliberately NOT in {@link AVAILABLE_AGENT_TYPES}: Hermes is a batch do→judge→
 * learn bash loop, not an interactive agent, so Tranche 1 registers no launch
 * adapter. It therefore never appears in the agent picker or round-robin (both
 * derive from AVAILABLE ∩ registry). A launchable integration, if ever wanted,
 * is a separate opt-in slice (gated by `KOOKR_HERMES_FLEET`).
 */
export const AGENT_TYPES = ['claude-code', 'codex-cli', 'grok-build', 'agy-cli', 'opencode', 'hermes-fleet'] as const;

export type AgentType = (typeof AGENT_TYPES)[number];

/** True when a runtime value is one of the concrete agent types. */
export function isAgentType(value: unknown): value is AgentType {
  return typeof value === 'string' && AGENT_TYPES.includes(value as AgentType);
}

/**
 * Sentinel for the round-robin agent *selection*. Not a real adapter — the
 * server resolves it to a concrete {@link AgentType} at launch time, picking
 * agents in alternation to spread usage across both plans.
 */
export const ROUND_ROBIN_AGENT_TYPE = 'round-robin';

/** Every agent selection accepted at launch time, including the round-robin sentinel. */
export const AGENT_SELECTIONS = [...AGENT_TYPES, ROUND_ROBIN_AGENT_TYPE] as const;

/**
 * A user-facing agent selection: either a concrete agent or the
 * {@link ROUND_ROBIN_AGENT_TYPE} sentinel. `round-robin` only ever appears as
 * a *default*, a launch *request*, or a schedule *definition* — a persisted
 * task or session always carries a concrete {@link AgentType}, because the
 * launch service resolves the sentinel before the task record is created.
 */
export type AgentSelection = AgentType | typeof ROUND_ROBIN_AGENT_TYPE;

export interface AvailableAgentType {
  type: AgentType;
  label: string;
}

/** A selectable agent picker option, including the round-robin meta-option. */
export interface AvailableAgentSelection {
  type: AgentSelection;
  label: string;
}

export const DEFAULT_AGENT_TYPE: AgentType = 'claude-code';

export const AVAILABLE_AGENT_TYPES: AvailableAgentType[] = [
  { type: 'claude-code', label: 'Claude Code' },
  { type: 'codex-cli', label: 'Codex CLI' },
  { type: 'grok-build', label: 'Grok Build' },
  { type: 'agy-cli', label: 'Antigravity CLI' },
  { type: 'opencode', label: 'opencode' },
];

/**
 * Agents that exist only when the operator opts in on the server (an env flag registers the adapter).
 * Until the server has advertised the registered set, the UI must not assume these exist.
 */
export const OPT_IN_AGENT_TYPES: readonly AgentType[] = ['opencode'];

/** Canonical agents shown before the server's registered set is known: everything except opt-in agents. */
export function defaultAdvertisedAgentTypes(): AvailableAgentType[] {
  return AVAILABLE_AGENT_TYPES.filter((item) => !OPT_IN_AGENT_TYPES.includes(item.type));
}

/**
 * Agents the Settings dialog should offer a blacklist checkbox / effort row for. Every canonical agent is
 * always offered (an operator can pre-set the effort default or blacklist an agent whose CLI is not installed
 * yet); ONLY opt-in agents (opencode) are hidden, and only while the server has not registered them and they
 * are not blacklisted (a blacklisted agent stays visible so it can be un-ticked; the advertised list omits it).
 */
export function settingsVisibleAgentTypes(
  advertised: readonly AvailableAgentType[],
  blacklisted: readonly AgentType[] = [],
): AvailableAgentType[] {
  const advertisedSet = new Set<AgentType>(advertised.map((item) => item.type));
  const blacklistedSet = new Set<AgentType>(blacklisted);
  return AVAILABLE_AGENT_TYPES.filter(
    (item) => !OPT_IN_AGENT_TYPES.includes(item.type) || advertisedSet.has(item.type) || blacklistedSet.has(item.type),
  );
}

/**
 * True for a concrete {@link AgentType} that exists only as an interop identity
 * — an activity-ledger `provider` and an independent-review verdict lane — and
 * is NOT launchable: absent from {@link AVAILABLE_AGENT_TYPES}, registering no
 * adapter. `hermes-fleet` (jeanibarz/hermes-fleet#15) is the first such type.
 *
 * A valid `AgentType` can still arrive at the launch boundary via an explicit
 * pin (it passes the WS `z.enum(AGENT_TYPES)` schema) or a persisted relaunch
 * intent, so launch/relaunch callers reject an identity-only type here —
 * BEFORE model/effort resolution or adapter dispatch — instead of surfacing a
 * cryptic "Unknown agent type" / model-tier error. Distinct from an absent
 * codex/grok binary, which IS advertised and may legitimately reach the adapter
 * for a proper auth/absent error.
 */
export function isIdentityOnlyAgentType(type: AgentType): boolean {
  return !AVAILABLE_AGENT_TYPES.some((entry) => entry.type === type);
}

/**
 * One-line identity copy for the Launch agent picker (#2608). Factual only —
 * does not rank runtimes or name a preferred agent. Kept as a map so the
 * snapshot `availableAgentTypes` contract stays type+label.
 */
export const AGENT_SELECTION_HINTS: { readonly [K in AgentSelection]: string } = {
  'claude-code': 'Anthropic Claude; native Kookr hooks and the bundled toolkit plugin',
  'codex-cli': "OpenAI Codex (Kookr's Claude-compatible fork)",
  'grok-build': 'xAI Grok, using the signed-in subscription session',
  'agy-cli': 'Google Antigravity CLI (agy); native hooks, skills, and bridged toolkit plugin',
  opencode: 'opencode (open-source TUI agent); cheap, fast worker for small scoped tasks on provider/model ids',
  'hermes-fleet': 'Hermes fleet (DeepSeek via bash harness); ledger/verdict interop identity, not a launchable agent',
  'round-robin': 'Spreads launches across whatever runtimes are available',
};

/** Identity line for the current picker value, or undefined when none applies. */
export function agentSelectionHint(value: string | undefined | null): string | undefined {
  if (value === ROUND_ROBIN_AGENT_TYPE) return AGENT_SELECTION_HINTS[ROUND_ROBIN_AGENT_TYPE];
  if (isAgentType(value)) return AGENT_SELECTION_HINTS[value];
  return undefined;
}

/**
 * Reasoning-effort levels, per agent type (#681). Each set describes the
 * levels Kookr exposes for the configured agent policy; model-specific
 * selection is handled by the adapter:
 *
 * - `claude --effort <level>` accepts: low, medium, high, xhigh, max
 *   (verified: `claude --effort __bogus__` → "It must be one of: low, medium,
 *   high, xhigh, max").
 * - `codex -c model_reasoning_effort=<level>` takes the model's advertised
 *   reasoning-effort values. Kookr's general Codex set is: none, minimal, low,
 *   medium, high, xhigh, max, ultra. GPT-6 Astra narrows that set to low through
 *   ultra because its catalog does not advertise none or minimal. Default Codex
 *   launches use GPT-5.6-Sol with no effort override (model-native default); set
 *   `KOOKR_CODEX_MODEL` / `agentEffort` to change. Without a per-task model pin,
 *   an explicit `ultra` request selects GPT-5.6-Sol because Luna's supported
 *   ceiling is `max`.
 *
 * Effort is only meaningful relative to an agent and model: `max` is valid for
 * both Claude Code and codex-cli; `minimal`/`none` are Codex-only but are not
 * valid for Astra, while `ultra` is Codex-only. There is no shared canonical
 * scale across all possible agent binaries — always validate against
 * {@link effortLevelsForAgent} / {@link isValidEffortForAgent}.
 */
export const CLAUDE_CODE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export const CODEX_CLI_EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
/** Effort levels advertised by the GPT-6 Astra entry in the Codex model catalog. */
export const CODEX_GPT_6_ASTRA_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
/**
 * Grok Build exposes NO validated effort levels (issue #1343 / RFC "Grok Build
 * adapter"). Grok advertises a `--reasoning-effort` flag, but POC-A did not
 * validate its accepted values, so Kookr passes no effort lever to Grok at all
 * until a follow-up empirically qualifies the exact tokens. Keeping this empty
 * (rather than reusing Claude's levels) is the whole point of the exhaustive
 * per-agent map below: a new agent type must NOT silently inherit Claude effort
 * values. `isValidEffortForAgent('grok-build', …)` is therefore always false and
 * the adapter never emits an effort flag.
 */
export const GROK_BUILD_EFFORT_LEVELS = [] as const;
/**
 * Antigravity CLI (`agy --effort <level>`) accepts: low, medium, high, xhigh, max
 * (verified against `agy --help`).
 */
export const AGY_CLI_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
/** opencode exposes NO Kookr-side effort levels (RFC opencode-agent-integration); the model id selects the behaviour. */
export const OPENCODE_EFFORT_LEVELS = [] as const;
/**
 * Hermes fleet exposes NO Kookr-side effort levels: its reasoning model is
 * locked by its own bash harness (`bin/model-guard.sh`), not selected by Kookr.
 * Empty (not Claude inheritance) mirrors the grok pattern and keeps the
 * exhaustive per-agent map honest. Identity-only in Tranche 1 (jeanibarz/hermes-fleet#15).
 */
export const HERMES_FLEET_EFFORT_LEVELS = [] as const;

export type ClaudeCodeEffort = (typeof CLAUDE_CODE_EFFORT_LEVELS)[number];
export type CodexCliEffort = (typeof CODEX_CLI_EFFORT_LEVELS)[number];
export type GrokBuildEffort = (typeof GROK_BUILD_EFFORT_LEVELS)[number];
export type AgyCliEffort = (typeof AGY_CLI_EFFORT_LEVELS)[number];
export type OpenCodeEffort = (typeof OPENCODE_EFFORT_LEVELS)[number];
export type HermesFleetEffort = (typeof HERMES_FLEET_EFFORT_LEVELS)[number];

/** Any effort token. Validity is agent-specific — see {@link isValidEffortForAgent}. */
export type EffortLevel = ClaudeCodeEffort | CodexCliEffort | GrokBuildEffort | AgyCliEffort | OpenCodeEffort | HermesFleetEffort;

/**
 * Per-agent-type effort defaults, as persisted in kookr settings (`agentEffort`).
 * Sparse by design: an agent absent from the map means "no configured effort"
 * — the agent CLI's own effort default applies and Kookr passes no
 * `model_reasoning_effort` override; model selection remains explicit in the
 * adapter. Settings normalize a missing or legacy-empty map before validation.
 */
export type AgentEffortMap = Partial<Record<AgentType, EffortLevel>>;

/**
 * The allowed effort levels for a given agent type.
 *
 * EXHAUSTIVE per-agent switch (issue #1343): the previous binary
 * `codex-cli ? CODEX : CLAUDE` fallback meant any newly added agent type would
 * silently inherit Claude Code's effort levels. A `default: assertNever` now
 * forces every future agent type to declare its own set here, so `grok-build`
 * correctly resolves to its (empty) set rather than Claude's.
 */
export function effortLevelsForAgent(agent: AgentType, model?: string): readonly string[] {
  switch (agent) {
    case 'claude-code':
      return CLAUDE_CODE_EFFORT_LEVELS;
    case 'codex-cli':
      return model === 'gpt-6-astra'
        ? CODEX_GPT_6_ASTRA_EFFORT_LEVELS
        : CODEX_CLI_EFFORT_LEVELS;
    case 'grok-build':
      return GROK_BUILD_EFFORT_LEVELS;
    case 'agy-cli':
      return AGY_CLI_EFFORT_LEVELS;
    case 'opencode':
      return OPENCODE_EFFORT_LEVELS;
    case 'hermes-fleet':
      return HERMES_FLEET_EFFORT_LEVELS;
    default:
      return assertNeverAgentType(agent);
  }
}

/**
 * Exhaustiveness guard for {@link AgentType} switches. Returns `never` so the
 * compiler flags any unhandled agent type at build time; throws at runtime if
 * an out-of-contract value is somehow reached.
 */
function assertNeverAgentType(agent: never): never {
  throw new Error(`Unhandled agent type: ${String(agent)}`);
}

/** True when `effort` is a level the given agent and optional model accept. */
export function isValidEffortForAgent(agent: AgentType, effort: string, model?: string): boolean {
  return effortLevelsForAgent(agent, model).includes(effort);
}

/**
 * Union of every agent's allowed levels — for cross-agent fast-fail validation
 * before the concrete agent is known (e.g. the `kookr-spawn` CLI, which cannot
 * know which agent a `round-robin` launch resolves to). The authoritative,
 * agent-specific check still runs server-side once the agent is resolved.
 */
export const ALL_EFFORT_LEVELS: readonly string[] = [
  ...new Set<string>([
    ...CLAUDE_CODE_EFFORT_LEVELS,
    ...CODEX_CLI_EFFORT_LEVELS,
    ...GROK_BUILD_EFFORT_LEVELS,
    ...AGY_CLI_EFFORT_LEVELS,
    ...OPENCODE_EFFORT_LEVELS,
    ...HERMES_FLEET_EFFORT_LEVELS,
  ]),
];

/**
 * Known model ids Kookr accepts as a per-task / per-schedule pin (#1518).
 *
 * - `claude-code`: Claude Code CLI `--model` ids. Includes the issue's
 *   high-stakes pins (`claude-fable-5`, `claude-opus-4-8`, `claude-sonnet-5`)
 *   plus the other Anthropic ids already priced in `MODEL_PRICING`. Dated
 *   suffixes (e.g. `claude-haiku-4-5-20251001`) match via prefix against an
 *   allowlisted base id — see {@link isValidModelForAgent}.
 * - `codex-cli`: models validated for Kookr task launches. The allowlist is
 *   intentionally explicit rather than accepting arbitrary Codex model ids.
 * - `grok-build`: empty for now. Grok keeps its existing model selection via
 *   `KOOKR_GROK_MODEL`; a per-task pin is rejected until its allowlist is
 *   qualified. Empty (not Claude inheritance) mirrors the effort pattern.
 */
export const CLAUDE_CODE_MODEL_IDS = [
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-fable-5',
  'claude-opus-5-6',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-opus-4-6',
  'claude-sonnet-5-6',
  'claude-sonnet-5-5',
  'claude-sonnet-5',
  'claude-sonnet-4-6',
  'claude-haiku-5-5',
  'claude-haiku-4-5',
] as const;
export const CODEX_CLI_MODEL_IDS = ['gpt-6-astra'] as const;
export const GROK_BUILD_MODEL_IDS = [] as const;
/**
 * Antigravity CLI (`agy --model <id>`) model ids advertised by `agy models`.
 * Covers Gemini Helium, Gemini 4 families, Orchestrator variants, and Antigravity-hosted Claude ids.
 */
export const AGY_CLI_MODEL_IDS = [
  'gemini-helium-xhigh',
  'gemini-helium-high',
  'gemini-helium-medium',
  'gemini-helium-low',
  'gemini-4-neon-xhigh',
  'gemini-4-neon-high',
  'gemini-4-neon-medium',
  'gemini-4-neon-low',
  'gemini-4-carbon-high',
  'gemini-4-carbon-medium',
  'gemini-4-carbon-low',
  'gemini-4-hydrogen-xhigh',
  'gemini-4-hydrogen-high',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-low',
  'gemini-pro-orchestrator-neon',
  'gemini-pro-orchestrator',
  'gemini-pro-orchestrator-argon',
  'claude-opus-5-5-high',
  'claude-opus-5-5-medium',
  'claude-opus-5-5-low',
  'claude-sonnet-5-5-high',
  'claude-sonnet-5-5-medium',
  'claude-sonnet-5-5-low',
] as const;
/**
 * opencode models are free-form `provider/model` ids (e.g.
 * `deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1214`), so there is no fixed
 * allowlist; {@link isValidOpenCodeModelId} validates the shape instead.
 */
export const OPENCODE_MODEL_IDS = [] as const;
/** Hermes pins its own model in its harness; Kookr accepts no per-task pin. */
export const HERMES_FLEET_MODEL_IDS = [] as const;

export type ClaudeCodeModel = (typeof CLAUDE_CODE_MODEL_IDS)[number];
export type CodexCliModel = (typeof CODEX_CLI_MODEL_IDS)[number];
export type GrokBuildModel = (typeof GROK_BUILD_MODEL_IDS)[number];
export type AgyCliModel = (typeof AGY_CLI_MODEL_IDS)[number];
export type OpenCodeModel = (typeof OPENCODE_MODEL_IDS)[number];
export type HermesFleetModel = (typeof HERMES_FLEET_MODEL_IDS)[number];

/** Any model id. Validity is agent-specific — see {@link isValidModelForAgent}. */
export type ModelId = ClaudeCodeModel | CodexCliModel | GrokBuildModel | AgyCliModel | OpenCodeModel | HermesFleetModel | string;

/**
 * The allowed model ids for a given agent type. Exhaustive switch so a new
 * agent type cannot silently inherit Claude's allowlist.
 */
export function modelsForAgent(agent: AgentType): readonly string[] {
  switch (agent) {
    case 'claude-code':
      return CLAUDE_CODE_MODEL_IDS;
    case 'codex-cli':
      return CODEX_CLI_MODEL_IDS;
    case 'grok-build':
      return GROK_BUILD_MODEL_IDS;
    case 'agy-cli':
      return AGY_CLI_MODEL_IDS;
    case 'opencode':
      return OPENCODE_MODEL_IDS;
    case 'hermes-fleet':
      return HERMES_FLEET_MODEL_IDS;
    default:
      return assertNeverAgentType(agent);
  }
}

/**
 * Shape check for an opencode `provider/model` id: a provider segment, then one
 * or more model path segments, each limited to a conservative charset (no
 * whitespace, shell metacharacters, `..`, or leading/trailing slashes).
 */
const OPENCODE_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._:-]*)+$/;
export function isValidOpenCodeModelId(model: string): boolean {
  return model.length <= 200 && !model.includes('..') && OPENCODE_MODEL_ID_PATTERN.test(model);
}

/**
 * True when `model` is an id the given agent's CLI accepts as a per-task pin.
 * Every agent accepts exact allowlist matches. Claude also accepts dated
 * suffixes (e.g. `claude-haiku-4-5-20251001` matches `claude-haiku-4-5`).
 */
export function isValidModelForAgent(agent: AgentType, model: string): boolean {
  if (model.length === 0) return false;
  if (agent === 'opencode') return isValidOpenCodeModelId(model);
  const allowed = modelsForAgent(agent);
  if (allowed.includes(model)) return true;
  if (agent !== 'claude-code') return false;
  return allowed.some((id) => model.startsWith(`${id}-`));
}

/**
 * Union of every agent's known model ids — CLI fast-fail before the concrete
 * agent is known. Authoritative agent-specific check still runs server-side.
 */
export const ALL_MODEL_IDS: readonly string[] = [
  ...new Set<string>([
    ...CLAUDE_CODE_MODEL_IDS,
    ...CODEX_CLI_MODEL_IDS,
    ...GROK_BUILD_MODEL_IDS,
    ...AGY_CLI_MODEL_IDS,
    ...HERMES_FLEET_MODEL_IDS,
  ]),
];

/** True when `model` is in the cross-agent allowlist (exact or dated suffix). */
export function isKnownModelId(model: string): boolean {
  if (model.length === 0) return false;
  if (ALL_MODEL_IDS.includes(model)) return true;
  return CLAUDE_CODE_MODEL_IDS.some((id) => model.startsWith(`${id}-`));
}

/** Picker option representing the round-robin selection. */
export const ROUND_ROBIN_OPTION: AvailableAgentSelection = {
  type: ROUND_ROBIN_AGENT_TYPE,
  label: 'Round robin',
};

export function normalizeAgentType(value: string | undefined | null): AgentType {
  switch (value) {
    case 'claude':
    case 'claude-code':
      return 'claude-code';
    case 'codex':
    case 'codex-cli':
      return 'codex-cli';
    case 'grok':
    case 'grok-build':
      return 'grok-build';
    case 'agy':
    case 'agy-cli':
    case 'antigravity':
    case 'antigravity-cli':
      return 'agy-cli';
    case 'opencode':
      return 'opencode';
    case 'hermes':
    case 'hermes-fleet':
      return 'hermes-fleet';
    default:
      return DEFAULT_AGENT_TYPE;
  }
}

/**
 * Like {@link normalizeAgentType} but also preserves the
 * {@link ROUND_ROBIN_AGENT_TYPE} sentinel. Use this for values that may
 * legitimately carry a selection (settings default, launch request, schedule
 * definition); use {@link normalizeAgentType} for values that must resolve to
 * a concrete agent (a persisted task or session).
 */
export function normalizeAgentSelection(value: string | undefined | null): AgentSelection {
  if (value === ROUND_ROBIN_AGENT_TYPE) return ROUND_ROBIN_AGENT_TYPE;
  return normalizeAgentType(value);
}

/**
 * Agent types that must be chosen explicitly (a pin, a profile, `--agent`) and
 * never by automatic selection: round-robin rotation, the picker's round-robin
 * option, or an automatic substitute for an unavailable pin. opencode is a
 * scoped cheap worker for small tasks on provider/model ids, not a general
 * rotation member (RFC opencode-agent-integration). An explicit pin to an
 * excluded type is unaffected. Existing agents are not excluded.
 */
export const AUTO_ROTATION_EXCLUDED_AGENT_TYPES: readonly AgentType[] = ['opencode'];

/** True when `type` may be picked automatically (rotation / substitution). */
export function isAutoRotationEligible(type: AgentType): boolean {
  return !AUTO_ROTATION_EXCLUDED_AGENT_TYPES.includes(type);
}

/**
 * Resolve a round-robin launch to a concrete agent. `cursor` is the rotation
 * index for *this* launch; `available` is the set of currently registered
 * adapter types. The canonical order ({@link AVAILABLE_AGENT_TYPES}) is
 * filtered to `available` so the rotation only ever yields a launchable agent
 * — and collapses to a single agent (or {@link DEFAULT_AGENT_TYPE} when none
 * are registered) when fewer than two are present.
 *
 * `deprioritized` is the failover precondition of issue #1898 (WS1.6): agent
 * types whose recent boot-latency signal is unhealthy (see
 * `AgentBootLatencyMonitor`). Such agents are skipped by the rotation — so a
 * boot-unreliable grok-build is not selected only to hang until the fire()
 * wall-clock cap (#1708) trips — BUT only while at least one non-deprioritized
 * agent remains launchable. When every available agent is deprioritized the
 * full rotation is used unchanged: something must launch, and the fire() cap
 * stays the backstop for a sole-but-unhealthy agent.
 */
export function resolveRoundRobinAgent(
  cursor: number,
  available: readonly AgentType[],
  deprioritized: readonly AgentType[] = [],
): AgentType {
  const rotation = AVAILABLE_AGENT_TYPES
    .map((entry) => entry.type)
    .filter((type) => available.includes(type) && isAutoRotationEligible(type));
  if (rotation.length === 0) return DEFAULT_AGENT_TYPE;
  let effective = rotation;
  if (deprioritized.length > 0) {
    const healthy = rotation.filter((type) => !deprioritized.includes(type));
    if (healthy.length > 0) effective = healthy;
  }
  const safeCursor = Number.isInteger(cursor) && cursor >= 0 ? cursor : 0;
  const index = safeCursor % effective.length;
  return effective[index] ?? DEFAULT_AGENT_TYPE;
}

/**
 * Outcome of resolving a *pinned* schedule agent against the currently
 * launchable set (issue #1895 / #1699 WS1.3). Round-robin already filters via
 * {@link resolveRoundRobinAgent}; pinned selections used to pass through and
 * fail at `adapterRegistry.get` as `dispatch_failed`. This is the schedule-
 * level counterpart: keep the pin when it is launchable, substitute a healthy
 * registered alternative when it is not, or report unavailability so the
 * caller can park the fire (WS0 `provider_paused`) instead of dispatching
 * into a known-missing agent.
 *
 * `deprioritized` reuses the #1898 boot-reliability signal: a pin whose agent
 * is registered but currently unhealthy is treated as unavailable while a
 * healthier alternative remains — same rule as round-robin.
 *
 * `policy` (issue #2001) gates *automatic substitutes only* — an explicit pin
 * to a disallowed agent still launches when that agent is healthy. When the
 * pin is unavailable and no *allowed* substitute remains, returns
 * `unavailable` so the caller can park rather than cascade onto a forbidden
 * provider (e.g. silent `codex-cli` landings under quota pressure).
 */
export type PinnedAgentResolution =
  | { kind: 'available'; agentType: AgentType; substituted: false }
  | { kind: 'substituted'; agentType: AgentType; substituted: true; from: AgentType }
  | { kind: 'unavailable'; from: AgentType };

/**
 * Policy for automatic agent fallback / rotation (issue #2001).
 *
 * - `disallow` — never choose these types as substitutes (default: codex-cli).
 * - `allowlist` — when non-empty, *only* these types may be substitutes.
 *
 * Neither filter blocks an explicit pin that is itself healthy and registered.
 */
export interface AgentFallbackPolicy {
  disallow?: readonly AgentType[];
  allowlist?: readonly AgentType[];
}

/**
 * Filter candidate substitutes under {@link AgentFallbackPolicy}. Order is
 * preserved (callers pass canonical order). Empty allowlist = unrestricted.
 */
export function filterFallbackCandidates(
  candidates: readonly AgentType[],
  policy?: AgentFallbackPolicy,
): AgentType[] {
  let out = [...candidates];
  const disallow = policy?.disallow;
  if (disallow && disallow.length > 0) {
    out = out.filter((type) => !disallow.includes(type));
  }
  const allowlist = policy?.allowlist;
  if (allowlist && allowlist.length > 0) {
    out = out.filter((type) => allowlist.includes(type));
  }
  return out;
}

/**
 * Drop blacklisted agent types from a launchable set (issue #3025).
 *
 * Stronger than {@link filterFallbackCandidates}: the operator blacklist
 * applies to *every* spawn, including an explicit pin. Callers that still
 * need "explicit pin wins" must not use this helper.
 */
export function excludeBlacklistedAgents(
  agents: readonly AgentType[],
  blacklisted: readonly AgentType[],
): AgentType[] {
  if (blacklisted.length === 0) return [...agents];
  const banned = new Set(blacklisted);
  return agents.filter((type) => !banned.has(type));
}

/**
 * Snapshot picker entries: registered adapters minus the operator blacklist.
 * Launch dialogs and Quick Launch read this list.
 */
export function advertisedAgentTypes(
  registered: readonly AgentType[],
  blacklisted: readonly AgentType[] = [],
): AvailableAgentType[] {
  const allowed = new Set(excludeBlacklistedAgents(registered, blacklisted));
  return AVAILABLE_AGENT_TYPES.filter((item) => allowed.has(item.type));
}

/**
 * Resolve a pinned agent pin against registered (and optionally deprioritized)
 * adapters. Returns the pin unchanged when it is launchable; otherwise the
 * first healthy *allowed* agent in canonical order ({@link AVAILABLE_AGENT_TYPES});
 * or `unavailable` when no substitute can launch (or none remain after
 * {@link AgentFallbackPolicy} filtering — issue #2001).
 */
export function resolvePinnedAgentFallback(
  pinned: AgentType,
  available: readonly AgentType[],
  deprioritized: readonly AgentType[] = [],
  policy?: AgentFallbackPolicy,
): PinnedAgentResolution {
  // Agents excluded from automatic rotation (opencode) never count as a healthy alternative: letting them
  // into the pool before the deprioritisation step made `effective` collapse to [opencode] and wrongly
  // reported an available pin as unavailable. The pin itself still counts when it names such an agent.
  const registered = AVAILABLE_AGENT_TYPES
    .map((entry) => entry.type)
    .filter((type) => available.includes(type) && (type === pinned || isAutoRotationEligible(type)));
  if (registered.length === 0) {
    return { kind: 'unavailable', from: pinned };
  }
  let effective = registered;
  if (deprioritized.length > 0) {
    const healthy = registered.filter((type) => !deprioritized.includes(type));
    if (healthy.length > 0) effective = healthy;
  }
  if (effective.includes(pinned)) {
    return { kind: 'available', agentType: pinned, substituted: false };
  }
  // Issue #2001: only automatic substitutes are filtered. The pin itself was
  // already checked above; remaining candidates must pass the fallback policy.
  const allowed = filterFallbackCandidates(effective.filter(isAutoRotationEligible), policy);
  const substitute = allowed[0];
  if (!substitute) {
    return { kind: 'unavailable', from: pinned };
  }
  return { kind: 'substituted', agentType: substitute, substituted: true, from: pinned };
}

/**
 * Build the agent-picker option list for the UI. Appends the
 * {@link ROUND_ROBIN_OPTION} only when at least two concrete agents are
 * available — round-robin is meaningless with a single agent.
 */
export function buildAgentSelectionOptions(
  available: readonly AvailableAgentType[],
): AvailableAgentSelection[] {
  const base: AvailableAgentSelection[] =
    available.length > 0 ? [...available] : defaultAdvertisedAgentTypes();
  const rotatable = base.filter((option) => !isAgentType(option.type) || isAutoRotationEligible(option.type));
  return rotatable.length >= 2 ? [...base, ROUND_ROBIN_OPTION] : base;
}

/**
 * Human label for the picker "Next: {label}" line when the operator selected
 * round-robin. Prefers a server-advertised concrete type that is still in the
 * rotation; otherwise uses {@link resolveRoundRobinAgent} over the picker
 * agents (minus Grok when session auth would refuse a grok-build launch).
 * Does not replay boot-deprioritization or plan-quota substitution — those
 * stay launch-time only. Returns undefined when no concrete agent remains.
 */
export function previewRoundRobinNextLabel(
  options: readonly AvailableAgentSelection[],
  opts?: { cursor?: number; advertisedNext?: AgentType; grokAuthUsable?: boolean },
): string | undefined {
  let rotation = options
    .map((option) => option.type)
    .filter((type): type is AgentType => type !== ROUND_ROBIN_AGENT_TYPE && isAgentType(type));
  // Same rule as filterLaunchableAgentTypes (#2194): drop Grok from the
  // rotation only on a known-unusable signal. Unknown/omitted stays fail-open.
  if (opts?.grokAuthUsable === false) {
    rotation = rotation.filter((type) => type !== 'grok-build');
  }
  if (rotation.length === 0) return undefined;
  const next = opts?.advertisedNext && rotation.includes(opts.advertisedNext)
    ? opts.advertisedNext
    : resolveRoundRobinAgent(opts?.cursor ?? 0, rotation);
  return options.find((option) => option.type === next)?.label;
}
