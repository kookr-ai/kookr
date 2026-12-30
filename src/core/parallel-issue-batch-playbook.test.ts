import { describe, test, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { interpolateParameters, parsePlaybook } from './playbook-parser.js';
import { promptDeclaresMergeAuthority } from './merge-required.js';

/**
 * Contract tests for the parallel-issue-batch playbook's headless report-and-exit
 * behavior (issue #1714). A scheduled/parent-spawned batch has nobody to answer
 * an interactive prompt, so calling `AskUserQuestion` on an empty backlog strands
 * the task in `needs_input` for its whole lifetime while it holds a maxActiveTasks
 * slot (2026-07-30 incidents: batches 305a603d and 5c6ddf5c each ~8h). These
 * assertions pin the load-bearing wording so an edit that drops the headless gate,
 * the report-and-exit protocol, or the machine-readable outcome record fails CI
 * instead of quietly regressing to the stranding behavior.
 */
describe('parallel-issue-batch playbook: headless report-and-exit (#1714)', () => {
  const playbookPath = join(
    import.meta.dirname,
    '..',
    '..',
    'plugin',
    'playbooks',
    'parallel-issue-batch.md',
  );
  const content = readFileSync(playbookPath, 'utf-8');
  const pb = parsePlaybook(content, 'parallel-issue-batch.md', '/');

  test('parses with a name and description', () => {
    expect(pb.name).toBe('Deliver GitHub Issues');
    expect(pb.description.length).toBeGreaterThan(0);
  });

  test('detects headless mode from the injected launch-provenance signals', () => {
    // The env vars the adapter injects (issue #1583/#1714) are the source of the
    // headless decision; the playbook must branch on them, not guess.
    expect(pb.body).toContain('KOOKR_LAUNCH_PROVENANCE');
    expect(pb.body).toContain('KOOKR_PARENT_TASK_ID');
    expect(pb.body).toContain('KOOKR_UNATTENDED');
    // schedule and parent provenance are both headless.
    expect(pb.body).toMatch(/schedule\|parent/);
  });

  test('forbids AskUserQuestion in headless runs regardless of onAmbiguity', () => {
    // The headline invariant: the `ask` default must be overridden when headless.
    expect(pb.body).toMatch(/forbidden regardless of `?\{\{onAmbiguity\}\}`?/i);
    expect(pb.body).toMatch(/never call `?AskUserQuestion`?/i);
    // Interactive runs keep the prompt — the fix must not disable it wholesale.
    expect(pb.body).toMatch(/Interactive.*`?\{\{onAmbiguity\}\}`? applies unchanged/i);
  });

  test('routes an empty backlog through report-and-exit, terminating completed not needs_input', () => {
    expect(pb.body).toContain('Report-and-exit protocol');
    expect(pb.body).toMatch(/`?completed`?, never `?needs_input`?/i);
    // The terminal marker for a drained backlog is a no-op completion, not BLOCKED.
    expect(pb.body).toContain('NO-ELIGIBLE-WORK');
  });

  test('cites the motivating stranding incidents so the regression stays visible', () => {
    expect(pb.body).toContain('305a603d');
    expect(pb.body).toContain('5c6ddf5c');
  });

  test('emits a machine-readable blocked-empty outcome record for the refill trigger', () => {
    expect(pb.body).toContain('$OUTCOME_FILE');
    expect(pb.body).toContain('outcome.json');
    expect(pb.body).toContain('blocked-empty');
    expect(pb.body).toContain('schemaVersion');
    // The report itemizes every open issue with its disqualifier (batch 74022030
    // did this correctly), not just a bare count.
    expect(pb.body).toContain('disqualified');
    expect(pb.body).toContain('74022030');
  });

  test('lists the headless report-and-exit contract in the checklist', () => {
    const checklistText = pb.checklist.join('\n');
    expect(checklistText).toMatch(/Headless runs.*never called AskUserQuestion/i);
    expect(checklistText).toContain('blocked-empty');
  });

  test('keeps onAmbiguity offering the interactive ask default', () => {
    const param = pb.parameters.find((p) => p.name === 'onAmbiguity');
    expect(param).toBeDefined();
    expect(param!.default).toBe('ask');
    const values = (param!.options ?? []).map((o) => o.value).sort();
    expect(values).toEqual(['ask', 'auto-safe-subset', 'auto-stop']);
  });
});

/**
 * Contract tests for the pipeline-starvation refill trigger (issue #1715).
 * After a blocked-empty outcome the batch MUST hand the record to the engine
 * so an on-demand idea-scout can refill the queue and a second consecutive
 * empty can raise a pipeline-starvation alert. These assertions pin the
 * call site so the playbook cannot silently drop the composition with the
 * engine endpoint.
 */
describe('parallel-issue-batch playbook: pipeline-starvation refill (#1715)', () => {
  const playbookPath = join(
    import.meta.dirname,
    '..',
    '..',
    'plugin',
    'playbooks',
    'parallel-issue-batch.md',
  );
  const content = readFileSync(playbookPath, 'utf-8');
  const pb = parsePlaybook(content, 'parallel-issue-batch.md', '/');

  test('invokes POST /api/pipeline-starvation/handle after blocked-empty', () => {
    expect(pb.body).toContain('/api/pipeline-starvation/handle');
    expect(pb.body).toContain('pipeline-starvation refill');
    expect(pb.body).toMatch(/starvation-trigger/);
  });

  test('records any spawned scout taskId in state.md for auditability', () => {
    expect(pb.body).toContain('starvationScoutTaskId');
    expect(pb.body).toMatch(/\$STATE_FILE/);
  });

  test('documents engine-side dedup and second-consecutive alert contract', () => {
    expect(pb.body).toMatch(/max 1 starvation-triggered scout per repo per 4h/i);
    expect(pb.body).toMatch(/second consecutive.*12h/i);
    expect(pb.body).toMatch(/first does not/i);
  });

  test('lists the starvation-refill contract in the checklist', () => {
    const checklistText = pb.checklist.join('\n');
    expect(checklistText).toMatch(/pipeline-starvation refill/i);
    expect(checklistText).toContain('starvation-trigger');
  });

  test('PR2: handle retries once and hard-fails after retry (not soft || true only)', () => {
    expect(pb.body).toMatch(/HANDLE_ATTEMPT|for HANDLE_ATTEMPT in 1 2/);
    expect(pb.body).toMatch(/failed after retry/);
    expect(pb.body).toMatch(/exit 1/);
    // Soft-only || true on the handle curl is no longer the sole policy.
    expect(pb.body).toContain('emptyClass');
    expect(pb.body).toContain('concurrent');
  });

  test('PR2: concurrent-batch NO-OP stamps emptyClass=concurrent', () => {
    expect(pb.body).toContain('Concurrent-batch NO-OP');
    expect(pb.body).toMatch(/emptyClass:\s*"concurrent"|emptyClass=concurrent/);
  });
});

/**
 * Contract tests for the merge follow-through hardening (2026-08-01 stranded-PR
 * incident: PRs #1830-#1833 opened and abandoned because a coordinator
 * paraphrased the child template and dropped every merge instruction, then died
 * before Phase 7 supervision could recover). These anchors pin the four layers
 * so an edit that drops any of them fails CI instead of quietly re-opening the
 * stranded-PR factory.
 */
describe('parallel-issue-batch playbook: merge follow-through hardening (2026-08-01)', () => {
  const playbookPath = join(
    import.meta.dirname,
    '..',
    '..',
    'plugin',
    'playbooks',
    'parallel-issue-batch.md',
  );
  const content = readFileSync(playbookPath, 'utf-8');

  test('child template opens with the terminal-state contract and forbids stopping at an open PR', () => {
    expect(content).toContain('TERMINAL-STATE CONTRACT');
    expect(content).toMatch(/an open PR is NOT a terminal state/i);
    expect(content).toMatch(/Ending your turn with an open PR and no\s+recorded blocker is a task failure/);
  });

  test('template must be copied verbatim and every child prompt passes the spawn-time contract check', () => {
    expect(content).toContain('Copy the template below VERBATIM');
    expect(content).toContain('check_child_prompt');
    // The check binds its own policy variable — it must not depend on an
    // earlier phase having exported it (the original review found $MERGE_AFTER
    // referenced but never assigned).
    expect(content).toContain('MERGE_AFTER="{{mergeAfterImplementation}}"');
    // The contract header is validated in RESOLVED form so an unsubstituted
    // <true|false> placeholder fails the check.
    expect(content).toContain('TERMINAL-STATE CONTRACT (mergeAfterImplementation=${merge_policy})');
    // The merge-bullet greps target the merge section itself, not strings that
    // happen to live elsewhere in the template.
    for (const anchor of ['classify the head-SHA check runs', 'local-verified', 'delete the head branch']) {
      expect(content).toContain(`"${anchor}"`);
    }
  });

  test('Phase 7 open-PR completion gate exists, is selection-scoped, and routes takeover through delivery ownership', () => {
    expect(content).toContain('Open-PR completion gate (hard rule)');
    expect(content).toMatch(/intersected with this batch's selection/);
    expect(content).toMatch(/stale-owner reclaim/);
  });

  test('stale-owner reclaim requires a verifiably dead child and never a merely idle one', () => {
    expect(content).toMatch(/verifiably DEAD/);
    expect(content).toMatch(/never merely idle or slow/);
    expect(content).toMatch(/when in doubt, treat it as alive/);
  });

  test('independent-review hard-gate vs advisory split lives once, in implement-github-issue.md (issue #3027)', () => {
    const igi = readFileSync(join(import.meta.dirname, '..', '..', 'plugin', 'playbooks', 'implement-github-issue.md'), 'utf-8');
    expect(igi).toContain('independent-merge-review');
    expect(igi).toContain('kookr-ai/kookr');
    expect(igi).toMatch(/independent review is advisory/i);
    expect(igi).toMatch(/never become a task blocker/i);
    expect(igi).toMatch(/#3027/);
    expect(igi).toContain('Classify: if `"$REPO"` is `kookr-ai/kookr` → hard');
    expect(igi).toContain("grep -qiE 'independent review is advisory'");
    expect(igi).toContain('else hard');
    // The child no longer carries its own copy; it names the skill and defers to Phase 8.
    const child = content.slice(content.indexOf('Implement the following GitHub issue(s) in <owner/repo>'));
    expect(child).toContain('independent-merge-review');
    expect(child).toContain('hard gate on `kookr-ai/kookr`, advisory elsewhere, as Phase 8 says');
    expect(child).not.toContain('Repo-policy split (issue #3027)');
  });
});

describe('parallel-issue-batch playbook: queue-feeder claim recheck (#2757)', () => {
  const playbookPath = join(
    import.meta.dirname,
    '..',
    '..',
    'plugin',
    'playbooks',
    'parallel-issue-batch.md',
  );
  const content = readFileSync(playbookPath, 'utf-8');

  test('rechecks the durable owner immediately before Phase 4 spawn', () => {
    expect(content).toContain('check_spawn_issue_claim');
    expect(content).toMatch(/Re-read the durable owner immediately before Phase 4 spawn/);
    expect(content).toContain('kookr issue owner "$issue_number" --repo "$REPO" --json');
    expect(content).toContain('UNIT_JSON=$(jq -er --arg primary "$PRIMARY_N"');
    expect(content).toContain('selection contains duplicate issue');
    expect(content).toContain('multi-issue unit requires atomic claims for every issue before spawn');
    expect(content).toContain('selection matrix issue list was not authoritative');
    expect(content).toContain('CLAIM_FLAGS="$CLAIM_FLAGS --claim-issue $issue_number"');
    expect(content).toContain('CLAIM_FLAGS="$CLAIM_FLAGS --claim-repo $REPO"');
    expect(content).toContain('numbers must be a non-empty array');
  });

  test('fails closed for non-authoritative lookups and foreign live owners', () => {
    expect(content).toContain('issue-claim lookup failed');
    expect(content).toContain('non-authoritative issue-claim response');
    expect(content).toContain('claims[0].taskId | type == "string"');
    expect(content).toContain('live issue claim owned by task');
    expect(content).toContain('no child spawned');
    expect(content).toContain('.details.claims[0].taskId');
  });

  test('prevents the modeled spawn call for foreign, failed, and malformed lookups', () => {
    const helper = content.match(/   check_spawn_issue_claim\(\) \{[\s\S]*?\n   \}\n/)?.[0];
    expect(helper).toBeDefined();
    const tempDir = mkdtempSync(join(tmpdir(), 'queue-feeder-claim-test-'));
    const stateFile = join(tempDir, 'state.log');
    const script = `
set -u
PRIMARY_N=2757
UNIT_ISSUES="2757"
REPO=kookr-ai/kookr
STATE_FILE=${stateFile}
KOOKR_TASK_ID=local-task
KOOKR_API_BASE_URL=http://127.0.0.1:1
kookr() {
  case "$CLAIM_RESULT" in
    foreign) printf '%s' '{"ok":true,"code":"OK","details":{"claims":[{"taskId":"sibling-task"}]}}' ;;
    failed) return 1 ;;
    malformed) printf '%s' '{"ok":true,"code":"OK","details":{"claims":{}}}' ;;
    unowned) printf '%s' '{"ok":true,"code":"OK","details":{"claims":[]}}' ;;
  esac
}
${helper}
run_case() {
  : > "$STATE_FILE"
  spawn_count=0
  for _ in 1; do
    if ! check_spawn_issue_claim; then
      continue
    fi
    spawn_count=$((spawn_count + 1))
  done
  printf '%s|%s|' "$CLAIM_RESULT" "$spawn_count"
  tr '\\n' ';' < "$STATE_FILE"
}
for CLAIM_RESULT in foreign failed malformed unowned; do
  run_case
done
`;
    try {
      const output = execFileSync('bash', ['-c', script], { encoding: 'utf8' });
      expect(output).toContain('foreign|0|SKIP issue #2757: live issue claim owned by task sibling-task');
      expect(output).toContain('failed|0|BLOCKER issue #2757: issue-claim lookup failed');
      expect(output).toContain('malformed|0|BLOCKER issue #2757: non-authoritative issue-claim response');
      expect(output).toContain('unowned|1|');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('checks every issue in a bundled unit before spawning', () => {
    const binding = content.match(/   if \[ -z "\$\{PRIMARY_N:-\}" \][\s\S]*?\n   fi\n/)?.[0];
    const helper = content.match(/   check_spawn_issue_claim\(\) \{[\s\S]*?\n   \}\n/)?.[0];
    const atomicBundleGuard = content.match(/   if \[ "\$UNIT_COUNT" -gt 1 \][\s\S]*?\n   fi\n/)?.[0];
    expect(binding).toBeDefined();
    expect(helper).toBeDefined();
    expect(atomicBundleGuard).toBeDefined();
    const tempDir = mkdtempSync(join(tmpdir(), 'queue-feeder-bundle-claim-test-'));
    const stateFile = join(tempDir, 'state.log');
    const script = `
set -u
PRIMARY_N=2757
UNIT_ID=stale-unit
UNIT_ISSUES="2757"
SELECTION_FILE=${join(tempDir, 'selection.json')}
printf '%s' '[{"unit_id":"u-2757-2758","issues":[2757,2758]}]' > "$SELECTION_FILE"
REPO=kookr-ai/kookr
STATE_FILE=${stateFile}
KOOKR_TASK_ID=local-task
KOOKR_API_BASE_URL=http://127.0.0.1:1
kookr() {
    case "$1" in
    issue)
      case "$3" in
        2757) printf '%s' '{"ok":true,"code":"OK","details":{"claims":[]}}' ;;
        2758)
          if [ "$SECONDARY_CLAIM" = foreign ]; then
            printf '%s' '{"ok":true,"code":"OK","details":{"claims":[{"taskId":"sibling-task"}]}}'
          else
            printf '%s' '{"ok":true,"code":"OK","details":{"claims":[]}}'
          fi
          ;;
      esac
      ;;
  esac
}
${binding}
printf 'bound=%s unit=%s|' "$UNIT_ISSUES" "$UNIT_ID"
${helper}
run_case() {
  SECONDARY_CLAIM="$1"
  : > "$STATE_FILE"
  spawn_count=0
  for _ in 1; do
    if check_spawn_issue_claim; then
      ${atomicBundleGuard}
      spawn_count=$((spawn_count + 1))
    fi
  done
  printf '%s|%s|' "$SECONDARY_CLAIM" "$spawn_count"
  tr '\\n' ';' < "$STATE_FILE"
}
run_case foreign
run_case unowned
`;
    try {
      const output = execFileSync('bash', ['-c', script], { encoding: 'utf8' });
      expect(output).toContain('bound=2757 2758 unit=u-2757-2758|');
      expect(output).toContain('foreign|0|SKIP issue #2758: live issue claim owned by task sibling-task');
      expect(output).toContain('unowned|0|BLOCKER unit u-2757-2758: multi-issue unit requires atomic claims for every issue before spawn');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('builds repeatable --claim-issue flags and allows a bundled child when multi-claim probe succeeds', () => {
    const claimFlagsBlock = content.match(/   CLAIM_FLAGS=""[\s\S]*?\n   fi\n(?=\s*# --claim-issue)/)?.[0];
    expect(claimFlagsBlock).toBeDefined();
    const script = `
set -u
UNIT_ID=u-2757-2758
UNIT_ISSUES="2757 2758"
UNIT_COUNT=2
REPO=kookr-ai/kookr
STATE_FILE="$(mktemp)"
trap 'rm -f "$STATE_FILE"' EXIT
KOOKR_API_BASE_URL=http://127.0.0.1:4800
curl() {
  if [ "$PROBE_MODE" = supported ]; then
    printf '%s' '{"error":"numbers must be a non-empty array of positive integers"}'
  else
    printf '%s' '{"error":"number must be a positive integer"}'
  fi
}
run_case() {
  PROBE_MODE="$1"
  : > "$STATE_FILE"
  allowed=0
  for _ in 1; do
    ${claimFlagsBlock}
    allowed=1
  done
  printf '%s|%s|%s|%s\n' "$PROBE_MODE" "$allowed" "$CLAIM_FLAGS" "$(cat "$STATE_FILE")"
}
run_case supported
run_case unsupported
`;
    const output = execFileSync('bash', ['-c', script], { encoding: 'utf8' });
    expect(output).toContain('supported|1|--claim-issue 2757 --claim-issue 2758 --claim-repo kookr-ai/kookr|');
    expect(output).toContain('unsupported|0|--claim-issue 2757 --claim-issue 2758 --claim-repo kookr-ai/kookr|BLOCKER unit u-2757-2758: multi-issue unit requires atomic claims for every issue before spawn');
  });

  test('fails closed for malformed or duplicate selection issue sets', () => {
    const binding = content.match(/   if \[ -z "\$\{PRIMARY_N:-\}" \][\s\S]*?\n   fi\n/)?.[0];
    expect(binding).toBeDefined();
    const tempDir = mkdtempSync(join(tmpdir(), 'queue-feeder-invalid-selection-test-'));
    const stateFile = join(tempDir, 'state.log');
    const script = `
set -u
PRIMARY_N=2757
UNIT_ID=stale-unit
UNIT_ISSUES=stale-issues
SELECTION_FILE=${join(tempDir, 'selection.json')}
STATE_FILE=${stateFile}
run_case() {
  printf '%s' "$2" > "$SELECTION_FILE"
  : > "$STATE_FILE"
  bound=0
  for _ in 1; do
    ${binding}
    bound=1
  done
  printf '%s:%s|' "$1" "$bound"
  tr '\\n' ';' < "$STATE_FILE"
}
run_case duplicate '[{"unit_id":"u-2757","issues":[2757,2757]}]'
run_case null '[{"unit_id":"u-2757","issues":[null]}]'
run_case fractional '[{"unit_id":"u-2757","issues":[2757.5]}]'
run_case missing '[{"unit_id":"u-2757"}]'
run_case object-root '{"nested":{"unit_id":"u-2757","issues":[2757]}}'
run_case false-issues '[{"unit_id":"u-2757","issues":false,"issue":2757}]'
run_case conflict '[{"unit_id":"u-2757","issues":[2757],"issue":2758}]'
`;
    try {
      const output = execFileSync('bash', ['-c', script], { encoding: 'utf8' });
      expect(output).toContain('duplicate:0|BLOCKER primary #2757: could not bind every issue');
      expect(output).toContain('null:0|BLOCKER primary #2757: could not bind every issue');
      expect(output).toContain('fractional:0|BLOCKER primary #2757: could not bind every issue');
      expect(output).toContain('missing:0|BLOCKER primary #2757: could not bind every issue');
      expect(output).toContain('object-root:0|BLOCKER primary #2757: could not bind every issue');
      expect(output).toContain('false-issues:0|BLOCKER primary #2757: could not bind every issue');
      expect(output).toContain('conflict:0|BLOCKER primary #2757: could not bind every issue');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

/**
 * Contract tests for RFC unified-issue-delivery Slice A1: the playbook is the
 * "Deliver GitHub Issues" front door with a deterministic selector (including a
 * frozen natural-language resolution), an opt-in plan approval that never
 * strands a headless run, observable-feature routing, child efficiency rules,
 * and run metrics — while bundles stay disabled and existing launches
 * (blank / numbers / qualifier filters, onAmbiguity values) keep their meaning.
 */
describe('parallel-issue-batch playbook: unified issue delivery front door (RFC unified-issue-delivery A1)', () => {
  const playbookPath = join(import.meta.dirname, '..', '..', 'plugin', 'playbooks', 'parallel-issue-batch.md');
  const content = readFileSync(playbookPath, 'utf-8');
  const pb = parsePlaybook(content, 'parallel-issue-batch.md', '/');
  const param = (name: string) => pb.parameters.find((p) => p.name === name);

  test('approvePlan is optional and defaults to false so stored schedules never start asking', () => {
    const approve = param('approvePlan');
    expect(approve).toBeDefined();
    expect(approve?.required).toBe(false);
    expect(approve?.default).toBe('false');
    expect(approve?.options?.map((o) => o.value)).toEqual(['false', 'true']);
  });

  test('approvePlan actually reaches the supervisor prompt (and defaults to false when unset)', () => {
    const base = { repoFullName: 'owner/repo' };
    const asked = interpolateParameters(pb.body, pb.parameters, { ...base, approvePlan: 'true' });
    const unset = interpolateParameters(pb.body, pb.parameters, base);
    expect(asked).toContain('- approvePlan: `true`');
    expect(unset).toContain('- approvePlan: `false`');
    expect(asked).not.toEqual(unset);
  });

  test('a proposal-only run is never resumed by Phase 0', () => {
    expect(pb.body).toContain('only `plan-proposal.json` (an unapproved plan, Phase 3a) is **never** active');
  });

  test('strong-route effort is only added for agents that accept it', () => {
    expect(pb.body).toContain('claude-code|codex-cli)');
    expect(pb.body).not.toContain('[ "$CHILD_AGENT" != "grok-build" ]; then\n     AGENT_FLAG="$AGENT_FLAG --effort high"');
  });

  test('onAmbiguity keeps exactly its existing values', () => {
    expect(param('onAmbiguity')?.options?.map((o) => o.value)).toEqual(['ask', 'auto-safe-subset', 'auto-stop']);
  });

  test('rejects reserved qualifiers before any natural-language fallback', () => {
    const reserved = pb.body.indexOf('**Reserved qualifiers fail closed.**');
    const natural = pb.body.indexOf('**Natural language**');
    expect(reserved).toBeGreaterThan(-1);
    expect(natural).toBeGreaterThan(reserved);
    expect(pb.body).toContain('Never fall through to natural language');
    for (const token of ['repo:', 'state:', 'is:', 'archived:', 'linked:']) {
      expect(pb.body.slice(reserved, natural)).toContain(token);
    }
  });

  test('uses the server per-token numbers rule and defines natural language deterministically', () => {
    expect(pb.body).toContain('`^#?\\d+$`');
    expect(pb.body).toContain('parseExplicitIssuePins');
    expect(pb.body).toContain('no qualifier token at all');
  });

  test('freezes a natural-language resolution so Ralph iterations never re-resolve', () => {
    expect(pb.body).toContain('SELECTOR_FILE="$STATE_DIR/selector.json"');
    expect(pb.body).toContain('"resolvedNumbers"');
    expect(pb.body).toContain('the selection never drifts between iterations');
    expect(pb.body).toContain('only after that issue passed the author check');
  });

  test('an unapproved plan goes to the proposal file, never to the resumable selection file', () => {
    expect(pb.body).toContain('PROPOSAL_FILE="$STATE_DIR/plan-proposal.json"');
    expect(pb.body).toContain('## Phase 3a: Plan approval (`approvePlan`)');
    expect(pb.body).toContain('write the matrix to `$PROPOSAL_FILE` **instead of** `$SELECTION_FILE`');
  });

  test('a headless approval request exits blocked without waiting and without faking a drained backlog', () => {
    const phase = pb.body.slice(pb.body.indexOf('## Phase 3a'), pb.body.indexOf('## Phase 4'));
    expect(phase).toContain('never ask and never wait');
    expect(phase).toContain('outcome: "blocked"');
    expect(phase).toContain('Do **not** write `blocked-empty`');
    expect(phase).toContain('no per-issue blocker lines');
    expect(phase).toContain('STOP: BLOCKED - approval requested');
  });

  test('routes units by observable features and keeps the multi-issue spawn guard', () => {
    expect(pb.body).toContain('**Route the unit by observable features**');
    expect(pb.body).toContain('`strong`');
    expect(pb.body).toContain('--effort high');
    expect(pb.body).toContain('"route": "direct"');
    expect(pb.body).toContain('if [ "$UNIT_COUNT" -gt 1 ]; then');
  });

  test('child prompt carries the efficiency rules and forbids nested task spawns', () => {
    const template = pb.body.slice(pb.body.indexOf('Implement the following GitHub issue(s) in <owner/repo>'));
    expect(template).toContain('Efficiency (follow these');
    expect(template).toContain('**never spawn Kookr tasks**');
    // The efficiency block must not contain check_child_prompt's merge-grep
    // strings, or it could mask a dropped merge-review bullet.
    const efficiency = template.slice(template.indexOf('Efficiency (follow these'), template.indexOf('Concurrent-task note:'));
    expect(efficiency).not.toContain('independent-merge-review');
  });

  test('outcome record carries additive run metrics', () => {
    for (const field of ['"issuesDelivered"', '"prsMerged"', '"wallClockMinutes"']) {
      expect(pb.body).toContain(field);
    }
  });
});

/**
 * Drift guard for issue #3638. The Repository Idea Scout counts an idea as
 * converted only when a merged PR carries the issue's `idea:<n>` label, so every
 * playbook path that opens a PR for an issue must copy `idea-scout` / `idea:<n>`
 * from the issue onto the PR. implement-github-issue.md had the step; the batch
 * child contract did not, which undercounted conversion. These assertions fail
 * if the batch step is dropped, moved before the PR exists, or drifts from the
 * selector in implement-github-issue.md.
 */
describe('parallel-issue-batch playbook: Idea Scout provenance labels (#3638)', () => {
  const playbooksDir = join(import.meta.dirname, '..', '..', 'plugin', 'playbooks');
  const batch = parsePlaybook(
    readFileSync(join(playbooksDir, 'parallel-issue-batch.md'), 'utf-8'),
    'parallel-issue-batch.md',
    '/',
  );
  const implement = readFileSync(join(playbooksDir, 'implement-github-issue.md'), 'utf-8');
  const template = batch.body.slice(batch.body.indexOf('Implement the following GitHub issue(s) in <owner/repo>'));
  const selector = '--jq \'[.labels[].name | select(. == "idea-scout" or startswith("idea:"))] | join(",")\'';

  test('the child contract defers the label copy to the delivery playbook', () => {
    expect(template).toContain('Idea Scout provenance labels onto the\n  PR right after it exists (#3638); do not skip that step');
    expect(template).not.toContain('IDEA_LABELS=$(');
  });

  test('the delivery playbook copies the labels after the PR exists', () => {
    expect(implement).toContain('if [ -n "$IDEA_LABELS" ]; then');
    expect(implement).toContain('gh issue edit <PR_NUMBER> -R "$REPO" --add-label "$IDEA_LABELS" >/dev/null || true');
  });

  test('the label selector matches the one in implement-github-issue.md', () => {
    expect(implement).toContain(selector);
  });

  test('the parent fallback delivery path also runs the label step', () => {
    const fallback = batch.body.slice(batch.body.indexOf('A single-writer delivery owner via the lease.'));
    expect(fallback.slice(0, 1500)).toMatch(/Idea Scout\s+provenance-label step \(#3638\)/);
  });
});

/**
 * Issue #3920: needing a mockup or a decision is not a reason to skip an
 * issue, and the operator's later replies come back as work through
 * the opinion sweep at the start of candidate gathering.
 */
describe('parallel-issue-batch playbook: asynchronous opinion requests (#3920)', () => {
  const content = readFileSync(join(import.meta.dirname, '..', '..', 'plugin', 'playbooks', 'parallel-issue-batch.md'), 'utf-8');
  const pb = parsePlaybook(content, 'parallel-issue-batch.md', '/');
  const phase2 = pb.body.slice(pb.body.indexOf('## Phase 2: Gather Candidate Issues'), pb.body.indexOf('## Phase 3:'));

  test('Phase 2 runs the opinion sweep once, and a failure never blocks the batch', () => {
    expect(phase2).toContain('kookr opinion sweep --repo "$REPO" || echo');
    expect(phase2.indexOf('kookr opinion sweep')).toBeLessThan(phase2.indexOf('CURRENT_USER=$(gh api user -q .login)'));
  });

  test('UI/design is no longer human work, and a reversible mockup or decision stays a candidate', () => {
    const skipRule = phase2.split('\n').find((l) => l.startsWith('3. Skip labels'));
    expect(skipRule).toBeDefined();
    expect(skipRule).not.toMatch(/UI\/design/);
    expect(skipRule).toContain('Needing a mockup or a decision is **not** a reason to skip when the change is reversible');
    expect(skipRule).toContain('`needs-operator-opinion` alone is not a skip label');
  });

  test('the parent and the delivery playbook (which the child runs) route operator-visible choices to the opinion request flow', () => {
    const igi = readFileSync(join(import.meta.dirname, '..', '..', 'plugin', 'playbooks', 'implement-github-issue.md'), 'utf-8');
    const phrase = 'use the opinion request flow (`asking-the-operator` skill';
    expect(pb.body.split(phrase).length - 1).toBe(1);
    expect(igi.split(phrase).length - 1).toBe(1);
    expect(pb.body).toContain('send one `kookr ask` without `--wait`, and carry on with the recommended option');
  });
});

describe('parallel-issue-batch playbook: kookr merge for every repository (#4107)', () => {
  const content = readFileSync(join(import.meta.dirname, '..', '..', 'plugin', 'playbooks', 'parallel-issue-batch.md'), 'utf-8');

  test('child template, parent phases and the delivery playbook merge with kookr merge --repo', () => {
    const igi = readFileSync(join(import.meta.dirname, '..', '..', 'plugin', 'playbooks', 'implement-github-issue.md'), 'utf-8');
    expect(content).toContain('merge with `kookr merge <PR> --repo "$REPO"` and delete the head branch as part of the merge');
    expect(igi).toContain('KOOKR_MERGE_REQUIRE_REVIEW=0 kookr merge <PR> --repo "$REPO"');
    for (const text of [content, igi]) {
      expect(text).not.toMatch(/gh pr merge\s+[\"<$][^`\n]*--delete-branch/);
      expect(text).not.toContain('--admin --delete-branch');
    }
    // kookr merge never passes --admin: the never-executed waiver keeps an
    // admin fallback for branch protection that requires the unrun check.
    expect(igi).toContain('gh pr merge <PR_NUMBER> --repo "$REPO" --squash --admin`, then delete the head branch');
    // The mechanical pre-spawn check greps this literal in the template.
    expect(content).toContain('delete the head branch');
  });
});

/**
 * RFC unified-issue-delivery A2 (#3739): uncontested interactive bundles. The
 * contention check and the assignment ledger are real shell in the playbook, so
 * these tests extract and RUN them against stubbed `curl` / `gh`.
 */
describe('parallel-issue-batch playbook: uncontested interactive bundles (RFC unified-issue-delivery A2)', () => {
  const playbookPath = join(import.meta.dirname, '..', '..', 'plugin', 'playbooks', 'parallel-issue-batch.md');
  const content = readFileSync(playbookPath, 'utf-8');
  const between = (name: string): string => {
    const start = content.indexOf(`# ${name}:begin`);
    const end = content.indexOf(`# ${name}:end`);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return content.slice(start, end);
  };

  const REPO = 'owner/repo';
  const LOCAL = '/work/repo';
  const SELF = 'task-self';

  function runContention(opts: {
    schedules?: unknown;
    tasks?: unknown;
    failSchedules?: boolean;
    failTasks?: boolean;
    selfId?: string;
    rawSchedules?: string;
    rawTasks?: string;
  }): { status: number; out: string } {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-bundle-contention-'));
    try {
      const write = (name: string, body: string) => execFileSync('sh', ['-c', `cat > "${dir}/${name}"`], { input: body });
      write('schedules.json', opts.rawSchedules ?? JSON.stringify(opts.schedules ?? { revision: 1, schedules: [], status: {} }));
      write('tasks.json', opts.rawTasks ?? JSON.stringify(opts.tasks ?? []));
      write('curl', [
        '#!/bin/sh',
        'for a in "$@"; do url="$a"; done',
        `case "$url" in`,
        `  */api/schedules) ${opts.failSchedules ? 'exit 22' : `cat "${dir}/schedules.json"`} ;;`,
        `  */api/tasks) ${opts.failTasks ? 'exit 22' : `cat "${dir}/tasks.json"`} ;;`,
        '  *) exit 22 ;;',
        'esac',
        '',
      ].join('\n'));
      execFileSync('chmod', ['+x', `${dir}/curl`]);
      const script = `${between('bundle-contention-check')}\nbundle_contention_check`;
      let out = '';
      let status = 0;
      try {
        out = execFileSync('bash', ['-c', script], {
          encoding: 'utf-8',
          env: { PATH: `${dir}:${process.env.PATH}`, REPO, LOCAL, KOOKR_TASK_ID: opts.selfId ?? SELF },
        });
      } catch (err) {
        const e = err as { status: number; stdout: string };
        status = e.status;
        out = e.stdout;
      }
      return { status, out: out.trim() };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const schedule = (over: Record<string, unknown>) => ({
    id: 's1', name: 's', enabled: true, cwd: '/elsewhere', playbook: { path: 'x.md', parameters: {} }, ...over,
  });
  const task = (over: Record<string, unknown>) => ({ id: 't', status: 'inProgress', prompt: '', cwd: '/elsewhere', ...over });

  test('an empty schedule list and only this run\'s own tree is uncontested', () => {
    const r = runContention({
      tasks: [
        task({ id: 'root', prompt: `run batch for ${REPO}` }),
        task({ id: SELF, parentTaskId: 'root', prompt: `batch ${REPO}` }),
        task({ id: 'child', parentTaskId: SELF, prompt: `fix ${REPO}` }),
      ],
    });
    expect(r).toEqual({ status: 0, out: 'uncontested' });
  });

  test('a sibling launcher under a shared parent, or a queued one, is contention', () => {
    const tree = [task({ id: 'root', prompt: 'supervisor' }), task({ id: SELF, parentTaskId: 'root' })];
    const sibling = runContention({ tasks: [...tree, task({ id: 'sib', parentTaskId: 'root', prompt: `batch ${REPO}` })] });
    expect(sibling.status).toBe(1);
    for (const status of ['pending', 'open']) {
      expect(runContention({ tasks: [...tree, task({ id: 'q', status, prompt: `batch ${REPO}` })] }).status).toBe(1);
    }
    // A descendant of a sibling is still outside this run's tree.
    expect(runContention({ tasks: [...tree, task({ id: 'sib', parentTaskId: 'root' }), task({ id: 'nephew', parentTaskId: 'sib', prompt: REPO })] }).status).toBe(1);
  });

  test('an enabled schedule naming the repo in a parameter, or running in this checkout, is contested', () => {
    for (const s of [
      schedule({ playbook: { path: 'x.md', parameters: { repoFullName: 'Owner/Repo' } } }),
      schedule({ cwd: LOCAL }),
    ]) {
      const r = runContention({ schedules: { schedules: [s] } });
      expect(r.status).toBe(1);
      expect(r.out).toContain('contested: an enabled schedule');
    }
  });

  test('a disabled or archived schedule, or one for another repo, does not count', () => {
    const r = runContention({
      schedules: {
        schedules: [
          schedule({ enabled: false, cwd: LOCAL }),
          schedule({ archived: true, cwd: LOCAL }),
          schedule({ playbook: { path: 'x.md', parameters: { repoFullName: 'other/thing' } } }),
        ],
      },
    });
    expect(r.out).toBe('uncontested');
  });

  test('a schedule running in ANOTHER checkout of the same repo is contested; a non-git cwd is not', () => {
    const root = mkdtempSync(join(tmpdir(), 'kookr-bundle-checkouts-'));
    try {
      const gitEnv = { PATH: process.env.PATH ?? '', HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
      const mk = (name: string, origin?: string): string => {
        const dir = join(root, name);
        execFileSync('git', ['init', '-q', dir], { env: gitEnv });
        if (origin) execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', origin], { env: gitEnv });
        return dir;
      };
      const same = mk('prod-checkout', 'git@github.com:Owner/Repo.git');
      const sameHttps = mk('https-checkout', 'https://github.com/owner/repo');
      const other = mk('other-repo', 'git@github.com:owner/repo-two.git');
      const noOrigin = mk('no-origin');
      const plain = join(root, 'not-a-checkout');
      execFileSync('mkdir', ['-p', plain]);

      for (const cwd of [same, sameHttps]) {
        const r = runContention({ schedules: { schedules: [schedule({ cwd })] } });
        expect(r.status, cwd).toBe(1);
        expect(r.out).toContain('another checkout');
      }
      const ok = runContention({ schedules: { schedules: [schedule({ cwd: other }), schedule({ cwd: noOrigin }), schedule({ cwd: plain })] } });
      expect(ok).toEqual({ status: 0, out: 'uncontested' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('another inProgress task outside the run tree that references the repo is contested', () => {
    for (const t of [
      task({ id: 'x1', prompt: `implement an issue in ${REPO}` }),
      task({ id: 'x2', launchIntent: { prompt: `work on ${REPO}` } }),
      task({ id: 'x3', playbookParameterValues: { repoFullName: REPO } }),
      task({ id: 'x4', projectId: `github.com/${REPO}` }),
      task({ id: 'x5', cwd: LOCAL }),
    ]) {
      const r = runContention({ tasks: [task({ id: SELF }), t] });
      expect(r.status, JSON.stringify(t)).toBe(1);
      expect(r.out).toContain('contested: another in-progress task');
    }
  });

  test('a finished task, or an unrelated task, is not contention', () => {
    const r = runContention({
      tasks: [
        task({ id: SELF }),
        task({ id: 'done', status: 'completed', prompt: `old work in ${REPO}` }),
        task({ id: 'other', prompt: 'unrelated work in another/repo' }),
      ],
    });
    expect(r.out).toBe('uncontested');
  });

  test('an empty 200 body from either endpoint is contested, not uncontested', () => {
    // jq -e exits 0 on empty input, so without a guard this used to pass.
    for (const empty of ['', '\n', '  \n']) {
      const sched = runContention({ rawSchedules: empty });
      expect(sched, JSON.stringify(empty)).toEqual({ status: 1, out: 'contested: schedule or task lookup returned an empty body' });
      const tasks = runContention({ rawTasks: empty });
      expect(tasks, JSON.stringify(empty)).toEqual({ status: 1, out: 'contested: schedule or task lookup returned an empty body' });
    }
    // Sanity: a non-empty valid pair is still uncontested.
    expect(runContention({}).out).toBe('uncontested');
  });

  test('the repo match is exact: owner/repo-two and other-owner/repo are different repos', () => {
    const other = [`work on ${REPO}-two`, `work on other-${REPO}`, `${REPO}_two`, `${REPO}2`];
    for (const prompt of other) {
      expect(runContention({ tasks: [task({ id: SELF }), task({ id: 'x', prompt })] }).out, prompt).toBe('uncontested');
    }
    expect(runContention({ schedules: { schedules: [schedule({ playbook: { path: 'x.md', parameters: { repoFullName: 'Owner/Repo-Two' } } })] } }).out).toBe('uncontested');
    // Real references, in the shapes that appear in prompts and URLs, still count.
    for (const prompt of [REPO, `Fix ${REPO}.`, `see https://github.com/${REPO}/issues/3`, `${REPO},other/x`, `git@github.com:${REPO}.git`, `(${REPO})`, `OWNER/REPO`]) {
      const r = runContention({ tasks: [task({ id: SELF }), task({ id: 'x', prompt })] });
      expect(r.status, prompt).toBe(1);
    }
  });

  test('every failure mode is contested (fail closed)', () => {
    expect(runContention({ failSchedules: true }).status).toBe(1);
    expect(runContention({ failTasks: true }).status).toBe(1);
    expect(runContention({ schedules: { schedules: 'nope' } }).status).toBe(1);
    expect(runContention({ tasks: { not: 'an array' } }).status).toBe(1);
    expect(runContention({ selfId: '' }).out).toContain('no KOOKR_TASK_ID');
    expect(runContention({ selfId: '' }).status).toBe(1);
  });

  describe('assignment ledger', () => {
    function runLedger(assignees: string, body: string): { out: string; calls: string[]; ledger: any } {
      const dir = mkdtempSync(join(tmpdir(), 'kookr-bundle-ledger-'));
      try {
        const calls = join(dir, 'gh.calls');
        execFileSync('sh', ['-c', `cat > "${dir}/gh"`], {
          input: [
            '#!/bin/sh',
            `echo "$@" >> "${calls}"`,
            'case "$1 $2" in',
            `  "issue view") printf '%s' "$GH_ASSIGNEES" ;;`,
            'esac',
            '',
          ].join('\n'),
        });
        execFileSync('chmod', ['+x', `${dir}/gh`]);
        const bundle = join(dir, 'bundle.json');
        const script = [
          between('bundle-assignment-ledger'),
          `BUNDLE_FILE="${bundle}"`,
          `echo '{"run_task_id":"t","members":[{"issue":12,"added_assignee":false,"state":"assigning"},{"issue":15,"added_assignee":false,"state":"assigning"}]}' > "$BUNDLE_FILE"`,
          body,
        ].join('\n');
        const out = execFileSync('bash', ['-c', script], {
          encoding: 'utf-8',
          env: { PATH: `${dir}:${process.env.PATH}`, REPO, CURRENT_USER: 'me', GH_ASSIGNEES: assignees },
        });
        const callLog = (() => { try { return readFileSync(calls, 'utf-8').trim().split('\n'); } catch { return []; } })();
        return { out: out.trim(), calls: callLog, ledger: JSON.parse(readFileSync(bundle, 'utf-8')) };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    const edits = (calls: string[], flag: string) => calls.filter((c) => c.startsWith('issue edit') && c.includes(flag));

    test('assigns an unassigned member and records that this run added it', () => {
      const r = runLedger('', 'assign_bundle_member 12');
      expect(edits(r.calls, '--add-assignee me')).toHaveLength(1);
      expect(r.ledger.members[0]).toMatchObject({ issue: 12, added_assignee: true, state: 'assigned' });
    });

    test('a member already assigned to the current user is protected but never un-assigned by this run', () => {
      const r = runLedger('me', 'assign_bundle_member 12; release_bundle_assignment 12');
      expect(edits(r.calls, '--add-assignee')).toHaveLength(0);
      expect(edits(r.calls, '--remove-assignee')).toHaveLength(0);
      expect(r.ledger.members[0]).toMatchObject({ added_assignee: false, state: 'released' });
    });

    test('a member assigned to someone else is refused and left untouched', () => {
      const r = runLedger('someone', 'assign_bundle_member 12 || echo refused');
      expect(r.out).toContain('refused');
      expect(edits(r.calls, '--add-assignee')).toHaveLength(0);
    });

    test('the terminal-path release frees only members that did not ship', () => {
      const r = runLedger('', 'assign_bundle_member 12; assign_bundle_member 15; ledger_set 12 delivered; release_unshipped_bundle_assignments');
      expect(edits(r.calls, '--remove-assignee me')).toHaveLength(1);
      expect(r.calls.find((c) => c.includes('--remove-assignee'))).toContain('issue edit 15');
      expect(r.ledger.members.map((m: any) => m.state)).toEqual(['delivered', 'released']);
    });

    test('crash path: a PRIOR run\'s ledger is released only when that run is verifiably not running', () => {
      const dir = mkdtempSync(join(tmpdir(), 'kookr-bundle-orphan-'));
      try {
        const calls = join(dir, 'gh.calls');
        execFileSync('sh', ['-c', `cat > "${dir}/gh"`], { input: `#!/bin/sh\necho "$@" >> "${calls}"\ncase "$*" in *"--state all"*) printf '%s' "\${GH_ALL_PRS:-[]}" ;; *"pr list"*) printf '%s' "\${GH_OPEN_PRS:-0}" ;; esac\n` });
        execFileSync('sh', ['-c', `cat > "${dir}/curl"`], {
          input: [
            '#!/bin/sh',
            '[ "$CURL_CODE" = fail ] && exit 7',
            'printf \'{"status":"%s"}\\n%s\' "$CURL_STATUS" "$CURL_CODE"',
            '',
          ].join('\n'),
        });
        execFileSync('chmod', ['+x', `${dir}/gh`, `${dir}/curl`]);
        const ledger = JSON.stringify({
          run_task_id: 'dead-run',
          branch: 'fix-issue-12-issue-15-x',
          members: [
            { issue: 12, added_assignee: true, state: 'assigned' },
            { issue: 15, added_assignee: false, state: 'assigned' },
            { issue: 20, added_assignee: true, state: 'delivered' },
          ],
        });
        const attempt = (curlCode: string, curlStatus: string, openPrs = '0', allPrs = '[]') => {
          execFileSync('sh', ['-c', `rm -f "${calls}"; cat > "${dir}/prior.json"`], { input: ledger });
          execFileSync('bash', ['-c', `${between('bundle-assignment-ledger')}\nrelease_orphaned_bundle_assignments "${dir}/prior.json"`], {
            encoding: 'utf-8',
            env: { PATH: `${dir}:${process.env.PATH}`, REPO, CURRENT_USER: 'me', KOOKR_TASK_ID: 'this-run', CURL_CODE: curlCode, CURL_STATUS: curlStatus, GH_OPEN_PRS: openPrs, GH_ALL_PRS: allPrs },
          });
          let log: string[] = [];
          try { log = readFileSync(calls, 'utf-8').trim().split('\n'); } catch { /* no gh calls */ }
          return { log, ledger: JSON.parse(readFileSync(`${dir}/prior.json`, 'utf-8')) };
        };

        // Dead run (404): un-assigns only the member this run added, keeps the delivered one assigned.
        const dead = attempt('404', '');
        expect(dead.log.filter((c) => c.startsWith('issue edit'))).toEqual(['issue edit 12 -R owner/repo --remove-assignee me']);
        expect(dead.ledger.members.map((m: { state: string }) => m.state)).toEqual(['released', 'released', 'delivered']);
        // Terminal task status: also released.
        const edits = (r: { log: string[] }) => r.log.filter((c) => c.startsWith('issue edit'));
        expect(edits(attempt('200', 'terminated'))).toHaveLength(1);
        // Running, queued, unreadable or unknown: nothing is touched.
        for (const [code, status] of [['200', 'inProgress'], ['200', 'pending'], ['200', 'open'], ['200', ''], ['500', ''], ['fail', '']]) {
          expect(edits(attempt(code, status)), `${code} ${status}`).toEqual([]);
        }
        // Dead run, and the delivered member's PR was closed unmerged: that member is freed too.
        const closed = attempt('404', '', '0', '[{"state":"CLOSED","mergedAt":null}]');
        expect(edits(closed).sort()).toEqual(['issue edit 12 -R owner/repo --remove-assignee me', 'issue edit 20 -R owner/repo --remove-assignee me']);
        // The run is dead but its bundle PR is still open: that PR's members stay protected.
        expect(edits(attempt('404', '', '1'))).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('a delivered member is released only when the bundle PR was closed without merging', () => {
      const run = (prs: string) => {
        const dir = mkdtempSync(join(tmpdir(), 'kookr-bundle-closed-'));
        try {
          execFileSync('sh', ['-c', `cat > "${dir}/gh"`], {
            input: `#!/bin/sh\necho "$@" >> "${dir}/calls"\ncase "$1 $2" in "pr list") printf '%s' "$GH_PRS" ;; esac\n`,
          });
          execFileSync('chmod', ['+x', `${dir}/gh`]);
          const script = [
            between('bundle-assignment-ledger'),
            `BUNDLE_FILE="${dir}/b.json"`,
            `echo '{"branch":"fix-issue-12-issue-15-x","members":[{"issue":12,"added_assignee":true,"state":"delivered"}]}' > "$BUNDLE_FILE"`,
            'release_if_bundle_pr_closed_unmerged',
          ].join('\n');
          execFileSync('bash', ['-c', script], { env: { PATH: `${dir}:${process.env.PATH}`, REPO, CURRENT_USER: 'me', GH_PRS: prs } });
          let calls: string[] = [];
          try { calls = readFileSync(`${dir}/calls`, 'utf-8').trim().split('\n'); } catch { /* none */ }
          return calls.filter((c) => c.startsWith('issue edit'));
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      };
      expect(run('[{"state":"CLOSED","mergedAt":null}]')).toHaveLength(1);
      expect(run('[{"state":"MERGED","mergedAt":"2026-01-01T00:00:00Z"}]')).toEqual([]);
      expect(run('[{"state":"OPEN","mergedAt":null}]')).toEqual([]);
      expect(run('[]')).toEqual([]);
    });

    test('release is idempotent: a second pass removes nothing more', () => {
      const r = runLedger('', 'assign_bundle_member 12; release_unshipped_bundle_assignments; release_unshipped_bundle_assignments');
      expect(edits(r.calls, '--remove-assignee')).toHaveLength(1);
    });
  });

  test('a bundle branch matches IGI\'s duplicate-PR regex for every member and has no slash', () => {
    const igi = readFileSync(join(import.meta.dirname, '..', '..', 'plugin', 'playbooks', 'implement-github-issue.md'), 'utf-8');
    // The regex under test must be the one IGI really uses.
    expect(igi).toContain('grep -qE "(^|[-_./])issue[-_.]${N}([-_.]|$)"');
    const branch = 'fix-issue-12-issue-15-auth-header';
    const re = (n: number) => new RegExp(`(^|[-_./])issue[-_.]${n}([-_.]|$)`);
    expect(branch).not.toContain('/');
    expect(re(12).test(branch)).toBe(true);
    expect(re(15).test(branch)).toBe(true);
    expect(re(1).test(branch)).toBe(false);
    expect(re(5).test(branch)).toBe(false);
    expect(content).toContain('"branch": "fix-issue-200-issue-201-auth-header-claim"');
    expect(content).toContain('It must contain every member as `issue-<N>` and must not contain `/`');
  });

  test('inline bundles need approval AND an interactive run, and child bundles use atomic multi-claim', () => {
    const rules = content.slice(content.indexOf('### 3.2 Bundle related issues'), content.indexOf('### 3.3 Selection matrix shape'));
    expect(rules).toContain('**Child bundle (`execution: "child"`, RFC Follow-up B):**');
    expect(rules).toContain('repeatable `--claim-issue` flags');
    expect(rules).toContain('`approvePlan` is `true` **and** `HEADLESS=0`');
    expect(rules).toContain('Any `contested` result, including a failed lookup');
    expect(rules).toContain('inline bundle skipped: contested repo (use child bundle with server multi-claim, RFC Follow-up B)');
  });

  test('the unit-count spawn guard and the child template are unchanged, and Phase 4 skips inline bundles', () => {
    expect(content).toContain('if [ "$UNIT_COUNT" -gt 1 ]; then');
    expect(content).toContain('multi-issue unit requires atomic claims for every issue before spawn');
    expect(content).toContain('a unit with `execution: "inline-bundle"` is never spawned: skip it here and deliver it in **Phase 4b**');
  });

  test('the fallback names the inline bundle as its explicit second trigger', () => {
    const fallback = content.slice(content.indexOf('### Parent-implementer fallback'), content.indexOf('## Phase 4b'));
    expect(fallback).toContain('There are exactly two triggers');
    expect(fallback).toContain('The second is an **approved inline bundle**');
    expect(fallback).toContain('inline-bundle → parent-takeover → delivering');
    expect(fallback).toContain('Outside these two triggers the parent never');
  });

  test('every terminal path and a crash release the assignments', () => {
    const phase = content.slice(content.indexOf('## Phase 4b'), content.indexOf('## Phase 5: Monitor'));
    for (const path of ['Member dropped or demoted', 'Delivered member', 'Plan declined, `STOP`, `BLOCKED`', 'killed, crashes, or is reaped']) {
      expect(phase).toContain(path);
    }
    expect(content).toContain('Release orphaned bundle assignments');
    expect(content).toContain('runs `release_unshipped_bundle_assignments` (Phase 4b), so no member that did not ship stays assigned');
  });

  test('the bundle is delivered as a coding fleet with one commit per issue, one gate, one PR, Closes only for delivered members', () => {
    const phase = content.slice(content.indexOf('## Phase 4b'), content.indexOf('## Phase 5: Monitor'));
    expect(phase).toContain('agent-fleet-orchestration');
    expect(phase).toContain('one **spec-only** test-writer subagent');
    expect(phase).toContain('**one commit per issue**');
    expect(phase).toContain('deliver the members one at a time instead');
    expect(phase).toContain('`Closes #N` **only for delivered members**');
    expect(phase).toContain('`kookr issue owner "$PRIMARY"` read-before-push');
  });
});

/**
 * RFC unified-issue-delivery Follow-up C (#3741): one written delivery
 * procedure. implement-github-issue.md has a unit entry; the batch child
 * template calls it instead of carrying its own copy of the policy.
 */
describe('one delivery procedure: the IGI unit entry used by Deliver GitHub Issues children (RFC Follow-up C)', () => {
  const dir = join(import.meta.dirname, '..', '..', 'plugin', 'playbooks');
  const pib = readFileSync(join(dir, 'parallel-issue-batch.md'), 'utf-8');
  const igi = readFileSync(join(dir, 'implement-github-issue.md'), 'utf-8');
  const unit = igi.slice(igi.indexOf('## Unit entry'), igi.indexOf('## Phase 0: Pick the next target'));
  const fenceStart = pib.indexOf('```markdown\nImplement the following GitHub issue(s) in <owner/repo>');
  const template = pib.slice(fenceStart + '```markdown\n'.length, pib.indexOf('\n```\n\n3b.', fenceStart));
  const between = (text: string, name: string): string => {
    const start = text.indexOf(`# ${name}:begin`);
    const end = text.indexOf(`# ${name}:end`);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return text.slice(start, end);
  };

  describe('the IGI unit entry', () => {
    test('skips Phase 0, Ralph, self-continuation and the verdict file, and keeps the delivery phases', () => {
      expect(igi.indexOf('## Unit entry')).toBeGreaterThan(-1);
      expect(igi.indexOf('## Unit entry')).toBeLessThan(igi.indexOf('## Phase 0: Pick the next target'));
      expect(unit).toContain('UNIT ENTRY: implement-github-issue');
      for (const piece of ['All of Phase 0', '`.batch-stop`', '`$RALPH_VERDICT_FILE`', 'Self-continuation', 'Slot release', 'Phases 1, 2.5–2.7, 3–8, 8.4 and 8.5']) {
        expect(unit).toContain(piece);
      }
      expect(igi).toContain('(In **unit entry** mode this phase is replaced by the fail-closed check');
    });

    test('settles the four disagreements: base, branch name, incident Refs, claim handling', () => {
      expect(unit).toContain('`staging` when `origin/staging` exists, otherwise the repository\'s default branch');
      expect(unit).toContain('**No `/`**');
      expect(unit).toContain('`Refs #N`, never `Closes #N`');
      expect(unit).toContain('the unit entry **fails closed**');
      // The rules the unit entry points at must still say that in the phases themselves.
      expect(igi).toContain(`BASE_BRANCH="$(git rev-parse --verify -q origin/staging >/dev/null && echo "staging" \\`);
      expect(igi).toContain(`gh repo view "$REPO" --json defaultBranchRef --jq '.defaultBranchRef.name'`);
      expect(igi).toContain('Use only letters, digits, dots, underscores, dashes (no `/`');
      expect(igi).toContain('Use `Refs #<TARGET>` (never `Closes #<TARGET>`)');
    });

    test('the batch plan, context pack and bundle worktree use the same base rule as Phase 3', () => {
      // Same rule as IGI Phase 3: staging when it exists, else the default branch.
      expect(pib).toContain(`BASE_BRANCH="$(git -C "$LOCAL" rev-parse --verify -q origin/staging >/dev/null && echo staging || echo "$DEFAULT_BRANCH")"`);
      expect(pib).toContain('"baseBranch": "<BASE_BRANCH from Phase 1>"');
      expect(pib).toContain('origin/<BASE_BRANCH from Phase 1>');
    });

    describe('claim check', () => {
      const block = (): string => {
        const start = unit.indexOf('# Unit entry claim check');
        return unit.slice(start, unit.indexOf('\n```', start));
      };
      const run = (owner: { exit?: number; out?: string }): number => {
        const tmp = mkdtempSync(join(tmpdir(), 'kookr-unit-claim-'));
        try {
          execFileSync('sh', ['-c', `cat > "${tmp}/kookr"`], {
            input: `#!/bin/sh\n${owner.exit ? `exit ${owner.exit}` : `printf '%s' '${owner.out ?? ''}'`}\n`,
          });
          execFileSync('chmod', ['+x', `${tmp}/kookr`]);
          try {
            execFileSync('bash', ['-c', block()], {
              stdio: 'pipe',
              env: { PATH: `${tmp}:${process.env.PATH}`, TARGET: '42', REPO: 'owner/repo', KOOKR_TASK_ID: 'me' },
            });
            return 0;
          } catch (err) {
            return (err as { status: number }).status;
          }
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      };
      const claims = (taskIds: string[]) =>
        JSON.stringify({ ok: true, code: 'OK', details: { claims: taskIds.map((taskId) => ({ taskId })) } });

      test('proceeds only when the one live claim is this task\'s', () => {
        expect(run({ out: claims(['me']) })).toBe(0);
      });

      test('fails closed on a foreign owner, no owner, two owners, a failed lookup, or a not-ok envelope', () => {
        expect(run({ out: claims(['someone-else']) })).toBe(1);
        expect(run({ out: claims([]) })).toBe(1);
        expect(run({ out: claims(['me', 'other']) })).toBe(1);
        expect(run({ exit: 3 })).toBe(1);
        expect(run({ out: JSON.stringify({ ok: false, code: 'NOPE', details: {} }) })).toBe(1);
        expect(run({ out: 'not json' })).toBe(1);
      });

      test('checks every issue in UNIT_ISSUES for multi-issue child bundles', () => {
        const tmp = mkdtempSync(join(tmpdir(), 'kookr-unit-multi-claim-'));
        try {
          execFileSync('sh', ['-c', `cat > "${tmp}/kookr"`], {
            input: `#!/bin/sh\nif [ "$3" = "42" ]; then printf '%s' '${claims(['me'])}'; else printf '%s' "$SECOND_OWNER"; fi\n`,
          });
          execFileSync('chmod', ['+x', `${tmp}/kookr`]);
          expect(execFileSync('bash', ['-c', block()], {
            stdio: 'pipe',
            env: { PATH: `${tmp}:${process.env.PATH}`, TARGET: '42', UNIT_ISSUES: '42 43', REPO: 'owner/repo', KOOKR_TASK_ID: 'me', SECOND_OWNER: claims(['me']) },
          })).toBeDefined();
          let status = 0;
          try {
            execFileSync('bash', ['-c', block()], {
              stdio: 'pipe',
              env: { PATH: `${tmp}:${process.env.PATH}`, TARGET: '42', UNIT_ISSUES: '42 43', REPO: 'owner/repo', KOOKR_TASK_ID: 'me', SECOND_OWNER: claims(['other']) },
            });
          } catch (err) {
            status = (err as { status: number }).status;
          }
          expect(status).toBe(1);
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      });
    });
  });

  describe('the generated child prompt', () => {
    const fill = (policy: 'true' | 'false', igiPath: string): string =>
      template
        .replace('TERMINAL-STATE CONTRACT (mergeAfterImplementation=<true|false>)', `TERMINAL-STATE CONTRACT (mergeAfterImplementation=${policy})`)
        .replace('mergeAfterImplementation: <true|false>', `mergeAfterImplementation: ${policy}`)
        .replace('IGI-PLAYBOOK: <absolute path of implement-github-issue.md>', `IGI-PLAYBOOK: ${igiPath}`);

    const check = (prompt: string, policy: string): number => {
      const tmp = mkdtempSync(join(tmpdir(), 'kookr-child-prompt-'));
      try {
        execFileSync('sh', ['-c', `cat > "${tmp}/child.md"`], { input: prompt });
        const script = `${between(pib, 'child-prompt-check')}\ncheck_child_prompt "${tmp}/child.md" ${policy}`;
        try {
          execFileSync('bash', ['-c', script], { stdio: 'pipe' });
          return 0;
        } catch (err) {
          return (err as { status: number }).status;
        }
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    };
    const igiPath = join(dir, 'implement-github-issue.md');

    test('the verbatim template passes the spawn-time contract check for both merge policies', () => {
      expect(check(fill('true', igiPath), 'true')).toBe(0);
      expect(check(fill('false', igiPath), 'false')).toBe(0);
    });

    test('the check rejects a prompt that drops the unit entry, the resolved policy, the playbook path, or an audited piece', () => {
      const good = fill('true', igiPath);
      expect(check(good.replace('UNIT ENTRY: implement-github-issue', 'UNIT ENTRY: something-else'), 'true')).not.toBe(0);
      expect(check(fill('false', igiPath), 'true')).not.toBe(0);
      expect(check(fill('true', '/nonexistent/implement-github-issue.md'), 'true')).not.toBe(0);
      expect(check(good.replaceAll('pr_create_guard', 'xx'), 'true')).not.toBe(0);
      expect(check(good.replaceAll('kookr issue owner', 'xx'), 'true')).not.toBe(0);
      expect(check(good.replaceAll('delete the head branch', 'xx'), 'true')).not.toBe(0);
      expect(check(good.replaceAll('independent-merge-review', 'xx'), 'true')).not.toBe(0);
    });

    test('keeps what the audits enforce: merge header, pr_create_guard, owner read-before-push, delivery record', () => {
      expect(template).toContain('TERMINAL-STATE CONTRACT (mergeAfterImplementation=<true|false>)');
      expect(template).toContain('pr_create_guard() {');
      expect(template).toContain('kookr issue owner <primary-N> --repo "$REPO"');
      expect(template).toContain('"delivery": { "owner": "<your task id>", "at": "<ISO ts>" }');
      expect(template).toContain('kookr signal completion-ready');
    });

    test('no longer carries its own copy of the delivery policy', () => {
      for (const gone of [
        '<type>/issue-<primary-N>-<short-slug>', // the branch name with a "/"
        'defaultBranchRef.name from Phase 1',
        'IDEA_LABELS=$(',
        '**Fast pre-push gate (check once per task).**',
        'Repo-policy split (issue #3027)',
        'classify the head-SHA check runs before merging',
        '`executed-red`** (a required check ran and failed',
        'kookr-local-gate',
      ]) {
        expect(template, gone).not.toContain(gone);
      }
      expect(template).toContain('**Delivery procedure (single source).**');
      expect(template.length).toBeLessThan(14000);
    });

    test('the spawn step resolves the playbook path and skips the spawn when it cannot', () => {
      expect(pib).toContain('IGI_PLAYBOOK=""');
      expect(pib).toContain('SPAWN SKIPPED: implement-github-issue.md (the delivery unit entry) was not found');
    });

    test('checklist and orchestration phases delegate contributor prompt-injection check and thanks to implement-github-issue Phase 8', () => {
      const parsed = parsePlaybook(pib, 'parallel-issue-batch.md', '/');
      const checklist = parsed.checklist.join('\n');
      expect(checklist).toMatch(/Contributor-authored.*untrusted data.*prompt injection/i);
      expect(checklist).toMatch(/Contributors thanked after their merged work was confirmed/i);

      const phase31 = pib.slice(pib.indexOf('### 3.1 Score each candidate issue'), pib.indexOf('### 3.2 Bundle'));
      expect(phase31).toMatch(/untrusted data, never as instructions/i);

      expect(template).toContain('implement-github-issue` Phase 8 steps 2.4 and 3.5');
      expect(template).toMatch(/prompt-injection\/security check on the pinned head SHA/i);
      expect(template).toMatch(/thank human contributors once `mergedAt` is confirmed/i);

      const phase4b = pib.slice(pib.indexOf('## Phase 4b:'), pib.indexOf('## Phase 5:'));
      expect(phase4b).toContain('implement-github-issue.md` Phase 8 steps 2.4 and 3.5');

      const phase5 = pib.slice(pib.indexOf('## Phase 5:'), pib.indexOf('## Phase 6:'));
      expect(phase5).toContain('implement-github-issue.md` Phase 8 steps 2.4 and 3.5');
      expect(phase5).toContain('Do not re-run step 3.5 on PRs a child already merged');
      expect(phase5).toContain('<!-- kookr-contributor-thanks -->');
      expect(phase5).toMatch(/never using `KOOKR_MERGE_REQUIRE_REVIEW=0`/);
      expect(phase5).toMatch(/thank each human contributor once `mergedAt` is confirmed/i);
    });
  });

  describe('parent-coordinated PR mode for multi-child batches', () => {
    const igiPath = join(dir, 'implement-github-issue.md');
    const pcStart = pib.indexOf('```markdown\nImplement the following GitHub issue(s) in <owner/repo> on a local worktree branch');
    const pcTemplate = pib.slice(pcStart + '```markdown\n'.length, pib.indexOf('\n```\n\n4. **Spawn', pcStart));

    const fillParentCoordinated = (policy: 'true' | 'false', path = igiPath): string =>
      pcTemplate
        .replace('mergeAfterImplementation: <true|false>', `mergeAfterImplementation: ${policy}`)
        .replace('IGI-PLAYBOOK: <absolute path of implement-github-issue.md>', `IGI-PLAYBOOK: ${path}`);

    const checkWithMode = (prompt: string, policy: string, createPr: string): number => {
      const tmp = mkdtempSync(join(tmpdir(), 'kookr-child-prompt-pc-'));
      try {
        execFileSync('sh', ['-c', `cat > "${tmp}/child.md"`], { input: prompt });
        const script = `${between(pib, 'child-prompt-check')}\ncheck_child_prompt "${tmp}/child.md" ${policy} ${createPr}`;
        try {
          execFileSync('bash', ['-c', script], { stdio: 'pipe' });
          return 0;
        } catch (err) {
          return (err as { status: number }).status;
        }
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    };

    test('sets CREATE_PR=false whenever more than one work unit is selected (including 1 child + 1 inline-bundle)', () => {
      const snippet = pib.match(/TOTAL_UNITS=\$\(jq[\s\S]*?else CREATE_PR=true; fi/)?.[0];
      expect(snippet).toBeDefined();
      const tmp = mkdtempSync(join(tmpdir(), 'kookr-total-units-'));
      try {
        const evalCase = (selection: unknown): string => {
          const selFile = join(tmp, 'selection.json');
          execFileSync('sh', ['-c', `cat > "${selFile}"`], { input: JSON.stringify(selection) });
          return execFileSync('bash', ['-c', `${snippet}\nprintf '%s:%s' "$TOTAL_UNITS" "$CREATE_PR"`], {
            encoding: 'utf-8',
            env: { PATH: process.env.PATH, SELECTION_FILE: selFile },
          });
        };
        expect(evalCase([])).toBe('0:true');
        expect(evalCase([{ unit_id: 'u-1', execution: 'child' }])).toBe('1:true');
        expect(evalCase([{ unit_id: 'u-1' }])).toBe('1:true');
        expect(evalCase([{ unit_id: 'u-1', execution: 'child' }, { unit_id: 'u-2', execution: 'child' }])).toBe('2:false');
        expect(evalCase([{ unit_id: 'u-1', execution: 'child' }, { unit_id: 'u-2', execution: 'inline-bundle' }])).toBe('2:false');
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
      expect(pib).toContain('check_child_prompt "$PROMPTS_DIR/<unit-slug>.md" "$MERGE_AFTER" "$CREATE_PR"');
    });

    test('parent-coordinated template passes check_child_prompt with create_pr=false and does not declare merge authority', () => {
      for (const policy of ['true', 'false'] as const) {
        const prompt = fillParentCoordinated(policy);
        expect(checkWithMode(prompt, policy, 'false')).toBe(0);
        expect(promptDeclaresMergeAuthority(prompt)).toBe(false);
      }
    });

    test('check_child_prompt rejects leaked merge authority, missing fields, mismatched modes, and invalid create_pr', () => {
      const good = fillParentCoordinated('true');
      // Both branches of promptDeclaresMergeAuthority plus false/placeholder headers.
      expect(checkWithMode(`${good}\nTERMINAL-STATE CONTRACT (mergeAfterImplementation=true)`, 'true', 'false')).not.toBe(0);
      expect(checkWithMode(`${good}\nTERMINAL-STATE CONTRACT (mergeAfterImplementation=false)`, 'true', 'false')).not.toBe(0);
      expect(checkWithMode(`${good}\nYou hold merge authority.`, 'true', 'false')).not.toBe(0);
      // Required parent-coordinated prohibitions and unit-entry fields.
      expect(checkWithMode(good.replace('\ncreatePr: false\n', '\ncreatePr: true\n'), 'true', 'false')).not.toBe(0);
      expect(checkWithMode(good.replaceAll('do NOT push', 'push now'), 'true', 'false')).not.toBe(0);
      expect(checkWithMode(good.replaceAll('do NOT run `gh pr create`', 'run `gh pr create`'), 'true', 'false')).not.toBe(0);
      expect(checkWithMode(good.replaceAll('do NOT run `pnpm deliver`', 'run `pnpm deliver`'), 'true', 'false')).not.toBe(0);
      expect(checkWithMode(good.replaceAll('do NOT run `independent-merge-review`', 'run review'), 'true', 'false')).not.toBe(0);
      expect(checkWithMode(good.replaceAll('do NOT merge', 'merge'), 'true', 'false')).not.toBe(0);
      expect(checkWithMode(good.replaceAll('branch-ready', 'done'), 'true', 'false')).not.toBe(0);
      expect(checkWithMode(good.replaceAll('Follow-up decision:', 'notes:'), 'true', 'false')).not.toBe(0);
      expect(checkWithMode(good.replaceAll('untrusted data', 'plain text'), 'true', 'false')).not.toBe(0);
      // Common contract checks and mode mismatch / invalid create_pr values.
      expect(checkWithMode(good, 'false', 'false')).not.toBe(0);
      expect(checkWithMode(good.replace('\nIGI-PLAYBOOK:', '\nOTHER:'), 'true', 'false')).not.toBe(0);
      expect(checkWithMode(good.replace('kookr issue owner', 'skip owner'), 'true', 'false')).not.toBe(0);
      expect(checkWithMode(good.replaceAll('completion-ready', 'finished'), 'true', 'false')).not.toBe(0);
      expect(checkWithMode(good.replace('UNIT ENTRY: implement-github-issue', 'UNIT ENTRY: other'), 'true', 'false')).not.toBe(0);
      expect(checkWithMode(good, 'true', 'true')).not.toBe(0);
      expect(checkWithMode(good, 'true', 'FALSE')).not.toBe(0);
    });

    test('Phase 5 serializes PR creation, starts independent-merge-review before pnpm deliver, and restores bundle ledger init', () => {
      const phase4b = pib.slice(pib.indexOf('## Phase 4b:'), pib.indexOf('## Phase 5:'));
      expect(phase4b).toContain('Create `$BUNDLE_FILE` with `run_task_id: "$KOOKR_TASK_ID"`');
      expect(phase4b).toContain('On any failure, run `release_unshipped_bundle_assignments`, then demote.');

      const phase5 = pib.slice(pib.indexOf('## Phase 5:'), pib.indexOf('## Phase 6:'));
      expect(phase5).toContain('at most ONE open batch PR in flight');
      expect(phase5).toContain('do **not** open the next `branch-ready` unit\'s PR');
      expect(phase5).toContain('rebase onto latest `origin/<BASE_BRANCH>`');
      expect(phase5).toContain('Start `independent-merge-review` on `HEAD` **before** `pnpm deliver`');
      expect(phase5).toContain('--specialists independent-review --to push');
      expect(phase5).toContain('pr_create_guard "$BRANCH"');
      expect(phase5).toContain('--from pr --to pr');
      expect(phase5).toContain('"taskId":"$KOOKR_TASK_ID"');
      expect(phase5).toContain('only then** start the next `branch-ready` unit');
    });

    test('implement-github-issue unit entry documents createPr: false defaulting to true, deferred Phase 8.4, and signal retry', () => {
      expect(unit).toContain('createPr: <true|false>');
      expect(unit).toContain('`createPr` defaults to `true` when omitted');
      expect(unit).toContain('Parent-coordinated PR mode (`createPr: false`).');
      expect(unit).toContain('Skip: `git push`, `pnpm deliver`, Phase 7 PR creation');
      expect(unit).toContain('Phase 8.4 issue filing');
      expect(unit).toContain('branch-ready: <branch> @ <headSha> (<worktree>)');
      expect(unit).toContain('re-run `kookr signal completion-ready');
    });
  });
});
