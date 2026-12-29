export const COMPLETION_SHELLS = ['bash', 'zsh'] as const;
const ROOT_FLAGS = ['-h', '--help', '-v', '--version'] as const;
const MAINTENANCE_PRUNE_FLAGS = ['--dry-run', '--max-age-days', '--atomic-temp-max-age-days', '--dir', '--json'] as const;
const MAINTENANCE_BACKUP_FLAGS = ['--dir', '--out', '--json'] as const;
const LESSON_STATUS_FLAGS = ['--json', '--dir', '-h', '--help'] as const;
const LESSON_DRAIN_FLAGS = ['--json', '--dir', '--dry-run', '-h', '--help'] as const;
const LESSON_REMEMBER_FLAGS = [
  '--title',
  '--kb',
  '--stdin',
  '--yes',
  '--dir',
  '--json',
  '-h',
  '--help',
] as const;
// #2311: yield flags mirror `kookr lesson yield` in src/cli/kookr-lesson.ts.
const LESSON_YIELD_FLAGS = ['--json', '--days', '--kookr-dir', '-h', '--help'] as const;
const STATUS_FAIL_ON_VALUES = ['critical', 'warning', 'info', 'none'] as const;
// #1858 / #1518: known model base ids for spawn --model tab-completion.
// Keep in sync with ALL_MODEL_IDS and the per-agent model-id lists in
// src/shared/contracts/agent-types.ts and MODEL_IDS in bin/kookr-spawn.js
// (parity-tested in src/cli/claude-model-allowlist-parity.test.ts).
// Inlined (not imported) so `kookr completion` still loads from source without
// a prior build — this file is imported by bin/kookr.js via strip-types.
const SPAWN_MODEL_IDS = [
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
  'gpt-6-astra',
] as const;

export type CompletionShell = (typeof COMPLETION_SHELLS)[number];

interface CommandCompletion {
  name: string;
  subcommands?: readonly string[];
  flags?: readonly string[];
  flagValues?: Readonly<Record<string, readonly string[]>>;
  positionalValues?: readonly string[];
}

export const KOOKR_COMPLETION_COMMANDS: readonly CommandCompletion[] = [
  {
    name: 'spawn',
    flags: [
      '-C',
      '--cwd',
      '-a',
      '--agent',
      '--effort',
      '--criteria',
      '--dedupe',
      '--parent-task-id',
      '--no-parent-task',
      '-f',
      '--prompt-file',
      // #1858: surface saturation/dry-run flags agents need under tab-completion.
      // Keep in sync with bin/kookr-spawn.js help + parseArgs.
      '--model',
      '--account',
      '--chrome',
      '--wait',
      '--idempotency-key',
      '--playbook',
      '--playbook-scope',
      '--param',
      '--dry-run',
      '--queue',
      '--json',
      '-h',
      '--help',
    ],
    flagValues: {
      '--agent': ['claude-code', 'codex-cli', 'grok-build', 'agy-cli', 'opencode'],
      '--effort': ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      '--dedupe': ['warn', 'block', 'skip'],
      '--playbook-scope': ['project', 'user', 'plugin'],
      // Cross-agent allowlist (CLI fast-fail). Shared with bin/kookr-spawn.js MODEL_IDS.
      '--model': SPAWN_MODEL_IDS,
    },
  },
  {
    name: 'stop',
    flags: ['--reason', '--json', '-h', '--help'],
  },
  {
    // `abort` is a documented alias of `stop` (dispatched together in bin/kookr.js).
    name: 'abort',
    flags: ['--reason', '--json', '-h', '--help'],
  },
  {
    // Issue #4241; keep in sync with src/cli/kookr-keep-alive.ts.
    name: 'keep-alive',
    flags: ['--for', '--reason', '--json', '-h', '--help'],
  },
  {
    // RFC rfc-incomplete-task-signal; keep in sync with src/cli/kookr-not-complete.ts.
    name: 'not-complete',
    flags: ['--for', '--reason', '--json', '-h', '--help'],
  },
  {
    // Ready queue (#3933); keep in sync with src/cli/kookr-queue.ts.
    name: 'queue',
    subcommands: ['list', 'remove'],
    flags: ['--json', '-h', '--help'],
  },
  {
    // On-demand dashboard open (#3102). Optional positional is a task id to
    // deep-link to; keep in sync with src/cli/kookr-open.ts.
    name: 'open',
    flags: ['--json', '-h', '--help'],
  },
  {
    // Terminal reply to a task's live agent (#3103). Positionals are the
    // taskId|name and the reply text; keep in sync with src/cli/kookr-reply.ts.
    name: 'reply',
    flags: ['--json', '-h', '--help'],
  },
  {
    // Answer a worker's menu question (RFC attachable-task-supervisor P3a); keep in sync with src/cli/kookr-answer.ts.
    name: 'answer',
    flags: ['--option', '--text', '--prompt', '--json', '-h', '--help'],
  },
  {
    // Reopen a terminal task (#3671). Positional is the task id; keep in sync
    // with src/cli/kookr-reopen.ts.
    name: 'reopen',
    flags: ['--note', '--json', '-h', '--help'],
  },
  {
    // Named Claude accounts and account switching; keep in sync with src/cli/kookr-account.ts.
    name: 'account',
    subcommands: ['list', 'add', 'remove', 'default', 'test', 'switch'],
    flags: ['--default', '--label', '--json', '-h', '--help'],
  },
  {
    // Tasks a crash or reboot interrupted (#4215); keep in sync with src/cli/kookr-interrupted.ts.
    name: 'interrupted',
    subcommands: ['status', 'ask', 'decide'],
    flags: ['--batch', '--json', '-h', '--help'],
  },
  {
    // The monthly wisdom review and weekly digest (#4316 M4); keep in sync with src/cli/kookr-wisdom-review.ts.
    name: 'wisdom-review',
    subcommands: ['start', 'status', 'digest'],
    flags: ['--dry-run', '--force', '--dir', '--now', '--json', '-h', '--help'],
  },
  {
    // Agent -> operator multiple-choice question over Telegram (RFC kookr-ask);
    // keep in sync with src/cli/kookr-ask.ts.
    name: 'ask',
    flags: ['--question', '--option', '--context', '--link', '--link-label', '--timeout', '--task-id', '--no-other', '--wait', '--json', '-h', '--help'],
  },
  {
    // Attach a supervisor task to running tasks (RFC attachable-task-supervisor P1).
    // Positionals are task refs; keep in sync with src/cli/kookr-supervise.ts.
    name: 'supervise',
    flags: ['--goal', '--until', '--print-brief', '--json', '-h', '--help'],
  },
  {
    // Server-built status of attached supervisions (RFC P2a); keep in sync with
    // src/cli/kookr-supervision.ts.
    name: 'supervision',
    subcommands: ['status', 'end'],
    flags: ['--json', '-h', '--help'],
  },
  {
    // Supervisor sentinel (RFC supervisor-sentinel, issue #4239, P0); keep in sync with
    // src/cli/kookr-sentinel.ts.
    name: 'sentinel',
    subcommands: ['start', 'status', 'stop'],
    flags: ['--target', '--for', '--dry-run', '--no-telegram', '--json', '-h', '--help'],
  },
  {
    // Read-only run-state + full last assistant message. Positional is the
    // taskId|name; keep in sync with src/cli/kookr-peek.ts.
    name: 'peek',
    flags: ['--max-chars', '--session', '--json', '-h', '--help'],
  },
  {
    name: 'signal',
    positionalValues: ['completion-ready'],
    flags: ['--note', '--task-id', '--json', '-h', '--help'],
  },
  {
    name: 'issue',
    subcommands: ['list', 'claim', 'release', 'owner'],
    flags: ['--repo', '--force', '--task-id', '--json', '-h', '--help'],
  },
  {
    name: 'doctor',
    flags: ['--json', '--strict', '-h', '--help'],
  },
  {
    name: 'status',
    flags: ['--json', '--fail-on', '--require-ready', '-h', '--help'],
    flagValues: {
      '--fail-on': STATUS_FAIL_ON_VALUES,
    },
  },
  {
    // Operator inbox (#3931); keep in sync with src/cli/kookr-brief.ts.
    name: 'brief',
    flags: ['--json', '-h', '--help'],
  },
  {
    name: 'ops',
    subcommands: ['digest', 'timers'],
    // Keep the shared flag list for completion before a verb is selected.
    // Renderers omit --all-warnings once the timers verb has been selected.
    flags: ['--json', '--offline', '--all-warnings', '-h', '--help'],
  },
  {
    name: 'github',
    subcommands: ['status'],
    flags: ['--json', '-h', '--help'],
  },
  {
    name: 'opinion',
    subcommands: ['sweep'],
    flags: ['--repo', '--cwd', '--dry-run', '--json', '-h', '--help'],
  },
  {
    name: 'pr-watch',
    subcommands: ['tick', 'next', 'done', 'status', 'reset', 'enable', 'disable'],
    flags: [
      '--repo', '--daily-cap', '--pr-cap', '--trusted-bots', '--mail-command', '--cwd',
      '--pr', '--sha', '--outcome', '--baseline', '--json', '-h', '--help',
    ],
  },
  {
    name: 'logs',
    flags: ['-n', '--lines', '--json', '--dir', '-h', '--help'],
  },
  {
    name: 'containers',
    subcommands: ['ls', 'prune'],
    flags: ['--json', '--instance', '--yes', '--force', '--dir', '-h', '--help'],
  },
  {
    name: 'command',
    subcommands: ['outcome'],
  },
  {
    name: 'ralph',
    subcommands: ['status', 'pause', 'resume', 'cancel'],
    flags: ['--json', '-h', '--help'],
  },
  {
    name: 'schedule',
    subcommands: ['list', 'run', 'enable', 'disable'],
    flags: ['--held-by', '--json', '-h', '--help'],
  },
  {
    // Read-only playbook catalog listing (issue #3126). Keep in sync with
    // src/cli/kookr-playbook.ts and the root help.
    name: 'playbook',
    subcommands: ['list'],
    flags: ['--json', '-h', '--help'],
  },
  {
    // Playbook chains (RFC rfc-playbook-chains). Keep in sync with
    // src/cli/kookr-chain.ts and the root help.
    name: 'chain',
    subcommands: ['start', 'stop'],
    flags: ['--scope', '--param', '--iterations', '--hours', '--minutes', '-C', '--agent', '--model', '--effort', '--reason', '--json', '-h', '--help'],
  },
  {
    name: 'drain',
    subcommands: ['status'],
  },
  {
    name: 'resume',
  },
  {
    // Orchestration pause/resume (issue #2672). Keep in sync with
    // src/cli/kookr-orchestration.ts and the root help.
    name: 'orchestration',
    subcommands: ['pause', 'resume', 'status'],
    flags: ['--reason', '--by', '--source', '--auto', '--json', '-h', '--help'],
  },
  {
    // Cross-agent task migration. Keep in sync with bin/kookr-migrate.js help.
    name: 'migrate',
    flags: [
      '--to',
      '--from',
      '--all',
      '--include-cancelled',
      '--set-default',
      '--only-isolated',
      '--effort',
      '--dry-run',
      '--yes',
      '--json',
    ],
  },
  {
    name: 'maintenance',
    subcommands: ['prune', 'backup'],
    flags: [...MAINTENANCE_PRUNE_FLAGS, ...MAINTENANCE_BACKUP_FLAGS],
  },
  {
    name: 'lesson',
    subcommands: ['status', 'drain', 'remember', 'yield'],
    flags: [
      ...LESSON_STATUS_FLAGS,
      ...LESSON_DRAIN_FLAGS,
      ...LESSON_REMEMBER_FLAGS,
      ...LESSON_YIELD_FLAGS,
    ],
  },
  {
    name: 'idea',
    subcommands: ['show', 'add', 'vote', 'rm', 'list', 'path', 'doctor', 'stats'],
    flags: ['--repo', '--category', '--grep', '--top', '--because', '--new', '--reason', '--note', '--json'],
  },
  {
    name: 'wisdom-distill',
    subcommands: ['collect', 'run'],
    flags: ['--dry-run', '--json'],
  },
  {
    name: 'effort-split',
    flags: [
      '--repo',
      '--window-hours',
      '--primary',
      '--secondary',
      '--kookr-dir',
      '--path',
      '--no-persist',
      '--min-share',
      '--max-share',
      '--date',
      '--json',
      '-h',
      '--help',
    ],
  },
  {
    name: 'emission',
    subcommands: ['plan', 'override', 'dedupe', 'metrics', 'defer', 'version'],
    flags: [
      '--repo',
      '--requested',
      '--count',
      '--title',
      '--source',
      '--reason',
      '--expires-at',
      '--override-id',
      '--threshold',
      '--constrained',
      '--drain-window',
      '--drain-ratio',
      '--drain-floor',
      '--retro-verify-threshold',
      '--no-retro-verify-coupling',
      '--retro-verify-dir',
      '--body-preview',
      '--kookr-dir',
      '--repo-dir',
      '--json',
      '-h',
      '--help',
    ],
  },
  {
    name: 'value-density',
    subcommands: ['classify', 'admit', 'composition', 'decline'],
    flags: [
      '--title',
      '--labels',
      '--body',
      '--drift-score-delta',
      '--refactor-count',
      '--max-refactor',
      '--min-drift-delta',
      '--repo',
      '--window-hours',
      '--value-target',
      '--source',
      '--reason',
      '--reason-code',
      '--work-class',
      '--kookr-dir',
      '--no-persist',
      '--json',
      '-h',
      '--help',
    ],
  },
  {
    name: 'queue-feeder',
    subcommands: ['plan', 'leaves'],
    flags: [
      '--input',
      '--free',
      '--pending',
      '--free-threshold',
      '--umbrella',
      '--emit',
      '--kookr-dir',
      '--no-persist',
      '--json',
      '-h',
      '--help',
    ],
  },
  {
    name: 'retro-verify',
    subcommands: ['status', 'drain', 'enqueue'],
    flags: [
      '--dir',
      '--sha',
      '--repo',
      '--pr',
      '--reason',
      '--limit',
      '--dry-run',
      '--repo-dir',
      '--verify-cmd',
      '--json',
      '-h',
      '--help',
    ],
  },
  {
    name: 'reflect',
    subcommands: ['outcomes', 'ideas'],
    flags: ['--window', '--log', '--runs', '--json', '-h', '--help'],
    flagValues: {
      '--window': ['24h', '7d', '30d', 'all'],
    },
  },
  {
    name: 'pr-checklist',
    subcommands: ['scaffold', 'verify', 'doctor'],
    flags: [
      '--pr-body',
      '--from-command',
      '--run-commands',
      '--base',
      '--title',
      '--json',
      '--explain',
      '-h',
      '--help',
    ],
    flagValues: {
      '--run-commands': ['none', 'ci'],
    },
  },
  {
    name: 'merge',
    flags: ['--repo', '--preserve-branch', '--delete-branch', '-h', '--help'],
  },
  {
    name: 'check-verification',
    flags: ['--repo', '--sha', '--base', '--from-file', '--json', '-h', '--help'],
  },
  {
    name: 'mutation-check',
    flags: [
      '--file',
      '--line',
      '--from',
      '--to',
      '--repo',
      '--rev',
      '--timeout',
      '--with-uncommitted',
      '--vitest',
      '-h',
      '--help',
    ],
  },
  {
    name: 'context-pack',
    flags: [
      '--spec',
      '--out',
      '--review-out',
      '--plugin-dir',
      '--cache-dir',
      '--json',
      '-h',
      '--help',
    ],
  },
  {
    name: 'signal-emit',
    subcommands: ['transition', 'liveness'],
    flags: ['--source', '--status', '--detail', '--registry', '--now', '--dir', '-h', '--help'],
    flagValues: {
      '--status': ['ok', 'alert', 'unknown'],
    },
  },
  {
    name: 'push',
    subcommands: ['test'],
  },
  {
    name: 'completion',
    subcommands: COMPLETION_SHELLS,
    flags: ['-h', '--help'],
  },
];

export function completionUsage(): string {
  return [
    'Usage: kookr completion <bash|zsh>',
    '',
    'Print a shell completion script to stdout.',
    '',
    'Install examples:',
    '  source <(kookr completion bash)',
    '  kookr completion zsh > "${fpath[1]}/_kookr"',
  ].join('\n');
}

export function getRootCompletionCommands(): string[] {
  return KOOKR_COMPLETION_COMMANDS.map((command) => command.name);
}

export function renderCompletion(shell: CompletionShell): string {
  if (shell === 'bash') return renderBashCompletion();
  return renderZshCompletion();
}

export async function runCompletionCli({
  argv = process.argv.slice(2),
  out = console,
  err = console,
  exit = process.exit,
}: {
  argv?: string[];
  out?: Pick<Console, 'log'>;
  err?: Pick<Console, 'error'>;
  exit?: (code: number) => never;
} = {}): Promise<never | undefined> {
  const [shell, ...rest] = argv;
  if (shell === '-h' || shell === '--help') {
    out.log(completionUsage());
    return exit(0);
  }
  if (!isCompletionShell(shell) || rest.length > 0) {
    err.error(completionUsage());
    return exit(2);
  }
  out.log(renderCompletion(shell));
  return exit(0);
}

function isCompletionShell(value: string | undefined): value is CompletionShell {
  return COMPLETION_SHELLS.includes(value as CompletionShell);
}

function renderBashCompletion(): string {
  const rootWords = shellWords(getRootCompletionCommands());
  const rootFlags = shellWords(ROOT_FLAGS);
  const shells = subcommandsFor('completion');
  const agentValues = flagValuesFor('spawn', '--agent');
  const dedupeValues = flagValuesFor('spawn', '--dedupe');
  const effortValues = flagValuesFor('spawn', '--effort');
  const modelValues = flagValuesFor('spawn', '--model');
  const playbookScopeValues = flagValuesFor('spawn', '--playbook-scope');
  const dedupeEqualsValues = equalsFlagValues('--dedupe', dedupeValues);
  const effortEqualsValues = equalsFlagValues('--effort', effortValues);
  const modelEqualsValues = equalsFlagValues('--model', modelValues);
  const playbookScopeEqualsValues = equalsFlagValues('--playbook-scope', playbookScopeValues);
  const spawnFlags = flagsFor('spawn');
  const stopFlags = flagsFor('stop');
  const abortFlags = flagsFor('abort');
  const keepAliveFlags = flagsFor('keep-alive');
  const notCompleteFlags = flagsFor('not-complete');
  const queueSubcommands = subcommandsFor('queue');
  const queueFlags = flagsFor('queue');
  const interruptedSubcommands = subcommandsFor('interrupted');
  const interruptedFlags = flagsFor('interrupted');
  const wisdomReviewSubcommands = subcommandsFor('wisdom-review');
  const wisdomReviewFlags = flagsFor('wisdom-review');
  const accountSubcommands = subcommandsFor('account');
  const accountFlags = flagsFor('account');
  const openFlags = flagsFor('open');
  const replyFlags = flagsFor('reply');
  const answerFlags = flagsFor('answer');
  const reopenFlags = flagsFor('reopen');
  const askFlags = flagsFor('ask');
  const peekFlags = flagsFor('peek');
  const briefFlags = flagsFor('brief');
  const superviseFlags = flagsFor('supervise');
  const supervisionSubcommands = subcommandsFor('supervision');
  const supervisionFlags = flagsFor('supervision');
  const sentinelSubcommands = subcommandsFor('sentinel');
  const sentinelFlags = flagsFor('sentinel');
  const signalKinds = positionalValuesFor('signal');
  const signalFlags = flagsFor('signal');
  const doctorFlags = flagsFor('doctor');
  const statusFlags = flagsFor('status');
  const statusFailOnValues = flagValuesFor('status', '--fail-on');
  const statusFailOnEqualsValues = equalsFlagValues('--fail-on', statusFailOnValues);
  const opsSubcommands = subcommandsFor('ops');
  const opsFlags = flagsFor('ops');
  const opsTimersFlags = opsFlags.split(' ').filter(flag => flag !== '--all-warnings').join(' ');
  const githubSubcommands = subcommandsFor('github');
  const githubFlags = flagsFor('github');
  const opinionSubcommands = subcommandsFor('opinion');
  const opinionFlags = flagsFor('opinion');
  const prWatchSubcommands = subcommandsFor('pr-watch');
  const prWatchFlags = flagsFor('pr-watch');
  const containersSubcommands = subcommandsFor('containers');
  const containersFlags = flagsFor('containers');
  const issueSubcommands = subcommandsFor('issue');
  const issueFlags = flagsFor('issue');
  const logsFlags = flagsFor('logs');
  const commandSubcommands = subcommandsFor('command');
  const ralphSubcommands = subcommandsFor('ralph');
  const ralphFlags = flagsFor('ralph');
  const scheduleSubcommands = subcommandsFor('schedule');
  const scheduleFlags = flagsFor('schedule');
  const playbookSubcommands = subcommandsFor('playbook');
  const playbookFlags = flagsFor('playbook');
  const chainSubcommands = subcommandsFor('chain');
  const chainFlags = flagsFor('chain');
  const drainSubcommands = subcommandsFor('drain');
  const drainFlags = flagsFor('drain');
  const orchestrationSubcommands = subcommandsFor('orchestration');
  const orchestrationFlags = flagsFor('orchestration');
  const migrateFlags = flagsFor('migrate');
  const maintenanceSubcommands = subcommandsFor('maintenance');
  const maintenancePruneFlags = shellWords(MAINTENANCE_PRUNE_FLAGS);
  const maintenanceBackupFlags = shellWords(MAINTENANCE_BACKUP_FLAGS);
  const lessonSubcommands = subcommandsFor('lesson');
  const lessonStatusFlags = shellWords(LESSON_STATUS_FLAGS);
  const lessonDrainFlags = shellWords(LESSON_DRAIN_FLAGS);
  const lessonRememberFlags = shellWords(LESSON_REMEMBER_FLAGS);
  const lessonYieldFlags = shellWords(LESSON_YIELD_FLAGS);
  const ideaSubcommands = subcommandsFor('idea');
  const ideaFlags = flagsFor('idea');
  const wisdomDistillSubcommands = subcommandsFor('wisdom-distill');
  const wisdomDistillFlags = flagsFor('wisdom-distill');
  const effortSplitFlags = flagsFor('effort-split');
  const emissionSubcommands = subcommandsFor('emission');
  const emissionFlags = flagsFor('emission');
  const valueDensitySubcommands = subcommandsFor('value-density');
  const valueDensityFlags = flagsFor('value-density');
  const queueFeederSubcommands = subcommandsFor('queue-feeder');
  const queueFeederFlags = flagsFor('queue-feeder');
  const retroVerifySubcommands = subcommandsFor('retro-verify');
  const retroVerifyFlags = flagsFor('retro-verify');
  const reflectSubcommands = subcommandsFor('reflect');
  const reflectFlags = flagsFor('reflect');
  const prChecklistSubcommands = subcommandsFor('pr-checklist');
  const prChecklistFlags = flagsFor('pr-checklist');
  const mergeFlags = flagsFor('merge');
  const checkVerificationFlags = flagsFor('check-verification');
  const mutationCheckFlags = flagsFor('mutation-check');
  const contextPackFlags = flagsFor('context-pack');
  const signalEmitSubcommands = subcommandsFor('signal-emit');
  const signalEmitFlags = flagsFor('signal-emit');
  const pushSubcommands = subcommandsFor('push');
  const completionFlags = flagsFor('completion');

  return `# bash completion for kookr. Generated by \`kookr completion bash\`.
_kookr()
{
  local cur prev cmd
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  cmd="\${COMP_WORDS[1]}"

  case "\${prev}" in
    -a|--agent)
      COMPREPLY=( $(compgen -W "${agentValues}" -- "\${cur}") )
      return 0
      ;;
    --effort)
      COMPREPLY=( $(compgen -W "${effortValues}" -- "\${cur}") )
      return 0
      ;;
    --dedupe)
      COMPREPLY=( $(compgen -W "${dedupeValues}" -- "\${cur}") )
      return 0
      ;;
    --model)
      COMPREPLY=( $(compgen -W "${modelValues}" -- "\${cur}") )
      return 0
      ;;
    --playbook-scope)
      COMPREPLY=( $(compgen -W "${playbookScopeValues}" -- "\${cur}") )
      return 0
      ;;
    --fail-on)
      if [[ "\${cmd}" == status ]]; then
        COMPREPLY=( $(compgen -W "${statusFailOnValues}" -- "\${cur}") )
        return 0
      fi
      ;;
    completion)
      COMPREPLY=( $(compgen -W "${shells}" -- "\${cur}") )
      return 0
      ;;
  esac

  if [[ "\${cur}" == --dedupe=* ]]; then
    COMPREPLY=( $(compgen -W "${dedupeEqualsValues}" -- "\${cur}") )
    return 0
  fi
  if [[ "\${cur}" == --effort=* ]]; then
    COMPREPLY=( $(compgen -W "${effortEqualsValues}" -- "\${cur}") )
    return 0
  fi
  if [[ "\${cur}" == --model=* ]]; then
    COMPREPLY=( $(compgen -W "${modelEqualsValues}" -- "\${cur}") )
    return 0
  fi
  if [[ "\${cur}" == --playbook-scope=* ]]; then
    COMPREPLY=( $(compgen -W "${playbookScopeEqualsValues}" -- "\${cur}") )
    return 0
  fi
  if [[ "\${cmd}" == status && "\${cur}" == --fail-on=* ]]; then
    COMPREPLY=( $(compgen -W "${statusFailOnEqualsValues}" -- "\${cur}") )
    return 0
  fi

  case "\${COMP_CWORD}" in
    1)
      COMPREPLY=( $(compgen -W "${rootWords} ${rootFlags}" -- "\${cur}") )
      return 0
      ;;
  esac

  case "\${cmd}" in
    spawn)
      COMPREPLY=( $(compgen -W "${spawnFlags}" -- "\${cur}") )
      ;;
    stop)
      COMPREPLY=( $(compgen -W "${stopFlags}" -- "\${cur}") )
      ;;
    abort)
      COMPREPLY=( $(compgen -W "${abortFlags}" -- "\${cur}") )
      ;;
    keep-alive)
      COMPREPLY=( $(compgen -W "${keepAliveFlags}" -- "\${cur}") )
      ;;
    not-complete)
      COMPREPLY=( $(compgen -W "${notCompleteFlags}" -- "\${cur}") )
      ;;
    queue)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${queueSubcommands} ${queueFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${queueFlags}" -- "\${cur}") )
      fi
      ;;
    account)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${accountSubcommands} ${accountFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${accountFlags}" -- "\${cur}") )
      fi
      ;;
    interrupted)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${interruptedSubcommands} ${interruptedFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${interruptedFlags}" -- "\${cur}") )
      fi
      ;;
    wisdom-review)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${wisdomReviewSubcommands} ${wisdomReviewFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${wisdomReviewFlags}" -- "\${cur}") )
      fi
      ;;
    open)
      COMPREPLY=( $(compgen -W "${openFlags}" -- "\${cur}") )
      ;;
    reply)
      COMPREPLY=( $(compgen -W "${replyFlags}" -- "\${cur}") )
      ;;
    answer)
      COMPREPLY=( $(compgen -W "${answerFlags}" -- "\${cur}") )
      ;;
    reopen)
      COMPREPLY=( $(compgen -W "${reopenFlags}" -- "\${cur}") )
      ;;
    ask)
      COMPREPLY=( $(compgen -W "${askFlags}" -- "\${cur}") )
      ;;
    peek)
      COMPREPLY=( $(compgen -W "${peekFlags}" -- "\${cur}") )
      ;;
    brief)
      COMPREPLY=( $(compgen -W "${briefFlags}" -- "\${cur}") )
      ;;
    supervise)
      COMPREPLY=( $(compgen -W "${superviseFlags}" -- "\${cur}") )
      ;;
    supervision)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${supervisionSubcommands} ${supervisionFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${supervisionFlags}" -- "\${cur}") )
      fi
      ;;
    sentinel)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${sentinelSubcommands} ${sentinelFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${sentinelFlags}" -- "\${cur}") )
      fi
      ;;
    signal)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${signalKinds} ${signalFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${signalFlags}" -- "\${cur}") )
      fi
      ;;
    issue)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${issueSubcommands} ${issueFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${issueFlags}" -- "\${cur}") )
      fi
      ;;
    status)
      COMPREPLY=( $(compgen -W "${statusFlags}" -- "\${cur}") )
      ;;
    ops)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${opsSubcommands} ${opsFlags}" -- "\${cur}") )
      elif [[ " \${COMP_WORDS[*]} " == *" timers "* ]]; then
        COMPREPLY=( $(compgen -W "${opsTimersFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${opsFlags}" -- "\${cur}") )
      fi
      ;;
    containers)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${containersSubcommands} ${containersFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${containersFlags}" -- "\${cur}") )
      fi
      ;;
    github)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${githubSubcommands} ${githubFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${githubFlags}" -- "\${cur}") )
      fi
      ;;
    opinion)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${opinionSubcommands} ${opinionFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${opinionFlags}" -- "\${cur}") )
      fi
      ;;
    pr-watch)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${prWatchSubcommands} ${prWatchFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${prWatchFlags}" -- "\${cur}") )
      fi
      ;;
    doctor)
      COMPREPLY=( $(compgen -W "${doctorFlags}" -- "\${cur}") )
      ;;
    logs)
      COMPREPLY=( $(compgen -W "${logsFlags}" -- "\${cur}") )
      ;;
    command)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${commandSubcommands}" -- "\${cur}") )
      fi
      ;;
    ralph)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${ralphSubcommands} ${ralphFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${ralphFlags}" -- "\${cur}") )
      fi
      ;;
    schedule)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${scheduleSubcommands} ${scheduleFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${scheduleFlags}" -- "\${cur}") )
      fi
      ;;
    playbook)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${playbookSubcommands} ${playbookFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${playbookFlags}" -- "\${cur}") )
      fi
      ;;
    chain)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${chainSubcommands} ${chainFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${chainFlags}" -- "\${cur}") )
      fi
      ;;
    drain)
      COMPREPLY=( $(compgen -W "${drainSubcommands} ${drainFlags}" -- "\${cur}") )
      ;;
    resume)
      COMPREPLY=()
      ;;
    orchestration)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${orchestrationSubcommands} ${orchestrationFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${orchestrationFlags}" -- "\${cur}") )
      fi
      ;;
    migrate)
      COMPREPLY=( $(compgen -W "${migrateFlags}" -- "\${cur}") )
      ;;
    maintenance)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${maintenanceSubcommands}" -- "\${cur}") )
      else
        case "\${COMP_WORDS[2]}" in
          prune)
            COMPREPLY=( $(compgen -W "${maintenancePruneFlags}" -- "\${cur}") )
            ;;
          backup)
            COMPREPLY=( $(compgen -W "${maintenanceBackupFlags}" -- "\${cur}") )
            ;;
          *)
            COMPREPLY=()
            ;;
        esac
      fi
      ;;
    lesson)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${lessonSubcommands}" -- "\${cur}") )
      else
        case "\${COMP_WORDS[2]}" in
          status)
            COMPREPLY=( $(compgen -W "${lessonStatusFlags}" -- "\${cur}") )
            ;;
          drain)
            COMPREPLY=( $(compgen -W "${lessonDrainFlags}" -- "\${cur}") )
            ;;
          remember)
            COMPREPLY=( $(compgen -W "${lessonRememberFlags}" -- "\${cur}") )
            ;;
          yield)
            COMPREPLY=( $(compgen -W "${lessonYieldFlags}" -- "\${cur}") )
            ;;
          *)
            COMPREPLY=()
            ;;
        esac
      fi
      ;;
    idea)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${ideaSubcommands}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${ideaFlags}" -- "\${cur}") )
      fi
      ;;
    wisdom-distill)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${wisdomDistillSubcommands}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${wisdomDistillFlags}" -- "\${cur}") )
      fi
      ;;
    effort-split)
      COMPREPLY=( $(compgen -W "${effortSplitFlags}" -- "\${cur}") )
      ;;
    value-density)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${valueDensitySubcommands} ${valueDensityFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${valueDensityFlags}" -- "\${cur}") )
      fi
      ;;
    queue-feeder)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${queueFeederSubcommands} ${queueFeederFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${queueFeederFlags}" -- "\${cur}") )
      fi
      ;;
    emission)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${emissionSubcommands} ${emissionFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${emissionFlags}" -- "\${cur}") )
      fi
      ;;
    retro-verify)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${retroVerifySubcommands} ${retroVerifyFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${retroVerifyFlags}" -- "\${cur}") )
      fi
      ;;
    reflect)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${reflectSubcommands} ${reflectFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${reflectFlags}" -- "\${cur}") )
      fi
      ;;
    pr-checklist)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${prChecklistSubcommands} ${prChecklistFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${prChecklistFlags}" -- "\${cur}") )
      fi
      ;;
    merge)
      COMPREPLY=( $(compgen -W "${mergeFlags}" -- "\${cur}") )
      ;;
    check-verification)
      COMPREPLY=( $(compgen -W "${checkVerificationFlags}" -- "\${cur}") )
      ;;
    mutation-check)
      COMPREPLY=( $(compgen -W "${mutationCheckFlags}" -- "\${cur}") )
      ;;
    context-pack)
      COMPREPLY=( $(compgen -W "${contextPackFlags}" -- "\${cur}") )
      ;;
    signal-emit)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${signalEmitSubcommands} ${signalEmitFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${signalEmitFlags}" -- "\${cur}") )
      fi
      ;;
    push)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${pushSubcommands}" -- "\${cur}") )
      fi
      ;;
    completion)
      if [[ "\${COMP_CWORD}" == 2 ]]; then
        COMPREPLY=( $(compgen -W "${shells}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "${completionFlags}" -- "\${cur}") )
      fi
      ;;
  esac
}
complete -F _kookr kookr`;
}

function renderZshCompletion(): string {
  const rootWords = shellWords(getRootCompletionCommands());
  const rootFlags = shellWords(ROOT_FLAGS);
  const shells = subcommandsFor('completion');
  const agentValues = flagValuesFor('spawn', '--agent');
  const dedupeValues = flagValuesFor('spawn', '--dedupe');
  const effortValues = flagValuesFor('spawn', '--effort');
  const modelValues = flagValuesFor('spawn', '--model');
  const playbookScopeValues = flagValuesFor('spawn', '--playbook-scope');
  const dedupeEqualsValues = equalsFlagValues('--dedupe', dedupeValues);
  const effortEqualsValues = equalsFlagValues('--effort', effortValues);
  const modelEqualsValues = equalsFlagValues('--model', modelValues);
  const playbookScopeEqualsValues = equalsFlagValues('--playbook-scope', playbookScopeValues);
  const spawnFlags = flagsFor('spawn');
  const stopFlags = flagsFor('stop');
  const abortFlags = flagsFor('abort');
  const keepAliveFlags = flagsFor('keep-alive');
  const notCompleteFlags = flagsFor('not-complete');
  const queueSubcommands = subcommandsFor('queue');
  const queueFlags = flagsFor('queue');
  const interruptedSubcommands = subcommandsFor('interrupted');
  const interruptedFlags = flagsFor('interrupted');
  const wisdomReviewSubcommands = subcommandsFor('wisdom-review');
  const wisdomReviewFlags = flagsFor('wisdom-review');
  const accountSubcommands = subcommandsFor('account');
  const accountFlags = flagsFor('account');
  const openFlags = flagsFor('open');
  const replyFlags = flagsFor('reply');
  const answerFlags = flagsFor('answer');
  const reopenFlags = flagsFor('reopen');
  const askFlags = flagsFor('ask');
  const peekFlags = flagsFor('peek');
  const briefFlags = flagsFor('brief');
  const superviseFlags = flagsFor('supervise');
  const supervisionSubcommands = subcommandsFor('supervision');
  const supervisionFlags = flagsFor('supervision');
  const sentinelSubcommands = subcommandsFor('sentinel');
  const sentinelFlags = flagsFor('sentinel');
  const signalKinds = positionalValuesFor('signal');
  const signalFlags = flagsFor('signal');
  const doctorFlags = flagsFor('doctor');
  const statusFlags = flagsFor('status');
  const statusFailOnValues = flagValuesFor('status', '--fail-on');
  const statusFailOnEqualsValues = equalsFlagValues('--fail-on', statusFailOnValues);
  const opsSubcommands = subcommandsFor('ops');
  const opsFlags = flagsFor('ops');
  const opsTimersFlags = opsFlags.split(' ').filter(flag => flag !== '--all-warnings').join(' ');
  const githubSubcommands = subcommandsFor('github');
  const githubFlags = flagsFor('github');
  const opinionSubcommands = subcommandsFor('opinion');
  const opinionFlags = flagsFor('opinion');
  const prWatchSubcommands = subcommandsFor('pr-watch');
  const prWatchFlags = flagsFor('pr-watch');
  const containersSubcommands = subcommandsFor('containers');
  const containersFlags = flagsFor('containers');
  const issueSubcommands = subcommandsFor('issue');
  const issueFlags = flagsFor('issue');
  const logsFlags = flagsFor('logs');
  const commandSubcommands = subcommandsFor('command');
  const ralphSubcommands = subcommandsFor('ralph');
  const ralphFlags = flagsFor('ralph');
  const scheduleSubcommands = subcommandsFor('schedule');
  const scheduleFlags = flagsFor('schedule');
  const playbookSubcommands = subcommandsFor('playbook');
  const playbookFlags = flagsFor('playbook');
  const chainSubcommands = subcommandsFor('chain');
  const chainFlags = flagsFor('chain');
  const drainSubcommands = subcommandsFor('drain');
  const drainFlags = flagsFor('drain');
  const orchestrationSubcommands = subcommandsFor('orchestration');
  const orchestrationFlags = flagsFor('orchestration');
  const migrateFlags = flagsFor('migrate');
  const maintenanceSubcommands = subcommandsFor('maintenance');
  const maintenancePruneFlags = shellWords(MAINTENANCE_PRUNE_FLAGS);
  const maintenanceBackupFlags = shellWords(MAINTENANCE_BACKUP_FLAGS);
  const lessonSubcommands = subcommandsFor('lesson');
  const lessonStatusFlags = shellWords(LESSON_STATUS_FLAGS);
  const lessonDrainFlags = shellWords(LESSON_DRAIN_FLAGS);
  const lessonRememberFlags = shellWords(LESSON_REMEMBER_FLAGS);
  const lessonYieldFlags = shellWords(LESSON_YIELD_FLAGS);
  const ideaSubcommands = subcommandsFor('idea');
  const ideaFlags = flagsFor('idea');
  const wisdomDistillSubcommands = subcommandsFor('wisdom-distill');
  const wisdomDistillFlags = flagsFor('wisdom-distill');
  const effortSplitFlags = flagsFor('effort-split');
  const emissionSubcommands = subcommandsFor('emission');
  const emissionFlags = flagsFor('emission');
  const valueDensitySubcommands = subcommandsFor('value-density');
  const valueDensityFlags = flagsFor('value-density');
  const queueFeederSubcommands = subcommandsFor('queue-feeder');
  const queueFeederFlags = flagsFor('queue-feeder');
  const retroVerifySubcommands = subcommandsFor('retro-verify');
  const retroVerifyFlags = flagsFor('retro-verify');
  const reflectSubcommands = subcommandsFor('reflect');
  const reflectFlags = flagsFor('reflect');
  const prChecklistSubcommands = subcommandsFor('pr-checklist');
  const prChecklistFlags = flagsFor('pr-checklist');
  const mergeFlags = flagsFor('merge');
  const checkVerificationFlags = flagsFor('check-verification');
  const mutationCheckFlags = flagsFor('mutation-check');
  const contextPackFlags = flagsFor('context-pack');
  const signalEmitSubcommands = subcommandsFor('signal-emit');
  const signalEmitFlags = flagsFor('signal-emit');
  const pushSubcommands = subcommandsFor('push');
  const completionFlags = flagsFor('completion');

  return `#compdef kookr
# zsh completion for kookr. Generated by \`kookr completion zsh\`.
_kookr()
{
  local -a root_commands completion_shells
  root_commands=(${rootWords})
  completion_shells=(${shells})

  if (( CURRENT == 2 )); then
    compadd -- $root_commands ${rootFlags}
    return
  fi

  case "$words[2]" in
    spawn)
      case "$words[CURRENT]" in
        --dedupe=*) compadd -- ${dedupeEqualsValues}; return ;;
        --effort=*) compadd -- ${effortEqualsValues}; return ;;
        --model=*) compadd -- ${modelEqualsValues}; return ;;
        --playbook-scope=*) compadd -- ${playbookScopeEqualsValues}; return ;;
      esac
      case "$words[CURRENT-1]" in
        -a|--agent) compadd ${agentValues}; return ;;
        --effort) compadd ${effortValues}; return ;;
        --dedupe) compadd ${dedupeValues}; return ;;
        --model) compadd ${modelValues}; return ;;
        --playbook-scope) compadd ${playbookScopeValues}; return ;;
      esac
      compadd -- ${spawnFlags}
      ;;
    stop)
      compadd -- ${stopFlags}
      ;;
    abort)
      compadd -- ${abortFlags}
      ;;
    keep-alive)
      compadd -- ${keepAliveFlags}
      ;;
    not-complete)
      compadd -- ${notCompleteFlags}
      ;;
    queue)
      if (( CURRENT == 3 )); then
        compadd -- ${queueSubcommands} ${queueFlags}
      else
        compadd -- ${queueFlags}
      fi
      ;;
    account)
      if (( CURRENT == 3 )); then
        compadd -- ${accountSubcommands} ${accountFlags}
      else
        compadd -- ${accountFlags}
      fi
      ;;
    interrupted)
      if (( CURRENT == 3 )); then
        compadd -- ${interruptedSubcommands} ${interruptedFlags}
      else
        compadd -- ${interruptedFlags}
      fi
      ;;
    wisdom-review)
      if (( CURRENT == 3 )); then
        compadd -- ${wisdomReviewSubcommands} ${wisdomReviewFlags}
      else
        compadd -- ${wisdomReviewFlags}
      fi
      ;;
    open)
      compadd -- ${openFlags}
      ;;
    reply)
      compadd -- ${replyFlags}
      ;;
    answer)
      compadd -- ${answerFlags}
      ;;
    reopen)
      compadd -- ${reopenFlags}
      ;;
    ask)
      compadd -- ${askFlags}
      ;;
    peek)
      compadd -- ${peekFlags}
      ;;
    brief)
      compadd -- ${briefFlags}
      ;;
    supervise)
      compadd -- ${superviseFlags}
      ;;
    supervision)
      if (( CURRENT == 3 )); then
        compadd -- ${supervisionSubcommands} ${supervisionFlags}
      else
        compadd -- ${supervisionFlags}
      fi
      ;;
    sentinel)
      if (( CURRENT == 3 )); then
        compadd -- ${sentinelSubcommands} ${sentinelFlags}
      else
        compadd -- ${sentinelFlags}
      fi
      ;;
    signal)
      if (( CURRENT == 3 )); then
        compadd -- ${signalKinds} ${signalFlags}
      else
        compadd -- ${signalFlags}
      fi
      ;;
    issue)
      if (( CURRENT == 3 )); then
        compadd -- ${issueSubcommands} ${issueFlags}
      else
        compadd -- ${issueFlags}
      fi
      ;;
    status)
      case "$words[CURRENT]" in
        --fail-on=*) compadd -- ${statusFailOnEqualsValues}; return ;;
      esac
      case "$words[CURRENT-1]" in
        --fail-on) compadd ${statusFailOnValues}; return ;;
      esac
      compadd -- ${statusFlags}
      ;;
    ops)
      if (( CURRENT == 3 )); then
        compadd -- ${opsSubcommands} ${opsFlags}
      elif (( \${words[(Ie)timers]} > 0 )); then
        compadd -- ${opsTimersFlags}
      else
        compadd -- ${opsFlags}
      fi
      ;;
    containers)
      if (( CURRENT == 3 )); then
        compadd -- ${containersSubcommands} ${containersFlags}
      else
        compadd -- ${containersFlags}
      fi
      ;;
    github)
      if (( CURRENT == 3 )); then
        compadd -- ${githubSubcommands} ${githubFlags}
      else
        compadd -- ${githubFlags}
      fi
      ;;
    opinion)
      if (( CURRENT == 3 )); then
        compadd -- ${opinionSubcommands} ${opinionFlags}
      else
        compadd -- ${opinionFlags}
      fi
      ;;
    pr-watch)
      if (( CURRENT == 3 )); then
        compadd -- ${prWatchSubcommands} ${prWatchFlags}
      else
        compadd -- ${prWatchFlags}
      fi
      ;;
    doctor)
      compadd -- ${doctorFlags}
      ;;
    logs)
      compadd -- ${logsFlags}
      ;;
    command)
      if (( CURRENT == 3 )); then
        compadd ${commandSubcommands}
      fi
      ;;
    ralph)
      if (( CURRENT == 3 )); then
        compadd -- ${ralphSubcommands} ${ralphFlags}
      else
        compadd -- ${ralphFlags}
      fi
      ;;
    schedule)
      if (( CURRENT == 3 )); then
        compadd -- ${scheduleSubcommands} ${scheduleFlags}
      else
        compadd -- ${scheduleFlags}
      fi
      ;;
    playbook)
      if (( CURRENT == 3 )); then
        compadd -- ${playbookSubcommands} ${playbookFlags}
      else
        compadd -- ${playbookFlags}
      fi
      ;;
    chain)
      if (( CURRENT == 3 )); then
        compadd -- ${chainSubcommands} ${chainFlags}
      else
        compadd -- ${chainFlags}
      fi
      ;;
    drain)
      compadd -- ${drainSubcommands} ${drainFlags}
      ;;
    resume)
      ;;
    orchestration)
      if (( CURRENT == 3 )); then
        compadd -- ${orchestrationSubcommands} ${orchestrationFlags}
      else
        compadd -- ${orchestrationFlags}
      fi
      ;;
    migrate)
      compadd -- ${migrateFlags}
      ;;
    maintenance)
      if (( CURRENT == 3 )); then
        compadd ${maintenanceSubcommands}
      else
        case "$words[3]" in
          prune) compadd -- ${maintenancePruneFlags} ;;
          backup) compadd -- ${maintenanceBackupFlags} ;;
        esac
      fi
      ;;
    lesson)
      if (( CURRENT == 3 )); then
        compadd ${lessonSubcommands}
      else
        case "$words[3]" in
          status) compadd -- ${lessonStatusFlags} ;;
          drain) compadd -- ${lessonDrainFlags} ;;
          remember) compadd -- ${lessonRememberFlags} ;;
          yield) compadd -- ${lessonYieldFlags} ;;
        esac
      fi
      ;;
    idea)
      if (( CURRENT == 3 )); then
        compadd -- ${ideaSubcommands}
      else
        compadd -- ${ideaFlags}
      fi
      ;;
    wisdom-distill)
      if (( CURRENT == 3 )); then
        compadd -- ${wisdomDistillSubcommands}
      else
        compadd -- ${wisdomDistillFlags}
      fi
      ;;
    effort-split)
      compadd -- ${effortSplitFlags}
      ;;
    value-density)
      if (( CURRENT == 3 )); then
        compadd -- ${valueDensitySubcommands} ${valueDensityFlags}
      else
        compadd -- ${valueDensityFlags}
      fi
      ;;
    queue-feeder)
      if (( CURRENT == 3 )); then
        compadd -- ${queueFeederSubcommands} ${queueFeederFlags}
      else
        compadd -- ${queueFeederFlags}
      fi
      ;;
    emission)
      if (( CURRENT == 3 )); then
        compadd -- ${emissionSubcommands} ${emissionFlags}
      else
        compadd -- ${emissionFlags}
      fi
      ;;
    retro-verify)
      if (( CURRENT == 3 )); then
        compadd -- ${retroVerifySubcommands} ${retroVerifyFlags}
      else
        compadd -- ${retroVerifyFlags}
      fi
      ;;
    reflect)
      if (( CURRENT == 3 )); then
        compadd -- ${reflectSubcommands} ${reflectFlags}
      else
        compadd -- ${reflectFlags}
      fi
      ;;
    pr-checklist)
      if (( CURRENT == 3 )); then
        compadd -- ${prChecklistSubcommands} ${prChecklistFlags}
      else
        compadd -- ${prChecklistFlags}
      fi
      ;;
    merge)
      compadd -- ${mergeFlags}
      ;;
    check-verification)
      compadd -- ${checkVerificationFlags}
      ;;
    mutation-check)
      compadd -- ${mutationCheckFlags}
      ;;
    context-pack)
      compadd -- ${contextPackFlags}
      ;;
    signal-emit)
      if (( CURRENT == 3 )); then
        compadd -- ${signalEmitSubcommands} ${signalEmitFlags}
      else
        compadd -- ${signalEmitFlags}
      fi
      ;;
    push)
      if (( CURRENT == 3 )); then
        compadd ${pushSubcommands}
      fi
      ;;
    completion)
      if (( CURRENT == 3 )); then
        compadd -- $completion_shells
      else
        compadd -- ${completionFlags}
      fi
      ;;
  esac
}

_kookr "$@"`;
}

function flagsFor(commandName: string): string {
  const command = KOOKR_COMPLETION_COMMANDS.find((item) => item.name === commandName);
  return shellWords(command?.flags ?? []);
}

function subcommandsFor(commandName: string): string {
  const command = KOOKR_COMPLETION_COMMANDS.find((item) => item.name === commandName);
  return shellWords(command?.subcommands ?? []);
}

function positionalValuesFor(commandName: string): string {
  const command = KOOKR_COMPLETION_COMMANDS.find((item) => item.name === commandName);
  return shellWords(command?.positionalValues ?? []);
}

function flagValuesFor(commandName: string, flag: string): string {
  const command = KOOKR_COMPLETION_COMMANDS.find((item) => item.name === commandName);
  return shellWords(command?.flagValues?.[flag] ?? []);
}

function equalsFlagValues(flag: string, values: string): string {
  return values
    .split(' ')
    .filter(Boolean)
    .map((value) => `${flag}=${value}`)
    .join(' ');
}

function shellWords(words: readonly string[]): string {
  return words.join(' ');
}
