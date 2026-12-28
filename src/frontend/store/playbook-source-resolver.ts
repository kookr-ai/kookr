import {
  AGENT_TYPES,
  defaultAdvertisedAgentTypes,
  type AvailableAgentType,
} from '../../shared/contracts/agent-types.js';
import type { PlaybookParameter, PlaybookParameterOption } from '../../shared/contracts/playbook.js';
import type { ProjectSummary } from '../../shared/protocol.js';

/** Live dashboard state a dynamic parameter source reads its options from. */
export interface ParameterSourceContext {
  projectSummaries: ProjectSummary[];
  /**
   * Agent types the server advertises as launchable (registered and not
   * blacklisted). Empty until the first snapshot arrives.
   */
  availableAgentTypes: readonly AvailableAgentType[];
}

/**
 * Resolve a dynamic parameter source to a list of options.
 * Async from day one — the current sources are synchronous, but future
 * sources (e.g., github-forks) may need API calls.
 */
export async function resolveParameterSource(
  sourceId: string,
  context: ParameterSourceContext,
): Promise<PlaybookParameterOption[]> {
  if (sourceId === 'tracked-projects') {
    return resolveTrackedProjects(context.projectSummaries);
  }
  if (sourceId === 'agent-types') {
    return resolveAgentTypes(context.availableAgentTypes);
  }

  console.warn(`Unknown playbook parameter source: "${sourceId}"`);
  return [];
}

function resolveTrackedProjects(
  projectSummaries: ProjectSummary[],
): PlaybookParameterOption[] {
  return projectSummaries
    .filter((p) => !p.project.startsWith('local/'))
    .map((p) => ({ label: p.displayName, value: p.displayName }));
}

/**
 * Every agent type the server can launch, in the server's order. Only concrete
 * agent types: the round-robin pseudo-agent of the main agent picker is left
 * out, because a playbook passes the value to `kookr spawn --agent`, which
 * accepts concrete types only. Before the first snapshot the list falls back
 * to the canonical agents, like the main picker does.
 */
function resolveAgentTypes(
  availableAgentTypes: readonly AvailableAgentType[],
): PlaybookParameterOption[] {
  const agents = availableAgentTypes.length > 0 ? availableAgentTypes : defaultAdvertisedAgentTypes();
  return agents.map((agent) => ({ label: agent.label, value: agent.type }));
}

/**
 * Sources whose static options are listed before the resolved ones. A static
 * option next to `agent-types` is a choice that is not an agent (such as
 * "Server default"), so it leads the list. For `tracked-projects` the static
 * options are extra suggestions and stay after the tracked projects.
 */
const STATIC_OPTIONS_FIRST_SOURCES: ReadonlySet<string> = new Set(['agent-types']);

/**
 * Merge source-resolved options with static options from the playbook YAML.
 * Deduplicated by value; a static option overrides the label of a source
 * option with the same value. Source options come first, unless
 * `staticFirst` is set, in which case the static options come first.
 */
export function mergeSourceAndStaticOptions(
  sourceOptions: PlaybookParameterOption[],
  staticOptions: PlaybookParameterOption[] | undefined,
  staticFirst = false,
): PlaybookParameterOption[] {
  if (!staticOptions || staticOptions.length === 0) return sourceOptions;
  if (sourceOptions.length === 0) return staticOptions;

  const seen = new Map<string, PlaybookParameterOption>();

  if (staticFirst) {
    for (const opt of staticOptions) {
      seen.set(opt.value, opt);
    }
    for (const opt of sourceOptions) {
      if (!seen.has(opt.value)) seen.set(opt.value, opt);
    }
    return [...seen.values()];
  }

  for (const opt of sourceOptions) {
    seen.set(opt.value, opt);
  }

  // Static options override labels for existing values, or add new entries
  for (const opt of staticOptions) {
    seen.set(opt.value, opt);
  }

  return [...seen.values()];
}

const KNOWN_AGENT_TYPE_IDS: ReadonlySet<string> = new Set(AGENT_TYPES);

/**
 * Drop static options on an `agent-types` parameter that name a concrete agent
 * type the server did not advertise (blacklisted, unregistered, or identity-only).
 * Non-agent static choices such as `default` ("Server default") are preserved.
 * The validator already rejects hardcoded agents in bundled playbooks; this
 * closes the same gap at merge time for project and user playbooks.
 */
function filterUnadvertisedStaticAgents(
  staticOptions: PlaybookParameterOption[] | undefined,
  sourceOptions: readonly PlaybookParameterOption[],
): PlaybookParameterOption[] | undefined {
  if (!staticOptions || staticOptions.length === 0) return staticOptions;
  const advertisedValues = new Set(sourceOptions.map((opt) => opt.value));
  return staticOptions.filter(
    (opt) => !KNOWN_AGENT_TYPE_IDS.has(opt.value) || advertisedValues.has(opt.value),
  );
}

/**
 * Resolve the options of every parameter that names a dynamic `source`,
 * merged with its static options. Keyed by parameter name; parameters with no
 * source are absent.
 */
export async function resolveSourcedParameterOptions(
  parameters: readonly PlaybookParameter[],
  context: ParameterSourceContext,
): Promise<Record<string, PlaybookParameterOption[]>> {
  const resolved: Record<string, PlaybookParameterOption[]> = {};
  await Promise.all(
    parameters.map(async (param) => {
      if (!param.source) return;
      const sourceOptions = await resolveParameterSource(param.source, context);
      const staticOptions = param.source === 'agent-types'
        ? filterUnadvertisedStaticAgents(param.options, sourceOptions)
        : param.options;
      resolved[param.name] = mergeSourceAndStaticOptions(
        sourceOptions,
        staticOptions,
        STATIC_OPTIONS_FIRST_SOURCES.has(param.source),
      );
    }),
  );
  return resolved;
}
