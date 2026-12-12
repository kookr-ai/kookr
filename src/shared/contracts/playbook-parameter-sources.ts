/**
 * Dynamic option sources a playbook parameter may name in its `source` field.
 * The launch form resolves the source to options at render time and merges
 * them with the parameter's static `options`; an unknown ID resolves to no
 * options.
 *
 * - `tracked-projects`: every hosted project Kookr tracks (value `owner/repo`).
 * - `agent-types`: every agent type this server can launch right now (value is
 *   the agent type ID, such as `claude-code`). A playbook that lets the operator
 *   pick an agent uses this instead of listing agents in `options`, so an agent
 *   type added to Kookr later shows up in every such playbook with no edit.
 *
 * Kept apart from `playbook.ts`, which nearly every module imports, so that a
 * new source does not rerun the tests of all of them.
 */
export const PLAYBOOK_PARAMETER_SOURCES = ['tracked-projects', 'agent-types'] as const;
