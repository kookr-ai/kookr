import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';

describe('production server systemd unit', () => {
  it('ships a user unit template for the production server', () => {
    const unit = readFileSync('deploy/server/kookr.service', 'utf8');

    expect(unit).toContain('Description=Kookr production server');
    // systemd watchdog for hang recovery (issue #2491): Type=notify + WatchdogSec,
    // with NotifyAccess=all because the WATCHDOG=1 datagram is sent by the
    // `systemd-notify` child helper rather than the main PID.
    expect(unit).toContain('Type=notify');
    expect(unit).toContain('NotifyAccess=all');
    expect(unit).toContain('WatchdogSec=30');
    expect(unit).toContain('WorkingDirectory=%h/git/kookr-prod');
    expect(unit).toContain('EnvironmentFile=-%h/.config/kookr/kookr.env');
    expect(unit).toContain('ExecStart=/usr/bin/env TERM=xterm-256color node dist/server/start.js');
    // glibc allocator tuning for the RSS sawtooth / arena fragmentation (#1753).
    expect(unit).toContain('Environment=MALLOC_ARENA_MAX=2');
    expect(unit).toContain('Environment=MALLOC_TRIM_THRESHOLD_=131072');
    // Env knobs must precede EnvironmentFile so ~/.config/kookr/kookr.env can
    // still override them per-host; TERM is fixed on ExecStart because the
    // environment file may override unit-level Environment= assignments.
    expect(unit.indexOf('Environment=MALLOC_ARENA_MAX=2')).toBeLessThan(
      unit.indexOf('EnvironmentFile=-%h/.config/kookr/kookr.env'),
    );
    expect(unit).toContain('Restart=on-failure');
    expect(unit).toContain('WantedBy=default.target');
    expect(unit).not.toMatch(/^User=/m);
    expect(unit).not.toMatch(/^Group=/m);
  });
});

describe('prod-restart script-managed fallback launch (issues #1753, #2756)', () => {
  // The pid-file fallback path exports the glibc allocator knobs and fixed TERM
  // before `exec node`, mirroring the systemd unit's launch environment. The
  // unit-file assertions above cannot cover this second delivery mechanism, and
  // the launch string has fragile nested quoting (`export VAR="${VAR:-default}"`
  // embedded in a double-quoted `local launch=...` handed to `sh -c "$launch"`).
  // These tests execute `start_server` for real with stubbed `setsid`/`node` and
  // assert the node process observes all intended environment values.
  function runStartServer(overrideEnv: Record<string, string>): {
    arena: string;
    trim: string;
    term: string;
  } {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-prod-fallback-'));
    try {
      const binDir = join(dir, 'bin');
      const kookrDir = join(dir, '.kookr');
      mkdirSync(binDir);
      mkdirSync(kookrDir, { recursive: true });
      const recordFile = join(dir, 'malloc-env.txt');
      const pidFile = join(dir, 'server.pid');
      const logFile = join(kookrDir, 'server.log');

      // setsid stub: run the launch synchronously (drop the `-f` detach flag)
      // so the record file is written before start_server returns.
      writeFileSync(
        join(binDir, 'setsid'),
        `#!/usr/bin/env bash
[[ "$1" == "-f" ]] && shift
exec "$@"
`,
      );
      // node stub: record the allocator env the launch exported, then exit.
      // Writes to a fixed record file (not stdout, which the launch redirects
      // to the log file) so the values survive.
      writeFileSync(
        join(binDir, 'node'),
        `#!/usr/bin/env bash
printf 'ARENA=%s\\nTRIM=%s\\nTERM=%s\\n' "\${MALLOC_ARENA_MAX-}" "\${MALLOC_TRIM_THRESHOLD_-}" "\${TERM-}" > ${JSON.stringify(recordFile)}
exit 0
`,
      );
      chmodSync(join(binDir, 'setsid'), 0o755);
      chmodSync(join(binDir, 'node'), 0o755);

      const result = spawnSync(
        'bash',
        ['-c', [
          `KOOKR_PROD_RESTART_TEST_ONLY=1 source ${JSON.stringify(join(process.cwd(), 'scripts/prod-restart.sh'))}`,
          `PID_FILE=${JSON.stringify(pidFile)}`,
          `LOG_FILE=${JSON.stringify(logFile)}`,
          `KOOKR_DIR=${JSON.stringify(kookrDir)}`,
          'start_server',
        ].join('; ')],
        {
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ''}`,
            ...overrideEnv,
          },
          encoding: 'utf8',
        },
      );
      expect(result.status).toBe(0);
      const recorded = readFileSync(recordFile, 'utf8');
      const arena = /ARENA=(.*)/.exec(recorded)?.[1] ?? '';
      const trim = /TRIM=(.*)/.exec(recorded)?.[1] ?? '';
      const term = /TERM=(.*)/.exec(recorded)?.[1] ?? '';
      return { arena, trim, term };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('exports the default MALLOC_ARENA_MAX/TRIM_THRESHOLD to the server', () => {
    const { arena, trim, term } = runStartServer({});
    expect(arena).toBe('2');
    expect(trim).toBe('131072');
    expect(term).toBe('xterm-256color');
  });

  it('forces a usable TERM when the restarting shell has TERM=dumb', () => {
    expect(runStartServer({ TERM: 'dumb' }).term).toBe('xterm-256color');
  });

  it('honors a pre-set MALLOC_ARENA_MAX from the launching shell', () => {
    const { arena, trim } = runStartServer({ MALLOC_ARENA_MAX: '8' });
    expect(arena).toBe('8');
    // The unset knob still falls back to its default.
    expect(trim).toBe('131072');
  });

  // A server that redeploys itself hands its environment to the next one, and
  // process.loadEnvFile never overrides a variable that is already set.
  describe('settings inherited from the previous server', () => {
    function valuesSeenByServer(opts: { dotenv: string | null; shell: Record<string, string>; then?: string }): Record<string, string> {
      const dir = mkdtempSync(join(tmpdir(), 'kookr-prod-dotenv-'));
      try {
        const binDir = join(dir, 'bin');
        mkdirSync(binDir);
        if (opts.dotenv !== null) writeFileSync(join(dir, '.env'), opts.dotenv);
        const recordFile = join(dir, 'seen.json');
        writeFileSync(join(binDir, 'setsid'), '#!/usr/bin/env bash\n[[ "$1" == "-f" ]] && shift\nexec "$@"\n');
        // The node stub loads .env as the server does when it is started as the
        // server, and otherwise only the file named by --env-file. Then it records.
        writeFileSync(join(binDir, 'node'), `#!/usr/bin/env bash
flags=()
for arg in "$@"; do [[ "$arg" == --env-file=* ]] && flags+=("$arg"); done
exec ${JSON.stringify(process.execPath)} "\${flags[@]:+\${flags[@]}}" -e 'if (process.argv[2] === "dist/server/start.js") { try { process.loadEnvFile(); } catch {} } require("node:fs").writeFileSync(process.argv[1], JSON.stringify(process.env))' ${JSON.stringify(recordFile)} "$@"
`);
        chmodSync(join(binDir, 'setsid'), 0o755);
        chmodSync(join(binDir, 'node'), 0o755);
        const result = spawnSync('bash', ['-c', [
          `KOOKR_PROD_RESTART_TEST_ONLY=1 source ${JSON.stringify(join(process.cwd(), 'scripts/prod-restart.sh'))}`,
          `PID_FILE=${JSON.stringify(join(dir, 'server.pid'))}`,
          `LOG_FILE=${JSON.stringify(join(dir, 'server.log'))}`,
          `KOOKR_DIR=${JSON.stringify(dir)}`,
          'start_server',
          ...(opts.then ? [opts.then] : []),
        ].join('; ')], {
          cwd: dir,
          env: { HOME: dir, PATH: `${binDir}:${process.env.PATH ?? ''}`, ...opts.shell },
          encoding: 'utf8',
        });
        expect(result.status, result.stderr).toBe(0);
        return JSON.parse(readFileSync(recordFile, 'utf8')) as Record<string, string>;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it('takes the edited value from .env, and forgets a setting removed from it', () => {
      const seen = valuesSeenByServer({
        dotenv: 'EDITED=new\nKOOKR_PORT=4999\n',
        shell: { EDITED: 'old', REMOVED: 'old', KOOKR_PORT: '4800', KOOKR_ENV_FILE_KEYS: 'EDITED,REMOVED,KOOKR_PORT' },
      });
      expect(seen.EDITED).toBe('new');
      expect('REMOVED' in seen).toBe(false);
      expect(seen.KOOKR_PORT).toBe('4800');
      expect('KOOKR_ENV_FILE_KEYS' in seen).toBe(false);
    });

    it('keeps a value the operator exported, which is not on the list', () => {
      expect(valuesSeenByServer({ dotenv: 'CHOSEN=file\n', shell: { CHOSEN: 'operator' } }).CHOSEN).toBe('operator');
    });

    it('keeps the inherited values when there is no .env to read them from', () => {
      expect(valuesSeenByServer({ dotenv: null, shell: { ONLY_COPY: 'x', KOOKR_ENV_FILE_KEYS: 'ONLY_COPY' } }).ONLY_COPY).toBe('x');
    });

    it('starts the server when .env sets a name bash cannot unset', () => {
      const seen = valuesSeenByServer({ dotenv: 'UID=7\nEDITED=new\n', shell: { UID: '7', EDITED: 'old', KOOKR_ENV_FILE_KEYS: 'UID,EDITED' } });
      expect(seen.EDITED).toBe('new');
    });

    it('leaves the settings of the restart script itself in place', () => {
      valuesSeenByServer({
        dotenv: 'KOOKR_POST_DEPLOY_SMOKE=0\n',
        shell: { KOOKR_POST_DEPLOY_SMOKE: '0', KOOKR_ENV_FILE_KEYS: 'KOOKR_POST_DEPLOY_SMOKE' },
        then: '[[ "$KOOKR_POST_DEPLOY_SMOKE" == 0 ]]',
      });
    });

    // The node stub records its last run, which here is the smoke suite.
    it.each([
      ['edited', 'KOOKR_API_TOKEN=new\n', 'script', 'new'],
      ['removed', 'OTHER=x\n', 'script', undefined],
      ['edited, under systemd, whose path is unchanged', 'KOOKR_API_TOKEN=new\n', 'systemd', 'old'],
    ])('checks the new server with the right API token: %s', (_case, dotenv, mode, expected) => {
      const seen = valuesSeenByServer({
        dotenv,
        shell: { KOOKR_API_TOKEN: 'old', KOOKR_ENV_FILE_KEYS: 'KOOKR_API_TOKEN' },
        then: `HEALTH_URL=http://x/api/health READY_URL=http://x/api/ready run_post_deploy_smoke ${mode}`,
      });
      expect(seen.KOOKR_SMOKE_TASKS_URL).toContain('/api/tasks');
      expect(seen.KOOKR_API_TOKEN).toBe(expected);
    });

    it('does not pass on the reason for this restart as the reason for the next one', () => {
      const seen = valuesSeenByServer({ dotenv: null, shell: { KOOKR_RESTART_INTENT_REASON: 'prod:update' } });
      expect('KOOKR_RESTART_INTENT_REASON' in seen).toBe(false);
    });
  });
});

describe('prod-restart post-restart checks', () => {
  function writeSuccessfulPostRestartCheckStubs(binDir: string): void {
    writeFileSync(
      join(binDir, 'codex'),
      `#!/usr/bin/env bash
if [[ "$1" == "--help" ]]; then
  echo "Usage: codex --plugin-dir <dir>"
  exit 0
fi
exit 1
`,
    );
    writeFileSync(
      join(binDir, 'curl'),
      `#!/usr/bin/env bash
# Minimal curl stub: succeed for -sf nags and for the readiness-gate probe
# shape curl -o BODY -w '%{http_code}' (issue #1721).
out=""
fmt=""
while [[ \$# -gt 0 ]]; do
  case "\$1" in
    -o) out="\$2"; shift 2 ;;
    -w) fmt="\$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [[ -n "\$out" ]]; then
  printf '%s\\n' '{"ready":true,"checks":{}}' > "\$out"
fi
if [[ "\$fmt" == '%{http_code}' ]]; then
  printf '200'
fi
exit 0
`,
    );
    chmodSync(join(binDir, 'codex'), 0o755);
    chmodSync(join(binDir, 'curl'), 0o755);
  }

  function writeDriftedRelayState(kookrDir: string, appDir: string): void {
    // The script computes APP_DIR via `pwd -P`, which resolves symlinks. On
    // macOS the tmpdir (/tmp) is a symlink to /private/tmp, so the raw mkdtemp
    // path written here would not equal the script's resolved APP_DIR and the
    // relay-drift node check (which compares resolve(state.cwd) === APP_DIR)
    // would silently report no drift. Resolve the path here so state.cwd matches
    // what `pwd -P` produces on both Linux and macOS.
    const resolvedAppDir = realpathSync(appDir);
    writeFileSync(
      join(kookrDir, 'relay.state.json'),
      `${JSON.stringify({
        schemaVersion: 'relay-lifecycle-state.v1',
        mode: 'detached',
        pid: 123,
        command: ['node', 'dist/relay/server.js'],
        cwd: resolvedAppDir,
        bindHost: '127.0.0.1',
        port: 8080,
        relayUrl: 'http://127.0.0.1:8080',
        stateDbPath: join(kookrDir, 'relay.sqlite'),
        logPath: join(kookrDir, 'relay.log'),
        startedAt: '2000-01-01T00:00:00.000Z',
      }, null, 2)}\n`,
    );
  }

  it('warns when a tracked relay predates the current build', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-prod-restart-'));
    try {
      const appDir = join(dir, 'app');
      const binDir = join(dir, 'bin');
      const kookrDir = join(dir, '.kookr');
      mkdirSync(join(appDir, 'dist', 'relay'), { recursive: true });
      mkdirSync(binDir);
      mkdirSync(kookrDir, { recursive: true });
      writeFileSync(join(appDir, 'dist', 'relay', 'server.js'), 'console.log("relay");\n');
      writeFileSync(join(appDir, 'dist', 'build-info.json'), '{}\n');
      writeSuccessfulPostRestartCheckStubs(binDir);
      writeDriftedRelayState(kookrDir, appDir);

      const result = spawnSync(
        'bash',
        [
          '-c',
          `KOOKR_PROD_RESTART_TEST_ONLY=1 source ${JSON.stringify(join(process.cwd(), 'scripts/prod-restart.sh'))}; run_post_restart_checks`,
        ],
        {
          cwd: appDir,
          env: {
            ...process.env,
            HOME: dir,
            PATH: `${binDir}:${process.env.PATH ?? ''}`,
            KOOKR_RESTART_RELAY: '',
          },
          encoding: 'utf8',
        },
      );

      expect(result.status).toBe(0);
      expect(result.stderr).toContain('WARN: relay process predates the current build');
      expect(result.stderr).toContain('http://127.0.0.1:8080');
      expect(result.stderr).toContain('KOOKR_RESTART_RELAY=1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('restarts the relay when automatic relay restart is enabled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-prod-restart-'));
    try {
      const appDir = join(dir, 'app');
      const binDir = join(dir, 'bin');
      const kookrDir = join(dir, '.kookr');
      const pnpmLog = join(dir, 'pnpm.log');
      mkdirSync(join(appDir, 'dist', 'relay'), { recursive: true });
      mkdirSync(binDir);
      mkdirSync(kookrDir, { recursive: true });
      writeFileSync(join(appDir, 'dist', 'relay', 'server.js'), 'console.log("relay");\n');
      writeFileSync(join(appDir, 'dist', 'build-info.json'), '{}\n');
      writeSuccessfulPostRestartCheckStubs(binDir);
      writeFileSync(
        join(binDir, 'pnpm'),
        `#!/usr/bin/env bash
printf 'args=%s\\n' "$*" > "${pnpmLog}"
printf 'KOOKR_DIR=%s\\n' "$KOOKR_DIR" >> "${pnpmLog}"
echo "Relay restarted by test stub"
exit 0
`,
      );
      chmodSync(join(binDir, 'pnpm'), 0o755);
      writeDriftedRelayState(kookrDir, appDir);

      const result = spawnSync(
        'bash',
        [
          '-c',
          `KOOKR_PROD_RESTART_TEST_ONLY=1 source ${JSON.stringify(join(process.cwd(), 'scripts/prod-restart.sh'))}; run_post_restart_checks`,
        ],
        {
          cwd: appDir,
          env: {
            ...process.env,
            HOME: dir,
            PATH: `${binDir}:${process.env.PATH ?? ''}`,
            KOOKR_RESTART_RELAY: '1',
          },
          encoding: 'utf8',
        },
      );

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Relay predates the current build; KOOKR_RESTART_RELAY=1 so restarting relay...');
      expect(result.stdout).toContain('Relay restarted by test stub');
      expect(result.stderr).not.toContain('may be serving stale code');
      expect(readFileSync(pnpmLog, 'utf8')).toContain('args=relay:restart');
      expect(readFileSync(pnpmLog, 'utf8')).toContain(`KOOKR_DIR=${kookrDir}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps restart successful when automatic relay restart fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-prod-restart-'));
    try {
      const appDir = join(dir, 'app');
      const binDir = join(dir, 'bin');
      const kookrDir = join(dir, '.kookr');
      mkdirSync(join(appDir, 'dist', 'relay'), { recursive: true });
      mkdirSync(binDir);
      mkdirSync(kookrDir, { recursive: true });
      writeFileSync(join(appDir, 'dist', 'relay', 'server.js'), 'console.log("relay");\n');
      writeFileSync(join(appDir, 'dist', 'build-info.json'), '{}\n');
      writeSuccessfulPostRestartCheckStubs(binDir);
      writeFileSync(
        join(binDir, 'pnpm'),
        `#!/usr/bin/env bash
echo "relay restart failed in test stub" >&2
exit 1
`,
      );
      chmodSync(join(binDir, 'pnpm'), 0o755);
      writeDriftedRelayState(kookrDir, appDir);

      const result = spawnSync(
        'bash',
        [
          '-c',
          `KOOKR_PROD_RESTART_TEST_ONLY=1 source ${JSON.stringify(join(process.cwd(), 'scripts/prod-restart.sh'))}; run_post_restart_checks`,
        ],
        {
          cwd: appDir,
          env: {
            ...process.env,
            HOME: dir,
            PATH: `${binDir}:${process.env.PATH ?? ''}`,
            KOOKR_RESTART_RELAY: '1',
          },
          encoding: 'utf8',
        },
      );

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Relay predates the current build; KOOKR_RESTART_RELAY=1 so restarting relay...');
      expect(result.stderr).toContain('relay restart failed in test stub');
      expect(result.stderr).toContain('WARN: relay restart failed after deploy');
      expect(result.stderr).toContain('the relay may still be serving stale code');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the top-level restart successful when automatic relay restart fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-prod-restart-'));
    try {
      const appDir = join(dir, 'app');
      const binDir = join(dir, 'bin');
      const kookrDir = join(dir, '.kookr-4999');
      mkdirSync(join(appDir, 'dist', 'relay'), { recursive: true });
      mkdirSync(binDir);
      mkdirSync(kookrDir, { recursive: true });
      writeFileSync(join(appDir, 'dist', 'relay', 'server.js'), 'console.log("relay");\n');
      writeFileSync(join(appDir, 'dist', 'build-info.json'), '{}\n');
      writeSuccessfulPostRestartCheckStubs(binDir);
      writeFileSync(
        join(binDir, 'systemctl'),
        `#!/usr/bin/env bash
if [[ "$1" == "--user" && "$2" == "is-active" && "$3" == "--quiet" && "$4" == "kookr.service" ]]; then
  exit 0
fi
if [[ "$1" == "--user" && "$2" == "restart" && "$3" == "kookr.service" ]]; then
  exit 0
fi
exit 1
`,
      );
      writeFileSync(
        join(binDir, 'pnpm'),
        `#!/usr/bin/env bash
echo "relay restart failed in top-level test stub" >&2
exit 1
`,
      );
      chmodSync(join(binDir, 'systemctl'), 0o755);
      chmodSync(join(binDir, 'pnpm'), 0o755);
      writeDriftedRelayState(kookrDir, appDir);

      const result = spawnSync('bash', [join(process.cwd(), 'scripts/prod-restart.sh')], {
        cwd: appDir,
        env: {
          ...process.env,
          HOME: dir,
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          KOOKR_PORT: '4999',
          KOOKR_RESTART_RELAY: '1',
          KOOKR_STARTUP_TIMEOUT_SECONDS: '2',
          KOOKR_STARTUP_CHECK_INTERVAL_SECONDS: '0',
          // This test exercises the relay-restart branch, not the post-deploy
          // smoke suite (issue #1592), which would fail against a stub server.
          KOOKR_POST_DEPLOY_SMOKE: '0',
        },
        encoding: 'utf8',
      });

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Kookr systemd service restarted successfully');
      expect(result.stdout).toContain('Relay predates the current build; KOOKR_RESTART_RELAY=1 so restarting relay...');
      expect(result.stderr).toContain('relay restart failed in top-level test stub');
      expect(result.stderr).toContain('WARN: relay restart failed after deploy');
      expect(result.stderr).toContain('the relay may still be serving stale code');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The --plugin-dir nag must probe the codex the server launches. The server
  // reads KOOKR_CODEX_BIN from its environment, then from ${APP_DIR}/.env; the
  // restart shell never loads that .env, so probing the shell alone checked a
  // stock `codex` on PATH and warned on every deploy while prod ran the fork.
  describe('codex --plugin-dir probe', () => {
    const PLUGIN_DIR_WARN = 'does not advertise --plugin-dir';

    function runCodexProbe(opts: {
      mode?: 'systemd';
      dotenvBin?: 'fork' | 'stock';
      systemdEnvBin?: 'fork' | 'stock';
      shellBin?: 'fork' | 'stock';
    }): { status: number | null; stderr: string; stockBin: string } {
      const dir = mkdtempSync(join(tmpdir(), 'kookr-prod-restart-codex-'));
      try {
        const appDir = join(dir, 'app');
        const binDir = join(dir, 'bin');
        const stubDir = join(dir, 'stubs');
        for (const d of [appDir, binDir, stubDir, join(dir, '.kookr')]) mkdirSync(d, { recursive: true });
        writeSuccessfulPostRestartCheckStubs(binDir);
        // The systemd path reads the live unit's /proc/<MainPID>/environ when it
        // can (issue #3413); stub systemctl to report no live MainPID so these
        // fixtures deterministically exercise the EnvironmentFile fallback and
        // never read a real running kookr.service on the dev box.
        if (opts.mode === 'systemd') {
          writeFileSync(
            join(binDir, 'systemctl'),
            `#!/usr/bin/env bash\n[[ "$*" == *MainPID* ]] && echo 0\nexit 0\n`,
          );
          chmodSync(join(binDir, 'systemctl'), 0o755);
        }
        const stub = (name: string, help: string): string => {
          const path = join(stubDir, name);
          writeFileSync(path, `#!/usr/bin/env bash\n[[ "$1" == "--help" ]] && { echo ${JSON.stringify(help)}; exit 0; }\nexit 1\n`);
          chmodSync(path, 0o755);
          return path;
        };
        const bins = {
          fork: stub('codex-fork', 'Usage: codex --plugin-dir <dir>'),
          stock: stub('codex-stock', 'Usage: codex --model <name>'),
        };
        // The first `codex` on PATH is a stock build, as on the real host.
        writeFileSync(join(binDir, 'codex'), readFileSync(bins.stock));
        chmodSync(join(binDir, 'codex'), 0o755);
        if (opts.dotenvBin) writeFileSync(join(appDir, '.env'), `KOOKR_CODEX_BIN=${bins[opts.dotenvBin]}\n`);
        if (opts.systemdEnvBin) {
          mkdirSync(join(dir, '.config', 'kookr'), { recursive: true });
          writeFileSync(join(dir, '.config', 'kookr', 'kookr.env'), `KOOKR_CODEX_BIN=${bins[opts.systemdEnvBin]}\n`);
        }

        const { KOOKR_CODEX_BIN: _ambient, ...baseEnv } = process.env;
        const result = spawnSync(
          'bash',
          [
            '-c',
            `KOOKR_PROD_RESTART_TEST_ONLY=1 source ${JSON.stringify(join(process.cwd(), 'scripts/prod-restart.sh'))}; run_post_restart_checks ${opts.mode ?? ''}`,
          ],
          {
            cwd: appDir,
            env: {
              ...baseEnv,
              HOME: dir,
              PATH: `${binDir}:${process.env.PATH ?? ''}`,
              KOOKR_RESTART_RELAY: '',
              ...(opts.shellBin ? { KOOKR_CODEX_BIN: bins[opts.shellBin] } : {}),
            },
            encoding: 'utf8',
          },
        );
        return { status: result.status, stderr: result.stderr, stockBin: bins.stock };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it('does not warn when the server .env points at the fork and PATH has a stock codex', () => {
      const result = runCodexProbe({ dotenvBin: 'fork' });
      expect(result.status).toBe(0);
      expect(result.stderr).not.toContain(PLUGIN_DIR_WARN);
    });

    it('warns and names the binary when the server .env points at a stock codex', () => {
      const result = runCodexProbe({ dotenvBin: 'stock' });
      expect(result.status).toBe(0);
      expect(result.stderr).toContain(`the server's codex (${result.stockBin}) ${PLUGIN_DIR_WARN}`);
    });

    it('under systemd without a live MainPID, falls back to the unit EnvironmentFile', () => {
      // systemctl reports MainPID=0 (stubbed), so there is no /proc/<pid>/environ
      // to read and the probe uses the EnvironmentFile + .env approximation,
      // ignoring the restart shell's value. (#3413 fallback path)
      const result = runCodexProbe({ mode: 'systemd', systemdEnvBin: 'fork', dotenvBin: 'stock', shellBin: 'stock' });
      expect(result.status).toBe(0);
      expect(result.stderr).not.toContain(PLUGIN_DIR_WARN);
    });
  });

  // Reading the live unit's /proc/<MainPID>/environ (issue #3413, items 1 & 2)
  // is Linux + systemd specific, so these run only where /proc exists. They
  // spawn a long-lived holder process with a controlled environment to stand in
  // for the running server, and a `systemctl` stub that reports its PID.
  const describeProcEnviron = process.platform === 'linux' ? describe : describe.skip;
  describeProcEnviron('codex --plugin-dir probe under systemd reads /proc/<MainPID>/environ', () => {
    const PLUGIN_DIR_WARN = 'does not advertise --plugin-dir';

    function stub(path: string, help: string): void {
      writeFileSync(path, `#!/usr/bin/env bash\n[[ "$1" == "--help" ]] && { echo ${JSON.stringify(help)}; exit 0; }\nexit 1\n`);
      chmodSync(path, 0o755);
    }

    function waitForEnviron(pid: number): void {
      const deadline = Date.now() + 5_000;
      const idle = new Int32Array(new SharedArrayBuffer(4));
      while (Date.now() < deadline) {
        try {
          if (readFileSync(`/proc/${pid}/environ`, 'utf8').includes('PATH=')) return;
        } catch {
          /* not exec'd yet */
        }
        Atomics.wait(idle, 0, 0, 10); // 10ms between polls so we do not pin a core
      }
      throw new Error(`/proc/${pid}/environ never became readable for pid ${pid}`);
    }

    // Runs run_post_restart_checks with the systemd path pointed, via a
    // systemctl stub, at a holder process whose /proc/<pid>/environ carries the
    // given PATH and (optionally) KOOKR_CODEX_BIN.
    function runWithServerEnviron(serverEnv: { PATH: string; KOOKR_CODEX_BIN?: string }): {
      status: number | null;
      stderr: string;
    } {
      const dir = mkdtempSync(join(tmpdir(), 'kookr-prod-restart-environ-'));
      const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], {
        env: serverEnv,
        stdio: 'ignore',
      });
      try {
        if (holder.pid == null) throw new Error('failed to spawn holder process');
        waitForEnviron(holder.pid);
        const appDir = join(dir, 'app');
        const shellBinDir = join(dir, 'shell-bin');
        for (const d of [appDir, shellBinDir, join(dir, '.kookr')]) mkdirSync(d, { recursive: true });
        writeSuccessfulPostRestartCheckStubs(shellBinDir); // writes curl + a FORK codex
        // writeSuccessfulPostRestartCheckStubs' codex advertises --plugin-dir, so
        // overwrite it with a STOCK codex: now a probe that wrongly resolved on
        // this restart shell's PATH would find a stock codex and WARN, so items 1
        // and 2 genuinely fail if the /proc-environ server-PATH resolution breaks.
        stub(join(shellBinDir, 'codex'), 'Usage: codex --model <name>');
        writeFileSync(
          join(shellBinDir, 'systemctl'),
          `#!/usr/bin/env bash\n[[ "$*" == *MainPID* ]] && echo ${holder.pid}\nexit 0\n`,
        );
        chmodSync(join(shellBinDir, 'systemctl'), 0o755);

        const { KOOKR_CODEX_BIN: _ambient, ...baseEnv } = process.env;
        const result = spawnSync(
          'bash',
          [
            '-c',
            `KOOKR_PROD_RESTART_TEST_ONLY=1 source ${JSON.stringify(join(process.cwd(), 'scripts/prod-restart.sh'))}; run_post_restart_checks systemd`,
          ],
          {
            cwd: appDir,
            env: {
              ...baseEnv,
              HOME: dir,
              // A stock `codex` comes first on the RESTART shell's PATH; a probe
              // that leaked onto this PATH would warn.
              PATH: `${shellBinDir}:${process.env.PATH ?? ''}`,
              KOOKR_RESTART_RELAY: '',
            },
            encoding: 'utf8',
          },
        );
        return { status: result.status, stderr: result.stderr };
      } finally {
        holder.kill('SIGKILL');
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it('item 1: resolves a bare codex on the server process PATH, not the restart shell PATH', () => {
      // No KOOKR_CODEX_BIN anywhere; the fork is only on the server's PATH, a
      // stock codex is first on the restart shell's PATH.
      const dir = mkdtempSync(join(tmpdir(), 'kookr-server-fork-bin-'));
      try {
        stub(join(dir, 'codex'), 'Usage: codex --plugin-dir <dir>'); // fork
        const result = runWithServerEnviron({ PATH: dir });
        expect(result.status).toBe(0);
        expect(result.stderr).not.toContain(PLUGIN_DIR_WARN);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('item 2: honors KOOKR_CODEX_BIN injected into the server environment (import-environment)', () => {
      // The server's environ names the fork directly (as after
      // `systemctl --user import-environment`); its PATH holds only a stock
      // codex. The probe must use the environ value, not the PATH stock.
      const dir = mkdtempSync(join(tmpdir(), 'kookr-server-env-bin-'));
      try {
        const forkPath = join(dir, 'codex-fork');
        stub(forkPath, 'Usage: codex --plugin-dir <dir>');
        stub(join(dir, 'codex'), 'Usage: codex --model <name>'); // stock on server PATH
        const result = runWithServerEnviron({ PATH: dir, KOOKR_CODEX_BIN: forkPath });
        expect(result.status).toBe(0);
        expect(result.stderr).not.toContain(PLUGIN_DIR_WARN);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('warns when the server environment resolves a stock codex', () => {
      // Regression guard: the warning still fires for a genuinely stock server
      // binary, so these changes do not silence it.
      const dir = mkdtempSync(join(tmpdir(), 'kookr-server-stock-bin-'));
      try {
        stub(join(dir, 'codex'), 'Usage: codex --model <name>'); // stock fork-less
        const result = runWithServerEnviron({ PATH: dir });
        expect(result.status).toBe(0);
        expect(result.stderr).toContain(PLUGIN_DIR_WARN);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe('prod-restart wait_for_health bounded readiness gate (issue #1553 / #1721)', () => {
  it('fails at the deadline instead of wedging when /api/ready hangs', async () => {
    // A TCP server that accepts connections and never responds — the exact
    // shape of the hung probe that wedged deploys on 2026-07-26. The
    // deadline check only runs between curls, so without --max-time one
    // hanging curl defeats STARTUP_TIMEOUT_SECONDS entirely.
    const sockets: Socket[] = [];
    const server = createNetServer((socket) => { sockets.push(socket); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const dir = mkdtempSync(join(tmpdir(), 'kookr-prod-restart-'));
    try {
      const pidFile = join(dir, 'server.pid');
      const startedMs = Date.now();
      const result = spawnSync(
        'bash',
        ['-c', [
          `KOOKR_PROD_RESTART_TEST_ONLY=1 source ${JSON.stringify(join(process.cwd(), 'scripts/prod-restart.sh'))}`,
          `PID_FILE=${JSON.stringify(pidFile)}`,
          'LOG_FILE=/dev/null',
          'echo $$ > "$PID_FILE"',
          'wait_for_health',
        ].join('; ')],
        {
          env: {
            ...process.env,
            KOOKR_READY_URL: `http://127.0.0.1:${port}/api/ready`,
            // Point M1 health at the same hung listener so the test does not
            // probe a live prod port and so RESTART_T0 timing stays hermetic.
            KOOKR_HEALTH_URL: `http://127.0.0.1:${port}/api/health`,
            KOOKR_STARTUP_TIMEOUT_SECONDS: '3',
            KOOKR_STARTUP_CHECK_INTERVAL_SECONDS: '0',
            KOOKR_HEALTH_CURL_MAX_TIME_SECONDS: '1',
          },
          encoding: 'utf8',
          // Without the per-curl bound the gate hangs forever; this kill
          // deadline is what would fail the test in that regression.
          timeout: 20_000,
        },
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('Health check failed after 3s');
      expect(Date.now() - startedMs).toBeLessThan(15_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);

  it('waits through startup-in-progress 503 then succeeds on ready 200 (issue #1721)', async () => {
    // Simulates listen-early boot: first probes return 503 with
    // startup-in-progress, then 200 once deferred recovery finishes.
    // Must use async spawn (not spawnSync): a sync child blocks the Node
    // event loop, so this HTTP stub cannot answer curl and the probe times out.
    let hits = 0;
    const server = createServer((_req, res) => {
      hits += 1;
      if (hits < 3) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ready: false,
          checks: {
            startup: {
              critical: true,
              ready: false,
              status: 'recovering',
              reason: 'startup-in-progress',
              detail: 'session reattach',
            },
          },
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ready: true, checks: { startup: { critical: true, ready: true, status: 'ready' } } }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const dir = mkdtempSync(join(tmpdir(), 'kookr-prod-restart-'));
    try {
      const pidFile = join(dir, 'server.pid');
      const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(
          'bash',
          ['-c', [
            `KOOKR_PROD_RESTART_TEST_ONLY=1 source ${JSON.stringify(join(process.cwd(), 'scripts/prod-restart.sh'))}`,
            `PID_FILE=${JSON.stringify(pidFile)}`,
            'LOG_FILE=/dev/null',
            'echo $$ > "$PID_FILE"',
            'wait_for_health',
          ].join('; ')],
          {
            env: {
              ...process.env,
              KOOKR_READY_URL: `http://127.0.0.1:${port}/api/ready`,
              // Same stub answers health+ready so M1 does not hit live prod.
              KOOKR_HEALTH_URL: `http://127.0.0.1:${port}/api/health`,
              KOOKR_STARTUP_TIMEOUT_SECONDS: '10',
              KOOKR_STARTUP_CHECK_INTERVAL_SECONDS: '0',
              KOOKR_HEALTH_CURL_MAX_TIME_SECONDS: '2',
            },
          },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
        child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('wait_for_health test timed out'));
        }, 15_000);
        child.on('close', (status) => {
          clearTimeout(timer);
          resolve({ status, stdout, stderr });
        });
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Kookr prod restarted successfully');
      // Health + ready probes share the stub; require enough hits for 503→200.
      expect(hits).toBeGreaterThanOrEqual(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20_000);

  it('defaults KOOKR_STARTUP_TIMEOUT_SECONDS to 1800 (issue #1721)', () => {
    const result = spawnSync(
      'bash',
      ['-c', [
        'unset KOOKR_STARTUP_TIMEOUT_SECONDS',
        `KOOKR_PROD_RESTART_TEST_ONLY=1 source ${JSON.stringify(join(process.cwd(), 'scripts/prod-restart.sh'))}`,
        'printf "%s\\n" "$STARTUP_TIMEOUT_SECONDS"',
      ].join('; ')],
      { encoding: 'utf8' },
    );
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('1800');
  });
});

describe('prod-restart systemd delegation', () => {
  it('delegates to systemctl when the user unit is active', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-prod-restart-'));
    try {
      const binDir = join(dir, 'bin');
      const configDir = join(dir, '.config', 'kookr');
      const systemctlLog = join(dir, 'systemctl.log');
      const curlLog = join(dir, 'curl.log');
      mkdirSync(binDir);
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, 'kookr.env'), 'KOOKR_PORT=4999\n');

      writeFileSync(
        join(binDir, 'systemctl'),
        `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${systemctlLog}"
if [[ "$1" == "--user" && "$2" == "is-active" && "$3" == "--quiet" && "$4" == "kookr.service" ]]; then
  exit 0
fi
if [[ "$1" == "--user" && "$2" == "restart" && "$3" == "kookr.service" ]]; then
  exit 0
fi
exit 1
`,
      );
      writeFileSync(
        join(binDir, 'curl'),
        `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${curlLog}"
# Support the readiness-gate probe shape (issue #1721): curl -o BODY -w '%{http_code}'.
out=""
fmt=""
while [[ \$# -gt 0 ]]; do
  case "\$1" in
    -o) out="\$2"; shift 2 ;;
    -w) fmt="\$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [[ -n "\$out" ]]; then
  printf '%s\\n' '{"ready":true,"checks":{}}' > "\$out"
fi
if [[ "\$fmt" == '%{http_code}' ]]; then
  printf '200'
fi
exit 0
`,
      );
      chmodSync(join(binDir, 'systemctl'), 0o755);
      chmodSync(join(binDir, 'curl'), 0o755);

      const result = spawnSync('bash', ['scripts/prod-restart.sh'], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          HOME: dir,
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          KOOKR_STARTUP_TIMEOUT_SECONDS: '2',
          KOOKR_STARTUP_CHECK_INTERVAL_SECONDS: '0',
          // Isolate the systemd-delegation assertions from the post-deploy smoke
          // suite (issue #1592), which has its own dedicated coverage below.
          KOOKR_POST_DEPLOY_SMOKE: '0',
        },
        encoding: 'utf8',
      });

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        'systemd user unit kookr.service is active; delegating restart to systemctl --user restart kookr.service',
      );
      expect(result.stdout).toContain('Kookr systemd service restarted successfully');
      expect(readFileSync(systemctlLog, 'utf8')).toContain('--user is-active --quiet kookr.service');
      expect(readFileSync(systemctlLog, 'utf8')).toContain('--user restart kookr.service');
      // Deploy gate probes /api/ready (issue #1721); post-restart nag also hits ready.
      expect(readFileSync(curlLog, 'utf8')).toContain('http://127.0.0.1:4999/api/ready');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('treats an inactive user unit as script-managed fallback', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-prod-restart-'));
    try {
      const binDir = join(dir, 'bin');
      const systemctlLog = join(dir, 'systemctl.log');
      mkdirSync(binDir);

      writeFileSync(
        join(binDir, 'systemctl'),
        `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${systemctlLog}"
if [[ "$1" == "--user" && "$2" == "is-active" && "$3" == "--quiet" && "$4" == "kookr.service" ]]; then
  exit 3
fi
if [[ "$1" == "--user" && "$2" == "restart" ]]; then
  exit 9
fi
exit 1
`,
      );
      chmodSync(join(binDir, 'systemctl'), 0o755);

      const result = spawnSync(
        'bash',
        ['-c', 'KOOKR_PROD_RESTART_TEST_ONLY=1 source scripts/prod-restart.sh; if systemd_unit_active; then echo active; else echo inactive; fi'],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            HOME: dir,
            PATH: `${binDir}:${process.env.PATH ?? ''}`,
          },
          encoding: 'utf8',
        },
      );

      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe('inactive');
      expect(readFileSync(systemctlLog, 'utf8')).toContain('--user is-active --quiet kookr.service');
      expect(readFileSync(systemctlLog, 'utf8')).not.toContain('--user restart kookr.service');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('prod-restart phase timings (fast-prod-restart P1)', () => {
  it('documents listen-early rather than listen-only-after-full-recovery', () => {
    const script = readFileSync('scripts/prod-restart.sh', 'utf8');
    expect(script).toMatch(/Listen-early already landed/i);
    expect(script).not.toMatch(/binds its listener only after\s*\n\s*# full recovery/i);
    // Early poll default ≤ 200ms (R4).
    expect(script).toMatch(/KOOKR_STARTUP_CHECK_INTERVAL_SECONDS:-0\.2/);
  });

  it('print_restart_phase_timings reports phases and dominant line', () => {
    const result = spawnSync(
      'bash',
      [
        '-c',
        [
          'KOOKR_PROD_RESTART_TEST_ONLY=1 source scripts/prod-restart.sh',
          // port_free=2, m1=5, m2=40, smoke=45, total=45 → dominant M2-ready (35s)
          'print_restart_phase_timings 2 5 40 45 45',
        ].join('; '),
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
      },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/Restart phase timings:/);
    expect(result.stdout).toMatch(/M1 first \/api\/health/);
    expect(result.stdout).toMatch(/M2 deploy-ready/);
    expect(result.stdout).toMatch(/dominant phase: M2-ready/);
  });

  it('print_restart_phase_timings reports apiBlackoutSeconds and WARN when >5s (issue #1972)', () => {
    // port_free=1, m1=10 → blackout 9.0s > 5s SLO
    const result = spawnSync(
      'bash',
      [
        '-c',
        [
          'KOOKR_PROD_RESTART_TEST_ONLY=1 source scripts/prod-restart.sh',
          'print_restart_phase_timings 1 10 12 13 13',
        ].join('; '),
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
      },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/apiBlackoutSeconds:\s+9\.0s/);
    expect(result.stderr).toMatch(/WARN: API blackout 9\.0s exceeds 5s SLO/);
  });

  it('print_restart_phase_timings does not WARN when blackout ≤5s (issue #1972)', () => {
    // port_free=2, m1=5 → blackout 3.0s
    const result = spawnSync(
      'bash',
      [
        '-c',
        [
          'KOOKR_PROD_RESTART_TEST_ONLY=1 source scripts/prod-restart.sh',
          'print_restart_phase_timings 2 5 40 45 45',
        ].join('; '),
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
      },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/apiBlackoutSeconds:\s+3\.0s/);
    expect(result.stderr).not.toMatch(/WARN: API blackout/);
  });

  it('write_last_restart_metrics writes last-restart-metrics.json (issue #1973)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-restart-metrics-'));
    try {
      const result = spawnSync(
        'bash',
        [
          '-c',
          [
            'KOOKR_PROD_RESTART_TEST_ONLY=1 source scripts/prod-restart.sh',
            `KOOKR_DIR=${JSON.stringify(dir)}`,
            'PORT=4800',
            'write_last_restart_metrics 2 5 40 45 45 script',
          ].join('; '),
        ],
        {
          cwd: process.cwd(),
          encoding: 'utf8',
        },
      );
      expect(result.status).toBe(0);
      const metricsPath = join(dir, 'last-restart-metrics.json');
      const metrics = JSON.parse(readFileSync(metricsPath, 'utf8')) as {
        apiBlackoutSeconds: number;
        m1Seconds: number;
        m2Seconds: number;
        dominantPhase: string;
        path: string;
      };
      expect(metrics.apiBlackoutSeconds).toBe(3);
      expect(metrics.m1Seconds).toBe(5);
      expect(metrics.m2Seconds).toBe(40);
      expect(metrics.dominantPhase).toBe('M2-ready');
      expect(metrics.path).toBe('script');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('prod-restart pre-stop drain (issue #1971)', () => {
  it('main flow calls enter_drain_before_stop before stop_existing_server', () => {
    const script = readFileSync('scripts/prod-restart.sh', 'utf8');
    expect(script).toMatch(/enter_drain_before_stop/);
    expect(script).toMatch(/KOOKR_RESTART_SKIP_DRAIN/);
    // Ordering: drain before stop on the script path (not only a comment).
    const drainIdx = script.lastIndexOf('enter_drain_before_stop');
    const stopIdx = script.lastIndexOf('stop_existing_server');
    expect(drainIdx).toBeGreaterThan(-1);
    expect(stopIdx).toBeGreaterThan(-1);
    expect(drainIdx).toBeLessThan(stopIdx);
  });

  it('enter_drain_before_stop POSTs /api/admin/drain before continuing (mocked curl)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-drain-order-'));
    try {
      const binDir = join(dir, 'bin');
      const kookrDir = join(dir, 'kookr-state');
      mkdirSync(binDir);
      mkdirSync(kookrDir);
      const curlLog = join(dir, 'curl.log');
      // curl stub: record argv, print 200 so drain reports success.
      writeFileSync(
        join(binDir, 'curl'),
        `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(curlLog)}
# emit http_code for -w '%{http_code}'
printf '200'
`,
      );
      chmodSync(join(binDir, 'curl'), 0o755);

      const result = spawnSync(
        'bash',
        [
          '-c',
          [
            'KOOKR_PROD_RESTART_TEST_ONLY=1 source scripts/prod-restart.sh',
            'PORT=4800',
            `KOOKR_DIR=${JSON.stringify(kookrDir)}`,
            'enter_drain_before_stop',
          ].join('; '),
        ],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ''}`,
          },
          encoding: 'utf8',
        },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/Drain mode ON \(HTTP 200\)/);
      expect(result.stdout).toMatch(/Wrote server-restarting marker/);
      const log = readFileSync(curlLog, 'utf8');
      expect(log).toMatch(/-X POST/);
      expect(log).toMatch(/http:\/\/127\.0\.0\.1:4800\/api\/admin\/drain/);
      expect(log).toMatch(/--max-time/);
      // Issue #1983: marker must land before/with drain so schedule UI can
      // surface server_restarting distinct from generic operator drain.
      const marker = JSON.parse(readFileSync(join(kookrDir, 'server-restarting.json'), 'utf8')) as {
        schemaVersion: string;
        reason: string;
        source?: string;
      };
      expect(marker.schemaVersion).toBe('server-restarting.v1');
      expect(marker.reason).toBe('server_restarting');
      expect(marker.source).toBe('prod-restart');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enter_drain_before_stop is a no-op when KOOKR_RESTART_SKIP_DRAIN=1', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-drain-skip-'));
    try {
      const binDir = join(dir, 'bin');
      mkdirSync(binDir);
      const curlLog = join(dir, 'curl.log');
      writeFileSync(
        join(binDir, 'curl'),
        `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(curlLog)}
printf '200'
`,
      );
      chmodSync(join(binDir, 'curl'), 0o755);

      const result = spawnSync(
        'bash',
        [
          '-c',
          [
            'KOOKR_PROD_RESTART_TEST_ONLY=1 source scripts/prod-restart.sh',
            'KOOKR_RESTART_SKIP_DRAIN=1 enter_drain_before_stop',
          ].join('; '),
        ],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ''}`,
            KOOKR_RESTART_SKIP_DRAIN: '1',
          },
          encoding: 'utf8',
        },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/Skipping pre-stop drain/);
      expect(() => readFileSync(curlLog, 'utf8')).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enter_drain_before_stop continues restart when curl fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-drain-fail-'));
    try {
      const binDir = join(dir, 'bin');
      const kookrDir = join(dir, 'kookr-state');
      mkdirSync(binDir);
      mkdirSync(kookrDir);
      writeFileSync(
        join(binDir, 'curl'),
        `#!/usr/bin/env bash
exit 7
`,
      );
      chmodSync(join(binDir, 'curl'), 0o755);

      const result = spawnSync(
        'bash',
        [
          '-c',
          [
            'KOOKR_PROD_RESTART_TEST_ONLY=1 source scripts/prod-restart.sh',
            'PORT=4800',
            `KOOKR_DIR=${JSON.stringify(kookrDir)}`,
            'enter_drain_before_stop',
            'echo CONTINUE_OK',
          ].join('; '),
        ],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ''}`,
          },
          encoding: 'utf8',
        },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/Pre-stop drain skipped\/failed/);
      expect(result.stdout).toMatch(/CONTINUE_OK/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('prod-restart waits for single-writer lock release (issue #2501)', () => {
  it('stop_existing_server waits for ~/.kookr/server.pid to clear', () => {
    const script = readFileSync('scripts/prod-restart.sh', 'utf8');
    expect(script).toMatch(/wait_for_writer_lock_clear/);
    expect(script).toMatch(/stop_existing_server[\s\S]*wait_for_writer_lock_clear/);
  });

  it('returns immediately when no server.pid exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-prod-restart-'));
    try {
      const kookrDir = join(dir, '.kookr');
      mkdirSync(kookrDir, { recursive: true });
      const result = spawnSync(
        'bash',
        ['-c', [
          `KOOKR_PROD_RESTART_TEST_ONLY=1 source ${JSON.stringify(join(process.cwd(), 'scripts/prod-restart.sh'))}`,
          `KOOKR_DIR=${JSON.stringify(kookrDir)}`,
          'wait_for_writer_lock_clear 2',
          'echo LOCK_CLEAR',
        ].join('; ')],
        { encoding: 'utf8' },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('LOCK_CLEAR');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns immediately when server.pid names a dead pid', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-prod-restart-'));
    try {
      const kookrDir = join(dir, '.kookr');
      mkdirSync(kookrDir, { recursive: true });
      writeFileSync(join(kookrDir, 'server.pid'), '999999999\n');
      const result = spawnSync(
        'bash',
        ['-c', [
          `KOOKR_PROD_RESTART_TEST_ONLY=1 source ${JSON.stringify(join(process.cwd(), 'scripts/prod-restart.sh'))}`,
          `KOOKR_DIR=${JSON.stringify(kookrDir)}`,
          'wait_for_writer_lock_clear 2',
          'echo LOCK_CLEAR',
        ].join('; ')],
        { encoding: 'utf8' },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('LOCK_CLEAR');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses the PID from the versioned two-line lock shape', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-prod-restart-'));
    try {
      const kookrDir = join(dir, '.kookr');
      mkdirSync(kookrDir, { recursive: true });
      writeFileSync(join(kookrDir, 'server.pid'), `424242\n${JSON.stringify({
        version: 2,
        pid: 424242,
        processStartTimeMs: 1_765_000_000_123,
        acquisitionId: 'test-acquisition',
      })}\n`);
      const result = spawnSync(
        'bash',
        ['-c', [
          `KOOKR_PROD_RESTART_TEST_ONLY=1 source ${JSON.stringify(join(process.cwd(), 'scripts/prod-restart.sh'))}`,
          `KOOKR_DIR=${JSON.stringify(kookrDir)}`,
          'writer_lock_holder_pid',
        ].join('; ')],
        { encoding: 'utf8' },
      );
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe('424242');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('waits for a matching live process identity in the versioned lock shape', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-prod-restart-'));
    const holder = spawn('sleep', ['30'], { stdio: 'ignore' });
    const holderPid = holder.pid;
    expect(holderPid).toBeDefined();
    let waiter: ReturnType<typeof spawn> | undefined;
    try {
      const kookrDir = join(dir, '.kookr');
      mkdirSync(kookrDir, { recursive: true });
      const psResult = spawnSync('ps', ['-p', String(holderPid), '-o', 'lstart='], { encoding: 'utf8' });
      const processStartTimeMs = Date.parse(psResult.stdout.trim());
      expect(Number.isFinite(processStartTimeMs)).toBe(true);
      writeFileSync(join(kookrDir, 'server.pid'), `${holderPid}\n${JSON.stringify({
        version: 2,
        pid: holderPid,
        processStartTimeMs,
        acquisitionId: 'live-acquisition',
      })}\n`);
      waiter = spawn(
        'bash',
        ['-c', [
          `KOOKR_PROD_RESTART_TEST_ONLY=1 source ${JSON.stringify(join(process.cwd(), 'scripts/prod-restart.sh'))}`,
          `KOOKR_DIR=${JSON.stringify(kookrDir)}`,
          'wait_for_writer_lock_clear 5',
          'echo LOCK_CLEAR',
        ].join('; ')],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      waiter.stdout.on('data', (chunk) => { stdout += String(chunk); });
      waiter.stderr.on('data', (chunk) => { stderr += String(chunk); });
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`waiter did not observe holder: ${stdout}${stderr}`)), 5_000);
        const onData = (): void => {
          if (!/Waiting for .*server\.pid holder/.test(stdout)) return;
          clearTimeout(timeout);
          waiter?.stdout.off('data', onData);
          resolve();
        };
        waiter?.stdout.on('data', onData);
        onData();
      });
      holder.kill('SIGKILL');
      const status = await new Promise<number | null>((resolve) => waiter?.once('close', resolve));
      expect(status, stderr).toBe(0);
      expect(stdout).toMatch(/Waiting for .*server\.pid holder/);
      expect(stdout).toContain('Single-writer lock released');
      expect(stdout).toContain('LOCK_CLEAR');
    } finally {
      holder.kill('SIGKILL');
      waiter?.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not wait on a live recycled PID with a different recorded identity', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-prod-restart-'));
    try {
      const kookrDir = join(dir, '.kookr');
      mkdirSync(kookrDir, { recursive: true });
      writeFileSync(join(kookrDir, 'server.pid'), `${process.pid}\n${JSON.stringify({
        version: 2,
        pid: process.pid,
        processStartTimeMs: 1,
        acquisitionId: 'stale-acquisition',
      })}\n`);
      const result = spawnSync(
        'bash',
        ['-c', [
          `KOOKR_PROD_RESTART_TEST_ONLY=1 source ${JSON.stringify(join(process.cwd(), 'scripts/prod-restart.sh'))}`,
          `KOOKR_DIR=${JSON.stringify(kookrDir)}`,
          'wait_for_writer_lock_clear 2',
          'echo LOCK_CLEAR',
        ].join('; ')],
        { encoding: 'utf8' },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('LOCK_CLEAR\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps malformed lock metadata fail-closed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-prod-restart-'));
    try {
      const kookrDir = join(dir, '.kookr');
      mkdirSync(kookrDir, { recursive: true });
      writeFileSync(join(kookrDir, 'server.pid'), `${process.pid}\n{"version":2,"pid":`);
      const result = spawnSync(
        'bash',
        ['-c', [
          `KOOKR_PROD_RESTART_TEST_ONLY=1 source ${JSON.stringify(join(process.cwd(), 'scripts/prod-restart.sh'))}`,
          `KOOKR_DIR=${JSON.stringify(kookrDir)}`,
          'if writer_lock_is_clear; then echo CLEAR; else echo BLOCKED; fi',
        ].join('; ')],
        { encoding: 'utf8' },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('BLOCKED\n');
      expect(readFileSync(join(kookrDir, 'server.pid'), 'utf8')).toBe(`${process.pid}\n{"version":2,"pid":`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('waits for a short-lived lock holder to exit without signaling it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-prod-restart-'));
    const holder = spawn('sleep', ['0.4'], { stdio: 'ignore' });
    const holderPid = holder.pid;
    expect(holderPid).toBeDefined();
    try {
      const kookrDir = join(dir, '.kookr');
      mkdirSync(kookrDir, { recursive: true });
      writeFileSync(join(kookrDir, 'server.pid'), `${holderPid}\n`);
      const result = spawnSync(
        'bash',
        ['-c', [
          `KOOKR_PROD_RESTART_TEST_ONLY=1 source ${JSON.stringify(join(process.cwd(), 'scripts/prod-restart.sh'))}`,
          `KOOKR_DIR=${JSON.stringify(kookrDir)}`,
          'wait_for_writer_lock_clear 5',
          'echo LOCK_CLEAR',
        ].join('; ')],
        { encoding: 'utf8', timeout: 10_000 },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/Waiting for .*server\.pid holder/);
      expect(result.stdout).toContain('Single-writer lock released');
      expect(result.stdout).toContain('LOCK_CLEAR');
      expect(result.stdout).not.toMatch(/terminate_pids|Force-killing|SIGTERM|SIGKILL/);
      // The helper must not have killed the child; sleep exits on its own.
      expect(result.stdout).not.toMatch(/WARN: .*live pid/);
    } finally {
      holder.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('prod-restart integration train supervision (issue #3796)', () => {
  // A temp app checkout whose origin/main does or does not carry the delivery
  // gate config, and a stub train command that records how it was called. The
  // real train is never started.
  function runSupervise(opts: {
    config: string | null;
    stubExit?: number;
    extraEnv?: Record<string, string>;
    useStub?: boolean;
  }): { status: number | null; stdout: string; stderr: string; calls: string[]; appDir: string; home: string } {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-prod-train-'));
    try {
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t.invalid',
        GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
      };
      for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete gitEnv[name];
      const git = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });
      const origin = join(dir, 'origin.git');
      const appDir = join(dir, 'app');
      mkdirSync(origin);
      git(origin, 'init', '--bare', '-q', '--initial-branch=main');
      git(dir, 'clone', '-q', origin, appDir);
      git(appDir, 'checkout', '-q', '-b', 'main');
      writeFileSync(join(appDir, 'README.md'), 'x\n');
      if (opts.config !== null) {
        mkdirSync(join(appDir, '.kookr'));
        writeFileSync(join(appDir, '.kookr/delivery-gate.json'), opts.config);
      }
      // The deployed checkout carries its own delivery-gate reader.
      mkdirSync(join(appDir, 'scripts/lib'), { recursive: true });
      writeFileSync(join(appDir, 'scripts/lib/delivery-gate.sh'), readFileSync('scripts/lib/delivery-gate.sh', 'utf8'));
      git(appDir, 'add', '-A');
      git(appDir, 'commit', '-q', '-m', 'base');
      git(appDir, 'push', '-q', 'origin', 'main');
      git(appDir, 'fetch', '-q', 'origin');

      const record = join(dir, 'train-calls.txt');
      const stub = join(dir, 'train-stub');
      writeFileSync(stub, `#!/usr/bin/env bash
printf '%s|%s|%s\\n' "$*" "$(pwd -P)" "\${KOOKR_DIR-}" >> ${JSON.stringify(record)}
exit ${opts.stubExit ?? 0}
`);
      chmodSync(stub, 0o755);
      const result = spawnSync(
        'bash',
        ['-c', `KOOKR_PROD_RESTART_TEST_ONLY=1 source ${JSON.stringify(join(process.cwd(), 'scripts/prod-restart.sh'))}; supervise_integration_train`],
        {
          cwd: appDir,
          env: {
            ...gitEnv,
            HOME: dir,
            KOOKR_PORT: '4800',
            ...(opts.useStub === false ? {} : { KOOKR_INTEGRATION_TRAIN_NODE: stub }),
            ...(opts.extraEnv ?? {}),
          },
          encoding: 'utf8',
        },
      );
      let calls: string[] = [];
      try { calls = readFileSync(record, 'utf8').split('\n').filter(Boolean); } catch { /* never called */ }
      return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls, appDir: realpathSync(appDir), home: dir };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('restarts the train from the deployed checkout when origin/main names an integration branch', () => {
    const r = runSupervise({ config: '{"integrationBranch":"staging"}\n' });
    expect(r.status).toBe(0);
    // the deployed checkout's train script, not the copy next to prod-restart.sh
    expect(r.calls).toEqual([`--import tsx ${r.appDir}/scripts/integration-train.ts restart|${r.appDir}|${r.home}/.kookr`]);
    expect(r.stdout).toContain("Integration branch 'staging' is configured");
  });

  it('leaves the train alone when no integration branch is configured', () => {
    expect(runSupervise({ config: null }).calls).toEqual([]);
    expect(runSupervise({ config: '{"prePushGate":"fast"}\n' }).calls).toEqual([]);
    // `main` can never be the integration branch
    expect(runSupervise({ config: '{"integrationBranch":"main"}\n' }).calls).toEqual([]);
  });

  it('warns without failing the deploy when the train cannot be restarted', () => {
    const r = runSupervise({ config: '{"integrationBranch":"staging"}\n', stubExit: 3 });
    expect(r.status).toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(r.stderr).toContain('WARN: the integration train could not be restarted (exit 3)');
  });

  it('is skipped with KOOKR_INTEGRATION_TRAIN_SUPERVISE=0', () => {
    const r = runSupervise({ config: '{"integrationBranch":"staging"}\n', extraEnv: { KOOKR_INTEGRATION_TRAIN_SUPERVISE: '0' } });
    expect(r.calls).toEqual([]);
    expect(r.stdout).toContain('Skipping integration train supervision');
  });

  it('never reaches the real train from the sourced test mode without a stub', () => {
    // VITEST unset, so the sourced-for-test guard alone must hold
    const r = runSupervise({ config: '{"integrationBranch":"staging"}\n', useStub: false, extraEnv: { VITEST: '' } });
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain('restarting the integration train');
  });
});
