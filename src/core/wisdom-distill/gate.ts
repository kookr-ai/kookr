/**
 * Weekly wisdom distillation (issue #4316, slice M3): the drafts and the gate.
 *
 * The drafting model reads the pool and writes `drafts.json`. Each candidate is
 * either a **guard** (a mechanical, checkable rule: it belongs in a script or a
 * hook, so it goes into the report only) or a **judgment** (it becomes a store
 * entry). A judgment reaches `wisdom apply` only after all three gate checks
 * pass, cheapest first:
 *
 *  (b) source independence, the package's own rule: at least 3 sources after
 *      de-duplication by (kind, ref, task), from at least 2 different tasks,
 *      with all `wisdom-kb` sources counting as one. Checked before anything
 *      else costs a call.
 *  (a) `wisdom validate --strict` on a temp copy of the store with the entry
 *      added (run.ts).
 *  (c) a blind check by a model of a different family than the drafter. The
 *      checker sees only claim, applies_when, fails_when and opposite.
 *
 * Everything here is deterministic; the one model call is behind
 * {@link BlindChecker}, which the caller supplies.
 */
import { exclusionReason, looksRepoSpecific, type PoolItem, type PoolKind } from './sources.js';

export const MAX_DRAFTED = 20;
export const MAX_APPLIED = 5;

export const TRIGGERS = ['commit', 'pr-create', 'merge', 'reply', 'plan', 'triage', 'review', 'any'] as const;
export type Trigger = (typeof TRIGGERS)[number];

export interface GuardDraft {
  outcome: 'guard';
  title: string;
}

export interface JudgmentDraft {
  outcome: 'judgment';
  kind: string;
  claim: string;
  applies_when: string;
  fails_when: string;
  opposite: { text: string; cue: string };
  triggers: Trigger[];
  tags: string[];
  sources: string[];
  /** A short kebab-case name the drafter proposes for the entry id (`w-<slug>`); the run checks it and falls back to a numbered id. */
  slug?: string;
}

export type Draft = GuardDraft | JudgmentDraft;

export interface DraftsFile {
  drafter_model: string;
  candidates: unknown[];
}

/** A parse failure keeps whatever claim text it could find, for the report. */
export type ParsedDraft = { ok: true; draft: Draft } | { ok: false; claim: string; reason: string };

const str = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

export function parseDraftsFile(raw: string): DraftsFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A fixed text: the parser's message quotes a snippet of the input, which
    // may be drafted text too short for the secret filter to recognise.
    throw new Error('drafts file is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('drafts file must be a JSON object');
  const obj = parsed as Record<string, unknown>;
  if (!str(obj.drafter_model)) throw new Error('drafts file needs "drafter_model", the id of the model that drafted the candidates');
  if (!Array.isArray(obj.candidates)) throw new Error('drafts file needs a "candidates" list');
  return { drafter_model: obj.drafter_model.trim(), candidates: obj.candidates };
}

/** Check one candidate's shape. Nothing is trimmed away silently: a bad field is a rejection. */
export function parseDraft(value: unknown): ParsedDraft {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, claim: '', reason: 'candidate is not an object' };
  const c = value as Record<string, unknown>;
  const claimText = str(c.claim) ? c.claim.trim() : str(c.title) ? c.title.trim() : '';
  const fail = (reason: string): ParsedDraft => ({ ok: false, claim: claimText, reason });

  if (c.outcome === 'guard') {
    if (!str(c.title)) return fail('guard needs a "title"');
    return { ok: true, draft: { outcome: 'guard', title: c.title.trim() } };
  }
  if (c.outcome !== 'judgment') return fail('"outcome" must be "guard" or "judgment"');

  if (!str(c.kind)) return fail('judgment needs a "kind"');
  for (const f of ['claim', 'applies_when', 'fails_when'] as const) if (!str(c[f])) return fail(`judgment needs a non-blank "${f}"`);
  const opp = c.opposite as Record<string, unknown> | undefined;
  if (!opp || typeof opp !== 'object' || !str(opp.text) || !str(opp.cue)) return fail('judgment needs "opposite" with a non-blank "text" and "cue"');
  if (!Array.isArray(c.triggers) || c.triggers.length === 0 || !c.triggers.every((t) => (TRIGGERS as readonly unknown[]).includes(t))) {
    return fail(`"triggers" must be a non-empty list of ${TRIGGERS.join('|')}`);
  }
  if (!Array.isArray(c.tags) || !c.tags.every(str)) return fail('"tags" must be a list of strings');
  if (!Array.isArray(c.sources) || !c.sources.every(str)) return fail('"sources" must be a list of pool ids');
  const claim = (c.claim as string).trim();
  if (claim.length > 300) return fail('claim is longer than 300 characters');
  return {
    ok: true,
    draft: {
      outcome: 'judgment',
      kind: (c.kind as string).trim(),
      claim,
      applies_when: (c.applies_when as string).trim(),
      fails_when: (c.fails_when as string).trim(),
      opposite: { text: (opp.text as string).trim(), cue: (opp.cue as string).trim() },
      triggers: [...new Set(c.triggers as Trigger[])],
      tags: [...new Set((c.tags as string[]).map((t) => t.trim().toLowerCase()))],
      sources: [...new Set((c.sources as string[]).map((s) => s.trim()))],
      ...(typeof c.slug === 'string' && c.slug.trim() !== '' ? { slug: c.slug.trim().toLowerCase() } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Content checks
// ---------------------------------------------------------------------------

const STOPWORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'your', 'with', 'that', 'this', 'from', 'when', 'what', 'how',
  'its', 'into', 'than', 'then', 'them', 'they', 'was', 'were', 'has', 'have', 'had', 'can', 'will', 'one', 'all',
  'any', 'only', 'also', 'before', 'after', 'about', 'there', 'their', 'which', 'while', 'does', 'did', 'each',
]);

export function contentWords(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 && !STOPWORDS.has(w)),
  );
}

/** Jaccard similarity of the content words of two texts, 0..1. */
export function similarity(a: string, b: string): number {
  const wa = contentWords(a);
  const wb = contentWords(b);
  if (wa.size === 0 || wb.size === 0) return 0;
  let inter = 0;
  for (const w of wa) if (wb.has(w)) inter += 1;
  return inter / (wa.size + wb.size - inter);
}

/** Two claims at or above this similarity say the same thing. */
export const DUPLICATE_SIMILARITY = 0.6;

/** Phrases that make a `fails_when` or an opposite empty. */
const EMPTY_CONDITIONS = new Set([
  'never', 'n/a', 'na', 'none', 'nothing', 'always', 'rarely', 'sometimes', 'it depends', 'depends', 'unknown',
  'tbd', 'todo', 'no exceptions', 'not applicable', 'when it does not apply', 'when it fails', 'the opposite',
]);

function isEmptyCondition(text: string): boolean {
  const norm = text.toLowerCase().replace(/[.!]+$/, '').trim();
  return EMPTY_CONDITIONS.has(norm) || contentWords(text).size < 2;
}

/**
 * A judgment needs a real failure condition and a real opposite: not blank,
 * not a stock phrase, not a copy of the claim or of where it applies.
 */
export function substanceProblem(d: JudgmentDraft): string | null {
  if (isEmptyCondition(d.fails_when)) return 'fails_when is empty or a stock phrase; a judgment needs a real failure condition';
  if (similarity(d.fails_when, d.applies_when) >= 0.8) return 'fails_when restates applies_when';
  if (similarity(d.fails_when, d.claim) >= 0.8) return 'fails_when restates the claim';
  if (isEmptyCondition(d.opposite.text)) return 'opposite.text is empty or a stock phrase; a judgment needs a real opposite';
  if (similarity(d.opposite.text, d.claim) >= 0.8) return 'opposite.text restates the claim';
  if (contentWords(d.opposite.cue).size < 1) return 'opposite.cue names no observable fact';
  return null;
}

/** The text fields of a judgment that leave the run (the store, the checker, the report). */
export function judgmentTexts(d: JudgmentDraft): string[] {
  return [d.claim, d.applies_when, d.fails_when, d.opposite.text, d.opposite.cue, ...d.tags];
}

/** Why a drafted text may not leave the run, or null. */
export function draftedTextProblem(texts: string[]): string | null {
  for (const t of texts) {
    const why = exclusionReason(t);
    if (why) return `drafted text looks like it carries ${why === 'secret' ? 'a secret' : why === 'personal-data' ? 'personal data' : 'an agent-to-agent message'}`;
  }
  if (texts.slice(0, 5).some(looksRepoSpecific)) return 'drafted text names a repository, issue or file; entries must be general';
  return null;
}

// ---------------------------------------------------------------------------
// (b) Source independence
// ---------------------------------------------------------------------------

export interface EntrySource {
  kind: PoolKind;
  ref: string;
  task?: string;
}

export interface Independence {
  sources: number;
  tasks: number;
  ok: boolean;
}

/**
 * The package's DP-9 count: de-duplicate by (kind, ref, task); all `wisdom-kb`
 * sources together are one source and add at most one task. A source without
 * a task adds no task.
 */
export function independence(sources: EntrySource[]): Independence {
  const seen = new Set<string>();
  const unique: EntrySource[] = [];
  for (const s of sources) {
    const key = JSON.stringify([s.kind, s.ref, s.task ?? null]);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(s);
  }
  const real = unique.filter((s) => s.kind !== 'wisdom-kb');
  const kb = unique.filter((s) => s.kind === 'wisdom-kb');
  const tasks = new Set(real.map((s) => s.task).filter((t): t is string => typeof t === 'string' && t !== ''));
  const kbTask = kb.map((s) => s.task).find((t): t is string => typeof t === 'string' && t !== '');
  if (kbTask) tasks.add(kbTask);
  const count = real.length + (kb.length > 0 ? 1 : 0);
  return { sources: count, tasks: tasks.size, ok: count >= 3 && tasks.size >= 2 };
}

export function entrySources(items: PoolItem[]): EntrySource[] {
  return items.map((i) => ({ kind: i.kind, ref: i.ref, ...(i.task ? { task: i.task } : {}) }));
}

// ---------------------------------------------------------------------------
// (c) The blind check
// ---------------------------------------------------------------------------

/** Exactly what the checker sees. No sources, task ids, notebook text or reasoning. */
export interface BlindPayload {
  claim: string;
  applies_when: string;
  fails_when: string;
  opposite: { text: string; cue: string };
}

export function blindPayload(d: JudgmentDraft): BlindPayload {
  return {
    claim: d.claim,
    applies_when: d.applies_when,
    fails_when: d.fails_when,
    opposite: { text: d.opposite.text, cue: d.opposite.cue },
  };
}

export type CheckOutcome =
  | { verdict: 'keep' | 'reject'; reason: string }
  /** `unavailable`: the provider cannot be reached or refuses us; ends the gate for the run. */
  | { error: 'unavailable' | 'transient' | 'unparseable'; detail: string };

export interface BlindChecker {
  model: string;
  family: ModelFamily;
  check(payload: BlindPayload): Promise<CheckOutcome>;
}

/** Picks a checker of another family than the drafter's, or says why none is reachable. */
export type CheckerResolver = (drafterFamily: ModelFamily) => BlindChecker | { unavailable: string };

export const BLIND_CHECK_SYSTEM_PROMPT = [
  'You review one piece of advice meant for AI coding agents. You see only the advice: when it applies, when it fails, and the competing advice with the cue that picks between them.',
  'Answer "keep" only if all of these hold: the claim is plausibly true and useful beyond one project; applies_when and fails_when describe real, recognisable situations; the opposite is genuine competing advice and the cue would actually tell the two apart.',
  'Answer "reject" for a platitude, a claim that is wrong or unsafe, advice tied to one repository or tool version, a fails_when or opposite that is empty or a restatement, or a self-contradiction.',
  'Reply with JSON only, no prose: {"verdict":"keep"|"reject","reason":"<one sentence>"}',
].join('\n');

export function blindCheckUserMessage(payload: BlindPayload): string {
  return JSON.stringify(payload);
}

/** Parse the checker's reply. Anything but a clear keep/reject is unparseable. */
export function parseVerdict(text: string | null): CheckOutcome {
  if (!text) return { error: 'unparseable', detail: 'empty reply' };
  const m = /\{[\s\S]*\}/.exec(text);
  if (!m) return { error: 'unparseable', detail: 'no JSON object in the reply' };
  try {
    const obj = JSON.parse(m[0]) as Record<string, unknown>;
    const verdict = typeof obj.verdict === 'string' ? obj.verdict.trim().toLowerCase() : '';
    if (verdict !== 'keep' && verdict !== 'reject') return { error: 'unparseable', detail: 'verdict is neither keep nor reject' };
    const reason = typeof obj.reason === 'string' && obj.reason.trim() !== '' ? obj.reason.trim().slice(0, 300) : '(no reason given)';
    return { verdict, reason };
  } catch {
    return { error: 'unparseable', detail: 'reply JSON does not parse' };
  }
}

export type ModelFamily = 'anthropic' | 'openai' | 'google' | 'deepseek' | 'qwen' | 'xai' | 'meta' | 'mistral' | 'unknown';

/**
 * The family a model id belongs to, from its id alone. An id this cannot
 * place is `unknown`, and the gate then cannot promise two families.
 */
export function modelFamily(modelId: string): ModelFamily {
  const id = modelId.trim().toLowerCase();
  const bare = id.includes('/') ? id.slice(id.indexOf('/') + 1) : id;
  const vendor = id.includes('/') ? id.slice(0, id.indexOf('/')) : '';
  const is = (re: RegExp) => re.test(bare) || re.test(vendor);
  if (vendor === 'anthropic' || is(/^claude\b|^claude-/)) return 'anthropic';
  if (vendor === 'openai' || is(/^(gpt|o[1-9]|codex|chatgpt)\b|^(gpt|o[1-9]|codex)-/)) return 'openai';
  if (vendor === 'google' || is(/^gemini|^gemma/)) return 'google';
  if (vendor === 'deepseek' || vendor === 'deepseek-ai' || is(/^deepseek/)) return 'deepseek';
  if (vendor === 'qwen' || is(/^qwen/)) return 'qwen';
  if (vendor === 'x-ai' || vendor === 'xai' || is(/^grok/)) return 'xai';
  if (vendor === 'meta-llama' || vendor === 'meta' || is(/^llama/)) return 'meta';
  if (vendor === 'mistralai' || is(/^(mistral|mixtral|codestral|pixtral)/)) return 'mistral';
  return 'unknown';
}

// ---------------------------------------------------------------------------
// The entry and its approval
// ---------------------------------------------------------------------------

export interface GateRecord {
  week: string;
  drafterModel: string;
  drafterFamily: ModelFamily;
  checkerModel: string;
  checkerFamily: ModelFamily;
  checkerReason: string;
  independence: Independence;
  reportFile: string;
}

export function entryFileText(opts: {
  id: string;
  draft: JudgmentDraft;
  kind: 'technique' | 'value';
  status: 'active' | 'candidate';
  sources: EntrySource[];
  date: string;
  week: string;
}): string {
  const { draft } = opts;
  const fm = {
    id: opts.id,
    kind: opts.kind,
    claim: draft.claim,
    applies_when: draft.applies_when,
    fails_when: draft.fails_when,
    opposite: { text: draft.opposite.text, cue: draft.opposite.cue },
    triggers: draft.triggers,
    tags: draft.tags,
    sources: opts.sources,
    status: opts.status,
    created: opts.date,
    updated: opts.date,
  };
  // JSON is valid YAML, so the frontmatter needs no YAML escaping rules.
  return `---\n${JSON.stringify(fm, null, 2)}\n---\nDistilled by the weekly wisdom distillation, ${opts.week}.\n`;
}

/** The approval record `wisdom apply` checks (FR-APPLY-004): exactly these keys. */
export function approvalRecord(gate: GateRecord, at: string): {
  approved_by: string;
  method: 'panel';
  at: string;
  evidence: string[];
} {
  return {
    approved_by: `wisdom-distill gate (drafter ${gate.drafterModel}, blind checker ${gate.checkerModel})`,
    method: 'panel',
    at,
    evidence: [
      `weekly distillation ${gate.week}, report ${gate.reportFile}`,
      `drafted by ${gate.drafterModel} (${gate.drafterFamily} family)`,
      `source independence: ${gate.independence.sources} sources from ${gate.independence.tasks} tasks (need 3 from 2)`,
      'wisdom validate --strict on a temp copy of the store: passed',
      `blind check by ${gate.checkerModel} (${gate.checkerFamily} family), shown only claim, applies_when, fails_when and opposite: keep (${gate.checkerReason})`,
    ],
  };
}
