import { describe, test, expect, vi } from 'vitest';
import type { ProjectSummary } from '../../shared/protocol.js';
import type { AvailableAgentType } from '../../shared/contracts/agent-types.js';
import type { PlaybookParameter } from '../../shared/contracts/playbook.js';
import { PLAYBOOK_PARAMETER_SOURCES } from '../../shared/contracts/playbook-parameter-sources.js';
import {
  resolveParameterSource,
  mergeSourceAndStaticOptions,
  resolveSourcedParameterOptions,
} from './playbook-source-resolver.js';

function makeSummary(project: string, displayName: string): ProjectSummary {
  return {
    project,
    displayName,
    color: 0,
    activeAgents: 0,
    findingCount: 0,
    todayPrCount: 0,
    weekPrCount: 0,
    openContributionAttempts: 0,
    recentTasks: [],
  };
}

function context(
  projectSummaries: ProjectSummary[],
  availableAgentTypes: AvailableAgentType[] = [],
) {
  return { projectSummaries, availableAgentTypes };
}

describe('resolveParameterSource', () => {
  const summaries: ProjectSummary[] = [
    makeSummary('github.com/grafana/grafana', 'grafana/grafana'),
    makeSummary('github.com/microsoft/vscode', 'microsoft/vscode'),
    makeSummary('local/my-project', 'my-project'),
  ];

  test('tracked-projects returns hosted projects only', async () => {
    const result = await resolveParameterSource('tracked-projects', context(summaries));
    expect(result).toEqual([
      { label: 'grafana/grafana', value: 'grafana/grafana' },
      { label: 'microsoft/vscode', value: 'microsoft/vscode' },
    ]);
  });

  test('tracked-projects filters out local/ projects', async () => {
    const result = await resolveParameterSource('tracked-projects', context(summaries));
    const values = result.map((o) => o.value);
    expect(values).not.toContain('my-project');
  });

  test('tracked-projects with empty summaries returns empty array', async () => {
    const result = await resolveParameterSource('tracked-projects', context([]));
    expect(result).toEqual([]);
  });

  test('unknown source returns empty array with console warning', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await resolveParameterSource('nonexistent-source', context(summaries));
    expect(result).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith('Unknown playbook parameter source: "nonexistent-source"');
    warnSpy.mockRestore();
  });

  // The validator accepts exactly the sources in PLAYBOOK_PARAMETER_SOURCES;
  // a source listed there but not resolved here would pass validation and
  // then show an empty dropdown.
  test.each(PLAYBOOK_PARAMETER_SOURCES)('known source %s is resolved, not reported as unknown', async (sourceId) => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await resolveParameterSource(sourceId, context(summaries));
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  test('agent-types returns every agent type the server advertises, in its order', async () => {
    const advertised: AvailableAgentType[] = [
      { type: 'claude-code', label: 'Claude Code' },
      { type: 'agy-cli', label: 'Antigravity CLI' },
      { type: 'opencode', label: 'opencode' },
    ];
    const result = await resolveParameterSource('agent-types', context([], advertised));
    expect(result).toEqual([
      { label: 'Claude Code', value: 'claude-code' },
      { label: 'Antigravity CLI', value: 'agy-cli' },
      { label: 'opencode', value: 'opencode' },
    ]);
  });

  test('agent-types never offers round-robin, which kookr spawn --agent rejects', async () => {
    const advertised: AvailableAgentType[] = [
      { type: 'claude-code', label: 'Claude Code' },
      { type: 'codex-cli', label: 'Codex CLI' },
    ];
    const result = await resolveParameterSource('agent-types', context([], advertised));
    expect(result.map((o) => o.value)).toEqual(['claude-code', 'codex-cli']);
  });

  test('agent-types falls back to the canonical agents before the server has advertised any', async () => {
    const result = await resolveParameterSource('agent-types', context([], []));
    const values = result.map((o) => o.value);
    expect(values).toContain('claude-code');
    expect(values).toContain('agy-cli');
    // opencode exists only when the operator opts in on the server.
    expect(values).not.toContain('opencode');
    expect(values).not.toContain('round-robin');
  });
});

describe('resolveSourcedParameterOptions', () => {
  const advertised: AvailableAgentType[] = [
    { type: 'claude-code', label: 'Claude Code' },
    { type: 'agy-cli', label: 'Antigravity CLI' },
  ];
  const serverDefault = { label: 'Server default', value: 'default' };

  function param(overrides: Partial<PlaybookParameter>): PlaybookParameter {
    return { name: 'p', description: '', required: false, ...overrides };
  }

  test('an agent-types parameter lists its static options first, then every launchable agent', async () => {
    const resolved = await resolveSourcedParameterOptions(
      [param({ name: 'childAgent', type: 'select', source: 'agent-types', options: [serverDefault] })],
      context([], advertised),
    );
    expect(resolved).toEqual({
      childAgent: [
        serverDefault,
        { label: 'Claude Code', value: 'claude-code' },
        { label: 'Antigravity CLI', value: 'agy-cli' },
      ],
    });
  });

  test('a tracked-projects parameter keeps its static options after the tracked projects', async () => {
    const resolved = await resolveSourcedParameterOptions(
      [param({
        name: 'repo',
        source: 'tracked-projects',
        options: [{ label: 'denoland/deno', value: 'denoland/deno' }],
      })],
      context([makeSummary('github.com/grafana/grafana', 'grafana/grafana')]),
    );
    expect(resolved.repo.map((o) => o.value)).toEqual(['grafana/grafana', 'denoland/deno']);
  });

  test('an agent-types parameter drops static agent options the server does not advertise', async () => {
    const resolved = await resolveSourcedParameterOptions(
      [param({
        name: 'childAgent',
        type: 'select',
        source: 'agent-types',
        options: [
          serverDefault,
          { label: 'Claude (custom)', value: 'claude-code' },
          { label: 'Grok Build', value: 'grok-build' },
          { label: 'opencode', value: 'opencode' },
          { label: 'Hermes', value: 'hermes-fleet' },
        ],
      })],
      context([], advertised),
    );
    expect(resolved).toEqual({
      childAgent: [
        serverDefault,
        { label: 'Claude (custom)', value: 'claude-code' },
        { label: 'Antigravity CLI', value: 'agy-cli' },
      ],
    });
  });

  test('parameters with no source are left out', async () => {
    const resolved = await resolveSourcedParameterOptions(
      [param({ name: 'mode', type: 'select', options: [{ label: 'A', value: 'a' }] })],
      context([], advertised),
    );
    expect(resolved).toEqual({});
  });
});

describe('mergeSourceAndStaticOptions', () => {
  test('source only — returns source options', () => {
    const source = [
      { label: 'grafana/grafana', value: 'grafana/grafana' },
    ];
    const result = mergeSourceAndStaticOptions(source, undefined);
    expect(result).toEqual(source);
  });

  test('static only — returns static options', () => {
    const staticOpts = [
      { label: 'Fallback', value: 'fallback/repo' },
    ];
    const result = mergeSourceAndStaticOptions([], staticOpts);
    expect(result).toEqual(staticOpts);
  });

  test('both empty — returns empty', () => {
    expect(mergeSourceAndStaticOptions([], [])).toEqual([]);
  });

  test('merge with dedup: static overrides label for matching value', () => {
    const source = [
      { label: 'grafana/grafana', value: 'grafana/grafana' },
      { label: 'microsoft/vscode', value: 'microsoft/vscode' },
    ];
    const staticOpts = [
      { label: 'grafana/grafana (TypeScript)', value: 'grafana/grafana' },
      { label: 'denoland/deno', value: 'denoland/deno' },
    ];
    const result = mergeSourceAndStaticOptions(source, staticOpts);
    expect(result).toEqual([
      { label: 'grafana/grafana (TypeScript)', value: 'grafana/grafana' },
      { label: 'microsoft/vscode', value: 'microsoft/vscode' },
      { label: 'denoland/deno', value: 'denoland/deno' },
    ]);
  });

  test('no duplicates when values match', () => {
    const source = [{ label: 'a', value: 'a' }];
    const staticOpts = [{ label: 'A label', value: 'a' }];
    const result = mergeSourceAndStaticOptions(source, staticOpts);
    expect(result).toHaveLength(1);
    expect(result[0].label).toBe('A label');
  });

  test('staticFirst lists static options first and keeps their labels', () => {
    const source = [
      { label: 'Claude Code', value: 'claude-code' },
      { label: 'Codex CLI', value: 'codex-cli' },
    ];
    const staticOpts = [
      { label: 'Server default', value: 'default' },
      { label: 'Claude (recommended)', value: 'claude-code' },
    ];
    expect(mergeSourceAndStaticOptions(source, staticOpts, true)).toEqual([
      { label: 'Server default', value: 'default' },
      { label: 'Claude (recommended)', value: 'claude-code' },
      { label: 'Codex CLI', value: 'codex-cli' },
    ]);
  });
});
