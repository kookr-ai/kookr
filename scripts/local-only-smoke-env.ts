import { TEST_FEATURE_KILL_SWITCHES } from '../test/scrub-agent-env.js';

/**
 * Configure the environment for the throwaway local-only smoke server.
 *
 * Isolates the smoke server from operator-host overrides and low-disk alerts:
 * - Forces SQLite task storage and turns off relay, remote chat, STT/TTS,
 *   default-on background features (issue #3937), and resource-watchdog
 *   pressure auto-enable.
 * - Disables the data-directory disk-free alert floors (`0`) and clears any
 *   ambient `KOOKR_ADMISSION_DATA_DIR_FREE_*` overrides so a host at <=5% or
 *   <=2 GiB free does not fire `data_directory_disk_free` after ~6 s, write
 *   `operational-alerts.jsonl`, and fail `assertKookrDiff` (or reject the
 *   smoke launch via disk admission in `src/server/task-admission.ts`).
 *   Zero-free-inode protection remains armed and `assertKookrDiff` still
 *   rejects `operational-alerts.jsonl` and any other unexpected `~/.kookr`
 *   file.
 */
export function applyLocalOnlySmokeEnv(env: NodeJS.ProcessEnv = process.env): void {
  delete env.KOOKR_RELAY_URL;
  // Verify the default persistence model even when the operator opts into legacy JSON storage.
  env.KOOKR_TASK_STORE = 'sqlite';
  env.KOOKR_FAKE_TERMINAL = 'false';
  env.KOOKR_USE_FAKE_AGENT = 'false';
  env.KOOKR_STT = 'false';
  env.KOOKR_TTS = 'false';
  env.KOOKR_REMOTE_CHAT_DISABLED = '1';
  // Features that are on by default (issue #3937) would sample the host, write
  // their own state files or reach GitHub from this server; the smoke checks the
  // core local-only contract, so it starts them switched off like the test suites.
  Object.assign(env, TEST_FEATURE_KILL_SWITCHES);
  // Outside Vitest the resource watchdog still switches itself on under host pressure (20 or more dtach
  // sessions), then writes its state files and launches an investigation task inside this server.
  env.KOOKR_RESOURCE_WATCHDOG_AUTO_ENABLE = '0';
  // On a host with <=5% or <=2 GiB free, the default disk-free alert fires after ~6 s
  // (3 samples x 2 s), writes operational-alerts.jsonl, and makes assertKookrDiff reject every push.
  // Zeroing both alert floors disables byte-space alerting and the fallback byte-space launch-admission
  // gate in src/server/task-admission.ts for this throwaway server only; clearing any ambient admission
  // overrides stops them from shadowing the zeroed alert floors.
  env.KOOKR_ALERT_DATA_DIR_FREE_PERCENT = '0';
  env.KOOKR_ALERT_DATA_DIR_FREE_BYTES = '0';
  delete env.KOOKR_ADMISSION_DATA_DIR_FREE_PERCENT;
  delete env.KOOKR_ADMISSION_DATA_DIR_FREE_BYTES;
}
