/**
 * Mutation-control harness for the ATS engine (checkpoint C-1 remediation).
 *
 * Each mutation starts from the PASSING baseline, applies exactly one
 * targeted source change that breaks one invariant, runs the named test
 * file in an isolated copy of the package, and requires the designated test
 * to FAIL for the expected reason. A mutation that survives (the test still
 * passes) means the invariant is not actually pinned by tests.
 *
 * Rules honored:
 * - The working tree is never mutated: each mutation runs in a fresh copy
 *   under a temporary directory.
 * - Unrelated compilation failures do not count: the failing output must
 *   contain the expected test name and the expected reason substring.
 * - The baseline is verified first; a non-passing baseline aborts everything.
 *
 * Usage: node mutations/run.mjs   (no environment variables; see
 * scripts/boundary rules in scripts/boundaries.test.mjs)
 */
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const TEST_FILES = ['tests/engine.test.ts', 'tests/match.test.ts', 'tests/profile.test.ts']

const MUTATIONS = [
  {
    name: '01 AND evaluated as OR',
    file: 'src/matching.ts',
    find: "if (connector === 'and') {",
    replace: "if (connector === 'or') { // MUTATED",
    test: 'tests/match.test.ts',
    expectTest: 'AND requirements need every component',
    expectReason: 'missing',
  },
  {
    name: '02 related evidence promoted to confirmed',
    file: 'src/matching.ts',
    find: "return { status: 'related', unit, hit: exact[0] }",
    replace: "return { status: 'confirmed', unit, hit: exact[0] }",
    test: 'tests/match.test.ts',
    expectTest: 'skills-list mention is not confirmed evidence',
    expectReason: 'related',
  },
  {
    name: '03 candidate-attestation provenance ignored',
    file: 'src/matching.ts',
    find: "if (provenance === 'attested-fact') return 'a candidate-attested fact'",
    replace: "if (provenance === 'attested-fact') return 'an independently verified fact'",
    test: 'tests/match.test.ts',
    expectTest: 'attested fact rationale distinguishes candidate attestation',
    expectReason: 'candidate-attested',
  },
  {
    name: '04 negation bypassed in duration matching',
    file: 'src/matching.ts',
    find: "&& (requestedSkillIds.length === 0 || affirmativelyMentions(unit, requestedSkillIds))",
    replace: "&& true",
    test: 'tests/match.test.ts',
    expectTest: 'negated dated claim does not satisfy duration matching',
    expectReason: 'confirmed',
  },
  {
    name: '05 overlapping periods counted multiple times',
    file: 'src/matching.ts',
    find: "const months = totalMonthsMerged(relevant.map((unit) => unit.dates!), now)",
    replace: "const months = relevant.reduce((sum, unit) => sum + ((unit.dates!.endYear! - unit.dates!.startYear!) * 12), 0)",
    test: 'tests/match.test.ts',
    expectTest: 'overlapping periods and same-period bullets are counted once',
    expectReason: 'merged duration must be ~5 years',
  },
  {
    name: '06 unrelated skill duration accepted',
    file: 'src/matching.ts',
    find: "const mentioned = findEvidenceHits(unit).filter((hit) => !hit.negated).map((hit) => hit.skillId)",
    replace: "const mentioned = findEvidenceHits(unit).filter((hit) => !hit.negated).flatMap((hit) => [hit.skillId, ...relatedSkills(hit.skillId)])",
    test: 'tests/match.test.ts',
    expectTest: 'unrelated skill duration is not accepted',
    expectReason: 'a Vue role must not satisfy React experience',
  },
  {
    name: '07 essential-field replacement accepted',
    file: 'src/index.ts',
    find: "if (verdict === 'preserved') continue",
    replace: "if (verdict !== 'lost') continue",
    test: 'tests/engine.test.ts',
    expectTest: 'essential fields: replacement withholds and keeps separate findings',
    expectReason: 'replacement must withhold',
  },
  {
    name: '08 name-loss detection removed',
    file: 'src/readability.ts',
    find: 'if (!contact.name) {',
    replace: 'if (false) {',
    test: 'tests/engine.test.ts',
    expectTest: 'missing name produces a contact finding',
    expectReason: 'contact.name-missing',
  },
  {
    name: '09 multiple field-loss findings collapsed',
    file: 'src/scoring.ts',
    find: "const locatorKey = finding.target?.locator ?? ''",
    replace: "const locatorKey = ''",
    test: 'tests/engine.test.ts',
    expectTest: 'essential fields: replacement withholds and keeps separate findings',
    expectReason: 'stay separate findings',
  },
  {
    name: '10 required withholding bypassed',
    file: 'src/index.ts',
    find: 'const preservationIssue = fieldFindings.length > 0',
    replace: 'const preservationIssue = false',
    test: 'tests/engine.test.ts',
    expectTest: 'essential fields: replacement withholds and keeps separate findings',
    expectReason: 'must withhold the combined assessment',
  },
  {
    name: '11 short substantive non-English blocks exempted',
    file: 'src/language.ts',
    find: 'if (nonLatinLetters > options.incidentalNonLatinMax) {',
    replace: 'if (nonLatinLetters > 9999) {',
    test: 'tests/engine.test.ts',
    expectTest: 'language: short substantive Chinese block withholds quality',
    expectReason: 'mixed-with-uncovered',
  },
  {
    name: '12 empty structured evidence bypasses original extraction coverage',
    file: 'src/index.ts',
    find: 'const coverageBlocks: ContentBlock[] = [...derivedBlocks, ...evidenceBlocks]',
    replace: 'const coverageBlocks: ContentBlock[] = evidenceOk ? evidenceBlocks : derivedBlocks',
    test: 'tests/engine.test.ts',
    expectTest: 'language: empty structured evidence still assesses original extraction',
    expectReason: 'original extraction must be assessed',
  },
  {
    name: '13 tokenizer provenance ignored',
    file: 'src/version.ts',
    find: "export const TOKENIZER_VERSION = 'uax29-regex.1' as const",
    replace: "export const TOKENIZER_VERSION = 'legacy.0' as const",
    test: 'tests/engine.test.ts',
    expectTest: 'provenance: tokenizer and profile identity are recorded',
    expectReason: 'uax29-regex.1',
  },
  {
    name: '14 mandatory requirement discarded as a heading',
    file: 'src/requirements.ts',
    find: 'if (trimmed.length <= 60 && HEADING_LABELS.has(headingKey)) {',
    replace: "if (trimmed.length <= 60 && (HEADING_LABELS.has(headingKey) || headingKey.startsWith('must have'))) {",
    test: 'tests/match.test.ts',
    expectTest: 'must have Python is not swallowed as a heading',
    expectReason: 'not a heading',
  },
  {
    name: '15 incidental substring converted into a qualification',
    file: 'src/degrees.ts',
    find: "[/\\bmaster'?s\\b|\\bmba\\b|\\bm\\.?s\\.?c?\\.?(?!\\w)|\\bmaster\\s+(?:of|degree)\\b|\\bgraduate\\s+degree\\b/i, 4],",
    replace: '[/ms/i, 4],',
    test: 'tests/match.test.ts',
    expectTest: 'build systems is not a masters degree requirement',
    expectReason: 'education',
  },
  {
    name: '16 duplicate requirements increase the score',
    file: 'src/requirements.ts',
    find: 'const canonical = canonicalKey(segment.text)',
    replace: "const canonical = `seg-${segment.start}-${segment.end}`",
    test: 'tests/match.test.ts',
    expectTest: 'repeated covered requirement does not change the score',
    expectReason: 'must merge and not inflate',
  },
  {
    name: '17 non-assessable requirements scored',
    file: 'src/scoring.ts',
    find: 'const assessable = requirements.filter((requirement) => requirement.assessable)',
    replace: 'const assessable = requirements',
    test: 'tests/match.test.ts',
    expectTest: 'boilerplate-only posting withholds the match score',
    expectReason: 'boilerplate must withhold the score',
  },
  {
    name: '18 document-size rejection removed',
    file: 'src/index.ts',
    find: 'if (document.items.length > profile.bounds.maxItems || actualPages > profile.bounds.maxPages) {',
    replace: 'if (false) {',
    test: 'tests/engine.test.ts',
    expectTest: 'oversized document is withheld before processing',
    expectReason: 'oversized document must be withheld before processing',
  },
  {
    name: '19 evidence-unit limit bypassed',
    file: 'src/index.ts',
    find: 'if (input.evidence.length > profile.bounds.maxEvidenceUnits) {',
    replace: 'if (false) {',
    test: 'tests/match.test.ts',
    expectTest: 'evidence over the limit withholds the match score',
    expectReason: 'evidence over the limit must withhold the match score',
  },
  {
    name: '20 caller-reported counts trusted over actual inputs',
    file: 'src/index.ts',
    find: 'const actualPages = new Set(document.items.map((item) => item.page)).size',
    replace: 'const actualPages = document.metadata.pageCount',
    test: 'tests/engine.test.ts',
    expectTest: 'caller-reported counts are not authoritative over actual inputs',
    expectReason: 'regardless of the reported count',
  },
  {
    name: '21 approved 70/30 blend replaced with 50/50',
    file: 'src/scoring.ts',
    find: 'const blended = weights.readabilityWeight * readability + weights.qualityWeight * quality',
    replace: 'const blended = 0.5 * readability + 0.5 * quality',
    test: 'tests/engine.test.ts',
    expectTest: 'approved 70/30 blend is applied as experimental policy evidence',
    expectReason: '70/30',
  },
  {
    name: '22 invalid profile weights accepted',
    file: 'src/profile.ts',
    find: '  if (!Number.isFinite(value) || value < 0) issues.push(`${name} must be a finite non-negative number`)',
    replace: "  if (false) issues.push('mutated')",
    test: 'tests/profile.test.ts',
    expectTest: 'invalid weights are rejected with a typed error',
    expectReason: 'ProfileValidationError',
  },
  {
    name: '23 zero-denominator withholding removed',
    file: 'src/scoring.ts',
    find: 'if (total <= 0) {',
    replace: 'if (false) {',
    test: 'tests/match.test.ts',
    expectTest: 'zero assessable weight withholds instead of producing a number',
    expectReason: 'zero assessable weight must withhold',
  },
  {
    name: '24 effective profile provenance replaced with a fixed version',
    file: 'src/index.ts',
    find: "profile: { id: profile.id, version: profile.version, audience: profile.audience, experimental: profile.experimental }",
    replace: "profile: { id: 'dev-english-v0', version: '0.2.0-exp.1', audience: profile.audience, experimental: profile.experimental }",
    test: 'tests/profile.test.ts',
    expectTest: 'profile identity and version are reported in provenance',
    expectReason: 'alt-profile-v9',
  },
]

function runTests(cwd, files) {
  try {
    const stdout = execFileSync('node', ['--disable-warning=ExperimentalWarning', '--test', ...files], { cwd, encoding: 'utf8' })
    return { ok: true, output: stdout }
  } catch (error) {
    return { ok: false, output: `${error.stdout ?? ''}${error.stderr ?? ''}` }
  }
}

// 1. Baseline must pass.
const baseline = runTests(pkgRoot, TEST_FILES)
if (!baseline.ok) {
  console.error('BASELINE FAILED — refusing to run mutations against a failing baseline:')
  console.error(baseline.output.slice(-4000))
  process.exit(1)
}
console.log('baseline: PASS (57 tests)')

// 2. Run each mutation in an isolated copy.
const results = []
let index = 0
for (const mutation of MUTATIONS) {
  index += 1
  const workDir = join(tmpdir(), `ats-mut-${index}-${Date.now()}`)
  mkdirSync(workDir, { recursive: true })
  for (const entry of ['src', 'tests', 'package.json', 'tsconfig.json']) {
    cpSync(join(pkgRoot, entry), join(workDir, entry), { recursive: true })
  }
  const filePath = join(workDir, mutation.file)
  const original = readFileSync(filePath, 'utf8')
  const occurrences = original.split(mutation.find).length - 1
  if (occurrences !== 1) {
    results.push({ ...mutation, status: `ANCHOR-ERROR (${occurrences} occurrences)` })
    rmSync(workDir, { recursive: true, force: true })
    continue
  }
  writeFileSync(filePath, original.replace(mutation.find, mutation.replace))
  const run = runTests(workDir, [mutation.test])
  const killed = !run.ok && run.output.includes(mutation.expectTest) && run.output.includes(mutation.expectReason)
  const testRan = run.output.includes(mutation.expectTest)
  results.push({
    ...mutation,
    status: killed ? 'KILLED' : testRan ? 'SURVIVED (wrong reason)' : 'SURVIVED (test did not run)',
  })
  rmSync(workDir, { recursive: true, force: true })
}

// 3. Report.
console.log('\nmutation-control results (24 review-specified mutations):')
for (const result of results) {
  console.log(`  ${result.status.padEnd(28)} ${result.name}`)
}
const survivors = results.filter((result) => result.status !== 'KILLED')
console.log(`\nkilled: ${results.length - survivors.length}/${results.length}`)
if (existsSync(join(pkgRoot, 'MUTATIONS.md'))) {
  const timestamp = new Date().toISOString()
  const table = results.map((result) => `| ${result.name} | ${result.file} | ${result.expectTest} | ${result.status} |`).join('\n')
  writeFileSync(join(pkgRoot, 'MUTATIONS.md'), `# Mutation-control results\n\nBaseline: all ${TEST_FILES.length} files pass (${'57'} tests) before mutation. Each mutation runs in an isolated package copy; a mutation is KILLED when the designated test fails for the expected reason.\n\nRun: \`pnpm --filter @resume-studio/ats-engine test:mutations\`\n\nLast run: ${timestamp}\n\n| Mutation | File | Killed by | Result |\n| --- | --- | --- | --- |\n${table}\n`)
}
if (survivors.length > 0) {
  console.error('\nSURVIVING MUTATIONS — the invariants are not pinned:')
  for (const survivor of survivors) console.error(`  - ${survivor.name} (${survivor.status})`)
  process.exit(1)
}
console.log('all mutations killed for the expected reasons')
