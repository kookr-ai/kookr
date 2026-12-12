import { defineConfig } from 'vitest/config';
import { TEST_FEATURE_KILL_SWITCHES } from './test/scrub-agent-env.ts';
import { vitestMaxWorkers } from './scripts/lib/vitest-max-workers.mjs';
import { DEFAULT_TEST_TIMEOUT_MS, SERIAL_TEST_FILES, vitestTestTimeoutMs } from './scripts/lib/vitest-serial-files.mjs';

// The pre-push hook sets this to get a run summary (failed files, unhandled
// errors, unfinished files) so it can re-run only the failed files once to
// tell a flake from a real failure (test/rerun-gate.reporter.mjs,
// scripts/flaky-rerun-files.mjs). Unset, the reporters stay Vitest's default.
const rerunSummaryFile = process.env.VITEST_RERUN_SUMMARY_FILE;

const testTimeout = vitestTestTimeoutMs(process.env.KOOKR_VITEST_TEST_TIMEOUT_MS);

const UNIT_INCLUDE = ['plugin/**/*.test.mjs', 'src/**/*.test.ts', 'src/**/*.test.tsx', 'relay/**/*.test.ts', 'scripts/**/*.test.ts', 'demo/**/*.test.ts', 'test/**/*.test.ts'];
// Directories whose files run in the `shared` project (issue #3811): several
// files per worker, no fresh worker per file. Add a directory only after at
// least five runs with `--sequence.shuffle.files` and different seeds pass,
// for example: npx vitest run --project shared --sequence.shuffle.files --sequence.seed=22
const SHARED_WORKER_INCLUDE = ['src/core/**/*.test.ts', 'src/shared/**/*.test.ts', 'src/cli/**/*.test.ts', 'scripts/lib/**/*.test.ts', 'src/adapters/**/*.test.ts', 'src/server/**/*.test.ts', 'relay/**/*.test.ts', 'plugin/**/*.test.mjs', 'test/**/*.test.ts'];
// Integration-style files run via `pnpm test:integration` /
// `pnpm test:integration:live` (#2823). Patterns cover hyphen, dot, and e2e
// naming under both src/ and relay/.
const UNIT_EXCLUDE = [
  'src/**/*.integration.test.ts',
  'src/**/*-integration.test.ts',
  'src/**/*-e2e.test.ts',
  'relay/**/*.integration.test.ts',
  'relay/**/*-integration.test.ts',
  'relay/**/*-e2e.test.ts',
];

export default defineConfig({
  test: {
    ...(rerunSummaryFile
      ? { reporters: ['default', ['./test/rerun-gate.reporter.mjs', { outputFile: rerunSummaryFile }]] }
      : {}),
    // Agent suites share the host with the supervisor and desktop. Bound each
    // run rather than letting every agent allocate workers for the whole CPU.
    // The integration train (scripts/integration-train.ts) sets KOOKR_VITEST_MAX_WORKERS to use a bigger share.
    // Only a positive integer is accepted; anything else keeps 4.
    maxWorkers: vitestMaxWorkers(process.env.KOOKR_VITEST_MAX_WORKERS),
    // Three projects (issues #3794, #3811), all inheriting everything else here:
    //   unit    every test file except the serial and shared ones, in parallel,
    //           each file in a fresh worker;
    //   shared  the files in SHARED_WORKER_INCLUDE, in parallel with `unit`,
    //           but a worker runs file after file without restarting
    //           (isolate: false). That uses about 40% less CPU for them.
    //           test/shared-worker-reset.setup.ts resets the module registry
    //           and timer globals before each file, and restores process.env
    //           and the working directory after it, so one file cannot change
    //           what the next one sees;
    //   serial  files that spawn real processes or race timers against I/O
    //           (scripts/lib/vitest-serial-files.mjs). They run after `unit`
    //           finishes (groupOrder), one at a time, and a failed test is
    //           retried twice: under load they miss their timing, alone they pass.
    //           Vitest runs projects whose pool settings differ one after the
    //           other anyway (measured: no overlap even without groupOrder), so
    //           this states the order rather than adding one.
    // `vitest run <file>` and `vitest related` pick the project from the path,
    // so the fast gate and the flaky re-run apply the same rules.
    projects: [
      {
        extends: true,
        test: { name: 'unit', include: UNIT_INCLUDE, exclude: [...UNIT_EXCLUDE, ...SERIAL_TEST_FILES, ...SHARED_WORKER_INCLUDE] },
      },
      {
        extends: true,
        test: {
          name: 'shared',
          include: SHARED_WORKER_INCLUDE,
          exclude: [...UNIT_EXCLUDE, ...SERIAL_TEST_FILES],
          isolate: false,
          setupFiles: ['./test/shared-worker-reset.setup.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'serial',
          include: SERIAL_TEST_FILES,
          exclude: UNIT_EXCLUDE,
          fileParallelism: false,
          retry: 2,
          sequence: { groupOrder: 1 },
        },
      },
    ],
    // Multi-server integration tests (relay + createKookrServerInternal) regularly
    // need >5s under concurrent suite load on a busy workstation. Unit tests still
    // finish in ms; this only raises the hang ceiling. KOOKR_VITEST_TEST_TIMEOUT_MS
    // raises it further: scripts/verify.sh sets it in train mode.
    // Hooks keep Vitest's 10 s default unless that variable is set.
    testTimeout,
    ...(testTimeout > DEFAULT_TEST_TIMEOUT_MS ? { hookTimeout: testTimeout } : {}),
    // Fails the run if a test poisons the shared git config (test identity,
    // core.bare flip, or bare-repo debris) and heals it. See test/git-repo-guard.ts.
    // git-repo-guard: heals a poisoned shared git config. relay-orphan-reaper
    // (#1723): SIGKILLs any test-suite relay server still lingering after the
    // run so `pnpm test` leaves zero orphaned relay processes.
    // dtach-master-reaper (#1738): reaps leftover test-suite dtach masters under
    // /tmp/tsc-* (and other known test prefixes) so the suite cannot leak
    // resident masters the way an un-reaped createSession would.
    globalSetup: [
      // First, so its teardown runs after the reapers that read the run id
      // (issue #4109).
      './test/test-run-id.global.ts',
      './test/git-repo-guard.global.ts',
      './test/relay-orphan-reaper.global.ts',
      './test/dtach-master-reaper.global.ts',
    ],
    // TEMPORARY (issue #1437): names the test that poisons the shared git
    // config in CI. Removed in the same PR once CI has identified it.
    setupFiles: ['./test/_poisoner-probe.setup.ts'],
    // Scrub ambient KOOKR_*/CLAUDE_*/ANTHROPIC_* so local (live daemon) == CI.
    // Allowlist lives in test/setup-env.ts and mirrors `env` below. See #1372.
    // happy-dom-offline: happy-dom files get no real network (see the file).
    setupFiles: ['./test/setup-env.ts', './test/happy-dom-offline.setup.ts'],
    env: {
      // Features that are on by default start switched off in test servers
      // (issue #3937); see test/scrub-agent-env.ts.
      ...TEST_FEATURE_KILL_SWITCHES,
      // Claude Code launches submit the prompt via bracketed paste so the
      // trailing Enter is parsed as a keystroke (see
      // resolveBracketedPasteSubmit). The unit suite opts out so launch
      // tests exercise the legacy single-write delivery path and stay fast;
      // dedicated tests pass `promptBracketedPaste: true` explicitly.
      KOOKR_PROMPT_SUBMIT_BRACKETED_PASTE: '0',
      // SessionBridge waits for the browser FitAddon size before ring replay
      // in production; unit tests that never send resize would otherwise pay
      // the full wait on every start(). Dedicated tests set these explicitly.
      KOOKR_SESSION_BRIDGE_INITIAL_RESIZE_WAIT_MS: '0',
      KOOKR_SESSION_BRIDGE_RESIZE_DEBOUNCE_MS: '0',
      KOOKR_SESSION_BRIDGE_LIVE_REDRAW_NUDGE_MS: '0',
      // Keep the lesson-write spool recovery loop off during unit tests so
      // createKookrServer does not shell out to `kb doctor` every tick (#1519).
      KOOKR_LESSON_SPOOL: '0',
      // Keep the signal-outbox drain off during unit tests so createKookrServer
      // does not poll ~/.kookr/playbook-state/signal-outbox every 30s (#1541).
      KOOKR_SIGNAL_OUTBOX: '0',
      // Keep the hourly prod smoke tick off during unit tests so a server booted
      // on port 4800 never starts the interval or fetches endpoints (#1593).
      KOOKR_PROD_SMOKE_TICK: '0',
      // Keep the deploy-lag detector off during unit tests so a server booted on
      // port 4800 never starts the interval, shells out to git, or fetches a
      // status surface (#1594).
      KOOKR_DEPLOY_LAG_DETECTOR: '0',
      KOOKR_INTEGRATION_TRAIN_MONITOR: '0',
      // Keep the in-process deploy-convergence controller off during unit tests
      // so a server booted on port 4800 never auto-triggers /api/deploy/trigger
      // or residual pages mid-suite (#2226).
      KOOKR_DEPLOY_CONVERGENCE: '0',
      // Issue #1723: arm the relay die-with-parent watchdog for every relay
      // server spawned during the suite (relay-lifecycle startRelay spawns real
      // `relay/server.ts` processes, detached). If a test crashes, times out, or
      // the runner is SIGKILL-ed, the watchdog reaps the relay instead of
      // leaking it — the leak that stranded 533 orphans / ~7.5 GB RSS on
      // 2026-07-30. A short poll keeps the reap prompt in CI/post-test checks.
      KOOKR_RELAY_DIE_WITH_PARENT: '1',
      KOOKR_RELAY_DIE_WITH_PARENT_INTERVAL_MS: '250',
      // Issue #1885: the production relay-orphan sweep is ON by default, but it
      // reaps any aged relay carrying the die-with-parent marker — which is
      // EVERY relay this suite spawns. Leaving it on would let a booted server's
      // startup sweep SIGKILL relays another concurrent test is actively using.
      // Test relays are owned by the die-with-parent watchdog + the post-test
      // globalSetup reaper, so disable the periodic sweep during the suite.
      KOOKR_RELAY_ORPHAN_SWEEP_INTERVAL_HOURS: '0',
    },
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'src/server/start.ts'],
      reporter: ['text', 'text-summary', 'html', 'lcov', 'json-summary'],
      reportOnFailure: true,
      reportsDirectory: 'coverage',
    },
  },
});
