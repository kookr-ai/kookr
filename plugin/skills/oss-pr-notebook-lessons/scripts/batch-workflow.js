export const meta = {
  name: 'oss-pr-lessons-batch',
  description: 'Mine ~200 reviewed PRs per OSS repo for durable lessons, curate per repo, verify, and propose cross-repo generic promotions',
  phases: [
    { title: 'Mine', detail: '2 miners per repo (one per half of the PR dump)' },
    { title: 'Curate', detail: 'one curator per repo: dedup vs shelves, place, rewrite' },
    { title: 'Verify', detail: 'one skeptic per repo checks lessons against the dump' },
    { title: 'Promote', detail: 'cross-repo generic lessons for domain shelves' },
  ],
}
// Only small values arrive as args (names, paths, limits). Candidate payloads live in files the agents read.
const A = args || {}
const D = A.dumpsDir
const RUN = A.runDir
const repos = A.repos || []
const MODEL = A.model || 'sonnet'
const MAXL = A.maxLessonsPerRepo || 14
const MINREPOS = A.promotionMinRepos || 3
const MAXP = A.promotionsPerBatch === undefined ? 1 : A.promotionsPerBatch
const DOMAIN = (A.domainShelves || ['patch-author', 'code-review', 'test-quality-reviewer', 'change-verifier', 'failure-mode-analyst'])
const DOMAIN_LIST = DOMAIN.join(' ')
if (!D || !RUN) throw new Error('args.dumpsDir and args.runDir are required')
const GOAL = `Goal: extract durable lessons for AI coding agents (they write patches, review code, write tests, verify changes) from real code review on a popular open-source repository. A lesson is one line, <= 190 characters, imperative, concrete, true at another commit and on another task: a correctness trap reviewers keep catching, an API/compatibility/deprecation rule, a testing or benchmarking expectation, a performance or security pitfall, a repo convention (changelog/news fragments, commit/PR title format, where tests live, required tooling, CI gates, backports), or a recurring reason PRs get closed unmerged. NOT generic contribution etiquette (link the issue, fill the template, keep PRs small, add tests) unless the repo has a specific, checkable version of it. Every lesson cites evidence: PR numbers from the dump plus a short verbatim quote. Do not use the network: read only the dump file(s) and, for curators, run read-only \`nb show\`.`
const MINE = { type: 'object', properties: { lessons: { type: 'array', items: { type: 'object', properties: {
  lesson: { type: 'string' }, scope: { type: 'string', enum: ['repo', 'generic'] }, situation: { type: 'string', description: 'patch-author | code-review | test-quality-reviewer | change-verifier | failure-mode-analyst | repo-cartographer' }, support: { type: 'integer' }, evidence: { type: 'string' } },
  required: ['lesson', 'scope', 'situation', 'support', 'evidence'] } } }, required: ['lessons'] }
const CUR = { type: 'object', properties: {
  repo_lessons: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, shelf: { type: 'string' }, lesson: { type: 'string' }, evidence: { type: 'string' }, support: { type: 'integer' } }, required: ['id', 'shelf', 'lesson', 'evidence', 'support'] } },
  generic: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, shelf: { type: 'string' }, lesson: { type: 'string' }, evidence: { type: 'string' }, support: { type: 'integer' } }, required: ['id', 'shelf', 'lesson', 'evidence', 'support'] } },
  shelf_descriptions: { type: 'object', additionalProperties: { type: 'string' } } }, required: ['repo_lessons', 'generic'] }
const VER = { type: 'object', properties: { checks: { type: 'array', items: { type: 'object', properties: {
  id: { type: 'string' }, verdict: { type: 'string', enum: ['KEEP', 'REWORD', 'DROP'] }, reword: { type: 'string' }, why: { type: 'string' } }, required: ['id', 'verdict', 'why'] } } }, required: ['checks'] }

phase('Mine')
const perRepo = await pipeline(
  repos,
  r => parallel([0, 1].map(k => () => agent(`${GOAL}\n\nRepository: ${r.repo}. Read the whole file ${D}/${r.slug}.part${k}.txt (about 100 closed PRs with their human review comments; outcome MERGED or CLOSED-UNMERGED; note some repos merge through a bot so 'CLOSED-UNMERGED' may still be merged, look for '[Merged by' or bot merge notes). Return 10-25 lessons, best first, with support = number of independent PRs backing each.`, { label: `mine:${r.slug}:${k}`, phase: 'Mine', schema: MINE, model: MODEL }))).then(ms => ms.filter(Boolean).flatMap(m => m.lessons)),
  (cands, r) => agent(`${GOAL}\n\nRole: CURATOR for ${r.repo}. Candidates from two miners:\n${JSON.stringify(cands).slice(0, 60000)}\n
1. Read existing shelves (read-only): \`nb show ${DOMAIN_LIST} patch-author@${r.slug} code-review@${r.slug}\` (missing shelves are fine).
2. Merge duplicates (sum support), drop what an existing entry already says, drop vague, trivial or support-1 items unless high-impact and clearly evidenced.
3. repo_lessons: lessons only true for ${r.repo}; each must name something checkable in this repo (a file, directory, command, tool, label, bot, API, macro or documented rule) and be backed by at least 2 PRs. Drop lessons any repository would state (check for duplicate PRs first, keep PRs single-purpose, benchmark performance claims, disclose AI use) unless this repo has a specific mechanism for it that the lesson names. Drop lessons about how to read PR outcomes in the dump (merge bots, CLOSED-UNMERGED). Shelf must be '<situation>@${r.slug}': patch-author for conventions, process, gates and how to change code here; code-review ONLY for code-correctness traps reviewers catch in this codebase. If fewer than 4 lessons qualify for code-review, put them all on patch-author instead. At most ${MAXL} in total, best first, ids R1...
4. generic: lessons true in most codebases that this repo's reviews show clearly (support >= 3 PRs); shelf is an unscoped domain shelf (${DOMAIN.join(', ')}). At most 6, ids G1...
5. Rewrite each to one line <= 190 characters (count), no PR or issue numbers (not even '#123' as an example) or people's names inside the lesson text (evidence holds them).
6. shelf_descriptions: for each NEW '@${r.slug}' shelf, a one-line description of when to open it (e.g. "writing a patch for ${r.repo}: conventions and gates").`, { label: `curate:${r.slug}`, phase: 'Curate', schema: CUR, model: MODEL }),
  (cur, r) => cur ? agent(`${GOAL}\n\nRole: SKEPTIC for ${r.repo}. Default to doubt. For each lesson below, grep the dumps ${D}/${r.slug}.part0.txt and ${D}/${r.slug}.part1.txt for the cited PR numbers and quotes and check that they really support the lesson as worded, that it is not a one-off, and that it is <= 200 characters and actionable. Verdict KEEP, REWORD (give a corrected one-liner <= 190 chars) or DROP.\n${JSON.stringify({ repo_lessons: cur.repo_lessons, generic: cur.generic })}`, { label: `verify:${r.slug}`, phase: 'Verify', schema: VER, model: MODEL }).then(v => ({ repo: r.repo, slug: r.slug, curated: cur, checks: v ? v.checks : [] })) : { repo: r.repo, slug: r.slug, curated: null, checks: [] },
)
const done = perRepo.filter(Boolean)
const ok = (x, checks) => { const c = checks.find(k => k.id === x.id); if (!c || c.verdict === 'DROP') return null; return { ...x, lesson: c.verdict === 'REWORD' && c.reword ? c.reword : x.lesson } }
const genericNew = done.flatMap(d => d.curated ? d.curated.generic.map(g => ok(g, d.checks)).filter(Boolean).map(g => ({ ...g, repo: d.repo })) : [])
log(`curated ${done.filter(d => d.curated).length}/${repos.length} repos; ${genericNew.length} verified generic candidates`)

phase('Promote')
const PRO = { type: 'object', properties: { promote: { type: 'array', items: { type: 'object', properties: { shelf: { type: 'string' }, lesson: { type: 'string' }, repos: { type: 'array', items: { type: 'string' } }, why: { type: 'string' } }, required: ['shelf', 'lesson', 'repos', 'why'] } } }, required: ['promote'] }
const promo = (genericNew.length && MAXP > 0) ? await agent(`${GOAL}\n\nRole: PROMOTER of generic lessons to the shared domain shelves (each shelf is capped at 50 lines; every addition evicts the lowest-scored entry, so be selective).\nNew verified generic candidates (this batch):\n${JSON.stringify(genericNew).slice(0, 40000)}\nEarlier candidates not yet promoted (from previous batches, with their repos): read the last 60 entries of the key generic_pool in ${RUN}/progress.json (read-only).\n
Read the shelves read-only: \`nb show patch-author code-review test-quality-reviewer change-verifier failure-mode-analyst\`. Promote a lesson only if at least ${MINREPOS} DIFFERENT repositories support it, and only if it names a specific, checkable trap or practice that a competent engineer would not already apply by default (not 'keep the diff scoped', 'add a regression test', 'search for duplicates') (merge equivalent candidates across repos and list every supporting repo), AND no existing entry already says it or something close. One line <= 190 chars, no repo names unless needed. Return at most ${MAXP} promotion(s) (the strongest); returning none is the expected outcome for most batches.`, { label: 'promote', phase: 'Promote', schema: PRO, model: MODEL }) : { promote: [] }

return { repos: done.map(d => ({ repo: d.repo, slug: d.slug, repo_lessons: d.curated ? d.curated.repo_lessons.map(x => ok(x, d.checks)).filter(Boolean) : [], shelf_descriptions: d.curated ? (d.curated.shelf_descriptions || {}) : {}, dropped: d.checks.filter(c => c.verdict === 'DROP').length })), genericNew, promote: promo ? promo.promote : [] }
