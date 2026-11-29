#!/usr/bin/env node
// wisdom — the Conditional Wisdom CLI (issue #4316).
//
// Kookr runs the published `agent-wisdom` npm package, the spin-out of the
// in-repo M1 code, the same way bin/nb.js runs `agent-notebook`. This shim only
// pins Kookr's defaults and then hands over to the package:
//   WISDOM_DIR   KOOKR_WISDOM_DIR if set, else an existing WISDOM_DIR, else
//                ~/.kookr/wisdom. KOOKR_WISDOM_DIR wins because it is Kookr's
//                documented variable.
//   WISDOM_TASK  KOOKR_TASK_ID, unless WISDOM_TASK is already set.
//   WISDOM_REPO  KOOKR_REPO_SLUG, unless WISDOM_REPO is already set.
// A blank value counts as unset. The package expands a leading `~` in
// WISDOM_DIR itself, against the HOME of the environment it is given.

const filled = (value) => typeof value === 'string' && value.trim() !== '';

/** The environment for the package: the process environment with Kookr's defaults pinned. */
function wisdomEnv(base) {
  const env = { ...base };
  if (filled(env.KOOKR_WISDOM_DIR)) env.WISDOM_DIR = env.KOOKR_WISDOM_DIR;
  else if (!filled(env.WISDOM_DIR)) env.WISDOM_DIR = '~/.kookr/wisdom';
  if (!filled(env.WISDOM_TASK) && filled(env.KOOKR_TASK_ID)) env.WISDOM_TASK = env.KOOKR_TASK_ID;
  if (!filled(env.WISDOM_REPO) && filled(env.KOOKR_REPO_SLUG)) env.WISDOM_REPO = env.KOOKR_REPO_SLUG;
  return env;
}

let runWisdomCli;
try {
  ({ runWisdomCli } = await import('agent-wisdom'));
} catch (err) {
  console.error(`wisdom: cannot load the agent-wisdom package (${err instanceof Error ? err.message.split('\n')[0] : String(err)}).`);
  console.error('wisdom: Run `pnpm install` so the agent-wisdom package is present.');
  process.exit(1);
}

try {
  process.exitCode = runWisdomCli(process.argv.slice(2), { env: wisdomEnv(process.env) });
} catch (err) {
  console.error(`wisdom: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
