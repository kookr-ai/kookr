// The logic of the `wisdom` shim (issue #4316). bin/wisdom.js is the entry: it
// calls main() with the fixed path of the committed core pin. Nothing that the
// caller's environment or working directory controls can change which pin file
// applies: the path is an argument here, and only bin/wisdom.js chooses it, from
// its own location. Tests pass a temp pin file instead.
//
// What the shim pins on top of the published `agent-wisdom` package:
//   WISDOM_DIR   KOOKR_WISDOM_DIR if set, else an existing WISDOM_DIR, else
//                ~/.kookr/wisdom. KOOKR_WISDOM_DIR wins because it is Kookr's
//                documented variable.
//   WISDOM_TASK  KOOKR_TASK_ID, unless WISDOM_TASK is already set.
//   WISDOM_REPO  KOOKR_REPO_SLUG, unless WISDOM_REPO is already set.
//   WISDOM_CORE_FINGERPRINT
//                the content of the pin file, trimmed. It overrides any value in
//                the environment, so exporting the variable cannot unpin the
//                store, and a `--core-fingerprint` flag (which the package ranks
//                above the variable) is refused with exit 2, even next to --help. A missing or blank
//                pin file means no pin: a warning on stderr, and an environment
//                value, if any, is left to the package. Any other text is passed
//                through as it is, so a malformed pin refuses the store.
// A blank value counts as unset. The package expands a leading `~` in
// WISDOM_DIR itself, against the HOME of the environment it is given.

import { readFileSync } from 'node:fs';

const filled = (value) => typeof value === 'string' && value.trim() !== '';

/**
 * The pin in `pinPath`: `{ pin }` with the trimmed text, or `{ pin: null }` when
 * the file is missing or blank. A file that exists but cannot be read gives a
 * pin that is not a digest, so the package refuses the store (fail closed), and
 * a `note` saying why.
 */
export function readCorePin(pinPath) {
  let text;
  try {
    text = readFileSync(pinPath, 'utf-8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { pin: null };
    const code = (err && err.code) || 'error';
    return { pin: `unreadable-pin-file:${code}`, note: `wisdom: error: cannot read the core pin ${pinPath} (${code}); the store is refused` };
  }
  const pin = text.trim();
  return { pin: pin === '' ? null : pin };
}

/** The environment for the package: `base` with Kookr's defaults and the core pin applied. */
export function wisdomEnv(base, pin) {
  const env = { ...base };
  if (filled(env.KOOKR_WISDOM_DIR)) env.WISDOM_DIR = env.KOOKR_WISDOM_DIR;
  else if (!filled(env.WISDOM_DIR)) env.WISDOM_DIR = '~/.kookr/wisdom';
  if (!filled(env.WISDOM_TASK) && filled(env.KOOKR_TASK_ID)) env.WISDOM_TASK = env.KOOKR_TASK_ID;
  if (!filled(env.WISDOM_REPO) && filled(env.KOOKR_REPO_SLUG)) env.WISDOM_REPO = env.KOOKR_REPO_SLUG;
  if (pin !== null) env.WISDOM_CORE_FINGERPRINT = pin;
  return env;
}

const isHelp = (argv) => argv.length === 0 || ['--help', '-h', 'help'].includes(argv[0]) || argv.includes('--help');
const isPinFlag = (arg) => arg === '--core-fingerprint' || arg.startsWith('--core-fingerprint=');

/**
 * Runs `run` (the package's runWisdomCli) with Kookr's environment and the pin
 * read from `pinPath`, and returns the exit code.
 */
export function runKookrWisdom(argv, { env, pinPath, run, io }) {
  const err = io?.err ?? ((s) => process.stderr.write(s + '\n'));
  const { pin, note } = readCorePin(pinPath);
  if (note) err(note);
  // The flag is refused whatever else argv holds, `--help` included: a value
  // flag can swallow a later `--help` (`--task --help`), and the package would
  // then run the command with the flag's pin instead of printing help.
  if (pin !== null && argv.some(isPinFlag)) {
    err(`wisdom: --core-fingerprint is not accepted: Kookr pins the core fingerprint in ${pinPath}`);
    return 2;
  }
  // `--help` only silences the no-pin warning.
  if (pin === null && !isHelp(argv)) {
    err(`wisdom: warning: no core pin in ${pinPath} (missing or empty), so Kookr does not lock core/`);
  }
  return run(argv, io ? { env: wisdomEnv(env, pin), io } : { env: wisdomEnv(env, pin) });
}

/** The CLI: loads the package and runs it on process.argv with the pin in `pinPath`. */
export async function main(pinPath) {
  let runWisdomCli;
  try {
    ({ runWisdomCli } = await import('agent-wisdom'));
  } catch (err) {
    console.error(`wisdom: cannot load the agent-wisdom package (${err instanceof Error ? err.message.split('\n')[0] : String(err)}).`);
    console.error('wisdom: Run `pnpm install` so the agent-wisdom package is present.');
    process.exit(1);
  }
  try {
    process.exitCode = runKookrWisdom(process.argv.slice(2), { env: process.env, pinPath, run: runWisdomCli });
  } catch (err) {
    console.error(`wisdom: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
