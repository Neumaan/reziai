import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEVELOPMENT_PROFILE, assessDocument, assessMatch, findSkillMentions, parseDateRange } from '../src/index.ts'
import type { EvidenceUnit, ExtractedDocument, ExtractedItem } from '../src/types.ts'

const now = { year: 2027, month: 1 }

function item(text: string, x: number, y: number, page = 1): ExtractedItem {
  return { text, x, y, page }
}

function doc(items: readonly ExtractedItem[], pageCount = 1): ExtractedDocument {
  return { metadata: { format: 'pdf', pageCount, itemCount: items.length }, items }
}

const CLEAN_LINES: readonly ExtractedItem[] = [
  item('Alex Morgan', 300, 750), item('Senior Product Designer', 300, 735),
  item('alex.morgan@example.com | Brooklyn, NY', 300, 720), item('+1 (555) 123-4567', 300, 705),
  item('Summary', 100, 670),
  item('Product designer with 7 years of experience building clear, accessible digital experiences.', 100, 650),
  item('Experience', 100, 620),
  item('Senior Product Designer | Forma Studio | 2022 - Present', 100, 600),
  item('- Led the redesign of onboarding for a B2B platform, increasing activation by 24%.', 100, 580),
  item('- Built a shared design system with engineers across three product teams using Figma.', 100, 565),
  item('- Ran interviews and usability tests to identify where customers struggled with setup.', 100, 550),
  item('Product Designer | Northline Digital | Jan 2019 - Aug 2022', 100, 530),
  item('- Designed responsive tools for operations teams, from early prototypes to launch.', 100, 510),
  item('Skills', 100, 480),
  item('Figma, Prototyping, Accessibility, User research', 100, 460),
  item('Education', 100, 430),
  item('BFA, Communication Design | Parsons School of Design | 2015 - 2019', 100, 410),
]

test('clean resume: both scores available, overall computed, reproducible', () => {
  const first = assessDocument({ document: doc(CLEAN_LINES), now }, DEVELOPMENT_PROFILE)
  const second = assessDocument({ document: doc(CLEAN_LINES), now }, DEVELOPMENT_PROFILE)
  assert.equal(first.readability.available, true)
  assert.equal(first.quality.available, true)
  assert.ok(first.overall && first.overall.score >= 70, `overall ${first.overall?.score}`)
  assert.deepEqual(first.overall?.score, second.overall?.score)
  assert.deepEqual(first.findings, second.findings)
  // Language: English coverage passes, zero deduction
  assert.equal(first.language.scoringLanguage, 'english')
})

test('empty and malformed documents withhold with explained reasons', () => {
  const empty = assessDocument({ document: doc([], 0), now })
  assert.equal(empty.readability.available, false)
  assert.equal(empty.overall, undefined)
  const encrypted = assessDocument({
    document: { metadata: { format: 'pdf', pageCount: 1, itemCount: 0, encrypted: true }, items: [] },
    now,
  })
  assert.equal(encrypted.readability.withheldReason, 'unassessable-input')
  const imageOnly = assessDocument({
    document: { metadata: { format: 'pdf', pageCount: 1, itemCount: 0, imageOnly: true }, items: [] },
    now,
  })
  assert.equal(imageOnly.readability.withheldReason, 'unassessable-input')
})

test('essential-field loss withholds all scores (RS-014 rule)', () => {
  const assessment = assessDocument({
    document: doc(CLEAN_LINES),
    expected: { name: 'Alex Morgan', email: 'alex.morgan@example.com', phone: '+1 (555) 123-4567' },
    now,
  })
  assert.equal(assessment.readability.available, true)
  const broken = doc(CLEAN_LINES.filter((entry) => !entry.text.includes('example.com')))
  const lost = assessDocument({
    document: broken,
    expected: { name: 'Alex Morgan', email: 'alex.morgan@example.com', phone: '+1 (555) 123-4567' },
    now,
  })
  assert.equal(lost.readability.withheldReason, 'essential-field-loss')
  assert.equal(lost.readability.available, false)
  assert.equal(lost.quality.available, false)
  assert.equal(lost.overall, undefined)
})

test('non-English substantive content withholds quality and overall with zero penalty', () => {
  const german: readonly ExtractedItem[] = [
    item('Anna Müller', 300, 750), item('anna.mueller@example.de | Berlin', 300, 735),
    item('Zusammenfassung', 100, 700),
    item('Erfahrene Produktdesignerin mit sieben Jahren Berufserfahrung in digitalen Produkten und nutzerzentrierten Prozessen sowie im Fuehren von Projektteams.', 100, 680),
    item('Teamleitung und mentorierte Junior-Designer in agilen Projekten mit Kunden.', 100, 665),
    item('Experience', 100, 630),
    item('Produktdesignerin | Studio | 2020 - Present', 100, 610),
    item('- Entwarf responsiven Werkzeuge fuer Betriebsteams vom Prototyp bis zum Launch und begleitete die Umsetzung sowie die Abnahme mit Kunden in laengeren Projekten.', 100, 590),
    item('Skills', 100, 560),
    item('Figma, Prototyping', 100, 540),
    item('Education', 100, 510),
    item('Diplom, Kommunikationsdesign | UdK Berlin | 2013 - 2018', 100, 490),
  ]
  const assessment = assessDocument({ document: doc(german), now })
  assert.equal(assessment.language.scoringLanguage, 'mixed-with-uncovered')
  assert.ok(assessment.language.uncoveredBlocks.length > 0)
  assert.equal(assessment.quality.available, false)
  assert.equal(assessment.quality.withheldReason, 'language-coverage')
  assert.equal(assessment.readability.available, true, 'technical readability stays visible (RS-007 Q18)')
  assert.equal(assessment.overall, undefined)
  // Zero coverage penalty: no deduction findings for language
  assert.ok(!assessment.findings.some((finding) => finding.points > 0 && finding.code.includes('language')))
})

test('keyword stuffing is resisted: repeated mention earns no extra credit, stuffed bullet flagged', () => {
  const stuffed: readonly ExtractedItem[] = [
    item('Alex Morgan', 300, 750), item('alex.morgan@example.com', 300, 735),
    item('Experience', 100, 620),
    item('Engineer | Acme | 2020 - Present', 100, 600),
    item('- JavaScript, TypeScript, Python, Java, C++, React, Docker, Kubernetes, AWS, SQL, MongoDB, Redis expert', 100, 580),
    item('Skills', 100, 480),
    item('JavaScript, TypeScript, Python', 100, 460),
  ]
  const assessment = assessDocument({ document: doc(stuffed), now })
  assert.ok(assessment.findings.some((finding) => finding.code === 'content.keyword-stuffing'))
})

test('deterministic match: aliases, negation, education, stuffing suspicion', () => {
  const evidence: readonly EvidenceUnit[] = [
    { id: 'e1', kind: 'bullet', section: 'experience', text: 'Built REST APIs in TypeScript and PostgreSQL, serving 2M requests daily.', dates: { startYear: 2020, startMonth: 3, present: true, raw: 'Mar 2020 - Present' } },
    { id: 'e2', kind: 'skill-entry', section: 'skills', text: 'React, Docker' },
    { id: 'e3', kind: 'bullet', section: 'experience', text: 'No experience with Kubernetes.', dates: { startYear: 2020, startMonth: 3, present: true, raw: 'Mar 2020 - Present' } },
    { id: 'e4', kind: 'education-entry', section: 'education', text: 'B.S. Computer Science, State University' },
  ]
  const posting = `Senior Backend Engineer

Requirements:
- 5+ years of experience with TypeScript and Node.js required.
- Bachelor's degree in Computer Science required.
- Kubernetes experience preferred.

Nice to have:
- Experience with GraphQL.`
  const result = assessMatch({ posting, evidence, now })
  const byText = (fragment: string) => result.matches.find((match) =>
    result.requirements.find((requirement) => requirement.id === match.requirementId)?.text.includes(fragment))
  // Experience requirement: 5+ years, evidence ~6.8 years → confirmed
  assert.equal(byText('5+ years')?.status, 'confirmed')
  // Education: bachelors → confirmed
  assert.equal(byText("Bachelor's degree")?.status, 'confirmed')
  // Kubernetes: negated mention → ambiguous, never confirmed
  assert.equal(byText('Kubernetes')?.status, 'ambiguous')
  // Requirements are span-traceable
  const requirement = result.requirements[0]
  assert.equal(posting.slice(requirement.span.start, requirement.span.end), requirement.text)
  // No invented requirements: every requirement text is verbatim from the posting
  for (const req of result.requirements) assert.ok(posting.includes(req.text))
  // Match score present and reproducible
  assert.equal(result.match.available, true)
  const again = assessMatch({ posting, evidence, now })
  assert.deepEqual(result.match.score, again.match.score)
})

test('repeated keyword in resume does not change score vs single mention', () => {
  const once = [evidenceUnit('Built services in TypeScript and TypeScript APIs.', 'e1')]
  const twice = [evidenceUnit('TypeScript. TypeScript. TypeScript. TypeScript. TypeScript.', 'e1')]
  const posting = 'Requirements:\n- TypeScript required.'
  const a = assessMatch({ posting, evidence: once, now })
  const b = assessMatch({ posting, evidence: twice, now })
  assert.equal(a.match.score, b.match.score)
})

function evidenceUnit(text: string, id: string): EvidenceUnit {
  return { id, kind: 'bullet', section: 'experience', text }
}

test('date parsing: month/year, year-only, present, impossible range', () => {
  const range = parseDateRange('Jan 2019 - Aug 2022')
  if ('reason' in range) { assert.fail('expected a parsed range'); return }
  assert.deepEqual([range.startMonth, range.startYear, range.endMonth, range.endYear], [1, 2019, 8, 2022])
  const present = parseDateRange('2022 - Present')
  if ('reason' in present) { assert.fail('expected a parsed range'); return }
  assert.equal(present.present, true)
  const single = parseDateRange('2019')
  if ('reason' in single) { assert.fail('expected a parsed range'); return }
  assert.equal(single.startYear, 2019)
  const failed = parseDateRange('garbage')
  assert.ok('reason' in failed)
})

test('score stability under irrelevant formatting changes', () => {
  const reformatted = CLEAN_LINES.map((entry) => ({ ...entry, y: entry.y - 5, x: entry.x + 10 }))
  const base = assessDocument({ document: doc(CLEAN_LINES), now })
  const changed = assessDocument({ document: doc(reformatted), now })
  assert.equal(base.readability.score, changed.readability.score)
  assert.equal(base.quality.score, changed.quality.score)
})

test('taxonomy: alias resolution, boundary preservation, ambiguity context', () => {
  assert.ok(findSkillMentions('Experienced with JS and React.js').some((hit) => hit.skillId === 'javascript'))
  // JS does not match inside unrelated words (boundary)
  assert.ok(!findSkillMentions('objects and projects').some((hit) => hit.skillId === 'javascript'))
  // C++ / C# / .NET survive symbol boundaries
  assert.ok(findSkillMentions('Expert in C++ and C# with .NET').some((hit) => hit.skillId === 'c-plusplus'))
  assert.ok(findSkillMentions('Expert in C++ and C# with .NET').some((hit) => hit.skillId === 'c-sharp'))
  assert.ok(findSkillMentions('Expert in C++ and C# with .NET').some((hit) => hit.skillId === 'dotnet'))
  // Bare 'Go' without context does not count
  assert.ok(!findSkillMentions('We go to the store').some((hit) => hit.skillId === 'go'))
  // 'Go' with technical context counts
  assert.ok(findSkillMentions('Go developer with Go experience').some((hit) => hit.skillId === 'go'))
})

test('column interleaving is detected and deducted', () => {
  const twoColumn: readonly ExtractedItem[] = [
    item('Alex Morgan', 100, 750), item('alex@example.com', 100, 735),
    item('Experience', 100, 700),
    // Left column bullets and right column bullets at same baselines
    item('Led team', 100, 660), item('Built API', 400, 660),
    item('Shipped app', 100, 640), item('Owned infra', 400, 640),
    item('Grew revenue', 100, 620), item('Cut costs', 400, 620),
    item('Hired engineers', 100, 605), item('Won award', 400, 605),
    item('Skills', 100, 580),
    item('TypeScript, SQL', 100, 560),
    item('Education', 100, 530),
    item('B.S. | 2015', 100, 510),
  ]
  const assessment = assessDocument({ document: doc(twoColumn), now })
  assert.ok(assessment.findings.some((finding) => finding.code === 'order.column-interleave'))
})
