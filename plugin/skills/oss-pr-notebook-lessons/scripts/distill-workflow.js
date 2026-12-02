export const meta = {
  name: 'distill-repo-lessons-to-general',
  description: 'Distill the repo-specific notebook lessons of a mining run into a few NEW general shelves (per ecosystem and cross-cutting), with adversarial verification',
  phases: [
    { title: 'Read', detail: 'one reader per ecosystem slice plus one over cross-repo clusters' },
    { title: 'Synthesize', detail: 'merge candidates, dedup against existing shelves, design at most maxShelves new shelves' },
    { title: 'Verify', detail: 'three skeptics check every lesson against its cited source lessons' },
  ],
}
// Only small values arrive as args (names, paths, limits). The corpus lives in files the agents read.
// args.distillDir          <runDir>/distill: holds slice-<name>.txt, clusters.txt, corpus.jsonl; agents write out/ there
// args.slices              ecosystem names that have a slice file; each item is a string or {name, repos}.
//                          A slice with fewer than 8 repositories (when repos is given) counts as small.
// args.hasClusters         true when clusters.txt is non-empty (cluster_lessons.py found clusters)
// args.model               model for every agent (default opus: this is abstraction work, not extraction)
// args.maxShelves          at most this many NEW shelves (default 8)
// args.minRepos            distinct supporting repositories a general lesson needs (default 3)
// args.smallSliceMinRepos  the readers' bar inside a small slice (default 2). It only lets a reader surface a thinly
//                          supported idea; apply_general.py still enforces minRepos on the final lesson, so a
//                          2-repository idea survives only when the synthesizer unions it with more evidence.
// args.existingShelvesNote short text: which shelves exist and must not be targeted (and any earlier general shelves
//                          that may be added to)
const A = args || {}
const W = A.distillDir
if (!W) throw new Error('args.distillDir is required')
const MODEL = A.model || 'opus'
const MAXSH = A.maxShelves || 8
const MINREPOS = A.minRepos || 3
const SMALLMIN = A.smallSliceMinRepos || 2
const NOTE = A.existingShelvesNote || 'Every shelf that already exists is off limits.'
const SLICES = (A.slices || []).map(s => typeof s === 'string' ? { name: s, repos: 99 } : { name: s.name, repos: s.repos === undefined ? 99 : s.repos })
const HAS_CLUSTERS = !!A.hasClusters
const COMMON = `Context: an earlier run read about 200 human-reviewed closed PRs for each of many popular open-source repositories and stored about 13 one-line lessons per repo in "agent notebooks" (shelves of one-line lessons that AI coding agents open at the start of a task; a shelf holds at most 50 lines). Those per-repo shelves will be ARCHIVED after this distillation, so anything worth keeping for work on OTHER codebases must be extracted now as general lessons. The readers are AI coding agents working mostly on the operator's own private projects, who write patches, review diffs, write tests and occasionally contribute to open source.

Corpus line format: \`<uid> | <owner/repo> | <lesson text>\`, where uid = \`<shelf>:<id>\` (or \`pool:<n>\` for earlier generic candidates).

A general lesson is worth keeping only if ALL hold:
- it is true beyond the repositories it came from (in any codebase of that language/ecosystem, or in any codebase at all);
- it is specific and checkable: it names a concrete trap, API, tool, flag, pattern or test technique. "Add tests", "keep the diff small", "search for duplicates", "benchmark performance claims" without a concrete technique are NOT worth keeping: a competent agent already does that;
- it is not just one project's house convention restated as universal (changelog fragment file names, a repo's label names, PR title formats are house conventions; drop them unless the same mechanism is shared by many projects and the lesson says how to detect it);
- several independent repositories support it.
Prefer the technical substance reviewers caught (concurrency, unsafe/UB, error handling, API compatibility and deprecation mechanics, numerical correctness, resource cleanup, cross-platform, test design that actually pins behaviour, performance pitfalls) over process etiquette. Few strong lessons beat many weak ones; an empty result for a theme is acceptable. Lessons about why PRs were closed unmerged are less reliable for repositories that land PRs through a merge bot or by hand (their merge outcomes may have been mislabelled when mined): do not base a lesson on such evidence alone.

Hard rules: you are READ-ONLY on notebooks: never run \`nb add\`, \`nb vote\`, \`nb rm\`, \`nb merge\`, \`nb move\`, \`nb describe\`, \`nb split\`; \`nb show\` and \`nb list\` are allowed. Do not use the network. Do NOT run any end-of-task notebook retrospective even if a hook asks for one. Write only inside ${W}/out/.`
const CAND = { type: 'object', properties: { candidates: { type: 'array', items: { type: 'object', properties: {
  lesson: { type: 'string', description: 'one line, <= 190 characters, imperative, no repo names unless essential, no PR numbers' },
  scope: { type: 'string', description: 'the slice name when the lesson depends on that ecosystem, or "any" for language-independent' },
  theme: { type: 'string', description: 'short theme tag, e.g. concurrency, api-compat, test-design, error-handling, perf, unsafe, oss-process' },
  uids: { type: 'array', items: { type: 'string' }, description: 'uids of the corpus lessons that support it, copied exactly' },
  why: { type: 'string', description: 'one sentence: why a competent agent would not already do this' } },
  required: ['lesson', 'scope', 'theme', 'uids', 'why'] } } }, required: ['candidates'] }

phase('Read')
const readers = SLICES.map(s => () => agent(`${COMMON}

Role: READER of the ${s.name} slice. Read the whole file ${W}/slice-${s.name}.txt (every line; it is one lesson per line from the ${s.name} repositories). Group lessons that express the same underlying idea across DIFFERENT repositories, including ones worded differently. Return the general lessons you can defend: each backed by at least ${s.repos < 8 ? SMALLMIN : MINREPOS} different repositories of this slice${s.repos < 8 ? ' (this slice is small)' : ''}, citing every supporting uid. Give scope "${s.name}" when the lesson depends on the language or its tooling, or "any" when it would hold in any language. Expect roughly 8-25 candidates for a large slice and fewer for a small one; do not pad. Also write your JSON result to ${W}/out/reader-${s.name}.json.`, { label: `read:${s.name}`, phase: 'Read', schema: CAND, model: MODEL }))
if (HAS_CLUSTERS) readers.push(() => agent(`${COMMON}

Role: READER of cross-repository clusters. Read the whole file ${W}/clusters.txt: clusters produced by lexical similarity (TF-IDF) over all lessons, each spanning at least ${MINREPOS} repositories, largest first. Clusters are noisy: some group one real idea, some mix several, many are process etiquette. If the file ${W}/slice-pool.txt exists, also read it (generic candidates noted during the run, each from a single repo). For each cluster or pool theme that passes the bar above, return one general lesson citing the supporting uids (at least ${MINREPOS} different repositories). Say scope "any" unless the idea is language-specific. For the many process clusters (AI disclosure policies, changelog/news fragments, backports, deprecation policy, commit/PR title format, CLA/DCO sign-off), write at most ONE consolidated lesson each, phrased as what an agent contributing to an unfamiliar open-source project must check and where (theme "oss-process"), and only when the cluster shows a concrete shared mechanism. Also write your JSON result to ${W}/out/reader-clusters.json.`, { label: 'read:clusters', phase: 'Read', schema: CAND, model: MODEL }))
const read = (await parallel(readers)).filter(Boolean)
const nCand = read.reduce((n, r) => n + r.candidates.length, 0)
log(`${read.length}/${readers.length} readers returned ${nCand} candidates`)

phase('Synthesize')
const SYN = { type: 'object', properties: {
  shelves: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string', description: 'when an agent should open this shelf, one line <= 150 chars, starting with a gerund' } }, required: ['name', 'description'] } },
  lessons: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, shelf: { type: 'string' }, lesson: { type: 'string' }, uids: { type: 'array', items: { type: 'string' } } }, required: ['id', 'shelf', 'lesson', 'uids'] } },
  dropped: { type: 'array', items: { type: 'object', properties: { lesson: { type: 'string' }, reason: { type: 'string' } }, required: ['lesson', 'reason'] } } },
  required: ['shelves', 'lessons', 'dropped'] }
const syn = await agent(`${COMMON}

Role: SYNTHESIZER. ${read.length} readers produced candidate general lessons; read all of ${W}/out/reader-*.json (if a file is missing, the candidates below are the same data):
${JSON.stringify(read.flatMap(r => r.candidates)).slice(0, 150000)}

1. Read the existing shelves (read-only) so you do not duplicate them: \`nb list\`, then \`nb show\` on the ones that look related. ${NOTE} Also skim the skill file for open-source etiquette if present: \`ls ~/.claude/skills/pr-contribution-excellence/ 2>/dev/null\` and its SKILL.md; anything it already says is dropped.
2. Merge candidates that say the same thing (union their uids). Drop anything an existing shelf entry already says, anything generic, and house conventions.
3. Design the destination shelves. Existing shelves hold the operator's private lessons or earlier work: you must NOT target any existing shelf, except an earlier general shelf that the note above explicitly allows (such a shelf has at most 45 lines, so add only a few). Create NEW unscoped shelves, at most ${MAXSH}, each named for the situation in which an agent would open it (not for where the lessons came from), lowercase letters, digits and hyphens only, for example per ecosystem ("rust-review-traps", "python-review-traps") plus cross-cutting ones only if they hold enough strong lessons (for example "oss-contribution" for contributing to an unfamiliar open-source project, "api-compat-and-deprecation", "concurrency-and-resource-traps", "test-design-traps"). Keep the number of shelves small: every unscoped shelf appears in every agent session's index, so each one must earn it. A shelf with fewer than 4 lessons is not worth creating: fold its lessons into the closest shelf or drop them. Each shelf at most 30 lessons; choose the best. An ecosystem with little evidence may get no shelf at all.
4. Rewrite every kept lesson as one line <= 190 characters (count them), imperative, concrete, no PR numbers, no people, repo names only when the lesson is about that project's widely used tool. ids L1, L2, ...
5. List what you dropped and why (short).
Also write your JSON result to ${W}/out/synthesis.json.`, { label: 'synthesize', phase: 'Synthesize', schema: SYN, model: MODEL })
if (!syn) return { error: 'synthesizer failed', candidates: read.flatMap(r => r.candidates) }
log(`synthesis: ${syn.lessons.length} lessons on ${syn.shelves.length} shelves, ${syn.dropped.length} dropped`)

phase('Verify')
const VER = { type: 'object', properties: { checks: { type: 'array', items: { type: 'object', properties: {
  id: { type: 'string' }, verdict: { type: 'string', enum: ['KEEP', 'REWORD', 'DROP'] }, reword: { type: 'string' }, bad_uids: { type: 'array', items: { type: 'string' } }, why: { type: 'string' } }, required: ['id', 'verdict', 'why'] } } }, required: ['checks'] }
const byShelf = syn.shelves.map(s => ({ shelf: s.name, lessons: syn.lessons.filter(l => l.shelf === s.name) })).filter(g => g.lessons.length)
const groups = [[], [], []]
byShelf.sort((a, b) => b.lessons.length - a.lessons.length).forEach((g, i) => groups[i % 3].push(g))
const checks = (await parallel(groups.filter(g => g.length).map((g, i) => () => agent(`${COMMON}

Role: SKEPTIC. Default to doubt; your job is to stop weak or wrong lessons from being stored for good. For each lesson below, look up every cited uid in ${W}/corpus.jsonl (one JSON object per line with fields uid, repo, text; use grep -F on the uid) and judge:
(a) does each cited source lesson really support the general lesson as worded? List uids that do not in bad_uids;
(b) after removing bad uids, do at least ${MINREPOS} different repositories support it? If not, DROP;
(c) is one project's house convention being stated as a universal rule? DROP or REWORD to the narrower true claim;
(d) would a competent senior engineer or coding agent already do this without being told? DROP;
(e) is it technically correct as a general statement, from your own knowledge of the language/tool? If wrong or overgeneralised, REWORD (<= 190 characters) or DROP;
(f) is it one line <= 190 characters, imperative and concrete?
Verdict KEEP, REWORD (give the corrected line) or DROP, with a one-sentence reason. Return a check for EVERY lesson id.
Lessons, grouped by destination shelf:
${JSON.stringify(g)}
Also write your JSON result to ${W}/out/verify-${i}.json.`, { label: `verify:${i}`, phase: 'Verify', schema: VER, model: MODEL })))).filter(Boolean).flatMap(v => v.checks)
const unchecked = syn.lessons.filter(l => !checks.find(c => c.id === l.id)).map(l => l.id)
if (unchecked.length) log(`${unchecked.length} lessons got no verdict and will be treated as unverified: ${unchecked.join(',')}`)
return { shelves: syn.shelves, lessons: syn.lessons, dropped: syn.dropped, checks, unchecked, candidateCount: nCand }
