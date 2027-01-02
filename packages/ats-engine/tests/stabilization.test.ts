import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  assessDocument, assessMatch, DEVELOPMENT_PROFILE, extractRequirements, parseDateRange,
} from '../src/index.ts'
import { consumedUnitsMatch } from '../src/evaluation.ts'
import type { DateRange, EvidenceUnit, ExtractedItem, ScoringProfile } from '../src/types.ts'

const now = { year: 2027, month: 1 }
const python = 'Python required.'
const docker = 'Docker required.'
const evidence = (id: string, text: string, options: Partial<EvidenceUnit> = {}): EvidenceUnit =>
  ({ id, text, kind: 'bullet', section: options.kind === 'education-entry' ? 'education' : 'experience', ...options })
const range = parseDateRange('2018–2024') as DateRange
const match = (posting: string, units: readonly EvidenceUnit[], refNow = now, profile = DEVELOPMENT_PROFILE) =>
  assessMatch({ posting, evidence: units, now: refNow }, profile)
const resume = [
  'Alex Morgan', 'alex@example.org', '+1 555 555 0191', 'Summary',
  'Built tools for customers and improved our release process.',
  'Experience', '- Led product research and increased activation by 20%.',
]
const itemsFor = (lines: readonly string[]): ExtractedItem[] =>
  lines.map((text, index) => ({ text, x: 100, y: 700 - index * 18, page: 1 }))
const assess = (lines: readonly string[], expected?: Parameters<typeof assessDocument>[0]['expected'], profile = DEVELOPMENT_PROFILE) =>
  assessDocument({
    document: { items: itemsFor(lines), metadata: { format: 'pdf', pageCount: 1, itemCount: 0 } },
    expected, now,
  }, profile)

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6D2B79F5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ---------------------------------------------------------------------------
// 1. Direct reproductions & mutation-control targets
// ---------------------------------------------------------------------------

test('subordinate clauses with different actors cannot confirm candidate skills', () => {
  const unit = evidence('sub', 'I built tools while my team used Python for the application.', { dates: range })
  assert.notEqual(match(python, [unit]).matches[0]?.status, 'confirmed', 'while + third-party subject must not confirm skill')
  assert.notEqual(match('5 years of Python required.', [unit]).matches[0]?.status, 'confirmed', 'while + third-party subject must not confirm duration')
  assert.equal(match(python, [evidence('self', 'I built tools while using Python for the application.')]).matches[0]?.status, 'confirmed')
})

test('local contrastive negation targets only its operand and preserves candidate duration', () => {
  const unit = evidence('contrast', 'Built the API with Python, not Docker.', { dates: range })
  const pyResult = match('Python required.\n5 years of Python required.\n3 years of professional experience required.', [unit])
  assert.deepEqual(pyResult.matches.map((item) => item.status), ['confirmed', 'confirmed', 'confirmed'], 'contrastive negation must preserve candidate tenure')
  const positiveDocker = evidence('pos-docker', 'Deployed containers with Docker.', { dates: range })
  const dockerResult = match(docker, [positiveDocker, unit])
  assert.equal(dockerResult.matches[0]?.status, 'ambiguous')
  assert.deepEqual(dockerResult.matches[0]?.evidenceIds, ['contrast', 'pos-docker'])
})

test('prospective and future-dated credentials do not confirm completion at reference date', () => {
  const req = "Bachelor's degree in Computer Science required."
  const conferredLater = evidence('future', "Bachelor's degree in Computer Science (to be conferred in May 2029).", { kind: 'education-entry' })
  assert.notEqual(match(req, [conferredLater], { year: 2027, month: 1 }).matches[0]?.status, 'confirmed',
    'to be conferred in 2029 must not confirm in Jan 2027')
  const datedLater = evidence('dated-2029', "Bachelor's degree in Computer Science, May 2029.", { kind: 'education-entry' })
  assert.notEqual(match(req, [datedLater], { year: 2027, month: 1 }).matches[0]?.status, 'confirmed',
    'future-dated credential must not confirm before reference date')
  assert.equal(match(req, [datedLater], { year: 2030, month: 1 }).matches[0]?.status, 'confirmed',
    'explicit reference date after completion allows confirmation when no prospective qualifier remains')
})

test('bottom-up canonicalization collapses nested equivalence without inflating weight', () => {
  const base = 'Python required.\nDocker and SQL and Kubernetes required.'
  const redundant = base + '\nKubernetes and ((Docker and SQL) or (Docker and SQL)) required.'
  const pyOnly = [evidence('py', 'Built services with Python.')]
  const baseResult = match(base, pyOnly)
  const redResult = match(redundant, pyOnly)
  assert.equal(redResult.match.score, baseResult.match.score, 'collapsed nested OR inside AND must not add denominator weight')
  assert.equal(redResult.requirements.length, 2)
  assert.equal(redResult.requirements[1]?.sourceSpans.length, 2)
})

test('header prose is not exempted as a personal name without explicit identity', () => {
  const spanish = 'Supervisé las operaciones y coordiné el equipo de ventas.'
  const headerResult = assess([spanish, ...resume.slice(1)])
  const bodyResult = assess([...resume, spanish])
  assert.equal(headerResult.quality.withheldReason, 'language-coverage', 'prose near contact details must not be treated as a name')
  assert.equal(bodyResult.quality.withheldReason, 'language-coverage')
})

test('pipe and slash separators enforce independent clause language eligibility', () => {
  const pipeMixed = 'Built tools for our teams and improved the release process | supervisé las campañas públicas.'
  const slashMixed = 'Built tools for our teams and improved the release process / supervisé las campañas públicas.'
  for (const text of [pipeMixed, slashMixed]) {
    assert.equal(assess([...resume, text]).quality.withheldReason, 'language-coverage', 'separator must not hide unsupported prose')
    assert.equal(match(python, [evidence('mix', text, { kind: 'skill-entry' })]).match.withheldReason, 'language-coverage')
  }
})

test('Unicode name punctuation and combining marks preserve scoring eligibility', () => {
  const baseline = assess(resume)
  for (const name of ['A’isha Al‑Haddad', 'Jose\u0301 A\u0301lvarez-Nu\u0303n\u0303ez', 'Sean OʼConnor-D’Angelo']) {
    const result = assess([name, ...resume.slice(1)])
    assert.equal(result.quality.withheldReason, undefined, `${name} must not trigger language withholding`)
    assert.equal(result.overall?.score, baseline.overall?.score)
    assert.equal(result.readability.score, baseline.readability.score)
  }
  const explicitMononym = assess(['Cher', ...resume.slice(1)], { name: { value: 'Cher', verdict: 'preserved' } })
  assert.equal(explicitMononym.overall?.score, baseline.overall?.score)
})

test('clause scanning and work accounting scale linearly across long inputs', () => {
  for (const size of [4_000, 10_000, 20_000, 39_900]) {
    const posting = 'Python' + ' '.repeat(size) + 'required.'
    const limited: ScoringProfile = {
      ...DEVELOPMENT_PROFILE,
      bounds: { ...DEVELOPMENT_PROFILE.bounds, maxWork: 4 * posting.length + 1 },
    }
    const result = match(posting, [], now, limited)
    assert.equal(result.match.withheldReason, 'work-limit')
    // Deterministic linear-budget sufficiency: 12 * length always completes without hitting work-limit.
    const sufficient: ScoringProfile = {
      ...DEVELOPMENT_PROFILE,
      bounds: { ...DEVELOPMENT_PROFILE.bounds, maxWork: 12 * posting.length },
    }
    assert.equal(match(posting, [], now, sufficient).match.available, true,
      'deterministic linear-budget sufficiency must hold for adversarial postings')
  }
  // Deterministic complexity verification (replaces the former wall-clock
  // assertion, which was unstable under parallel CPU contention): the exact
  // charged work units grow linearly with posting length. Wall-clock stays
  // available as supplementary benchmark evidence only (bench/run.ts).
  const consumedAt = (size: number) => consumedUnitsMatch({ posting: 'Python' + ' '.repeat(size) + 'required.', evidence: [], now })
  const small = consumedAt(4_000)
  const large = consumedAt(39_900)
  assert.ok(small !== null && large !== null, 'work measurement must complete within the validated ceiling')
  assert.ok(large <= 40 * 39_900, 'posting work must stay linear in input length')
  assert.ok(large / small <= 12, 'tenfold input growth must not multiply work beyond linear growth')
})

// ---------------------------------------------------------------------------
// 2. Systematic generated & combinatorial coverage (deterministic seed)
// ---------------------------------------------------------------------------

test('combinatorial actor, subordinate, and relative-clause attribution', () => {
  const rand = mulberry32(0x20270102)
  const candidateStarters = ['I built the API', 'We developed the service', 'Built the platform', 'Engineered internal tools']
  const thirdPartyActors = ['my team', 'our vendor', 'another engineer', 'the client', 'Jordan']
  const subordinators = ['while', 'because', 'when', 'although']
  const objectControls = ['Led engineers to use', 'Implemented a process requiring vendors to use', 'Worked with coworkers using', 'Supported a team that used']

  for (let i = 0; i < 40; i++) {
    const starter = candidateStarters[Math.floor(rand() * candidateStarters.length)]
    const actor = thirdPartyActors[Math.floor(rand() * thirdPartyActors.length)]
    const sub = subordinators[Math.floor(rand() * subordinators.length)]
    const thirdPartyText = `${starter} ${sub} ${actor} used Python for the application.`
    const oc = objectControls[Math.floor(rand() * objectControls.length)]
    const ocText = `${oc} Python for the application.`

    for (const bad of [thirdPartyText, ocText]) {
      const unit = evidence(`bad-${i}`, bad, { dates: range })
      assert.notEqual(match(python, [unit]).matches[0]?.status, 'confirmed', bad)
      assert.notEqual(match('5 years of Python required.', [unit]).matches[0]?.status, 'confirmed', bad)
    }

    const restoredText = `${actor} built dashboards, and I used Python for the API.`
    const restored = evidence(`good-${i}`, restoredText, { dates: range })
    assert.equal(match(python, [restored]).matches[0]?.status, 'confirmed', restoredText)
    assert.equal(match('5 years of Python required.', [restored]).matches[0]?.status, 'confirmed', restoredText)
  }
})

test('combinatorial credential completion and temporal variants', () => {
  const rand = mulberry32(0xDE6BEE01)
  const incompleteQualifiers = [
    'coursework toward', 'pursuing', 'attending', 'enrolled in', 'to be conferred May 2029 for',
    'expected 2028', 'received training for', 'accepted to', 'transferred from', 'equivalent of',
  ]
  const degrees = ["Bachelor's degree in Computer Science", "Master's degree in Data Science"]
  for (let i = 0; i < 30; i++) {
    const deg = degrees[i % degrees.length]
    const qual = incompleteQualifiers[Math.floor(rand() * incompleteQualifiers.length)]
    const badText = qual.includes('expected') || qual.includes('conferred')
      ? `${deg} (${qual}).`
      : `${qual[0].toUpperCase()}${qual.slice(1)} a ${deg}.`
    const bad = evidence(`deg-bad-${i}`, badText, { kind: 'education-entry' })
    assert.notEqual(match(`${deg} required.`, [bad]).matches[0]?.status, 'confirmed', badText)

    const year = 2018 + Math.floor(rand() * 8)
    const goodText = `Earned a ${deg}, conferred May ${year}.`
    const good = evidence(`deg-good-${i}`, goodText, { kind: 'education-entry' })
    assert.equal(match(`${deg} required.`, [good]).matches[0]?.status, 'confirmed', goodText)
  }
  // Ongoing date range in unit metadata never confirms.
  const ongoing = evidence('ongoing', "Bachelor's degree in Computer Science", {
    kind: 'education-entry',
    dates: parseDateRange('2023 - Present') as DateRange,
  })
  assert.notEqual(match("Bachelor's degree in Computer Science required.", [ongoing]).matches[0]?.status, 'confirmed')
})

test('combinatorial local negation target permutations', () => {
  const targets = ['Docker', 'Kubernetes', 'SQL', 'React']
  const forms = [
    (pos: string, neg: string) => `Built the API with ${pos}, not ${neg}.`,
    (pos: string, neg: string) => `Built the API with ${pos} rather than ${neg}.`,
    (pos: string, neg: string) => `Built the API with ${pos} instead of ${neg}.`,
    (pos: string, neg: string) => `Built the API with ${pos}, without ${neg}.`,
    (pos: string, neg: string) => `Built the API with ${pos} (not ${neg}).`,
  ]
  for (const target of targets) {
    for (const make of forms) {
      const text = make('Python', target)
      const unit = evidence('neg-perm', text, { dates: range })
      const pyRes = match('Python required.\n5 years of Python required.', [unit])
      assert.deepEqual(pyRes.matches.map((item) => item.status), ['confirmed', 'confirmed'], text)
      const targetPos = evidence('target-pos', `Deployed ${target} services.`, { dates: range })
      const negRes = match(`${target} required.`, [targetPos, unit])
      assert.equal(negRes.matches[0]?.status, 'ambiguous', text)
    }
  }
})

test('combinatorial canonical expression equivalence, idempotence, and distinctions', () => {
  const rand = mulberry32(0xCA9091CA)
  const skills = ['Python', 'Docker', 'SQL', 'Kubernetes']
  for (let i = 0; i < 25; i++) {
    const shuffled = [...skills].sort(() => rand() - 0.5)
    const [a, b, c, d] = shuffled
    const variants = [
      `${a} and ${b} and ${c} and ${d} required.`,
      `(${a} and ${b}) and (${c} and ${d}) required.`,
      `${a} and ((${b} and ${c}) or (${b} and ${c})) and ${d} required.`,
      `${a}, ${b}, ${c}, ${d} required.`,
    ]
    const parsed = variants.map((line) => extractRequirements(line)[0].qualification)
    for (const tree of parsed) {
      assert.deepEqual(tree, parsed[0], `equivalent expression must canonicalize identically: ${variants[0]}`)
    }
    // Idempotence: re-parsing / re-evaluating does not alter the canonical shape.
    assert.deepEqual(extractRequirements(variants.join('\n')).length, 1)
  }
  // Distinct thresholds and operators remain distinct.
  const distinct = extractRequirements([
    '2 years of Python or Docker required.',
    '4 years of Python or Docker required.',
    '2 years of Python and Docker required.',
    "Bachelor's degree in Computer Science required.",
    "Master's degree in Computer Science required.",
  ].join('\n'))
  assert.equal(distinct.length, 5)
})

test('metamorphic language-content placement and separator invariance', () => {
  const unsupported = 'Supervisé las operaciones y coordiné el equipo de ventas.'
  const englishLead = 'Built tools for the team and improved our release process'
  const placements = [
    [unsupported, ...resume.slice(1)],
    [...resume.slice(0, 4), unsupported, ...resume.slice(4)],
    [...resume, 'Skills', unsupported],
    [...resume, `- ${unsupported}`],
  ]
  for (const lines of placements) {
    assert.equal(assess(lines).quality.withheldReason, 'language-coverage')
  }
  for (const kind of ['bullet', 'project-bullet', 'skill-entry', 'summary', 'headline', 'education-entry'] as const) {
    assert.equal(match(python, [evidence('k', unsupported, { kind })]).match.withheldReason, 'language-coverage')
  }
  for (const sep of [', ', '; ', '. ', ' — ', ' – ', ' | ', ' / ', '/']) {
    const mixed = `${englishLead}${sep}supervisé las campañas públicas.`
    assert.equal(assess([...resume, mixed]).quality.withheldReason, 'language-coverage', `separator "${sep}" must withhold`)
    assert.equal(match(python, [evidence('sep', mixed, { kind: 'skill-entry' })]).match.withheldReason, 'language-coverage')
  }
  // Genuine technical identifier lists remain assessable.
  assert.equal(match(python, [evidence('tech', 'C++, C#, .NET, CI/CD / Docker', { kind: 'skill-entry' })]).match.available, true)
})

test('input-size and work-budget scaling across adversarial shapes', () => {
  const shapes: ReadonlyArray<readonly [string, (n: number) => string]> = [
    ['spaces', (n) => 'Python' + ' '.repeat(n) + 'required.'],
    ['bangs', (n) => 'Python' + '!'.repeat(n) + 'a'],
    ['suffixes', (n) => ' required'.repeat(Math.floor(n / 9)) + ' x'],
    ['commas', (n) => 'Python' + ','.repeat(n) + 'required.'],
    ['tokens', (n) => 'react to '.repeat(Math.floor(n / 9))],
  ]
  for (const [label, build] of shapes) {
    for (const size of [4_000, 10_000, 20_000, 39_900]) {
      const posting = build(size)
      const res = match(posting, [])
      assert.ok(res.engine.profile.effectiveIdentity.length > 0)
      const units = consumedUnitsMatch({ posting, evidence: [], now })
      assert.ok(units !== null, `${label} work measurement must complete within the validated ceiling at ${size}`)
      assert.ok(units <= 40 * posting.length, `${label} work must stay linear at ${size} characters`)
    }
  }
})

// ---------------------------------------------------------------------------
// 3. Structured evidence vs. document entry-header isolation
// ---------------------------------------------------------------------------

test('structured evidence never inherits document pipe-header exemptions', () => {
  const posting = 'Python required.\n5 years of Python required.'
  const datedRange = parseDateRange('2022 - Present') as DateRange
  const cases = [
    'Used Python | Sin Experiencia | 2022 - Present',
    'Built Python APIs | Nunca Utilicé | 2022 - Present',
    'Used Python | Ohne Erfahrung | 2022 - Present',
    'Used Python | sin experiencia | 2022 - Present',
    'Used Python | SIN EXPERIENCIA | 2022 - Present',
    'Sin Experiencia | Used Python | 2022 - Present',
    '2022 - Present | Sin Experiencia | Used Python',
    'Used Python — Sin Experiencia — 2022 - Present',
    'Used Python – Sin Experiencia – 2022 - Present',
    'Used Python / Sin Experiencia / 2022 - Present',
    'Used Python; Sin Experiencia; 2022 - Present',
    'Used Python, Sin Experiencia, 2022 - Present',
  ]
  for (const text of cases) {
    for (const dates of [datedRange, undefined]) {
      const result = match(posting, [evidence('pipe-ev', text, { dates })])
      assert.equal(result.match.available, false, 'structured evidence with unsupported pipe clause must withhold')
      assert.equal(result.match.withheldReason, 'language-coverage', text)
      assert.deepEqual(result.findings[0]?.evidence, [{ kind: 'evidence', evidenceId: 'pipe-ev', excerpt: text.slice(0, 120) }])
    }
  }
  for (const kind of ['bullet', 'project-bullet', 'skill-entry', 'summary', 'headline', 'education-entry', 'certification-entry', 'confirmed-fact'] as const) {
    const unit = evidence(`kind-${kind}`, 'Used Python | Sin Experiencia | 2022 - Present', {
      kind, section: 'experience', dates: datedRange, provenance: 'verified-fact',
    })
    assert.equal(match(posting, [unit]).match.withheldReason, 'language-coverage', `kind=${kind} must not inherit header exemption`)
  }
  // Positive control: ordinary English skill + duration still confirms at 100.
  const positive = match(posting, [evidence('pos-en', 'Used Python for backend APIs and services.', { dates: datedRange })])
  assert.equal(positive.match.score, 100)
  assert.deepEqual(positive.matches.map((item) => item.status), ['confirmed', 'confirmed'])
})

test('structured evidence with pipe-header shape withholds document quality with exact evidenceId', () => {
  const datedRange = parseDateRange('2022 - Present') as DateRange
  const docWithHeader = [
    'Alex Morgan', 'alex@example.org', '+1 555 555 0191', 'Summary',
    'Built tools for customers and improved our release process.',
    'Experience',
    'Senior Product Designer | Forma Studio | 2022 - Present',
    '- Led product research and increased activation by 20%.',
    'Education',
    'BFA, Communication Design | Parsons School of Design | 2015 - 2019',
  ]
  // Genuine document entry headers remain supported.
  const clean = assess(docWithHeader)
  assert.equal(clean.quality.available, true)
  assert.ok(clean.overall)

  // Structured evidence passed alongside a clean document must withhold and cite the exact evidenceId.
  const mixedUnits = [
    evidence('en-good', 'Built Python services for internal teams.', { dates: datedRange }),
    evidence('es-pipe', 'Senior Engineer | Sin Experiencia | 2022 - Present', { kind: 'headline', section: 'experience', dates: datedRange }),
  ]
  const docResult = assessDocument({
    document: { items: itemsFor(docWithHeader), metadata: { format: 'pdf', pageCount: 1, itemCount: 0 } },
    evidence: mixedUnits,
    now,
  })
  assert.equal(docResult.quality.withheldReason, 'language-coverage', 'structured evidence in assessDocument must never use header entity exemption')
  assert.deepEqual(docResult.language.uncoveredBlocks.map((block) => block.source), [{ kind: 'evidence', evidenceId: 'es-pipe' }])
  assert.equal(docResult.readability.available, true)

  // Un-bulleted action statements or bulleted lines in document text must still withhold.
  assert.equal(assess([...docWithHeader, 'Used Python | Sin Experiencia | 2022 - Present']).quality.withheldReason, 'language-coverage')
  assert.equal(assess([...docWithHeader, '- Senior Engineer | Sin Experiencia | 2022 - Present']).quality.withheldReason, 'language-coverage')
})

