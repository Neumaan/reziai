import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  assessDocument, assessMatch, catalogEntry, DEVELOPMENT_PROFILE, evidenceToBlocks, extractRequirements, FINDING_CATALOG,
  parseDateRange,
} from '../src/index.ts'
import type { DateRange, EvidenceUnit, ExtractedItem, ScoringProfile } from '../src/types.ts'

const now = { year: 2027, month: 1 }
const python = 'Python required.'
const evidence = (id: string, text: string, options: Partial<EvidenceUnit> = {}): EvidenceUnit =>
  ({ id, text, kind: 'bullet', section: 'experience', ...options })
const positive = evidence('candidate', 'Built deployment tools with Python.')
const range = parseDateRange('2018–2024') as DateRange
const match = (posting: string, units: readonly EvidenceUnit[] = [positive], profile = DEVELOPMENT_PROFILE) =>
  assessMatch({ posting, evidence: units, now }, profile)
const resume = ['Alex Morgan', 'alex@example.org', '+1 555 555 0191', 'Summary',
  'Built tools for customers and improved our release process.', 'Experience', '- Led product research and increased activation by 20%.']
const itemsFor = (lines: readonly string[]): ExtractedItem[] =>
  lines.map((text, index) => ({ text, x: 100, y: 700 - index * 18, page: 1 }))
const assess = (items: readonly ExtractedItem[], units: readonly EvidenceUnit[] = [], profile = DEVELOPMENT_PROFILE) =>
  assessDocument({ document: { items, metadata: { format: 'pdf', pageCount: 1, itemCount: 0 } }, evidence: units, now }, profile)
const limited = (maxWork: number): ScoringProfile =>
  ({ ...DEVELOPMENT_PROFILE, bounds: { ...DEVELOPMENT_PROFILE.bounds, maxWork } })

test('an omitted subject preserves third-party attribution', () => {
  const text = 'My colleague built internal tools and used Python to develop the application.'
  const unit = evidence('colleague', text, { dates: range })
  for (const posting of [python, '5 years of Python required.', '3 years of professional experience required.']) {
    assert.notEqual(match(posting, [unit]).matches[0]?.status, 'confirmed', 'an omitted subject must not become the candidate')
  }
})

test('generic professional experience applies the same attribution rule', () => {
  const unit = evidence('colleague', 'My colleague built Python services for our team.', { dates: range })
  assert.notEqual(match('3 years of professional experience required.', [unit]).matches[0]?.status, 'confirmed',
    'another actor cannot supply candidate tenure')
})

test('explicit subject changes and candidate collaboration preserve attribution', () => {
  for (const text of [
    'My colleague built internal tools, and I used Python for the application.',
    'My colleague and I used Python for the application and built new tools.',
    'I worked with my team and used Python to build tools.',
    'We built tools with Python and used them in the application.',
  ]) {
    assert.equal(match(python, [evidence('work', text)]).matches[0]?.status, 'confirmed', text)
  }
  for (const text of [
    'I built internal tools, and they used Python for the application.',
    'Our team built internal tools, then used Python for the application.',
    'Built tools for customers who wanted us to use Python.',
    'I supported a team that used Python for the application.',
    'I designed the dashboard and Jordan used Python to build the API.',
    'Python: built dashboards in Excel.',
  ]) {
    assert.notEqual(match(python, [evidence('work', text)]).matches[0]?.status, 'confirmed', text)
  }
})

test('a degree requirement needs evidence of credential completion', () => {
  const requirement = "Bachelor's degree in Computer Science required."
  for (const text of [
    "Completed coursework toward a Bachelor's degree in Computer Science.",
    "Pursuing a Bachelor's degree in Computer Science.",
    "Dropped out of my Bachelor's degree program in Computer Science.",
    "Bachelor's degree in Computer Science (expected 2028).",
  ]) {
    assert.notEqual(match(requirement, [evidence('ed', text, { kind: 'education-entry' })]).matches[0]?.status, 'confirmed',
      'coursework or an unfinished program cannot prove a degree')
  }
  const actual = evidence('earned', "Earned a Bachelor's degree in Computer Science.", { kind: 'education-entry' })
  const higher = evidence('no-higher', "I have no Master's degree in Computer Science.", { kind: 'education-entry' })
  assert.equal(match(requirement, [actual, higher]).matches[0]?.status, 'confirmed', 'a different degree denial cannot contradict a completed degree')
  const denial = evidence('denial', "I do not have a Bachelor's degree in Computer Science.", { kind: 'education-entry' })
  assert.deepEqual(match(requirement, [actual, denial]).matches[0]?.evidenceIds, ['denial', 'earned'])
})

test('punctuation normalization preserves negation and the original evidence references', () => {
  for (const apostrophe of ["'", '’', '‘', 'ʼ', '＇']) {
    const denial = evidence('denial', `I didn${apostrophe}t use Python on this project.`)
    const result = match(python, [positive, denial])
    assert.equal(result.matches[0]?.status, 'ambiguous', 'Unicode contractions must preserve the conflict')
    assert.deepEqual(result.matches[0]?.evidenceIds, ['candidate', 'denial'])
    assert.deepEqual(result, match(python, [denial, positive]))
  }
})

test('a compact dash still binds a denial to its technical subject', () => {
  for (const join of [':', '—', '–', ' - ']) {
    const denied = evidence('denied', `Python${join}no practical experience.`)
    const result = match(python, [positive, denied])
    assert.equal(result.matches[0]?.status, 'ambiguous', 'compact punctuation cannot discard a direct denial')
    assert.deepEqual(result.matches[0]?.evidenceIds, ['candidate', 'denied'])
  }
})

test('comma-only skill lists never invent alternative qualifications', () => {
  for (const posting of ['Requirements:\nPython, Docker, SQL', 'Requirements: Python, Docker, SQL']) {
    const result = match(posting)
    assert.equal(result.requirements[0]?.qualification.type, 'and', 'a supported comma-only list is conjunctive')
    assert.equal(result.matches[0]?.status, 'missing')
    assert.equal(posting.slice(result.requirements[0].span.start, result.requirements[0].span.end), result.requirements[0].text)
  }
  assert.equal(match('Python, Docker, or SQL required.').matches[0]?.status, 'confirmed')
})

test('associative and commutative expressions collapse without losing spans or distinct thresholds', () => {
  const original = 'Python required.\nPython and Docker and Kubernetes required.'
  const duplicate = 'Kubernetes and (Docker and Python) required.'
  const posting = original + '\n' + duplicate
  const result = match(posting)
  assert.equal(result.match.score, match(original).match.score, 'equivalent nested groups must have one denominator weight')
  const group = result.requirements.find((requirement) => requirement.qualification.type === 'and')
  assert.deepEqual(group?.sourceSpans.map(({ start, end }) => posting.slice(start, end)), [original.split('\n')[1], duplicate])
  const alternatives = ['Python or Docker or Kubernetes required.', 'Kubernetes or (Docker or Python) required.']
  assert.equal(match(alternatives.join('\n')).requirements.length, 1)
  const distinct = match('2 years of Python or Docker.\n4 years of Python or Docker.')
  assert.deepEqual(distinct.requirements.map((entry) => entry.assessable), [true, true])
  assert.equal(distinct.requirements.length, 2)
})

test('an evidence kind never exempts unsupported prose', () => {
  for (const kind of ['bullet', 'skill-entry', 'summary', 'education-entry'] as const) {
    const unit = evidence('denial', 'Nunca utilicé Python.', { kind })
    assert.equal(match(python, [unit]).match.withheldReason, 'language-coverage', 'language eligibility follows evidence content')
  }
  for (const text of ['C++, C#, .NET', 'CI/CD / Docker', 'Python, SQL']) {
    const unit = evidence('stack', text, { kind: 'skill-entry' })
    assert.equal(match(python, [unit]).match.available, true, text)
  }
})

test('short mixed prose clauses cannot borrow English eligibility', () => {
  for (const join of [', ', ' - ', '; ', ' — ', '. ']) {
    const clause = 'Built tools for the team and improved our release process' + join + 'supervisé campañas y ventas.'
    const placed = assess(itemsFor([...resume, 'Skills', clause]))
    assert.equal(placed.quality.withheldReason, 'language-coverage', 'short unsupported clauses must withhold in any section')
    assert.equal(placed.readability.available, true)
    assert.equal(match(python, [evidence('mixed', clause, { kind: 'skill-entry' })]).match.withheldReason, 'language-coverage')
  }
})

test('corroborated names preserve eligibility across scripts and length', () => {
  const baseline = assess(itemsFor(resume))
  for (const name of ['山田 太郎之助', 'Ana María de la Cruz Hernández', 'عبد الرحمن بن محمد آل سعود',
    'אברהם בן יהודה', '김민수', '王小明', 'रवि कुमार', 'রবি দাস', 'สมชาย ใจดี']) {
    const result = assess(itemsFor([name, ...resume.slice(1)]))
    assert.equal(result.overall?.score, baseline.overall?.score, 'a personal name must not change scoring eligibility')
    assert.equal(result.readability.score, baseline.readability.score)
  }
})

test('uncovered structured blocks identify the actual evidence without document coordinates', () => {
  const units = [
    evidence('zh', '负责产品设计团队的管理与协调工作，制定产品发展计划。'),
    evidence('ar', 'مسؤول تصميم المنتجات ذو خبرة سبع سنوات.'),
  ]
  const result = assess(itemsFor(resume), units)
  assert.deepEqual(result.language.uncoveredBlocks.map((block) => block.source), [
    { kind: 'evidence', evidenceId: 'ar' }, { kind: 'evidence', evidenceId: 'zh' },
  ], 'structured coverage must report actual evidence IDs')
  assert.deepEqual(assess(itemsFor(resume), [...units].reverse()), result)
  assert.ok(result.language.uncoveredBlocks.every((block) => !Object.hasOwn(block, 'page') && !Object.hasOwn(block, 'line')))
  assert.equal(result.quality.withheldReason, 'language-coverage')
})

test('public qualification mutation cannot affect later assessments', () => {
  const posting = 'We are a growing team.'
  const before = match(posting)
  const output = extractRequirements(posting)[0].qualification
  Reflect.set(output, 'type', 'skill')
  Reflect.set(output, 'skillId', 'python')
  assert.deepEqual(match(posting), before, 'public result mutation must leave future assessments unchanged')
})

test('nested public results and registries cannot affect subsequent assessments', () => {
  const posting = 'Python and Docker required.\nPython required.'
  const refInput = match(posting)
  const result = match(posting)
  const refDoc = assess(itemsFor(resume))
  const document = assess(itemsFor(resume))
  const branch = result.requirements[0].qualification
  assert.equal(branch.type, 'and')
  Reflect.set(branch.children[0], 'skillId', 'fabricated')
  Reflect.set(result.requirements[0].sourceSpans[0], 'start', 999)
  Reflect.set(result.matches[0].evidenceIds, 0, 'fabricated')
  Reflect.set(result.matches[0].evidenceSupport![0], 'source', 'fabricated')
  Reflect.set(result.findings[0].evidence[0], 'excerpt', 'fabricated')
  Reflect.set(result.engine.profile, 'effectiveIdentity', 'fabricated')
  Reflect.set(document.lines[0].itemIndices, 0, 999)
  if (document.overall) Reflect.set(document.overall.weights, 'quality', 1)
  assert.deepEqual(match(posting), refInput)
  assert.deepEqual(assess(itemsFor(resume)), refDoc)
  const entry = catalogEntry('doc.no-text')!
  assert.equal(Reflect.set(entry, 'title', 'fabricated'), false, 'published catalog entries are immutable at runtime')
  assert.equal(Reflect.set(FINDING_CATALOG, 0, entry), false)
  const evidenceUnit = evidence('date', 'Built Python tools.', { dates: { ...range } })
  const blocks = evidenceToBlocks([evidenceUnit])
  Reflect.set(blocks[0].dates!, 'startYear', 1900)
  assert.equal(evidenceUnit.dates?.startYear, 2018, 'a returned block cannot mutate the caller’s admitted date source')
})

test('the aggregate meter rejects collections before traversing low-budget documents', () => {
  let visited = 0
  const blank = { get text() { visited++; return ' ' }, x: 0, y: 0, page: 1 }
  const result = assess(Array(20_000).fill(blank), [], limited(1))
  assert.equal(visited, 0, 'the aggregate work limit must run before reading item properties')
  assert.equal(result.readability.withheldReason, 'work-limit')
})

test('match admission meters evidence traversal before reading or parsing records', () => {
  let visited = 0
  const unit = { ...positive, get id() { visited++; return 'observed' }, dates: range }
  const result = match(python, [unit, unit], limited(1))
  assert.equal(visited, 0, 'the aggregate work limit must run before reading evidence properties')
  assert.equal(result.match.withheldReason, 'work-limit')
})

test('hard bounds take precedence for oversized malformed input', () => {
  const unreadable = { get text(): string { throw new Error('oversized entry was inspected') }, x: 0, y: 0, page: 1 }
  assert.equal(assess(Array(20_001).fill(unreadable), [], limited(1)).readability.withheldReason, 'unassessable-input')
  assert.equal(match(python, Array(501).fill(null), limited(1)).match.withheldReason, 'evidence-oversized')
})

test('a relative clause keeps its actor across an omitted coordinated subject', () => {
  const thirdParty = evidence('coordinated', 'I supported a team that built tools and used Python for the application.', { dates: range })
  assert.notEqual(match(python, [thirdParty]).matches[0]?.status, 'confirmed', 'the relative actor must carry into its coordinated predicate')
  assert.notEqual(match('5 years of Python required.', [thirdParty]).matches[0]?.status, 'confirmed')
  const candidate = evidence('explicit', 'I supported a team that built tools, and I used Python for the application.')
  assert.equal(match(python, [candidate]).matches[0]?.status, 'confirmed')
})

test('participial attachment to another actor remains unconfirmed', () => {
  for (const text of ['Worked with coworkers using Python for the application.', 'Built tools for customers developing Python applications.',
    'Worked alongside coworkers developing applications with Python.']) {
    assert.notEqual(match(python, [evidence('attached', text)]).matches[0]?.status, 'confirmed',
      'a participial modifier with an unresolved actor cannot confirm use')
  }
  assert.equal(match(python, [evidence('direct', 'Built tools using Python for the application.')]).matches[0]?.status, 'confirmed')
})
