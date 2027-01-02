/**
 * C-2 synthetic development fixture corpus.
 *
 * GOVERNANCE (checkpoint C-2, development-only):
 * - Every fixture is SYNTHETIC, authored by the ATS track for engine
 *   development. No real candidate personal information is included, and no
 *   future locked evaluation material is used or anticipated here.
 * - Fixture expectations declare SYNTHETIC EXPECTED BEHAVIOR: the behavior
 *   the approved engine contracts require. They are NOT independently
 *   established ground truth and must never be cited as validation evidence
 *   for published scoring.
 * - Identifiers are stable and kebab-case; the corpus version changes
 *   whenever any fixture, expectation or generator changes.
 * - The locked 60-case evaluation set is a separate, product-owner-gated
 *   artifact that this corpus must never be tuned against.
 */

import type { EvidenceUnit, ExtractedItem, DateRange } from '../src/types.ts'
import type { Fixture } from '../src/evaluation.ts'
import { parseDateRange } from '../src/dates.ts'

export const FIXTURE_CORPUS_VERSION = 'dev-synthetic.1'

const now = { year: 2027, month: 1 }

const itemsFor = (lines: readonly string[]): ExtractedItem[] =>
  lines.map((text, index) => ({ text, x: 100, y: 700 - index * 18, page: 1 }))

const baseResume = [
  'Alex Morgan', 'alex@example.org', '+1 555 555 0191', 'Summary',
  'Built tools for customers and improved our release process.',
  'Experience', '- Led product research and increased activation by 20%.',
]

const expectedPreserved = {
  name: { value: 'Alex Morgan', verdict: 'preserved' as const },
  email: { value: 'alex@example.org', verdict: 'preserved' as const },
  phone: { value: '+1 555 555 0191', verdict: 'preserved' as const },
}

const evidence = (id: string, text: string, options: Partial<EvidenceUnit> = {}): EvidenceUnit =>
  ({ id, text, kind: 'bullet', section: 'experience', ...options })

const range = (raw: string) => parseDateRange(raw) as DateRange

const matchCase = (posting: string, units: readonly EvidenceUnit[] = []) => ({ kind: 'match' as const, input: { posting, evidence: units, now } })

const syntheticProvenance = {
  synthetic: true as const, origin: 'ats-track-c2' as const, realCandidateData: false as const, lockedSetMaterial: false as const,
}

/** A substantive non-English block per approved script family. */
const SCRIPT_BLOCKS: ReadonlyArray<readonly [string, string]> = [
  ['greek', 'Υπεύθυνος σχεδιασμού προϊόντων με επτά χρόνια εμπειρίας σε ψηφιακά προϊόντα και ομάδες.'],
  ['cyrillic', 'Руководитель проектирования продуктов с семилетним опытом работы в цифровых продуктах.'],
  ['arabic', 'مسؤول تصميم المنتجات ذو خبرة سبع سنوات في بناء المنتجات الرقمية والعمل مع الفرق الكبيرة.'],
  ['hebrew', 'אחראי עיצוב מוצר עם שבע שנות ניסיון בבניית מוצרים דיגיטליים ועבודה עם צוותים גדולים.'],
  ['devanagari', 'उत्पाद डिज़ाइनर जिसके पास डिजिटल उत्पादों और टीमों के साथ काम करने का सात वर्षों का अनुभव है।'],
  ['bengali', 'পণ্য ডিজাইনার যার ডিজিটাল পণ্য এবং দলের সাথে কাজ করার সাত বছরের অভিজ্ঞতা রয়েছে।'],
  ['thai', 'นักออกแบบผลิตภัณฑ์ที่มีประสบการณ์เจ็ดปีในการสร้างผลิตภัณฑ์ดิจิทัลและทำงานร่วมกับทีมใหญ่'],
  ['han-simplified', '产品设计师拥有七年数字产品经验，曾与大型团队合作并负责产品规划。'],
  ['han-traditional', '產品設計師擁有七年數位產品經驗，曾與大型團隊合作並負責產品規劃工作。'],
  ['kana', 'デジタル製品の設計と大規模チームとの連携を七年間担当してきたプロダクトデザイナーです。'],
  ['hangul', '디지털 제품을 설계하고 대규모 팀과 협업한 경험이 있는 제품 디자이너입니다.'],
  ['latin-non-english', 'Diseñador de productos con siete años de experiencia creando productos digitales claros.'],
]

export const FIXTURES: readonly Fixture[] = [
  // --- Category 1: readability and essential-field preservation ---
  {
    id: 'rp-clean-all-available', category: 'readability-preservation', purpose: 'Clean resume with preserved verdicts scores every dimension.', provenance: syntheticProvenance,
    case: { kind: 'document', input: { document: { items: itemsFor(baseResume), metadata: { format: 'pdf', pageCount: 1, itemCount: 0 } }, expected: expectedPreserved, now } },
    expectations: [
      { kind: 'dimension', dimension: 'readability', available: true },
      { kind: 'dimension', dimension: 'quality', available: true },
      { kind: 'dimension', dimension: 'overall', available: true },
    ],
  },
  {
    id: 'rp-name-lost', category: 'readability-preservation', purpose: 'A lost name withholds the combined assessment with a per-field finding.', provenance: syntheticProvenance,
    case: { kind: 'document', input: { document: { items: itemsFor(baseResume), metadata: { format: 'pdf', pageCount: 1, itemCount: 0 } }, expected: { name: { value: 'Alex Morgan', verdict: 'lost' } }, now } },
    expectations: [
      { kind: 'dimension', dimension: 'overall', available: false },
      { kind: 'finding-present', code: 'export.essential-field-lost', locator: 'name' },
    ],
  },
  {
    id: 'rp-email-replaced', category: 'readability-preservation', purpose: 'A replaced email is a preservation failure, not a pass.', provenance: syntheticProvenance,
    case: { kind: 'document', input: { document: { items: itemsFor(['Alex Morgan', 'sam@example.net', '+1 555 555 0191', 'Summary', 'Built tools for customers.']), metadata: { format: 'pdf', pageCount: 1, itemCount: 0 } }, expected: { email: { value: 'alex@example.org', verdict: 'replaced' } }, now } },
    expectations: [
      { kind: 'dimension', dimension: 'overall', available: false },
      { kind: 'finding-present', code: 'export.essential-field-lost', locator: 'email' },
    ],
  },
  {
    id: 'rp-phone-unknown', category: 'readability-preservation', purpose: 'A missing preservation verdict is unknown and withholds.', provenance: syntheticProvenance,
    case: { kind: 'document', input: { document: { items: itemsFor(baseResume), metadata: { format: 'pdf', pageCount: 1, itemCount: 0 } }, expected: { phone: { value: '+1 555 555 0191' } }, now } },
    expectations: [
      { kind: 'dimension', dimension: 'overall', available: false },
      { kind: 'finding-present', code: 'export.essential-field-unknown', locator: 'phone' },
    ],
  },
  {
    id: 'rp-multiple-fields-lost', category: 'readability-preservation', purpose: 'Simultaneous losses keep separate per-field findings.', provenance: syntheticProvenance,
    case: { kind: 'document', input: { document: { items: itemsFor(baseResume), metadata: { format: 'pdf', pageCount: 1, itemCount: 0 } }, expected: {
      name: { value: 'Alex Morgan', verdict: 'lost' }, email: { value: 'alex@example.org', verdict: 'lost' }, phone: { value: '+1 555 555 0191', verdict: 'lost' },
    }, now } },
    expectations: [
      { kind: 'finding-present', code: 'export.essential-field-lost', locator: 'name' },
      { kind: 'finding-present', code: 'export.essential-field-lost', locator: 'email' },
      { kind: 'finding-present', code: 'export.essential-field-lost', locator: 'phone' },
    ],
  },
  {
    id: 'rp-mononym-preserved', category: 'readability-preservation', purpose: 'An explicitly preserved mononym keeps scoring eligibility.', provenance: syntheticProvenance,
    case: { kind: 'document', input: { document: { items: itemsFor(['Cher', ...baseResume.slice(1)]), metadata: { format: 'pdf', pageCount: 1, itemCount: 0 } }, expected: { name: { value: 'Cher', verdict: 'preserved' } }, now } },
    expectations: [
      { kind: 'dimension', dimension: 'quality', available: true },
      { kind: 'dimension', dimension: 'overall', available: true },
    ],
  },

  // --- Category 2: requirement extraction and conjunction semantics ---
  {
    id: 'ec-and-partial-evidence', category: 'extraction-conjunction', purpose: 'AND requires affirmative evidence for every component.', provenance: syntheticProvenance,
    case: matchCase('Requirements:\n- Python and Kubernetes required.', [evidence('b1', 'Built data pipelines in Python for three product teams.')]),
    expectations: [{ kind: 'match-status', fragment: 'Python and Kubernetes', status: 'missing' }],
  },
  {
    id: 'ec-or-alternative', category: 'extraction-conjunction', purpose: 'OR accepts an eligible affirmed alternative.', provenance: syntheticProvenance,
    case: matchCase('Requirements:\n- Experience with Python or Kubernetes.', [evidence('b1', 'Built data pipelines in Python for three product teams.')]),
    expectations: [{ kind: 'match-status', fragment: 'Python or Kubernetes', status: 'confirmed' }],
  },
  {
    id: 'ec-unclear-mixed-connectors', category: 'extraction-conjunction', purpose: 'Mixed connectors stay ambiguous instead of simplifying.', provenance: syntheticProvenance,
    case: matchCase('Requirements:\n- Python, Kubernetes and React or Docker.', [evidence('b1', 'Built services in Python.')]),
    expectations: [{ kind: 'match-status', fragment: 'Python, Kubernetes', status: 'ambiguous' }],
  },
  {
    id: 'ec-must-have-requirement', category: 'extraction-conjunction', purpose: 'A content line is never swallowed as a heading.', provenance: syntheticProvenance,
    case: matchCase('Must have Python.\nAlso we value communication.', [evidence('b1', 'Built Python services.')]),
    expectations: [{ kind: 'match-status', fragment: 'Must have Python', status: 'confirmed' }],
  },
  {
    id: 'ec-boilerplate-withholds', category: 'extraction-conjunction', purpose: 'A posting with no assessable requirements withholds the score.', provenance: syntheticProvenance,
    case: matchCase('Welcome to our team! We are excited to have you.', [evidence('b1', 'Did things.')]),
    expectations: [{ kind: 'match-availability', available: false, withheldReason: 'unassessable-input' }],
  },
  {
    id: 'ec-duplicate-strongest-priority', category: 'extraction-conjunction', purpose: 'Equivalent duplicates merge with the strongest priority.', provenance: syntheticProvenance,
    case: matchCase('Requirements:\n- Python.\nPreferred:\n- Python.', [evidence('b1', 'Built Python services.')]),
    expectations: [{ kind: 'match-status', fragment: 'Python', status: 'confirmed' }],
  },

  // --- Category 3: negation and candidate attribution ---
  {
    id: 'na-subordinate-actor', category: 'negation-attribution', purpose: 'A subordinate clause with another actor does not confirm candidate skills.', provenance: syntheticProvenance,
    case: matchCase('Python required.', [evidence('sub', 'I built tools while my team used Python for the application.', { dates: range('2018–2024') })]),
    expectations: [{ kind: 'match-status', fragment: 'Python', status: 'ambiguous' }],
  },
  {
    id: 'na-contrastive-local', category: 'negation-attribution', purpose: 'Contrastive negation targets only its operand.', provenance: syntheticProvenance,
    case: matchCase('Python required.\nDocker required.', [evidence('contrast', 'Built the API with Python, not Docker.', { dates: range('2018–2024') })]),
    expectations: [
      { kind: 'match-status', fragment: 'Python required', status: 'confirmed' },
      { kind: 'match-status', fragment: 'Docker required', status: 'ambiguous' },
    ],
  },
  {
    id: 'na-negated-duration', category: 'negation-attribution', purpose: 'A dated negated claim does not satisfy duration matching.', provenance: syntheticProvenance,
    case: matchCase('Requirements:\n- 2+ years of Kubernetes experience required.', [evidence('neg', 'No experience with Kubernetes but eager to learn.', { dates: range('2020 - Present') })]),
    expectations: [{ kind: 'match-status', fragment: 'Kubernetes', status: 'missing' }],
  },
  {
    id: 'na-colleague-attribution', category: 'negation-attribution', purpose: 'A colleague action does not confirm the candidate.', provenance: syntheticProvenance,
    case: matchCase('Python required.', [evidence('col', 'Jordan built the API with Python for the application.', { dates: range('2018–2024') })]),
    expectations: [{ kind: 'match-status', fragment: 'Python', status: 'ambiguous' }],
  },
  {
    id: 'na-future-credential', category: 'negation-attribution', purpose: 'A future-dated credential does not confirm completion.', provenance: syntheticProvenance,
    case: matchCase("Requirements:\n- Master's degree required.", [evidence('edu', 'Master of Science in Data Analytics, to be conferred in May 2029.', { kind: 'education-entry', section: 'education' })]),
    expectations: [{ kind: 'match-status', fragment: "Master's degree", status: 'ambiguous' }],
  },
  {
    id: 'na-negated-degree', category: 'negation-attribution', purpose: 'A negated degree statement does not satisfy the requirement.', provenance: syntheticProvenance,
    case: matchCase("Requirements:\n- Master's degree required.", [evidence('negedu', "No master's degree completed, currently enrolled.", { kind: 'education-entry', section: 'education' })]),
    expectations: [{ kind: 'match-status', fragment: "Master's degree", status: 'missing' }],
  },

  // --- Category 4: evidence provenance and duration calculations ---
  {
    id: 'pd-attested-fact-label', category: 'provenance-duration', purpose: 'Candidate attestation is labeled as candidate-attested, never as verification.', provenance: syntheticProvenance,
    case: matchCase('Requirements:\n- Python required.', [evidence('att', 'Candidate attests Python certification earned in 2024.', { kind: 'confirmed-fact', provenance: 'attested-fact' })]),
    expectations: [
      { kind: 'match-status', fragment: 'Python', status: 'ambiguous' },
      { kind: 'rationale-includes', fragment: 'Python', includes: 'unverified fixture label' },
    ],
  },
  {
    id: 'pd-verified-fact-label', category: 'provenance-duration', purpose: 'A verification label is fixture metadata the isolated engine cannot trust; it stays unverified until an authoritative fact service exists.', provenance: syntheticProvenance,
    case: matchCase('Requirements:\n- Python required.', [evidence('ver', 'Independently verified contributions across Python systems for our team.', { kind: 'confirmed-fact', provenance: 'verified-fact' })]),
    expectations: [
      { kind: 'match-status', fragment: 'Python', status: 'ambiguous' },
      { kind: 'rationale-includes', fragment: 'Python', includes: 'unverified fixture label' },
    ],
  },
  {
    id: 'pd-listed-mention', category: 'provenance-duration', purpose: 'A skills-list mention never confirms.', provenance: syntheticProvenance,
    case: matchCase('Requirements:\n- Python required.', [evidence('s1', 'Python', { kind: 'skill-entry', section: 'skills' })]),
    expectations: [
      { kind: 'match-status', fragment: 'Python', status: 'related' },
      { kind: 'rationale-includes', fragment: 'Python', includes: 'keyword mention' },
    ],
  },
  {
    id: 'pd-overlap-counted-once', category: 'provenance-duration', purpose: 'Overlapping identical date ranges are counted once.', provenance: syntheticProvenance,
    case: matchCase('Requirements:\n- 3+ years of React experience required.', [
      evidence('b1', 'Led React development across the platform.', { dates: range('2020 - 2024') }),
      evidence('b2', 'Ran React design reviews with the team.', { dates: range('2020 - 2024') }),
    ]),
    expectations: [{ kind: 'rationale-includes', fragment: 'React', includes: 'about 5 year' }],
  },
  {
    id: 'pd-concurrent-counted-once', category: 'provenance-duration', purpose: 'Concurrent overlapping employment is counted once.', provenance: syntheticProvenance,
    case: matchCase('Requirements:\n- 3+ years of React experience required.', [
      evidence('b1', 'React engineer at Acme.', { dates: range('2020 - 2024') }),
      evidence('b2', 'Concurrent React consultant at Beta Corp.', { dates: range('2020 - 2024') }),
    ]),
    expectations: [{ kind: 'rationale-includes', fragment: 'React', includes: 'about 5 year' }],
  },
  {
    id: 'pd-related-not-confirmed', category: 'provenance-duration', purpose: 'Related technology never confirms the exact requirement.', provenance: syntheticProvenance,
    case: matchCase('Requirements:\n- Power BI experience required.', [evidence('rel', 'Built executive dashboards in Tableau for finance teams.')]),
    expectations: [{ kind: 'match-status', fragment: 'Power BI', status: 'related' }],
  },

  // --- Category 5: duplicate requirements and keyword stuffing ---
  {
    id: 'ds-repeated-requirement-score', category: 'duplicates-stuffing', purpose: 'A repeated covered requirement does not change the score.', provenance: syntheticProvenance,
    case: matchCase('Requirements:\n- Python required.\n- Python required.', [evidence('b1', 'Built Python services.')]),
    expectations: [{ kind: 'match-score', value: 100 }],
  },
  {
    id: 'ds-single-requirement-score', category: 'duplicates-stuffing', purpose: 'Score baseline paired with ds-repeated-requirement-score.', provenance: syntheticProvenance,
    case: matchCase('Requirements:\n- Python required.', [evidence('b1', 'Built Python services.')]),
    expectations: [{ kind: 'match-score', value: 100 }],
  },
  {
    id: 'ds-stuffed-bullet-ambiguous', category: 'duplicates-stuffing', purpose: 'A keyword-stuffed bullet does not demonstrate each listed skill.', provenance: syntheticProvenance,
    case: matchCase('Requirements:\n- JavaScript required.', [evidence('stuff', 'JavaScript, TypeScript, Python, Java, C++, React, Docker, Kubernetes, AWS, SQL, MongoDB, Redis expert.')]),
    expectations: [{ kind: 'match-status', fragment: 'JavaScript', status: 'ambiguous' }],
  },
  {
    id: 'ds-stuffing-suspicion-finding', category: 'duplicates-stuffing', purpose: 'Concentrated keyword support surfaces the stuffing finding.', provenance: syntheticProvenance,
    case: matchCase('Requirements:\n- JavaScript required.\n- TypeScript required.\n- Python required.\n- Java required.', [evidence('dense', 'JavaScript, TypeScript, Python, Java, C++, React and Docker expert across many shipped systems.')]),
    expectations: [
      { kind: 'finding-present', code: 'match.stuffing-suspected' },
      { kind: 'match-status', fragment: 'JavaScript', status: 'ambiguous' },
    ],
  },
  {
    id: 'ds-duplicate-bullets', category: 'duplicates-stuffing', purpose: 'Near-duplicate bullets produce the duplicate finding.', provenance: syntheticProvenance,
    case: { kind: 'document', input: { document: { items: itemsFor([
      'Alex Morgan', 'alex@example.org', 'Summary', 'Built tools for customers and improved our release process.',
      'Experience', '- Led product research and increased activation by 20%.',
      '- Led product research and increased activation by 20 percent.',
    ]), metadata: { format: 'pdf', pageCount: 1, itemCount: 0 } }, expected: expectedPreserved, now } },
    expectations: [{ kind: 'finding-present', code: 'bullets.duplicate' }],
  },

  // --- Category 6: unsupported-language withholding across approved scripts ---
  ...SCRIPT_BLOCKS.map(([script, text]) => ({
    id: `lw-${script}`,
    category: 'language-withholding' as const,
    purpose: `Substantive ${script} content withholds quality with zero penalty while readability stays visible.`,
    provenance: syntheticProvenance,
    case: { kind: 'document' as const, input: { document: { items: itemsFor([...baseResume.slice(0, 5), text, ...baseResume.slice(5)]), metadata: { format: 'pdf' as const, pageCount: 1, itemCount: 0 } }, now } },
    expectations: [
      { kind: 'dimension' as const, dimension: 'quality' as const, available: false, withheldReason: 'language-coverage' },
      { kind: 'dimension' as const, dimension: 'readability' as const, available: true },
    ],
  })),
  {
    id: 'lw-english-control', category: 'language-withholding', purpose: 'English control content does not withhold.', provenance: syntheticProvenance,
    case: { kind: 'document', input: { document: { items: itemsFor(baseResume), metadata: { format: 'pdf', pageCount: 1, itemCount: 0 } }, expected: expectedPreserved, now } },
    expectations: [{ kind: 'dimension', dimension: 'quality', available: true }],
  },
  {
    id: 'lw-posting-unsupported', category: 'language-withholding', purpose: 'An unsupported posting block withholds the match assessment.', provenance: syntheticProvenance,
    case: matchCase('Requisitos:\n- Experiencia con Python y Kubernetes durante al menos tres años en entornos de producción.'),
    expectations: [{ kind: 'match-availability', available: false, withheldReason: 'language-coverage' }],
  },

  // --- Category 7: malformed and oversized inputs ---
  {
    id: 'mo-empty-document', category: 'malformed-oversized', purpose: 'An empty extraction withholds with the empty reason.', provenance: syntheticProvenance,
    case: { kind: 'document', input: { document: { items: [], metadata: { format: 'pdf', pageCount: 1, itemCount: 0 } }, now } },
    expectations: [{ kind: 'dimension', dimension: 'readability', available: false, withheldReason: 'empty-input' }],
  },
  {
    id: 'mo-encrypted-document', category: 'malformed-oversized', purpose: 'An encrypted document withholds with the unassessable reason.', provenance: syntheticProvenance,
    case: { kind: 'document', input: { document: { items: [], metadata: { format: 'pdf', pageCount: 1, itemCount: 0, encrypted: true } }, now } },
    expectations: [{ kind: 'dimension', dimension: 'readability', available: false, withheldReason: 'unassessable-input' }],
  },
  {
    id: 'mo-oversized-items', category: 'malformed-oversized', purpose: 'More items than the bound withholds before processing.', provenance: syntheticProvenance,
    case: { kind: 'document', input: { document: { items: Array.from({ length: 20_001 }, () => ({ text: 'x', x: 1, y: 1, page: 1 })), metadata: { format: 'pdf', pageCount: 1, itemCount: 0 } }, now } },
    expectations: [{ kind: 'dimension', dimension: 'readability', available: false, withheldReason: 'unassessable-input' }],
  },
  {
    id: 'mo-oversized-evidence', category: 'malformed-oversized', purpose: 'More evidence units than the bound withholds the match.', provenance: syntheticProvenance,
    case: matchCase('Requirements:\n- Python required.', Array.from({ length: 501 }, (_, index) => evidence(`e${index}`, `Built Python service ${index}.`))),
    expectations: [{ kind: 'match-availability', available: false, withheldReason: 'evidence-oversized' }],
  },
  {
    id: 'mo-oversized-posting', category: 'malformed-oversized', purpose: 'An oversized posting withholds with the posting reason.', provenance: syntheticProvenance,
    case: matchCase('Requirements:\n- Python required.\n' + 'x'.repeat(40_000)),
    expectations: [{ kind: 'match-availability', available: false, withheldReason: 'posting-oversized' }],
  },
  {
    id: 'mo-invalid-evidence', category: 'malformed-oversized', purpose: 'Duplicate evidence identifiers are invalid input.', provenance: syntheticProvenance,
    case: matchCase('Requirements:\n- Python required.', [evidence('dup', 'Built Python services.'), evidence('dup', 'Ran Python systems.')]),
    expectations: [{ kind: 'match-availability', available: false, withheldReason: 'invalid-evidence' }],
  },
]
