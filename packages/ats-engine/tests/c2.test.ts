import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FIXTURES, FIXTURE_CORPUS_VERSION } from '../fixtures/corpus.ts'
import { buildScalingLadders } from '../bench/ladders.ts'
import {
  assessmentEquivalent, baselineFrom, categorySummaries, checkBaseline, consumedUnitsDocument, consumedUnitsMatch,
  evaluateFixture, provenanceBundle, provenanceCompatible, scalingReport, withMaxWork,
} from '../src/evaluation.ts'
import { assessDocument, assessMatch, DEVELOPMENT_PROFILE } from '../src/index.ts'
import type { EvidenceUnit, ExtractedItem, ScoringProfile } from '../src/types.ts'

const now = { year: 2027, month: 1 }

const bullet = (id: string, text: string): EvidenceUnit => ({ id, text, kind: 'bullet', section: 'experience' })

const itemsFor = (lines: readonly string[]): ExtractedItem[] =>
  lines.map((text, index) => ({ text, x: 100, y: 700 - index * 18, page: 1 }))

const cleanDocument = {
  document: { items: itemsFor([
    'Alex Morgan', 'alex@example.org', '+1 555 555 0191', 'Summary',
    'Built tools for customers and improved our release process.',
    'Experience', '- Led product research and increased activation by 20%.',
  ]), metadata: { format: 'pdf' as const, pageCount: 1, itemCount: 0 } },
  expected: {
    name: { value: 'Alex Morgan', verdict: 'preserved' as const },
    email: { value: 'alex@example.org', verdict: 'preserved' as const },
  },
  now,
}

test('fixture corpus governance invariants hold', () => {
  const ids = new Set<string>()
  for (const fixture of FIXTURES) {
    assert.match(fixture.id, /^[a-z0-9]+(-[a-z0-9]+)*$/, 'fixture ids must be stable kebab-case')
    assert.ok(!ids.has(fixture.id), `duplicate fixture id ${fixture.id}`)
    ids.add(fixture.id)
    assert.ok(fixture.purpose.trim().length > 0, `${fixture.id} must state its purpose`)
    assert.equal(fixture.provenance.synthetic, true, `${fixture.id} must declare itself synthetic`)
    assert.equal(fixture.provenance.origin, 'ats-track-c2')
    assert.equal(fixture.provenance.realCandidateData, false, `${fixture.id} must not contain real candidate data`)
    assert.equal(fixture.provenance.lockedSetMaterial, false, `${fixture.id} must not use locked evaluation material`)
    assert.ok(fixture.expectations.length > 0, `${fixture.id} must declare expected behavior`)
  }
  assert.equal(new Set(FIXTURES.map((fixture) => fixture.category)).size, 7, 'all seven mandated categories must be covered')
})

test('corpus expectations all hold on the merged engine', () => {
  for (const fixture of FIXTURES) {
    for (const outcome of evaluateFixture(fixture)) {
      assert.ok(outcome.met, `${fixture.id}: expected ${JSON.stringify(outcome.expectation)} but observed ${outcome.observed}`)
    }
  }
})

test('measured work is exact: one unit below the limit withholds', () => {
  const input = { posting: 'Requirements:\n- Python required.', evidence: [bullet('b1', 'Built Python services for customers.')], now }
  const units = consumedUnitsMatch(input)
  assert.ok(units !== null && units > 1, 'the measurement must complete with a usable count')
  const below: ScoringProfile = { ...DEVELOPMENT_PROFILE, bounds: { ...DEVELOPMENT_PROFILE.bounds, maxWork: units - 1 } }
  assert.equal(assessMatch(input, below).match.withheldReason, 'work-limit', 'one unit below the measured work must hit the limit')
  const at: ScoringProfile = { ...DEVELOPMENT_PROFILE, bounds: { ...DEVELOPMENT_PROFILE.bounds, maxWork: units } }
  assert.notEqual(assessMatch(input, at).match.withheldReason, 'work-limit', 'the measured count must be sufficient')
})

test('work measurement is deterministic and reproducible', () => {
  const input = { posting: 'Requirements:\n- Python and Kubernetes required.', evidence: [bullet('b1', 'Built Python services.')], now }
  const first = consumedUnitsMatch(input)
  const second = consumedUnitsMatch(input)
  assert.ok(first !== null && second !== null)
  assert.equal(first, second, 'repeated measurements of identical input must be identical')
  const other = consumedUnitsDocument(cleanDocument)
  assert.ok(other !== null)
  assert.equal(other, consumedUnitsDocument(cleanDocument), 'document measurements must also be reproducible')
})

test('work measurement leaves assessment semantics unchanged', () => {
  const measured = consumedUnitsDocument(cleanDocument)
  assert.ok(measured !== null)
  const probed = assessDocument(cleanDocument, withMaxWork(DEVELOPMENT_PROFILE, measured))
  const direct = assessDocument(cleanDocument)
  assert.ok(assessmentEquivalent(probed, direct), 'measurement probes must not change assessment semantics')
})

test('deterministic scaling verification detects quadratic growth', () => {
  const quadratic = scalingReport([
    { label: 'q-100', size: 100, measure: () => 100 * 100 },
    { label: 'q-200', size: 200, measure: () => 200 * 200 },
    { label: 'q-400', size: 400, measure: () => 400 * 400 },
  ])
  assert.equal(quadratic.linear, false, 'quadratic growth must be detected')
  assert.ok(quadratic.ratios.some((ratio) => ratio !== null && ratio >= 4), 'doubling ratios must expose the quadratic ladder')
  const linear = scalingReport([
    { label: 'l-100', size: 100, measure: () => 100 },
    { label: 'l-200', size: 200, measure: () => 200 },
    { label: 'l-400', size: 400, measure: () => 400 },
  ])
  assert.equal(linear.linear, true, 'linear growth must pass the bound')
})

test('committed scaling ladders stay linear within the doubling bound', () => {
  const ladders = buildScalingLadders()
  assert.equal(ladders.length, 7, 'the seven committed ladders must be present')
  for (const ladder of ladders) {
    assert.ok(ladder.ladder.length >= 3, `${ladder.ladder[0]?.label} must have graduated steps`)
    for (let index = 1; index < ladder.ladder.length; index += 1) {
      assert.equal(ladder.ladder[index].size, ladder.ladder[index - 1].size * 2,
        'ladder sizes must graduate by doubling so ratios stay computable')
    }
    for (const ratio of ladder.ratios) {
      if (ratio === null) continue
      assert.ok(ratio <= ladder.maxRatio, `ratio ${ratio.toFixed(2)} must stay within the bound ${ladder.maxRatio}`)
    }
    assert.equal(ladder.linear, true, 'committed ladders must stay linear')
  }
})

test('empty metric categories report null rate with explicit denominators', () => {
  const outcomes = FIXTURES
    .filter((fixture) => fixture.category === 'readability-preservation')
    .flatMap((fixture) => evaluateFixture(fixture))
  const byCategory = new Map(FIXTURES.map((fixture) => [fixture.id, fixture.category]))
  const summaries = categorySummaries(outcomes, byCategory)
  const populated = summaries.find((summary) => summary.category === 'readability-preservation')
  const empty = summaries.find((summary) => summary.category === 'duplicates-stuffing')
  assert.ok(populated && populated.total > 0)
  assert.ok(empty, 'the summaries must include every mandated category')
  assert.equal(empty.total, 0, 'an empty category has an explicit zero denominator')
  assert.equal(empty.rate, null, 'an empty category must report null, never a misleading zero percent')
})

test('metric tallies count expected-versus-observed outcomes correctly', () => {
  const outcomes = [
    { fixtureId: 'f1', expectation: { kind: 'match-status' as const, fragment: 'Python', status: 'confirmed' as const }, met: true, observed: 'confirmed' },
    { fixtureId: 'f1', expectation: { kind: 'match-status' as const, fragment: 'Docker', status: 'missing' as const }, met: false, observed: 'ambiguous' },
    { fixtureId: 'f2', expectation: { kind: 'match-score' as const, value: 100 }, met: true, observed: '100' },
  ]
  const byCategory = new Map([['f1', 'duplicates-stuffing' as const], ['f2', 'duplicates-stuffing' as const]])
  const summary = categorySummaries(outcomes, byCategory).find((entry) => entry.category === 'duplicates-stuffing')
  assert.ok(summary, 'the populated category must be present in the summaries')
  assert.equal(summary.total, 3, 'every expectation point enters the denominator')
  assert.equal(summary.matched, 2)
  assert.ok(Math.abs(summary.rate! - 2 / 3) < 1e-12)
})

test('provenance comparison refuses incompatible versions', () => {
  const base = provenanceBundle('dev-synthetic.1', DEVELOPMENT_PROFILE)
  const otherCorpus = provenanceBundle('dev-synthetic.2', DEVELOPMENT_PROFILE)
  const compatibility = provenanceCompatible(base, otherCorpus)
  assert.ok(!compatibility.ok, 'corpus version differences must be refused')
  assert.ok(compatibility.differences.includes('fixtureCorpus'))
  const otherProfile = provenanceBundle('dev-synthetic.1', { ...DEVELOPMENT_PROFILE, id: 'alt', version: '9.9' })
  assert.ok(!provenanceCompatible(base, otherProfile).ok, 'profile identity differences must be refused')
  assert.ok(provenanceCompatible(base, provenanceBundle('dev-synthetic.1', DEVELOPMENT_PROFILE)).ok, 'identical provenance must compare')
})

test('baseline gate detects work-budget and complexity regressions', () => {
  const provenance = provenanceBundle(FIXTURE_CORPUS_VERSION, DEVELOPMENT_PROFILE)
  const baseline: ReturnType<typeof baselineFrom> = {
    provenance,
    work: [
      { fixtureId: 'fixture-a', units: 1_000 },
      { fixtureId: 'fixture-b', units: 500 },
      { fixtureId: 'fixture-c', units: 300 },
    ],
    expectations: {},
    scaling: [{ ladder: [], maxRatio: 2.6 }],
  }
  const current = {
    provenance,
    work: [
      { fixtureId: 'fixture-a', units: 2_000 }, // +100%: exceeded
      { fixtureId: 'fixture-b', units: 400 }, // -20%: under-run
      { fixtureId: 'fixture-c', units: 310 }, // within tolerance
    ],
    outcomes: [],
    scaling: [scalingReport([
      { label: 'q-100', size: 100, measure: () => 100 * 100 },
      { label: 'q-200', size: 200, measure: () => 200 * 200 },
      { label: 'q-400', size: 400, measure: () => 400 * 400 },
    ])],
  }
  const violations = checkBaseline(current, baseline)
  assert.ok(violations.some((violation) => violation.kind === 'work-budget-exceeded' && violation.fixtureId === 'fixture-a'),
    'unexplained work growth must fail the gate')
  assert.ok(violations.some((violation) => violation.kind === 'work-budget-under-run' && violation.fixtureId === 'fixture-b'),
    'unexplained work loss must fail the gate for review')
  assert.ok(!violations.some((violation) => 'fixtureId' in violation && violation.fixtureId === 'fixture-c'), 'drift within tolerance must not fail')
  assert.ok(violations.some((violation) => violation.kind === 'complexity-regression'),
    'a quadratic ladder must fail the complexity bound')
  const clean = checkBaseline({
    provenance,
    work: [
      { fixtureId: 'fixture-a', units: 1_050 },
      { fixtureId: 'fixture-b', units: 490 },
      { fixtureId: 'fixture-c', units: 300 },
    ],
    outcomes: [],
    scaling: buildScalingLadders(),
  }, baseline)
  const cleanKinds = new Set(clean.map((violation) => violation.kind))
  assert.ok(!cleanKinds.has('work-budget-exceeded') && !cleanKinds.has('work-budget-under-run') && !cleanKinds.has('complexity-regression') && !cleanKinds.has('provenance-mismatch'),
    'in-budget work and linear ladders must pass the deterministic parts')
})

test('baseline gate detects metric regressions and never rewrites the baseline', () => {
  const provenance = provenanceBundle(FIXTURE_CORPUS_VERSION, DEVELOPMENT_PROFILE)
  const baseline = baselineFrom({
    provenance,
    work: [{ fixtureId: 'f1', units: 100 }],
    outcomes: [{
      fixtureId: 'f1',
      expectation: { kind: 'match-status', fragment: 'Python', status: 'confirmed' },
      met: true,
      observed: 'confirmed',
    }],
    scaling: [],
  })
  const regressed = [{
    fixtureId: 'f1',
    expectation: { kind: 'match-status' as const, fragment: 'Python', status: 'confirmed' as const },
    met: false,
    observed: 'ambiguous',
  }]
  const violations = checkBaseline({ provenance, work: [{ fixtureId: 'f1', units: 100 }], outcomes: regressed, scaling: [] }, baseline)
  assert.ok(violations.some((violation) => violation.kind === 'metric-regression'),
    'a previously passing expectation that now fails must be a gate violation')
  const before = JSON.stringify(baseline)
  checkBaseline({ provenance, work: [{ fixtureId: 'f1', units: 100 }], outcomes: regressed, scaling: [] }, baseline)
  assert.equal(JSON.stringify(baseline), before, 'the gate must never mutate or regenerate the baseline to conceal a regression')
})

test('committed baseline artifacts exclude machine-dependent timing evidence', () => {
  const artifact = baselineFrom({
    provenance: provenanceBundle(FIXTURE_CORPUS_VERSION, DEVELOPMENT_PROFILE),
    work: [{ fixtureId: 'f1', units: 100 }],
    outcomes: [],
    scaling: buildScalingLadders(),
  })
  const serialized = JSON.stringify(artifact)
  assert.ok(!serialized.includes('timings') && !serialized.includes('supplementary') && !serialized.includes('median'),
    'baseline artifacts must structurally exclude wall-clock evidence')
  assert.ok(serialized.includes(FIXTURE_CORPUS_VERSION), 'baseline artifacts pin the fixture corpus version')
  assert.ok(serialized.includes('0.3.0'), 'baseline artifacts pin the engine version')
})
