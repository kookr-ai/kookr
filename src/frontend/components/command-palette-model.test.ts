import { describe, expect, test } from 'vitest';
import {
  filterActions,
  filterFindings,
  filterPlaybooks,
  filterProjects,
  filterPrs,
  filterTasks,
  groupActionsBySection,
  normalizeCommandProjects,
  parseCommandQuery,
  scoreMatch,
  stripRepoOwner,
  type CommandAction,
  type CommandFindingItem,
  type CommandPlaybookItem,
  type CommandPrItem,
  type CommandProjectItem,
  type CommandTaskItem,
} from './command-palette-model.js';

const noop = (): void => {};

function action(id: string, label: string, section: CommandAction['section'], keywords?: string[]): CommandAction {
  return { id, label, section, keywords, run: noop };
}

const ACTIONS: CommandAction[] = [
  action('diagnostics', 'Diagnostics', 'view', ['operations', 'health']),
  action('schedules', 'Schedules', 'tools', ['cron', 'routine']),
  action('settings', 'Settings', 'session', ['preferences']),
  action('tour', 'Take the tour', 'session', ['onboarding', 'walkthrough', 'product tour']),
  action('shortcuts', 'Help & shortcuts', 'session', ['keys']),
];

describe('scoreMatch', () => {
  test('empty query matches everything with score 0', () => {
    expect(scoreMatch(['anything'], '')).toBe(0);
    expect(scoreMatch(['anything'], '   ')).toBe(0);
  });

  test('returns null when no candidate contains the query', () => {
    expect(scoreMatch(['Diagnostics'], 'zzz')).toBeNull();
  });

  test('exact match beats prefix beats interior', () => {
    const exact = scoreMatch(['cron'], 'cron')!;
    const prefix = scoreMatch(['cronjob'], 'cron')!;
    const interior = scoreMatch(['my cron'], 'cron')!;
    expect(exact).toBeLessThan(prefix);
    expect(prefix).toBeLessThan(interior);
  });

  test('is case-insensitive', () => {
    expect(scoreMatch(['Schedules'], 'sched')).not.toBeNull();
  });
});

describe('filterActions', () => {
  test('empty query preserves source order', () => {
    expect(filterActions(ACTIONS, '').map((a) => a.id)).toEqual(['diagnostics', 'schedules', 'settings', 'tour', 'shortcuts']);
  });

  test('typing tour lists Take the tour', () => {
    expect(filterActions(ACTIONS, 'tour').map((a) => a.id)).toEqual(['tour']);
  });

  test('matches against label and keywords', () => {
    expect(filterActions(ACTIONS, 'cron').map((a) => a.id)).toEqual(['schedules']);
    expect(filterActions(ACTIONS, 'health').map((a) => a.id)).toEqual(['diagnostics']);
  });

  test('ranks a label prefix above a keyword-only interior match', () => {
    const ranked = filterActions(ACTIONS, 's').map((a) => a.id);
    // "Schedules"/"Settings"/"shortcuts" all start with s (after lowercasing),
    // so they outrank "Diagnostics" which only matches via "operations".
    expect(ranked[ranked.length - 1]).toBe('diagnostics');
  });
});

describe('filterTasks', () => {
  const tasks: CommandTaskItem[] = [
    { taskId: 't1', agentId: 'a1', label: 'Fix telegram STT' },
    { taskId: 't2', agentId: 'a2', label: 'Wire dependency rail', projectLabel: 'kookr' },
  ];

  test('empty query yields no tasks (tasks only appear while searching)', () => {
    expect(filterTasks(tasks, '')).toEqual([]);
  });

  test('matches task label and project label', () => {
    expect(filterTasks(tasks, 'telegram').map((t) => t.taskId)).toEqual(['t1']);
    expect(filterTasks(tasks, 'kookr').map((t) => t.taskId)).toEqual(['t2']);
  });
});

describe('filterFindings', () => {
  const findings: CommandFindingItem[] = [
    {
      agentId: 'a1',
      label: 'Fix telegram STT',
      severity: 'warning',
      type: 'needs input',
      projectLabel: 'kookr',
      explanation: 'Agent asked for model choice',
    },
    {
      agentId: 'a2',
      label: 'Investigate launch failure',
      severity: 'critical',
      type: 'api error',
      projectLabel: 'openclaw',
      explanation: 'Launch dependency failed',
    },
  ];

  test('empty query yields no findings (findings only appear while searching)', () => {
    expect(filterFindings(findings, '')).toEqual([]);
  });

  test('matches finding label, type, severity, project, and explanation', () => {
    expect(filterFindings(findings, 'telegram').map((f) => f.agentId)).toEqual(['a1']);
    expect(filterFindings(findings, 'api error').map((f) => f.agentId)).toEqual(['a2']);
    expect(filterFindings(findings, 'critical').map((f) => f.agentId)).toEqual(['a2']);
    expect(filterFindings(findings, 'openclaw').map((f) => f.agentId)).toEqual(['a2']);
    expect(filterFindings(findings, 'model choice').map((f) => f.agentId)).toEqual(['a1']);
  });
});

describe('filterProjects', () => {
  const projects: CommandProjectItem[] = [
    { projectId: 'github.com/kookr-ai/kookr', label: 'kookr', activeAgents: 3, findingCount: 1 },
    {
      projectId: 'github.com/example/openclaw',
      label: 'openclaw',
      activeAgents: 1,
      findingCount: 0,
      keywords: ['/srv/openclaw'],
    },
  ];

  test('empty query yields no projects (projects only appear while searching)', () => {
    expect(filterProjects(projects, '')).toEqual([]);
  });

  test('matches project label, id, and keywords', () => {
    expect(filterProjects(projects, 'kookr-ai').map((p) => p.projectId)).toEqual(['github.com/kookr-ai/kookr']);
    expect(filterProjects(projects, 'openclaw').map((p) => p.projectId)).toEqual(['github.com/example/openclaw']);
    expect(filterProjects(projects, '/srv').map((p) => p.projectId)).toEqual(['github.com/example/openclaw']);
  });
});

describe('groupActionsBySection', () => {
  test('groups in task→view→tools→session order, dropping empty sections', () => {
    const groups = groupActionsBySection(ACTIONS);
    expect(groups.map((g) => g.section)).toEqual(['view', 'tools', 'session']);
    expect(groups.find((g) => g.section === 'session')!.actions.map((a) => a.id)).toEqual(['settings', 'tour', 'shortcuts']);
  });
});

describe('parseCommandQuery', () => {
  test('parses explicit @, #, :, /, > scope prefixes and preserves unprefixed mode', () => {
    expect(parseCommandQuery('@tacti')).toEqual({ scope: 'repos', prefix: '@', term: 'tacti', raw: '@tacti' });
    expect(parseCommandQuery('# fix')).toEqual({ scope: 'tasks', prefix: '#', term: 'fix', raw: '# fix' });
    expect(parseCommandQuery(':1510')).toEqual({ scope: 'prs', prefix: ':', term: '1510', raw: ':1510' });
    expect(parseCommandQuery('/rfc')).toEqual({ scope: 'playbooks', prefix: '/', term: 'rfc', raw: '/rfc' });
    expect(parseCommandQuery('>diag')).toEqual({ scope: 'verbs', prefix: '>', term: 'diag', raw: '>diag' });
    expect(parseCommandQuery('/work/kookr')).toEqual({ scope: 'all', prefix: null, term: '/work/kookr', raw: '/work/kookr' });
    expect(parseCommandQuery('plain query')).toEqual({ scope: 'all', prefix: null, term: 'plain query', raw: 'plain query' });
  });
});

describe('stripRepoOwner & normalizeCommandProjects', () => {
  test('strips host, owner prefix, .git suffix, and local paths cleanly', () => {
    expect(stripRepoOwner('jeanibarz/tactiswarm-jepa')).toEqual({ owner: 'jeanibarz', name: 'tactiswarm-jepa', isRemote: true });
    expect(stripRepoOwner('kookr', 'github.com/kookr-ai/kookr')).toEqual({ owner: 'kookr-ai', name: 'kookr', isRemote: true });
    expect(stripRepoOwner('/home/jean/git/olympus-challenges')).toEqual({ owner: null, name: 'olympus-challenges', isRemote: false });
    expect(stripRepoOwner('repo', 'git@github.com:jeanibarz/agent-team-evolution.git')).toEqual({
      owner: 'jeanibarz',
      name: 'agent-team-evolution',
      isRemote: true,
    });
  });

  test('deduplicates local + remote olympus-challenges entries (2 -> 1) while keeping distinct remote owners separate', () => {
    const raw: CommandProjectItem[] = [
      { projectId: '/home/jean/git/olympus-challenges', label: 'olympus-challenges', activeAgents: 0, findingCount: 0 },
      { projectId: 'github.com/jeanibarz/olympus-challenges', label: 'jeanibarz/olympus-challenges', activeAgents: 2, findingCount: 1 },
      { projectId: 'github.com/owner-a/shared-lib', label: 'owner-a/shared-lib', activeAgents: 0, findingCount: 0 },
      { projectId: 'github.com/owner-b/shared-lib', label: 'owner-b/shared-lib', activeAgents: 1, findingCount: 0 },
    ];

    const normalized = normalizeCommandProjects(raw);
    expect(normalized).toHaveLength(3);

    const olympus = normalized.find((p) => p.displayName === 'olympus-challenges')!;
    expect(olympus.mergedCount).toBe(2);
    expect(olympus.subLabel).toBe('deduped (2 → 1)');
    expect(olympus.projectId).toBe('github.com/jeanibarz/olympus-challenges');
    expect(olympus.activeAgents).toBe(2);
    expect(olympus.findingCount).toBe(1);
    expect(olympus.mergedProjectIds).toEqual([
      '/home/jean/git/olympus-challenges',
      'github.com/jeanibarz/olympus-challenges',
    ]);
  });

  test('assigns 100% collision-free 2-character monograms across colliding prefixes and 66 repos', () => {
    const raw: CommandProjectItem[] = [
      { projectId: 'github.com/jeanibarz/maison', label: 'jeanibarz/maison', activeAgents: 0, findingCount: 0 },
      { projectId: 'github.com/jeanibarz/main-app', label: 'jeanibarz/main-app', activeAgents: 0, findingCount: 0 },
      { projectId: 'github.com/jeanibarz/maestro', label: 'jeanibarz/maestro', activeAgents: 0, findingCount: 0 },
      ...Array.from({ length: 63 }, (_, i) => ({
        projectId: `github.com/jeanibarz/map-repo-${i}`,
        label: `jeanibarz/map-repo-${i}`,
        activeAgents: 0,
        findingCount: 0,
      })),
    ];

    const normalized = normalizeCommandProjects(raw);
    expect(normalized).toHaveLength(66);
    const monograms = normalized.map((p) => p.monogram);
    expect(new Set(monograms).size).toBe(66);
    expect(monograms.every((m) => m.length === 2)).toBe(true);
  });
});

describe('filterPrs & filterPlaybooks & scoped includeEmpty', () => {
  const prs: CommandPrItem[] = [
    { id: 'pr1', number: 1510, title: 'Wave 0 PPO correctness', repoLabel: 'tactiswarm-jepa', state: 'billing-ci' },
    { id: 'pr2', number: 1511, title: 'GPU-resident clean-core', repoLabel: 'tactiswarm-jepa', state: 'reviewing' },
  ];
  const playbooks: CommandPlaybookItem[] = [
    { id: 'pb1', label: 'RFC iterative review', description: 'Run multi-critic RFC rounds', tags: ['rfc'] },
  ];

  test('returns empty unprefixed when blank and all items when includeEmpty is true', () => {
    expect(filterPrs(prs, '')).toEqual([]);
    expect(filterPrs(prs, '', true)).toHaveLength(2);
    expect(filterPrs(prs, '1511').map((p) => p.id)).toEqual(['pr2']);

    expect(filterPlaybooks(playbooks, '')).toEqual([]);
    expect(filterPlaybooks(playbooks, '', true)).toHaveLength(1);
    expect(filterPlaybooks(playbooks, 'critic').map((p) => p.id)).toEqual(['pb1']);
  });
});
