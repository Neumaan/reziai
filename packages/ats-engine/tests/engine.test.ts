import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEVELOPMENT_PROFILE, assessDocument, assessMatch, findSkillMentions, normalizeKey, parseDateRange, totalMonthsMerged } from '../src/index.ts'
import type { EvidenceUnit, ExtractedDocument, ExtractedItem, ScoringProfile } from '../src/types.ts'

const now = { year: 2027, month: 1 }

function item(text: string, x: number, y: number, page = 1): ExtractedItem {
  return { text, x, y, page }
}

function doc(items: readonly ExtractedItem[], meta: Partial<ExtractedDocument['metadata']> = {}): ExtractedDocument {
  return {
    metadata: { format: 'pdf', pageCount: 1, itemCount: items.length, ...meta },
    items,
  }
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

const expectedAll = {
  name: { value: 'Alex Morgan', verdict: 'preserved' as const },
  email: { value: 'alex.morgan@example.com', verdict: 'preserved' as const },
  phone: { value: '+1 (555) 123-4567', verdict: 'preserved' as const },
}

test('clean resume: both scores available, overall computed, reproducible', () => {
  const first = assessDocument({ document: doc(CLEAN_LINES), expected: expectedAll, now }, DEVELOPMENT_PROFILE)
  const second = assessDocument({ document: doc(CLEAN_LINES), expected: expectedAll, now }, DEVELOPMENT_PROFILE)
  assert.equal(first.readability.available, true)
  assert.equal(first.quality.available, true)
  assert.ok(first.overall && first.overall.score >= 70, `overall ${first.overall?.score}`)
  assert.deepEqual(first.overall?.score, second.overall?.score)
  assert.deepEqual(first.findings, second.findings)
  assert.equal(first.language.scoringLanguage, 'english')
})

test('approved 70/30 blend is applied as experimental policy evidence', () => {
  // Engineer quality below readability so the blend is observable.
  const weak = CLEAN_LINES.map((entry) => entry.text === 'Summary' ? { ...entry, text: 'Stuff' } : entry.text.startsWith('- Built a shared') ? { ...entry, text: '- Helped with things and was responsible for duties and helped with more things repeatedly.' } : entry)
  const assessment = assessDocument({ document: doc(weak), expected: expectedAll, now }, DEVELOPMENT_PROFILE)
  assert.ok(assessment.overall, 'overall must exist')
  assert.ok(assessment.readability.score! > assessment.quality.score!, 'fixture must separate the dimensions')
  assert.equal(assessment.overall.score, Math.round(0.7 * assessment.readability.score! + 0.3 * assessment.quality.score!), 'blend must apply the admitted 70/30 weights')
  assert.deepEqual(assessment.overall.weights, { readability: 0.7, quality: 0.3 })
})

test('empty and malformed documents withhold with explained reasons', () => {
  const empty = assessDocument({ document: doc([]), now })
  assert.equal(empty.readability.available, false)
  assert.equal(empty.readability.withheldReason, 'empty-input')
  assert.equal(empty.overall, undefined)
  const encrypted = assessDocument({ document: doc([], { encrypted: true, itemCount: 40 }), now })
  assert.equal(encrypted.readability.withheldReason, 'unassessable-input')
  const imageOnly = assessDocument({ document: doc([], { imageOnly: true }), now })
  assert.equal(imageOnly.readability.withheldReason, 'unassessable-input')
})

test('caller-reported counts are not authoritative over actual inputs', () => {
  // Empty actual items with a nonzero reported count must still withhold.
  const mismatched = assessDocument({ document: doc([], { itemCount: 500, pageCount: 3 }), now }, DEVELOPMENT_PROFILE)
  assert.equal(mismatched.readability.available, false)
  assert.equal(mismatched.readability.withheldReason, 'empty-input')
  // Reported page count below the actual distinct pages must trip bounds.
  const fivePages = [1, 2, 3, 4, 5].map((page) => item(`Page ${page} content`, 100, 700, page))
  const reported = assessDocument({ document: doc(fivePages, { pageCount: 1 }), now }, DEVELOPMENT_PROFILE)
  assert.equal(reported.readability.available, false, 'actual 5 pages exceed the 4-page bound regardless of the reported count')
  assert.equal(reported.readability.withheldReason, 'unassessable-input')
})

test('oversized document is withheld before processing', () => {
  const tight: ScoringProfile = { ...DEVELOPMENT_PROFILE, bounds: { ...DEVELOPMENT_PROFILE.bounds, maxItems: 10 } }
  const items = Array.from({ length: 11 }, (_, index) => item(`Line ${index}`, 100, 700 - index * 12))
  const assessment = assessDocument({ document: doc(items, { itemCount: 5 }), now }, tight)
  assert.equal(assessment.readability.available, false, 'oversized document must be withheld before processing')
  assert.equal(assessment.readability.withheldReason, 'unassessable-input')
  assert.ok(assessment.findings.some((finding) => finding.code === 'doc.bounds'))
})

test('missing name produces a contact finding', () => {
  const noName = CLEAN_LINES.filter((entry) => entry.text !== 'Alex Morgan' && entry.text !== 'Senior Product Designer')
  const assessment = assessDocument({ document: doc(noName), now }, DEVELOPMENT_PROFILE)
  assert.ok(assessment.findings.some((finding) => finding.code === 'contact.name-missing'),
    'a resume without a name line must produce contact.name-missing')
})

test('essential fields: preserved verdicts score normally', () => {
  const assessment = assessDocument({ document: doc(CLEAN_LINES), expected: expectedAll, now }, DEVELOPMENT_PROFILE)
  assert.equal(assessment.readability.available, true)
  assert.equal(assessment.quality.available, true)
  assert.ok(assessment.overall)
  assert.ok(!assessment.findings.some((finding) => finding.code.startsWith('export.essential-field')))
})

test('essential fields: replacement withholds and keeps separate findings', () => {
  const replaced = CLEAN_LINES.map((entry) => {
    if (entry.text === 'Alex Morgan') return { ...entry, text: 'Sam Jones' }
    if (entry.text.includes('example.com')) return { ...entry, text: 'sam.jones@example.org' }
    if (entry.text.includes('(555)')) return { ...entry, text: '+1 (555) 999-0000' }
    return entry
  })
  const expectedReplaced = {
    name: { value: 'Alex Morgan', verdict: 'replaced' as const },
    email: { value: 'alex.morgan@example.com', verdict: 'replaced' as const },
    phone: { value: '+1 (555) 123-4567', verdict: 'replaced' as const },
  }
  const assessment = assessDocument({ document: doc(replaced), expected: expectedReplaced, now }, DEVELOPMENT_PROFILE)
  assert.equal(assessment.overall, undefined, 'replacement must withhold the combined assessment')
  assert.equal(assessment.readability.available, false)
  assert.equal(assessment.quality.available, false)
  const losses = assessment.findings.filter((finding) => finding.code === 'export.essential-field-lost')
  assert.equal(losses.length, 3, 'name, email and phone losses must stay separate findings')
  assert.deepEqual(new Set(losses.map((finding) => finding.target?.locator)), new Set(['name', 'email', 'phone']))
})

test('essential fields: each field independently lost withholds', () => {
  for (const field of ['name', 'email', 'phone'] as const) {
    const expected = { [field]: { value: 'x', verdict: 'lost' as const } }
    const assessment = assessDocument({ document: doc(CLEAN_LINES), expected, now }, DEVELOPMENT_PROFILE)
    assert.equal(assessment.overall, undefined, `${field} loss must withhold the overall score`)
    const losses = assessment.findings.filter((finding) => finding.code === 'export.essential-field-lost' && finding.target?.locator === field)
    assert.equal(losses.length, 1, `${field} loss must produce exactly one finding`)
  }
})

test('essential fields: unknown verdict withholds instead of guessing', () => {
  const expected = { email: { value: 'alex.morgan@example.com' } } // no verdict => unknown
  const assessment = assessDocument({ document: doc(CLEAN_LINES), expected, now }, DEVELOPMENT_PROFILE)
  assert.equal(assessment.overall, undefined, 'unknown preservation must withhold')
  assert.ok(assessment.findings.some((finding) => finding.code === 'export.essential-field-unknown' && finding.target?.locator === 'email'))
})

test('language: short substantive Chinese block withholds quality with zero penalty', () => {
  const zh = [...CLEAN_LINES.slice(0, 6), item('负责产品设计团队的管理与协调工作，制定产品发展计划。', 100, 630)]
  const assessment = assessDocument({ document: doc(zh), expected: expectedAll, now }, DEVELOPMENT_PROFILE)
  assert.equal(assessment.language.scoringLanguage, 'mixed-with-uncovered')
  assert.ok(assessment.language.uncoveredBlocks.length > 0)
  assert.equal(assessment.language.uncoveredBlocks[0].language, 'han')
  assert.equal(assessment.quality.available, false)
  assert.equal(assessment.quality.withheldReason, 'language-coverage')
  assert.equal(assessment.readability.available, true, 'technical readability stays visible (RS-007 Q18)')
  assert.equal(assessment.overall, undefined)
  assert.ok(!assessment.findings.some((finding) => finding.points > 0 && finding.dimension === 'quality' && finding.code.includes('language')),
    'coverage limitations carry zero deduction')
})

test('language: empty structured evidence still assesses original extraction', () => {
  const es = CLEAN_LINES.map((entry) => entry.text === 'Product designer with 7 years of experience building clear, accessible digital experiences.'
    ? { ...entry, text: 'Diseñador de productos con siete años de experiencia creando experiencias digitales claras para usuarios y equipos internos.' }
    : entry)
  const assessment = assessDocument({ document: doc(es), evidence: [], expected: expectedAll, now }, DEVELOPMENT_PROFILE)
  assert.equal(assessment.language.scoringLanguage, 'mixed-with-uncovered', 'original extraction must be assessed even with empty structured evidence')
  assert.equal(assessment.quality.available, false)
  assert.equal(assessment.quality.withheldReason, 'language-coverage')
})

test('language: approved script families each withhold scoring', () => {
  const families: ReadonlyArray<[string, string]> = [
    ['greek', 'Υπεύθυνος σχεδιασμού προϊόντων με επτά χρόνια εμπειρίας σε ψηφιακά προϊόντα και ομάδες.'],
    ['cyrillic', 'Руководитель проектирования продуктов с семилетним опытом работы в цифровых продуктах.'],
    ['arabic', 'مسؤول تصميم المنتجات ذو خبرة سبع سنوات في بناء المنتجات الرقمية والعمل مع الفرق.'],
    ['hebrew', 'אחראי עיצוב מוצר עם שבע שנות ניסיון בבניית מוצרים דיגיטליים ועבודה עם צוותים.'],
    ['devanagari', 'उत्पाद डिज़ाइनर जिसके पास डिजिटल उत्पादों में सात वर्षों का अनुभव है और टीमों के साथ काम किया है।'],
    ['bengali', 'পণ্য ডিজাইনার যার ডিজিটাল পণ্য এবং দলের সাথে কাজ করার সাত বছরের অভিজ্ঞতা রয়েছে।'],
    ['thai', 'นักออกแบบผลิตภัณฑ์ที่มีประสบการณ์เจ็ดปีในการสร้างผลิตภัณฑ์ดิจิทัลและทำงานร่วมกับทีม'],
    ['kana', 'デジタル製品の設計とチームとの連携を七年間担当してきたプロダクトデザイナーです。'],
    ['hangul', '디지털 제품을 설계하고 팀과 협업한 경험이 있는 제품 디자이너입니다.'],
  ]
  for (const [family, text] of families) {
    const lines = [...CLEAN_LINES.slice(0, 5), item(text, 100, 640), ...CLEAN_LINES.slice(5)]
    const assessment = assessDocument({ document: doc(lines), now }, DEVELOPMENT_PROFILE)
    assert.equal(assessment.language.scoringLanguage, 'mixed-with-uncovered', `${family} block must be uncovered`)
    assert.equal(assessment.quality.withheldReason, 'language-coverage')
    assert.equal(assessment.readability.available, true, `${family}: readability stays visible`)
  }
})

test('language: RTL content is flagged and withholds quality', () => {
  const rtl = [...CLEAN_LINES.slice(0, 5), item('مسؤول تصميم المنتجات مع خبرة واسعة في العمل مع فرق كبيرة.', 100, 640), ...CLEAN_LINES.slice(5)]
  const assessment = assessDocument({ document: doc(rtl), now }, DEVELOPMENT_PROFILE)
  assert.equal(assessment.language.scoringLanguage, 'mixed-with-uncovered')
  assert.equal(assessment.quality.withheldReason, 'language-coverage')
})

test('language: hyphenated and full-width text handled deterministically', () => {
  const german = [...CLEAN_LINES.slice(0, 5), item('Erfahrene Produktdesignerin mit sieben Jahren Berufs- erfahrung in digitalen Produkten und verwandten Prozessen sowie im Fuehren von Projektteams.', 100, 640), ...CLEAN_LINES.slice(5)]
  const first = assessDocument({ document: doc(german), now }, DEVELOPMENT_PROFILE)
  const second = assessDocument({ document: doc(german), now }, DEVELOPMENT_PROFILE)
  assert.deepEqual(first.language, second.language)
  assert.equal(first.language.scoringLanguage, 'mixed-with-uncovered')
  // Full-width characters normalize to the same matching key (lookup keys only).
  assert.equal(normalizeKey('Ｐｙｔｈｏｎ'), 'python')
  assert.equal(normalizeKey('é'.normalize('NFD')), normalizeKey('é'.normalize('NFC')))
  assert.ok(findSkillMentions('Ｐｙｔｈｏｎ developer').some((hit) => hit.skillId === 'python'))
})

test('provenance: tokenizer and profile identity are recorded per assessment', () => {
  const assessment = assessDocument({ document: doc(CLEAN_LINES), now }, DEVELOPMENT_PROFILE)
  assert.equal(assessment.engine.tokenizer, 'unicode-word-regex.2')
  assert.equal(assessment.engine.profile.id, DEVELOPMENT_PROFILE.id)
  assert.equal(assessment.engine.profile.version, DEVELOPMENT_PROFILE.version)
  const alt: ScoringProfile = { ...DEVELOPMENT_PROFILE, id: 'alt-profile-v9', version: '9.9.9-alt' }
  const other = assessMatch({ posting: 'Requirements:\n- Python required.', evidence: [], now }, alt)
  assert.equal(other.engine.profile.id, 'alt-profile-v9')
  assert.equal(other.engine.profile.version, '9.9.9-alt')
})

test('evidence over limit withholds quality but keeps readability', () => {
  const evidence: EvidenceUnit[] = Array.from({ length: 501 }, (_, index) => ({
    id: `e${index}`, kind: 'skill-entry', section: 'skills', text: `Skill ${index}`,
  }))
  const assessment = assessDocument({ document: doc(CLEAN_LINES), evidence, now }, DEVELOPMENT_PROFILE)
  assert.equal(assessment.quality.available, false)
  assert.equal(assessment.quality.withheldReason, 'evidence-oversized')
  assert.equal(assessment.readability.available, true)
  assert.equal(assessment.overall, undefined)
})

test('score stability under irrelevant formatting changes', () => {
  const reformatted = CLEAN_LINES.map((entry) => ({ ...entry, y: entry.y - 5, x: entry.x + 10 }))
  const base = assessDocument({ document: doc(CLEAN_LINES), expected: expectedAll, now }, DEVELOPMENT_PROFILE)
  const changed = assessDocument({ document: doc(reformatted), expected: expectedAll, now }, DEVELOPMENT_PROFILE)
  assert.equal(base.readability.score, changed.readability.score)
  assert.equal(base.quality.score, changed.quality.score)
})

test('column interleaving is detected and deducted', () => {
  const twoColumn: readonly ExtractedItem[] = [
    item('Alex Morgan', 100, 750), item('alex@example.com', 100, 735),
    item('Experience', 100, 700),
    item('Led team', 100, 660), item('Built API', 400, 660),
    item('Shipped app', 100, 640), item('Owned infra', 400, 640),
    item('Grew revenue', 100, 620), item('Cut costs', 400, 620),
    item('Hired engineers', 100, 605), item('Won award', 400, 605),
    item('Skills', 100, 580),
    item('TypeScript, SQL', 100, 560),
    item('Education', 100, 530),
    item('B.S. | 2015', 100, 510),
  ]
  const assessment = assessDocument({ document: doc(twoColumn), now }, DEVELOPMENT_PROFILE)
  assert.ok(assessment.findings.some((finding) => finding.code === 'order.column-interleave'))
})

test('keyword stuffing is flagged, not rewarded', () => {
  const stuffed: readonly ExtractedItem[] = [
    item('Alex Morgan', 300, 750), item('alex.morgan@example.com', 300, 735),
    item('Experience', 100, 620),
    item('Engineer | Acme | 2020 - Present', 100, 600),
    item('- JavaScript, TypeScript, Python, Java, C++, React, Docker, Kubernetes, AWS, SQL, MongoDB, Redis expert', 100, 580),
    item('Skills', 100, 480),
    item('JavaScript, TypeScript, Python', 100, 460),
  ]
  const assessment = assessDocument({ document: doc(stuffed), now }, DEVELOPMENT_PROFILE)
  assert.ok(assessment.findings.some((finding) => finding.code === 'content.keyword-stuffing'))
})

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
  // Overlap merging: identical ranges count once.
  const overlap = totalMonthsMerged([
    { startYear: 2020, startMonth: 1, endYear: 2024, endMonth: 12, raw: 'a' },
    { startYear: 2020, startMonth: 1, endYear: 2024, endMonth: 12, raw: 'b' },
  ], now)
  assert.equal(overlap, 60)
})

test('taxonomy: alias resolution, boundary preservation, ambiguity context', () => {
  assert.ok(findSkillMentions('Experienced with JS and React.js').some((hit) => hit.skillId === 'javascript'))
  assert.ok(!findSkillMentions('objects and projects').some((hit) => hit.skillId === 'javascript'))
  const symbols = findSkillMentions('Expert in C++ and C# with .NET')
  assert.ok(symbols.some((hit) => hit.skillId === 'c-plusplus'))
  assert.ok(symbols.some((hit) => hit.skillId === 'c-sharp'))
  assert.ok(symbols.some((hit) => hit.skillId === 'dotnet'))
  assert.ok(!findSkillMentions('We go to the store').some((hit) => hit.skillId === 'go'))
  assert.ok(findSkillMentions('Go developer with Go experience').some((hit) => hit.skillId === 'go'))
})
