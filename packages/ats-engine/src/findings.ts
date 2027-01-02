/**
 * Layer F — versioned finding catalog.
 *
 * Every finding emitted by the engine must use a catalog code. The catalog
 * fixes wording intent, severity class and fix-guidance shape so findings
 * stay stable, reviewable and regression-testable across rubric versions
 * (commercial topic 10.14 governance direction). Wording shown to
 * candidates lives with the consuming UI; the engine emits codes,
 * measured rationale and guidance strings.
 */

export type FindingCatalogEntry = {
  readonly code: string
  readonly title: string
  readonly severity: 'export-blocker' | 'high' | 'medium' | 'low'
  readonly dimension: 'readability' | 'quality' | 'match'
  /** What the finding means, in catalog terms. */
  readonly meaning: string
}

const ENTRIES: FindingCatalogEntry[] = [
  { code: 'doc.encrypted', title: 'Encrypted document', severity: 'export-blocker', dimension: 'readability', meaning: 'The document cannot be read at all; no assessment can run.' },
  { code: 'doc.no-text', title: 'No selectable text', severity: 'export-blocker', dimension: 'readability', meaning: 'The document has no extractable text (image-only or empty); scoring and parsing cannot run.' },
  { code: 'doc.bounds', title: 'Document exceeds supported bounds', severity: 'high', dimension: 'readability', meaning: 'The document exceeds the configured page or item limits for this profile.' },
  { code: 'posting.bounds', title: 'Posting exceeds supported bounds', severity: 'high', dimension: 'match', meaning: 'The posting exceeds the configured size or requirement limits for this profile.' },
  { code: 'contact.email-missing', title: 'Email not found', severity: 'high', dimension: 'readability', meaning: 'No email address was detected in the header area.' },
  { code: 'contact.phone-missing', title: 'Phone not found', severity: 'medium', dimension: 'readability', meaning: 'No phone number was detected in the header area.' },
  { code: 'contact.name-missing', title: 'Name presence uncertain', severity: 'low', dimension: 'readability', meaning: 'The extracted header could not reliably establish whether a name is present.' },
  { code: 'section.missing', title: 'Standard section heading missing', severity: 'medium', dimension: 'readability', meaning: 'A core section heading was not recognized.' },
  { code: 'section.summary-late', title: 'Summary after content sections', severity: 'low', dimension: 'readability', meaning: 'A summary heading appears after other content sections.' },
  { code: 'order.column-interleave', title: 'Multi-column text interleaving', severity: 'high', dimension: 'readability', meaning: 'Side-by-side text runs merge into unreadable lines when extracted.' },
  { code: 'glyphs.suspicious', title: 'Unsupported or broken characters', severity: 'medium', dimension: 'readability', meaning: 'Replacement, private-use or zero-width characters indicate font or encoding problems.' },
  { code: 'text.duplicated', title: 'Duplicated text lines', severity: 'high', dimension: 'readability', meaning: 'Long lines repeat earlier content, indicating hidden layers or duplication.' },
  { code: 'text.header-footer-repeat', title: 'Repeated header/footer text', severity: 'low', dimension: 'readability', meaning: 'Headers/footers repeat across pages; harmless for reading but ingested by some parsers.' },
  { code: 'summary.missing', title: 'No summary section', severity: 'low', dimension: 'quality', meaning: 'No summary content was found.' },
  { code: 'bullets.weak-openers', title: 'Weak verb openings', severity: 'medium', dimension: 'quality', meaning: 'Bullets open with passive or weak verbs.' },
  { code: 'bullets.too-long', title: 'Very long bullets', severity: 'low', dimension: 'quality', meaning: 'Bullets exceed the configured word budget.' },
  { code: 'bullets.low-quantification', title: 'Few measurable outcomes', severity: 'medium', dimension: 'quality', meaning: 'Bullets rarely tie work to numbers.' },
  { code: 'bullets.repeated-words', title: 'Repetitive wording', severity: 'low', dimension: 'quality', meaning: 'Words repeat across most bullets.' },
  { code: 'bullets.duplicate', title: 'Duplicate bullets', severity: 'medium', dimension: 'quality', meaning: 'Bullets are exact or near duplicates of earlier bullets.' },
  { code: 'dates.impossible-range', title: 'Impossible date range', severity: 'medium', dimension: 'quality', meaning: 'A dated entry ends before it starts.' },
  { code: 'dates.future-start', title: 'Future start date', severity: 'medium', dimension: 'quality', meaning: 'An entry starts in the future.' },
  { code: 'dates.inconsistent-formats', title: 'Inconsistent date formats', severity: 'low', dimension: 'quality', meaning: 'Month-year and year-only entries are mixed.' },
  { code: 'content.keyword-stuffing', title: 'Keyword stuffing', severity: 'medium', dimension: 'quality', meaning: 'A single bullet packs many distinct skills without context.' },
  { code: 'entries.thin', title: 'Entries without bullet content', severity: 'low', dimension: 'quality', meaning: 'Dated entries have no detectable bullet content.' },
  { code: 'match.missing-mandatory', title: 'Missing mandatory requirement', severity: 'high', dimension: 'match', meaning: 'A mandatory posting requirement has no supporting resume evidence.' },
  { code: 'match.missing-preferred', title: 'Missing preferred qualification', severity: 'low', dimension: 'match', meaning: 'A preferred posting qualification has no supporting resume evidence.' },
  { code: 'match.ambiguous', title: 'Unverified requirement evidence', severity: 'medium', dimension: 'match', meaning: 'The only evidence for a requirement is negated, qualified or keyword-stuffed.' },
  { code: 'match.related', title: 'Related (transferable) evidence', severity: 'low', dimension: 'match', meaning: 'Evidence exists in an adjacent area but not for the exact requirement; candidate confirmation is needed.' },
  { code: 'match.stuffing-suspected', title: 'Concentrated keyword matches', severity: 'medium', dimension: 'match', meaning: 'Most matched requirements are supported only by the same dense keyword line.' },
  { code: 'doc.language', title: 'Writing language coverage unavailable', severity: 'low', dimension: 'quality', meaning: 'The cited original or structured blocks fall outside supported experimental writing coverage.' },
  { code: 'posting.language', title: 'Language coverage unavailable', severity: 'high', dimension: 'match', meaning: 'Posting or evidence text falls outside supported experimental language coverage.' },
  { code: 'match.no-assessable', title: 'No assessable weighted requirements', severity: 'low', dimension: 'match', meaning: 'The posting lacks supported scoring semantics or assessable requirements have zero weight.' },
  { code: 'match.invalid-evidence', title: 'Invalid evidence', severity: 'high', dimension: 'match', meaning: 'Evidence violates the input shape or identity rules.' },
  { code: 'match.evidence-bounds', title: 'Evidence exceeds supported bounds', severity: 'high', dimension: 'match', meaning: 'Evidence exceeds the experimental character or unit limit.' },
  { code: 'export.essential-field-unknown', title: 'Essential field preservation unknown', severity: 'export-blocker', dimension: 'readability', meaning: 'The fixture did not establish exact field preservation.' },
  { code: 'export.essential-field-lost', title: 'Essential field lost in export', severity: 'export-blocker', dimension: 'readability', meaning: 'A field present in the draft was not found in the exported file; affected scores are withheld.' },
]

export const FINDING_CATALOG: readonly FindingCatalogEntry[] = Object.freeze(ENTRIES.map((entry) => Object.freeze(entry)))

const CATALOG_INDEX: ReadonlyMap<string, FindingCatalogEntry> = new Map(
  FINDING_CATALOG.map((entry) => [entry.code, entry]),
)

export function catalogEntry(code: string): FindingCatalogEntry | undefined {
  return CATALOG_INDEX.get(code)
}

/** Order findings per the approved presentation rule: export blockers first. */
const SEVERITY_ORDER: Readonly<Record<FindingCatalogEntry['severity'], number>> = {
  'export-blocker': 0, high: 1, medium: 2, low: 3,
}

export function severityRank(severity: FindingCatalogEntry['severity']): number {
  return SEVERITY_ORDER[severity]
}
