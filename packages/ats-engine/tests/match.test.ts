import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEVELOPMENT_PROFILE, assessMatch } from '../src/index.ts'
import type { EvidenceUnit, ScoringProfile } from '../src/types.ts'

const now = { year: 2027, month: 1 }

function bullet(id: string, text: string, dates?: EvidenceUnit['dates']): EvidenceUnit {
  return { id, kind: 'bullet', section: 'experience', text, dates }
}

function listed(id: string, text: string): EvidenceUnit {
  return { id, kind: 'skill-entry', section: 'skills', text }
}

function fact(id: string, text: string, provenance: 'attested-fact' | 'verified-fact'): EvidenceUnit {
  return { id, kind: 'confirmed-fact', section: 'experience', text, provenance }
}

function statusFor(result: ReturnType<typeof assessMatch>, fragment: string) {
  const requirement = result.requirements.find((entry) => entry.text.includes(fragment))
  const match = result.matches.find((entry) => entry.requirementId === requirement?.id)
  return { requirement, match }
}

test('AND requirements need every component (conservative conjunction)', () => {
  const result = assessMatch({
    posting: 'Requirements:\n- Python and Kubernetes required.',
    evidence: [bullet('b1', 'Built data pipelines in Python for three product teams.')],
    now,
  })
  const { match } = statusFor(result, 'Python and Kubernetes')
  assert.equal(match?.status, 'missing', 'AND must not confirm when a component has no evidence')
})

test('OR requirements accept an eligible alternative', () => {
  const result = assessMatch({
    posting: 'Requirements:\n- Experience with Python or Kubernetes.',
    evidence: [bullet('b1', 'Built data pipelines in Python for three product teams.')],
    now,
  })
  const { match } = statusFor(result, 'Python or Kubernetes')
  assert.equal(match?.status, 'confirmed')
})

test('nested or ambiguous conjunctions stay ambiguous instead of simplifying', () => {
  const result = assessMatch({
    posting: 'Requirements:\n- Python, Kubernetes and React or Docker.',
    evidence: [bullet('b1', 'Built services in Python.')],
    now,
  })
  const { match } = statusFor(result, 'Python, Kubernetes')
  assert.equal(match?.status, 'ambiguous', 'mixed connectors must not silently become AND or OR')
})

test('skills-list mention is not confirmed evidence', () => {
  const result = assessMatch({
    posting: 'Requirements:\n- Python required.',
    evidence: [listed('s1', 'Python')],
    now,
  })
  const { match } = statusFor(result, 'Python')
  assert.equal(match?.status, 'related', 'a keyword mention must not confirm the requirement')
  assert.ok(match?.rationale.includes('keyword mention'), 'the rationale must name the weaker evidence tier')
})

test('attested fact rationale distinguishes unverified labels from authority', () => {
  const result = assessMatch({
    posting: 'Requirements:\n- Python required.',
    evidence: [fact('f1', 'Candidate has Python certification earned in 2024.', 'attested-fact')],
    now,
  })
  const { match } = statusFor(result, 'Python')
  assert.notEqual(match?.status, 'confirmed')
  assert.ok(match?.rationale.includes('unverified fixture label'), 'attestation metadata must stay an unverified fixture label')
  assert.ok(!match?.rationale.includes('independently verified'), 'attestation must never be presented as independent verification')
})

test('verified fact labels remain unverified fixture metadata', () => {
  const result = assessMatch({
    posting: 'Requirements:\n- Python required.',
    evidence: [fact('f1', 'Built Python projects for customers.', 'verified-fact')],
    now,
  })
  const { match } = statusFor(result, 'Python')
  assert.notEqual(match?.status, 'confirmed')
  assert.deepEqual(match?.evidenceSupport, [{ id: 'f1', source: 'unverified-fixture-label' }])
})

test('negated dated claim does not satisfy duration matching', () => {
  const result = assessMatch({
    posting: 'Requirements:\n- 2+ years of Kubernetes experience required.',
    evidence: [bullet('b1', 'No experience with Kubernetes but eager to learn.', { startYear: 2020, startMonth: 1, present: true, raw: '2020 - Present' })],
    now,
  })
  const { match } = statusFor(result, 'Kubernetes')
  assert.notEqual(match?.status, 'confirmed')
  assert.equal(match?.status, 'missing')
})

test('unrelated skill duration is not accepted', () => {
  const result = assessMatch({
    posting: 'Requirements:\n- 2+ years of React experience required.',
    evidence: [
      bullet('b1', 'Built dashboards with Vue components.', { startYear: 2020, startMonth: 1, present: true, raw: 'Jan 2020 - Present' }),
      bullet('b2', 'Improved Vue state management and tooling.', { startYear: 2020, startMonth: 1, present: true, raw: 'Jan 2020 - Present' }),
    ],
    now,
  })
  const { match } = statusFor(result, 'React')
  assert.notEqual(match?.status, 'confirmed', 'a Vue role must not satisfy React experience')
})

test('overlapping periods and same-period bullets are counted once', () => {
  const result = assessMatch({
    posting: 'Requirements:\n- 3+ years of React experience required.',
    evidence: [
      bullet('b1', 'Led React development across the platform.', { startYear: 2020, startMonth: 1, endYear: 2024, endMonth: 12, raw: '2020 - 2024' }),
      bullet('b2', 'Ran React design reviews with the team.', { startYear: 2020, startMonth: 1, endYear: 2024, endMonth: 12, raw: '2020 - 2024' }),
    ],
    now,
  })
  const { match } = statusFor(result, 'React')
  assert.equal(match?.status, 'confirmed')
  assert.ok(match?.rationale.includes('about 5 year'), `merged duration must be ~5 years: ${match?.rationale}`)
  assert.ok(!match!.rationale.includes('about 10 year'), 'duplicated identical ranges must not double the duration')
})

test('concurrent employment is counted once', () => {
  const result = assessMatch({
    posting: 'Requirements:\n- 3+ years of React experience required.',
    evidence: [
      bullet('b1', 'React engineer at Acme.', { startYear: 2020, startMonth: 1, endYear: 2024, endMonth: 12, raw: '2020 - 2024' }),
      bullet('b2', 'Concurrent React consultant at Beta Corp.', { startYear: 2020, startMonth: 1, endYear: 2024, endMonth: 12, raw: '2020 - 2024' }),
    ],
    now,
  })
  const { match } = statusFor(result, 'React')
  assert.ok(match?.rationale.includes('about 5 year'), 'concurrent overlapping roles must not double the duration')
})

test('repeated covered requirement does not change the score', () => {
  const evidence = [bullet('b1', 'Built Python services for years.')]
  const once = assessMatch({ posting: 'Requirements:\n- Python required.\n- Communication skills required.', evidence, now })
  const twice = assessMatch({ posting: 'Requirements:\n- Python required.\n- Python required.\n- Communication skills required.', evidence, now })
  assert.equal(once.match.available, true)
  assert.equal(once.match.score, twice.match.score, 'duplicate requirements must merge and not inflate the score')
  assert.equal(once.requirements.length, twice.requirements.length)
})

test('equivalent duplicates merge with the strongest applicable priority', () => {
  const result = assessMatch({
    posting: 'Requirements:\n- Python.\nPreferred:\n- Python.',
    evidence: [bullet('b1', 'Built Python services.')],
    now,
  })
  const pythonRequirements = result.requirements.filter((requirement) => requirement.skillIds.includes('python'))
  assert.equal(pythonRequirements.length, 1, 'equivalent duplicates must merge into one requirement')
  assert.equal(pythonRequirements[0].kind, 'mandatory', 'the strongest applicable priority wins')
})

test('boilerplate-only posting withholds the match score', () => {
  const result = assessMatch({ posting: 'Welcome to our team! We are excited to have you.', evidence: [bullet('b1', 'Did things.')], now })
  assert.equal(result.match.available, false, 'boilerplate must withhold the score')
  assert.equal(result.match.withheldReason, 'unassessable-input')
})

test('welcome sentence is presented but never scored as assessable', () => {
  const result = assessMatch({ posting: 'Welcome to our team! We are excited.', evidence: [], now })
  assert.ok(result.requirements.length >= 1)
  assert.ok(result.requirements.every((requirement) => !requirement.assessable), 'boilerplate must not be assessable')
})

test('zero assessable weight withholds instead of producing a number', () => {
  const zeroUnlabeled: ScoringProfile = { ...DEVELOPMENT_PROFILE, match: { ...DEVELOPMENT_PROFILE.match, unlabeledWeight: 0 } }
  try {
    const result = assessMatch({ posting: 'Looking for Python.', evidence: [bullet('b1', 'Built Python services.')], now }, zeroUnlabeled)
    assert.ok(!result.match.available, 'zero assessable weight must withhold the score, got: ' + JSON.stringify(result.match.score))
  } catch (error) {
    assert.fail('zero assessable weight must withhold, not throw: ' + String(error))
  }
})

test('empty posting withholds the match score', () => {
  const result = assessMatch({ posting: '', evidence: [], now })
  assert.equal(result.match.available, false)
  assert.equal(result.match.withheldReason, 'empty-input')
})

test('oversized posting withholds the match score', () => {
  const posting = 'Requirements:\n- Python required.\n' + 'x'.repeat(40000)
  const result = assessMatch({ posting, evidence: [], now })
  assert.equal(result.match.available, false)
  assert.equal(result.match.withheldReason, 'posting-oversized')
})

test('evidence over the limit withholds the match score', () => {
  const evidence = Array.from({ length: 501 }, (_, index) => bullet(`e${index}`, `Built Python service ${index}.`))
  const result = assessMatch({ posting: 'Requirements:\n- Python required.', evidence, now })
  assert.equal(result.match.available, false, 'evidence over the limit must withhold the match score')
  assert.equal(result.match.withheldReason, 'evidence-oversized')
})

test('must have Python is not swallowed as a heading', () => {
  const result = assessMatch({ posting: 'Must have Python.\nAlso we value communication.', evidence: [bullet('b1', 'Built Python services.')], now })
  const python = result.requirements.find((requirement) => requirement.skillIds.includes('python'))
  assert.ok(python, '"Must have Python" must be extracted as a requirement, not a heading')
  assert.equal(python.kind, 'mandatory')
})

test('build systems is not a masters degree requirement', () => {
  const result = assessMatch({ posting: 'Requirements:\n- Build systems for the platform team.', evidence: [], now })
  const requirement = result.requirements[0]
  assert.notEqual(requirement?.category, 'education')
  assert.equal(requirement?.educationLevel, undefined, 'incidental substrings must not become qualifications')
})

test('eligibility is never confirmed from phrase overlap', () => {
  const result = assessMatch({
    posting: 'Requirements:\n- Authorized to work in the United States.',
    evidence: [bullet('b1', 'Authorized to work in the United States as a permanent resident.')],
    now,
  })
  const { match } = statusFor(result, 'Authorized to work')
  assert.equal(match?.status, 'ambiguous', 'eligibility must stay unverifiable from resume text')
})

test('negated education does not satisfy a degree requirement', () => {
  const result = assessMatch({
    posting: "Requirements:\n- Master's degree in Computer Science required.",
    evidence: [bullet('b1', 'No master\'s degree completed, currently enrolled.')],
    now,
  })
  const { match } = statusFor(result, "Master's degree")
  assert.notEqual(match?.status, 'confirmed')
})

test('CRLF and full-width posting content keeps exact source spans', () => {
  const posting = 'Requirements：\r\n- Ｐｙｔｈｏｎ experience required.\r\n- Strong communication.'
  const result = assessMatch({ posting, evidence: [bullet('b1', 'Built Ｐｙｔｈｏｎ services.')], now })
  for (const requirement of result.requirements) {
    assert.equal(posting.slice(requirement.span.start, requirement.span.end), requirement.text,
      'every requirement must be a verbatim span of the original posting')
  }
  const python = result.requirements.find((requirement) => requirement.skillIds.includes('python'))
  assert.ok(python, 'full-width skill text must normalize for taxonomy matching')
})

test('all confirmed matches produce 100 and all missing produce 0', () => {
  const covered = assessMatch({ posting: 'Requirements:\n- Python required.', evidence: [bullet('b1', 'Built Python services.')], now })
  assert.equal(covered.match.score, 100)
  const empty = assessMatch({ posting: 'Requirements:\n- Python required.', evidence: [], now })
  assert.equal(empty.match.score, 0)
})

test('repeated keyword in the resume does not change the score', () => {
  const once = [bullet('b1', 'Built services in TypeScript and TypeScript APIs.')]
  const twice = [bullet('b1', 'Built services in TypeScript and TypeScript APIs. TypeScript. TypeScript. TypeScript.')]
  const posting = 'Requirements:\n- TypeScript required.'
  const a = assessMatch({ posting, evidence: once, now })
  const b = assessMatch({ posting, evidence: twice, now })
  assert.equal(a.match.score, b.match.score)
})

test('deterministic matching: aliases, negation and education behave as specified', () => {
  const evidence = [
    bullet('b1', 'Built REST APIs in TypeScript, serving 2M requests daily.', { startYear: 2020, startMonth: 3, present: true, raw: 'Mar 2020 - Present' }),
    listed('s1', 'React, Docker'),
    bullet('b2', 'No experience with Kubernetes.', { startYear: 2020, startMonth: 3, present: true, raw: 'Mar 2020 - Present' }),
    { id: 'e1', kind: 'education-entry' as const, section: 'education', text: 'B.S. Computer Science, State University' },
  ]
  const posting = `Senior Backend Engineer

Requirements:
- 5+ years of TypeScript and Node.js experience required.
- Bachelor's degree in Computer Science required.
- Kubernetes experience preferred.

Nice to have:
- Experience with GraphQL.`
  const result = assessMatch({ posting, evidence, now })
  // AND experience: TypeScript evidenced, Node.js missing → conservative missing.
  const { match: experience } = statusFor(result, '5+ years')
  assert.equal(experience?.status, 'missing', 'AND duration requirement with an unevidenced component must be missing')
  // Education: bachelors confirmed.
  const { match: education } = statusFor(result, "Bachelor's degree")
  assert.equal(education?.status, 'confirmed')
  // Kubernetes: negated → ambiguous, never confirmed.
  const { match: kubernetes } = statusFor(result, 'Kubernetes')
  assert.equal(kubernetes?.status, 'ambiguous')
  // Spans are traceable.
  for (const requirement of result.requirements) {
    assert.equal(posting.slice(requirement.span.start, requirement.span.end), requirement.text)
  }
  // Reproducible.
  const again = assessMatch({ posting, evidence, now })
  assert.deepEqual(result.match.score, again.match.score)
})

test('skills-list AND requirement with one covered component is not confirmed', () => {
  const result = assessMatch({
    posting: 'Requirements:\n- Python and Kubernetes required.',
    evidence: [listed('s1', 'Python')],
    now,
  })
  const { match } = statusFor(result, 'Python and Kubernetes')
  assert.equal(match?.status, 'missing', 'a skills-list mention must not confirm an AND requirement')
})

test('related technology is not exact confirmation', () => {
  const result = assessMatch({
    posting: 'Requirements:\n- Power BI experience required.',
    evidence: [bullet('b1', 'Built executive dashboards in Tableau for finance teams.')],
    now,
  })
  const { match } = statusFor(result, 'Power BI')
  assert.equal(match?.status, 'related', 'Tableau evidence must surface as related, never confirmed')
})
