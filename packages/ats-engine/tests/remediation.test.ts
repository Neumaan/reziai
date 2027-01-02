import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assessDocument, assessMatch, DEVELOPMENT_PROFILE, ProfileValidationError } from '../src/index.ts'
import type { EvidenceUnit, ScoringProfile } from '../src/types.ts'

const now = { year: 2027, month: 1 }
const evidence = (id: string, text: string, options: Partial<EvidenceUnit> = {}): EvidenceUnit =>
  ({ id, text, section: 'experience', kind: 'bullet', ...options })
const dated = (id: string, text: string, startYear: number, endYear: number) =>
  evidence(id, text, { dates: { startYear, endYear, raw: `${startYear}–${endYear}` } })
const py = evidence('python-work', 'Built deployment tools with Python.')
const python = 'Requirements:\n- Python required.'
const match = (posting: string, units: readonly EvidenceUnit[] = [py], profile = DEVELOPMENT_PROFILE) =>
  assessMatch({ posting, evidence: units, now }, profile)
const doc = (lines: readonly string[], profile = DEVELOPMENT_PROFILE, units?: readonly EvidenceUnit[]) =>
  assessDocument({
    now, evidence: units,
    document: {
      metadata: { format: 'pdf', pageCount: 1, itemCount: 0 },
      items: lines.map((text, index) => ({ text, x: 100, y: 1000 - index * 16, page: 1 })),
    },
  }, profile)
const resume = ['Alex Morgan', 'alex@example.org', '+1 555 555 0191', 'Summary',
  'Built tools for customers and improved our release process.', 'Experience',
  '- Led product research and increased activation by 20%.']
const chinese = '负责产品设计团队的管理与协调工作，制定产品发展计划。'

test('a caller label or forged source cannot confirm a fact', () => {
  for (const provenance of ['attested-fact', 'verified-fact'] as const) {
    const claim = { ...evidence('label', 'Python', { kind: 'confirmed-fact', provenance }), sourceRef: 'made-up-ref' }
    const result = match(python, [claim])
    assert.notEqual(result.matches[0]?.status, 'confirmed', 'unsupported authority must never confirm')
    assert.doesNotMatch(result.matches[0]?.rationale ?? '', /independently verified fact|candidate-attested fact/)
  }
})

test('a mention stays a mention in a bullet container', () => {
  const result = match(python, [evidence('listed', 'Python', { provenance: 'mention' })])
  assert.equal(result.matches[0]?.status, 'related', 'mention tier must constrain the container')
})

test('duplicate evidence identities cannot lend an unrelated record to a match', () => {
  const units = [evidence('same', 'Deployed containers with Docker.'), evidence('same', 'Python', { kind: 'skill-entry' })]
  assert.equal(match(python, units).match.available, false, 'duplicate evidence IDs must withhold')
  assert.equal(match(python, [...units].reverse()).match.available, false)
})

test('contradictory evidence is explained with its actual sources in any order', () => {
  const denial = evidence('denial', 'I have never used Python.', { kind: 'confirmed-fact', provenance: 'verified-fact' })
  const first = match(python, [py, denial])
  assert.equal(first.matches[0]?.status, 'ambiguous', 'contradictory evidence cannot confirm')
  assert.deepEqual(new Set(first.matches[0]?.evidenceIds), new Set(['python-work', 'denial']))
  assert.deepEqual(first, match(python, [denial, py]))
})

test('nested duration evaluates each required branch', () => {
  const posting = 'Requirements:\n- 5+ years of Python and (Kubernetes or Docker) experience'
  const pythonYears = dated('python-years', 'Built tools with Python.', 2016, 2021)
  const docker = dated('docker-years', 'Built images with Docker.', 2016, 2021)
  assert.equal(match(posting, [pythonYears]).matches[0]?.status, 'missing', 'nested AND needs its alternative group')
  assert.equal(match(posting, [pythonYears, docker]).matches[0]?.status, 'confirmed')
  assert.notEqual(match(posting, [pythonYears, evidence('k', 'Kubernetes', { kind: 'skill-entry' })]).matches[0]?.status, 'confirmed')
})

test('duration alternatives cannot pool disjoint periods', () => {
  const result = match('Requirements:\n- 5+ years of Python or Kubernetes experience', [
    dated('py', 'Built tools with Python.', 2014, 2016), dated('k8s', 'Deployed with Kubernetes.', 2017, 2019),
  ])
  assert.equal(result.matches[0]?.status, 'related', 'duration must be evaluated per alternative')
})

test('education and experience alternatives use the same qualification expression', () => {
  const result = match("Requirements:\n- Master's degree or 5 years of Python experience",
    [dated('py', 'Built tools with Python.', 2016, 2021)])
  assert.equal(result.matches[0]?.status, 'confirmed', 'experience can satisfy the alternative to a degree')
  assert.deepEqual(result.matches[0]?.evidenceIds, ['py'])
})

test('negation applies after the qualification and stops at a new clause', () => {
  const denial = dated('denial', 'Python: no practical experience.', 2016, 2021)
  assert.notEqual(match(python, [denial]).matches[0]?.status, 'confirmed', 'postposed skill negation must block confirmation')
  assert.notEqual(match('5+ years of Python experience required.', [denial]).matches[0]?.status, 'confirmed')
  assert.notEqual(match('High school diploma required.', [evidence('ed', 'No high school diploma.', { kind: 'education-entry' })]).matches[0]?.status, 'confirmed')
  assert.equal(match(python, [evidence('scope', 'No Java; built Python APIs.')]).matches[0]?.status, 'confirmed')
})

test('whitespace-only extraction withholds all scores', () => {
  const result = doc([' \t '])
  assert.equal(result.readability.available, false, 'no readable characters must withhold the document')
  assert.equal(result.quality.available, false)
  assert.equal(result.overall, undefined)
})

test('prose language eligibility is independent of section and evidence placement', () => {
  for (const section of ['Summary', 'Skills']) {
    const result = doc([...resume, section, chinese], DEVELOPMENT_PROFILE, [])
    assert.equal(result.quality.withheldReason, 'language-coverage', 'section headings cannot exempt substantive prose')
    assert.equal(result.readability.available, true)
  }
})

test('short unsupported prose and unsupported posting language cannot score', () => {
  assert.equal(doc([...resume, '- Supervisé campañas públicas y mejoré ventas.']).quality.available, false,
    'short non-English prose must not be automatically eligible')
  const result = match('Requirements:\n- Python 不是必需的，只是培训选项。')
  assert.equal(result.match.withheldReason, 'language-coverage', 'uninterpretable posting text must withhold')
})

test('personal-name script cannot change a readability deduction', () => {
  const ordinary = doc(resume)
  for (const name of ['王小明', 'Αλέξης Νίκου', 'Анна Иванова', 'علي حسن', 'נועם לוי', 'रवि कुमार',
    'রবি দাস', 'สมชาย ใจดี', '山田 太郎', '김민수']) {
    const result = doc([name, ...resume.slice(1)])
    assert.equal(result.readability.score, ordinary.readability.score, 'name-script substitution must preserve readability')
    assert.equal(result.overall?.score, ordinary.overall?.score)
  }
})

test('incomplete or malformed profiles throw the documented typed error', () => {
  for (const invalid of [
    { ...DEVELOPMENT_PROFILE, readability: {} },
    { ...DEVELOPMENT_PROFILE, quality: { ...DEVELOPMENT_PROFILE.quality, weights: undefined } },
    { ...DEVELOPMENT_PROFILE, language: { ...DEVELOPMENT_PROFILE.language, inconclusiveBand: 7 } },
  ]) {
    assert.throws(() => doc(resume, invalid as ScoringProfile), ProfileValidationError, 'invalid profile shape must fail at admission')
  }
})

test('finite but excessive weights are rejected before arithmetic', () => {
  const unsafe = { ...DEVELOPMENT_PROFILE, match: { ...DEVELOPMENT_PROFILE.match, mandatoryWeight: Number.MAX_VALUE } }
  assert.throws(() => match(python, [py], unsafe), ProfileValidationError, 'overflow-sized weight must fail at admission')
})

test('profile identity binds the effective configuration and ignores key order', () => {
  const base = match(python)
  const reordered = { ...DEVELOPMENT_PROFILE, readability: Object.fromEntries(Object.entries(DEVELOPMENT_PROFILE.readability).reverse()) }
  assert.deepEqual(base, match(python, [py], reordered))
  const lower = { ...DEVELOPMENT_PROFILE, match: { ...DEVELOPMENT_PROFILE.match,
    statusCredit: { confirmed: 0.8, related: 0.5, ambiguous: 0.25, missing: 0 },
  } }
  const altered = match(python, [py], lower)
  assert.notEqual(base.match.score, altered.match.score)
  assert.notDeepEqual(base.engine.profile, altered.engine.profile, 'score-affecting changes must change effective provenance')
})

test('individual and aggregate text work are bounded at admission', () => {
  const profile = { ...DEVELOPMENT_PROFILE, bounds: { ...DEVELOPMENT_PROFILE.bounds,
    maxItemChars: 120, maxDocumentChars: 400, maxEvidenceChars: 100, maxEvidenceUnitChars: 80 } }
  assert.equal(doc(['x'.repeat(121)], profile).readability.available, false, 'an individual item can exceed its character bound')
  assert.equal(doc(Array.from({ length: 8 }, () => 'x'.repeat(60)), profile).quality.available, false)
  const tooLong = evidence('long', 'Built Python tools and ' + 'x'.repeat(65))
  assert.equal(match(python, [tooLong], profile).match.withheldReason, 'evidence-oversized', 'an evidence string can exceed its character bound')
  assert.equal(match(python, [py, evidence('a', 'x'.repeat(70))], profile).match.withheldReason, 'evidence-oversized')
})

test('assessable requirement dedup preserves original context and source spans', () => {
  const posting = 'Python required.\nKubernetes required.'
  assert.equal(match(posting).match.score, 50)
  assert.equal(match(posting + '\nMust have Python.').match.score, 50, 'equivalent requirement wording must count once')
  const distinct = 'Responsibilities:\n- Maintain Kubernetes clusters\nRequirements:\n- Maintain Kubernetes clusters'
  const result = match(distinct)
  assert.equal(result.requirements.length, 2)
  for (const requirement of result.requirements) {
    assert.equal(distinct.slice(requirement.span.start, requirement.span.end), requirement.text)
  }
})

test('benefits and unassessable conditions earn no credit or denominator weight', () => {
  assert.equal(match('We offer training in Python to all employees.').match.available, false, 'training offer is not a qualification')
  assert.equal(match('Responsibilities:\n- Manage stakeholder expectations.').match.available, false)
  assert.equal(match(python + '\n- Must be a citizen.').match.score, 100)
})

test('weaker evidence cannot displace stronger evidence in any input order', () => {
  const stuffed = evidence('stuffed', 'Python Kubernetes Docker AWS React')
  const baseline = match(python, [py])
  assert.equal(match(python, [stuffed, py]).match.score, baseline.match.score, 'stuffed evidence must not shadow clean support')
  assert.deepEqual(match(python, [stuffed, py]), match(python, [py, stuffed]))
  const tableau = evidence('tableau', 'Built dashboards with Tableau.')
  const listed = evidence('power-bi', 'Power BI', { kind: 'skill-entry' })
  assert.equal(match('Power BI required.', [tableau, listed]).match.score, match('Power BI required.', [tableau]).match.score)
})
