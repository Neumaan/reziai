import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assessDocument, assessMatch, DEVELOPMENT_PROFILE, ProfileValidationError, resolveSkill, SKILL_ENTRIES } from '../src/index.ts'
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
    for (const text of ['Python', 'Built deployment tools with Python.']) {
      const result = match(python, [{ ...claim, text }])
      assert.notEqual(result.matches[0]?.status, 'confirmed', 'unsupported authority must never confirm')
      assert.doesNotMatch(result.matches[0]?.rationale ?? '', /independently verified fact|candidate-attested fact/)
    }
  }
})

test('a mention stays a mention in a bullet container', () => {
  const result = match(python, [evidence('listed', 'Built deployment tools with Python.', { provenance: 'mention' })])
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
  const scopedClaim = evidence('scoped-denial', 'Built tools with Python: no practical experience.')
  assert.notEqual(match(python, [scopedClaim]).matches[0]?.status, 'confirmed', 'postposed skill negation must block a contextual claim')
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
  assert.equal(doc(Array.from({ length: 8 }, () => 'x'.repeat(60)), profile).readability.available, false, 'aggregate document text must be rejected at admission')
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
  const stuffed = evidence('a-stuffed', 'Python Kubernetes Docker AWS React')
  const baseline = match(python, [py])
  assert.equal(match(python, [stuffed, py]).match.score, baseline.match.score, 'stuffed evidence must not shadow clean support')
  assert.deepEqual(match(python, [stuffed, py]), match(python, [py, stuffed]))
  const tableau = evidence('tableau', 'Built dashboards with Tableau.')
  const listed = evidence('power-bi', 'Power BI', { kind: 'skill-entry' })
  assert.equal(match('Power BI required.', [tableau, listed]).match.score, match('Power BI required.', [tableau]).match.score)
})

test('the item count gate runs before inspecting item properties', () => {
  const items = [{ get text(): string { throw new Error('item touched before count admission') }, x: 10, y: 10, page: 1 },
    { text: 'Built tools.', x: 10, y: 20, page: 1 }]
  const profile = { ...DEVELOPMENT_PROFILE, bounds: { ...DEVELOPMENT_PROFILE.bounds, maxItems: 1 } }
  assert.doesNotThrow(() => {
    const result = assessDocument({ document: { items, metadata: { format: 'pdf', pageCount: 1, itemCount: 1 } }, now }, profile)
    assert.equal(result.readability.available, false)
  }, 'over-count work must be rejected without reading item properties')
})

test('a reconstructed line cannot exceed the line character ceiling', () => {
  const profile = { ...DEVELOPMENT_PROFILE, bounds: { ...DEVELOPMENT_PROFILE.bounds, maxLineChars: 60 } }
  const items = [0, 100, 200].map((x) => ({ text: 'Built tools and shipped products.', page: 1, x, y: 700 }))
  const result = assessDocument({ document: { items, metadata: { format: 'pdf', pageCount: 1, itemCount: 3 } }, now }, profile)
  assert.equal(result.readability.withheldReason, 'work-limit', 'splitting text into items must not bypass the line bound')
})

test('near-duplicate comparison observes the work budget', () => {
  const bullets = Array.from({ length: 40 }, (_, n) =>
    `- Built tools for the team with key${n} name${n} case${n} value${n} part${n}.`)
  const profile = { ...DEVELOPMENT_PROFILE, bounds: { ...DEVELOPMENT_PROFILE.bounds, maxWork: 24_000 } }
  const result = doc([...resume, ...bullets], profile)
  assert.equal(result.readability.available, true)
  assert.equal(result.quality.withheldReason, 'work-limit', 'pair comparisons must consume the quality work budget')
  assert.equal(result.overall, undefined)
})

test('excessive expression depth stays unassessable even with matching text', () => {
  const result = match('Requirements:\n- (((((((Python)))))))')
  assert.equal(result.match.available, false, 'nested expression work is bounded before confirmation')
})

test('accepted profiles are snapshotted before inspecting assessment inputs', () => {
  const profile = structuredClone(DEVELOPMENT_PROFILE)
  const mutable = profile.match.statusCredit as Record<string, number>
  const input = {
    get posting() {
      mutable.confirmed = 0.9
      return python
    },
    evidence: [py], now,
  }
  const result = assessMatch(input, profile)
  const next = match(python, [py], profile)
  assert.equal(result.match.score, 100, 'in-flight assessment must use its admitted profile snapshot')
  assert.equal(next.match.score, 90)
  assert.notDeepEqual(result.engine.profile, next.engine.profile)
})

test('valid profile limits preserve finite scores and ordered evidence credit', () => {
  const profile = { ...DEVELOPMENT_PROFILE, match: { ...DEVELOPMENT_PROFILE.match, mandatoryWeight: 100, preferredWeight: 100 } }
  const score = match('Python required.\nKubernetes required.', [py], profile).match.score
  assert.equal(score, 50)
  const inverted = { ...profile, match: { ...profile.match, statusCredit: { confirmed: 0.1, related: 1, ambiguous: 0.2, missing: 0 } } }
  assert.throws(() => match(python, [py], inverted), ProfileValidationError, 'relative credits cannot reward a weaker status over a stronger one')
})

test('future and reversed employment dates cannot satisfy a duration', () => {
  const requirement = '5+ years of Python experience required.'
  const result = match(requirement, [dated('future', 'Built tools with Python.', 2030, 2040),
    dated('reverse', 'Built services using Python.', 2026, 2015)])
  assert.equal(result.matches[0]?.status, 'missing', 'future and reversed dates cannot supply elapsed time')
})

test('each alternative can carry its own explicit duration', () => {
  const result = match('5 years of Python or 3 years of Kubernetes experience required.', [
    dated('k8s', 'Deployed with Kubernetes.', 2018, 2020),
  ])
  assert.equal(result.matches[0]?.status, 'confirmed', 'an alternative keeps its own explicit threshold')
})

test('mixed-language evidence eligibility is independent of input order', () => {
  const mixed = evidence('unsupported', 'Built tools in Python; supervisé campañas públicas y mejoré ventas.')
  const first = match(python, [py, mixed])
  assert.equal(first.match.withheldReason, 'language-coverage', 'a separate unsupported evidence clause must withhold')
  assert.deepEqual(first, match(python, [mixed, py]))
})

test('a qualifying education field cannot be supplied by a different clause', () => {
  const qualification = "Bachelor's degree in Computer Science required."
  const result = match(qualification, [evidence('ed', "Bachelor's degree in history; taught computer science.", { kind: 'education-entry' })])
  assert.notEqual(result.matches[0]?.status, 'confirmed', 'education field must be attached to the degree')
})

test('planned work and passive reading cannot demonstrate a skill', () => {
  for (const text of ['Developed a plan to use Python for our new application.', 'Python experience is limited to reading the documentation.']) {
    assert.notEqual(match(python, [evidence('plan', text)]).matches[0]?.status, 'confirmed',
      'incidental plans and passive exposure must not demonstrate use')
  }
})

test('a specific degree field and completion must be evidenced by that degree', () => {
  const notTheField = evidence('ed', 'Earned a Bachelor degree in Physics and took classes in Computer Science.', { kind: 'education-entry' })
  assert.notEqual(match("Bachelor's degree in Computer Science required.", [notTheField]).matches[0]?.status, 'confirmed', 'unrelated coursework cannot supply the degree field')
  const pending = evidence('pending', 'Bachelor degree will be completed next year.', { kind: 'education-entry' })
  assert.notEqual(match("Bachelor's degree required.", [pending]).matches[0]?.status, 'confirmed',
    'future graduation must not confirm a completed degree')
})

test('a substantive second sentence cannot borrow English coverage from the first', () => {
  for (const separator of ['.', '?', '!']) {
    const text = `Built tools for the new teams in the company and improved the process${separator} Supervisé campañas públicas y mejoré ventas.`
    assert.equal(doc([...resume, text]).quality.withheldReason, 'language-coverage', 'mixed prose sentences require their own coverage')
    assert.equal(match(python, [evidence('mixed', text)]).match.withheldReason, 'language-coverage')
  }
})

test('a header-adjacent non-English sentence is not a personal name', () => {
  assert.equal(doc(['负责产品项目工作', ...resume.slice(1)]).quality.withheldReason, 'language-coverage',
    'contact adjacency cannot exempt a substantive header sentence')
})

test('contradictory present and fixed-end dates are inadmissible', () => {
  const units = [evidence('bad-range', 'Built deployment tools with Python.', {
    dates: { startYear: 2016, endYear: 2017, present: true, raw: '2016–2017' },
  })]
  assert.equal(match('5+ years of Python experience required.', units).match.withheldReason, 'invalid-evidence',
    'present and a fixed ending cannot both authorize a duration')
  const endMonthOnly = evidence('bad-month', 'Built tools using Python.', {
    dates: { startYear: 2016, endMonth: 12, present: true, raw: '2016–Present' },
  })
  assert.equal(match(python, [endMonthOnly]).match.withheldReason, 'invalid-evidence',
    'present and a fixed end month cannot coexist')
})

test('ordinary words cannot impersonate ambiguous technology aliases', () => {
  assert.notEqual(match('React required.', [evidence('ordinary-react', 'Worked with the team to react to customer feedback.')]).matches[0]?.status, 'confirmed')
  assert.notEqual(match('Spring required.', [evidence('ordinary-spring', 'Led the team through the spring release.')]).matches[0]?.status, 'confirmed')
})

test('registered punctuation and an Oxford comma preserve supported meaning', () => {
  assert.equal(match('CI/CD required.', [evidence('delivery', 'Implemented continuous delivery for our product teams.')]).matches[0]?.status, 'confirmed')
  const requirements = match('Requirements:\n- Python, Docker, and Kubernetes required.').requirements
  assert.equal(requirements[0]?.qualification.type, 'and')
})

test('redundant expression operands cannot add requirement weight', () => {
  const plain = 'Python required.\nDocker required.'
  assert.equal(match('Python and Python required.\n' + plain).match.score, match(plain).match.score,
    'repeating the same qualification inside AND cannot multiply its weight')
})

test('generic relevance and academic tenure cannot manufacture employment duration', () => {
  const work = dated('cook', 'Managed our restaurant and led customer support.', 2016, 2021)
  assert.equal(match('5+ years relevant experience required.', [work]).match.available, false)
  const course = { ...dated('university', 'Completed coursework with Python.', 2016, 2021), kind: 'education-entry' as const }
  assert.equal(match('5+ years of Python experience required.', [course]).matches[0]?.status, 'missing')
})

test('exported taxonomy values cannot change matching under a reported version', () => {
  const docker = resolveSkill('Docker')
  assert.ok(docker)
  const fixture = [evidence('container-work', 'Built Docker images for the release process.')]
  const first = match('Kubernetes required.', fixture)
  assert.equal(Reflect.set(docker, 'id', 'fabricated'), false)
  assert.equal(Reflect.set(docker.aliases, 0, 'fabricated'), false)
  assert.equal(Reflect.set(SKILL_ENTRIES, 0, docker), false)
  assert.deepEqual(match('Kubernetes required.', fixture), first)
})

test('inline names and job titles preserve name-script fairness', () => {
  const latin = doc(['Alex Morgan | Senior Engineer', ...resume.slice(1)])
  const cyrillic = doc(['Алексей Иванов | Senior Engineer', ...resume.slice(1)])
  assert.ok(latin.overall)
  assert.equal(cyrillic.overall?.score, latin.overall.score)
})

test('structured evidence cannot replace the writing rubric on the original extraction', () => {
  const lines = [...resume, 'Experience', '- Helped with our release process for the team.',
    '- Helped with our release process for the team.']
  const original = doc(lines)
  const structured = doc(lines, DEVELOPMENT_PROFILE, [evidence('sum', 'Built new tools for the team.', { kind: 'summary' })])
  assert.ok(original.quality.available)
  assert.equal(structured.quality.score, original.quality.score)
  assert.deepEqual(structured.quality.deductions, original.quality.deductions)
})

test('malformed optional document data and decorative-only extraction withhold', () => {
  const metadata = { format: 'pdf' as const, pageCount: 1, itemCount: 1 }
  assert.equal(assessDocument({
    document: { metadata, items: [{ text: 'Built tools for the team.', page: 1, x: 100, y: 700 }] },
    inapplicableSections: [] as unknown as Set<string>, now,
  }).readability.available, false)
  assert.equal(doc(['◆◆◆◆◆◆◆◆']).readability.available, false)
})

test('multiple unsupported evidence blocks cite a stable source under permutation', () => {
  const units = [evidence('zh', chinese), evidence('ru', 'Работал инженером и руководил разработкой продуктов.')]
  assert.equal(match(python, units).match.withheldReason, 'language-coverage')
  assert.deepEqual(match(python, units), match(python, [...units].reverse()),
    'unsupported evidence order must not change the cited source')
})

test('posting segment limits apply before duplicate collapse', () => {
  const profile = { ...DEVELOPMENT_PROFILE, bounds: { ...DEVELOPMENT_PROFILE.bounds, maxRequirements: 2 } }
  const result = match('Python required.\nPython required.\nPython required.', [py], profile)
  assert.equal(result.match.withheldReason, 'work-limit', 'duplicate input segments still consume admission budget')
})

test('a known empty score explains why the denominator is unavailable', () => {
  const result = match('Responsibilities:\n- Manage stakeholder expectations.')
  assert.equal(result.match.available, false)
  assert.ok(result.findings.some((finding) => finding.code === 'match.no-assessable'))
})

test('a colleague’s use does not demonstrate the candidate’s skill', () => {
  for (const text of [
    'Worked on the team in which another engineer used Python.',
    'Worked with a colleague who built tools with Python.',
    'Built tools for customers who asked us to use Python.',
    'Our team used Python for the release process.',
  ]) {
    const result = match(python, [evidence('other-actor', text)])
    assert.notEqual(result.matches[0]?.status, 'confirmed', 'another actor cannot demonstrate candidate use')
  }
  const result = match(python, [py, evidence('another', 'A teammate has never used Python.')])
  assert.equal(result.matches[0]?.status, 'confirmed', 'another actor’s denial cannot contradict the candidate')
})

test('a substantial comma-delimited clause has independent language eligibility', () => {
  const text = 'Built tools for the new teams in the company and improved the process, supervisé campañas públicas y mejoré ventas.'
  assert.equal(doc([...resume, text]).quality.withheldReason, 'language-coverage',
    'a comma cannot hide an unsupported substantive clause')
  assert.equal(match(python, [evidence('mixed', text)]).match.withheldReason, 'language-coverage')
})

test('cited source dates must agree with structured dates', () => {
  const units = [evidence('wrong-source', 'Built deployment tools with Python.', {
    dates: { startYear: 2016, endYear: 2022, raw: '2026–2027' },
  })]
  assert.equal(match('5+ years of Python experience required.', units).match.withheldReason, 'invalid-evidence',
    'structured years cannot overwrite the cited source range')
})

test('case and dash separators do not bypass substantive language eligibility', () => {
  const english = 'Built tools for the new teams in the company and improved the process'
  for (const [separator, prose] of [
    ['. ', 'supervisé campañas públicas y mejoré ventas.'],
    [' — ', 'Supervisé campañas públicas y mejoré ventas.'],
    [' — ', 'supervisé campañas públicas y mejoré ventas.'],
    [' – ', 'supervisé campañas públicas y mejoré ventas.'],
  ]) {
    const text = english + separator + prose
    const assessment = doc([...resume, text])
    assert.equal(assessment.quality.withheldReason, 'language-coverage', 'spelling case and dash separators must not change coverage')
    assert.equal(assessment.readability.available, true)
    assert.equal(match(python, [evidence('mixed', text)]).match.withheldReason, 'language-coverage')
  }
})
