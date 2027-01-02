/** Public entry points for the isolated experimental ATS engine. */

import type {
  DocumentAssessment, EvidenceUnit, ExpectedFields, ExtractedDocument, Finding, MatchAssessment,
  Requirement, RequirementMatch, ScoringProfile, WithheldReason,
} from './types.ts'
import { effectiveProfileIdentity, resolveProfile } from './profile.ts'
import { WorkBudget, WorkLimitError, documentIssue, evidenceIssue, validNow } from './bounds.ts'
import { assessBlockLanguage } from './language.ts'
import { isTechnicalTerm } from './taxonomy.ts'
import { checkReadability } from './readability.ts'
import { checkQuality, deriveContentBlocks, assessCoverage, evidenceToBlocks } from './quality.ts'
import { requirementsFromSegments, segmentPosting } from './requirements.ts'
import { matchRequirement, prepareEvidence } from './matching.ts'
import { orderFindings, overallScore, scoreDimension, scoreMatch, stuffingFinding } from './scoring.ts'
import { ENGINE_NAME, ENGINE_VERSION, LANGUAGE_DETECTOR_VERSION, TAXONOMY_VERSION, TOKENIZER_VERSION } from './version.ts'

/**
 * Development scoring profile (EXPERIMENTAL — not for published scores).
 * Weights are engine-development defaults for tuning on development
 * fixtures; the frozen release profile is a product-owner decision gated
 * on independent validation (RS-007 launch gate). This profile is the single
 * source of every threshold — no fallback weights exist elsewhere.
 */
export const DEVELOPMENT_PROFILE: ScoringProfile = resolveProfile({
  id: 'dev-english-v0',
  version: '0.3.0-exp.2',
  audience: 'public',
  experimental: true,
  bounds: {
    maxItems: 20_000, maxItemChars: 2_048, maxDocumentChars: 100_000, maxLineChars: 4_096,
    maxPages: 4, maxPostingChars: 40_000, maxEvidenceUnits: 500, maxEvidenceUnitChars: 2_048,
    maxEvidenceChars: 64_000, maxRequirements: 200, maxWork: 650_000,
  },
  readability: {
    'contact.email-missing': 8, 'contact.phone-missing': 4,
    'section.missing': 5, 'section.summary-late': 2, 'order.column-interleave': 12,
    'glyphs.suspicious': 6, 'text.duplicated': 10, 'text.header-footer-repeat': 0,
  },
  quality: {
    weights: {
      'summary.missing': 4, 'bullets.weak-openers': 6, 'bullets.too-long': 2,
      'bullets.low-quantification': 6, 'bullets.repeated-words': 3, 'bullets.duplicate': 4,
      'dates.impossible-range': 5, 'dates.future-start': 5, 'dates.inconsistent-formats': 3,
      'content.keyword-stuffing': 5, 'entries.thin': 2,
    },
    maxBulletWords: 32,
    minQuantifiedRatio: 0.4,
    repeatedWordRatio: 0.6,
    nearDuplicateThreshold: 0.8,
  },
  language: { scoringTarget: 'en', minBlockTokens: 12, englishMinRatio: 0.28, inconclusiveBand: [0.2, 0.28], incidentalNonLatinMax: 3 },
  match: {
    mandatoryWeight: 3, preferredWeight: 1, unlabeledWeight: 2,
    statusCredit: { confirmed: 1, related: 0.5, ambiguous: 0.25, missing: 0 },
    strengthFactor: { demonstrated: 1, listed: 0.7, mentioned: 0.4 },
    stuffingUnitSkillThreshold: 5, stuffingSuspicionRatio: 0.6,
  },
  overall: { readabilityWeight: 0.7, qualityWeight: 0.3 },
})

function byEvidenceId(left: EvidenceUnit, right: EvidenceUnit): number {
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

/** Effective engine provenance for the supplied profile (never a fixed constant). */
function engineProvenance(profile: ScoringProfile) {
  return {
    name: ENGINE_NAME,
    engine: ENGINE_VERSION,
    detector: LANGUAGE_DETECTOR_VERSION,
    tokenizer: TOKENIZER_VERSION,
    taxonomy: TAXONOMY_VERSION,
    profile: { id: profile.id, version: profile.version, audience: profile.audience, experimental: profile.experimental,
      effectiveIdentity: effectiveProfileIdentity(profile) },
  }
}

export type AssessDocumentInput = {
  readonly document: ExtractedDocument
  /**
   * Structured evidence when available (paid/editor path). When absent, the
   * public path derives blocks from the extracted lines.
   */
  readonly evidence?: readonly EvidenceUnit[]
  /**
   * Expected essential fields with authoritative validation verdicts for
   * export preservation detection (RS-014). Without a verdict, preservation
   * is unknown and the combined assessment is withheld per the approved
   * contract — presence of a field-shaped string never implies preservation.
   */
  readonly expected?: ExpectedFields
  /** Sections the candidate/editor marked inapplicable (fairness rule). */
  readonly inapplicableSections?: ReadonlySet<string>
  /** Deterministic "now" supplied by the caller (engine has no clock). */
  readonly now: { readonly year: number; readonly month: number }
}

function withheldDocument(
  profile: ScoringProfile,
  reason: WithheldReason,
  findings: readonly Finding[],
  lines: readonly DocumentAssessment['lines'][number][] = [],
): DocumentAssessment {
  return {
    engine: engineProvenance(profile),
    readability: { dimension: 'readability', available: false, withheldReason: reason, deductions: findings },
    quality: { dimension: 'quality', available: false, withheldReason: reason, deductions: findings },
    findings: orderFindings(findings),
    language: { scoringLanguage: 'uncovered', uncoveredBlocks: [] },
    lines,
  }
}

function fieldFinding(field: string, verdict: 'lost' | 'replaced' | 'unknown'): Finding {
  const code = verdict === 'unknown' ? 'export.essential-field-unknown' : 'export.essential-field-lost'
  const description = verdict === 'replaced' ? 'was replaced by different content in the exported file'
    : verdict === 'lost' ? 'was lost in the exported file'
    : 'could not be authoritatively confirmed in the exported file'
  return {
    code, severity: 'export-blocker', dimension: 'readability', points: 0,
    evidence: [],
    rationale: `The ${field} ${description} (fixture validation verdict: ${verdict}). Affected and overall scores are withheld until preservation is confirmed.`,
    guidance: 'Fix the export so the exact field value from the synced draft appears in the actual file, then revalidate.',
    target: { type: 'preview', locator: field },
  }
}

/**
 * Full document assessment (Layers A + B + E + F).
 * Pure: same input + same profile → identical output.
 */
export function assessDocument(input: AssessDocumentInput, supplied: ScoringProfile = DEVELOPMENT_PROFILE): DocumentAssessment {
  const profile = resolveProfile(supplied)
  if (!input || typeof input !== 'object') return withheldDocument(profile, 'unassessable-input', [documentLimit()])
  const { document, now } = input
  const budget = new WorkBudget(profile.bounds.maxWork)
  if (document?.metadata?.encrypted === true) {
    return withheldDocument(profile, 'unassessable-input', [{
      code: 'doc.encrypted', severity: 'export-blocker', dimension: 'readability', points: 0,
      evidence: [], rationale: 'The document is encrypted, so no text can be extracted or assessed.',
    }])
  }
  let readability: ReturnType<typeof checkReadability>
  try {
    const issue = documentIssue(document, profile.bounds, budget)
    if (issue === 'empty-input' || document?.metadata?.imageOnly === true) {
      return withheldDocument(profile, document.metadata.imageOnly ? 'unassessable-input' : 'empty-input', [{
        code: 'doc.no-text', severity: 'export-blocker', dimension: 'readability', points: 0,
        evidence: [], rationale: 'No assessable selectable text was found.',
      }])
    }
    if (issue || !validNow(now) || (input.inapplicableSections !== undefined && !(input.inapplicableSections instanceof Set))) {
      return withheldDocument(profile, 'unassessable-input', [documentLimit()])
    }
    budget.sort(document.items.length)
    for (const item of document.items) budget.use(item.text.length + 2)
    readability = checkReadability(document, profile.readability, input.inapplicableSections, profile.bounds.maxLineChars, input.expected?.name?.value)
  } catch (error) {
    if (!(error instanceof WorkLimitError)) throw error
    return withheldDocument(profile, 'work-limit', [documentLimit()])
  }
  const lines = readability.lines
  const evidenceUnits = input.evidence === undefined ? [] : input.evidence

  // Essential-field preservation (RS-014): explicit verdicts only.
  const fieldFindings: Finding[] = []
  for (const field of ['name', 'email', 'phone', 'location', 'headline', 'experience', 'education', 'skills'] as const) {
    if (!input.expected || !Object.hasOwn(input.expected, field)) continue
    const entry = input.expected[field]
    if (!entry || typeof entry.value !== 'string' || entry.value.length > profile.bounds.maxItemChars) {
      fieldFindings.push(fieldFinding(field, 'unknown'))
      continue
    }
    const verdict = entry.verdict ?? 'unknown'
    if (verdict === 'preserved') continue
    fieldFindings.push(fieldFinding(field, verdict === 'lost' || verdict === 'replaced' ? verdict : 'unknown'))
  }
  const preservationIssue = fieldFindings.length > 0

  // Coverage starts with the positioned original. Structured blocks can add
  // coverage constraints and never hide blocks in the extraction.
  let language: DocumentAssessment['language'] = { scoringLanguage: 'uncovered', uncoveredBlocks: [] }
  let qualityWithheld: WithheldReason | undefined
  let qualityFindings: readonly Finding[] = []
  const notices: Finding[] = []
  try {
    budget.sort(readability.sections.length)
    for (const line of lines) budget.use(line.text.length + 1)
    const derivedBlocks = deriveContentBlocks(lines, readability.sections, readability.contact.name)
    qualityWithheld = evidenceIssue(evidenceUnits, profile.bounds, budget)
    if (!qualityWithheld) budget.sort(evidenceUnits.length)
    const evidenceBlocks = qualityWithheld ? [] : evidenceToBlocks([...evidenceUnits].sort(byEvidenceId))
    language = assessCoverage([...derivedBlocks, ...evidenceBlocks], profile.language, budget)
    if (language.uncoveredBlocks.length) {
      notices.push({ code: 'doc.language', severity: 'low', dimension: 'quality', points: 0,
        rationale: 'Writing assessment is unavailable for the cited unsupported or inconclusive content.',
        evidence: language.uncoveredBlocks.map(({ source }) => ({ ...source, excerpt: '' })) })
    }
    qualityWithheld ??= language.scoringLanguage !== 'english' ? 'language-coverage' : readability.withheld
    if (!qualityWithheld) {
      qualityFindings = checkQuality(derivedBlocks,
        { ...profile.quality, stuffingUnitSkillThreshold: profile.match.stuffingUnitSkillThreshold }, now, budget)
    }
  } catch (error) {
    if (!(error instanceof WorkLimitError)) throw error
    qualityWithheld = 'work-limit'
    notices.push({ ...documentLimit(), dimension: 'quality' })
  }

  const allFindings = orderFindings([...readability.findings, ...qualityFindings, ...fieldFindings, ...notices])
  // Language coverage withholds quality and overall only; technical
  // readability stays visible when independently supported (RS-007 Q18).
  const finalWithheld: WithheldReason | undefined = preservationIssue ? 'essential-field-loss' : readability.withheld

  const readabilityScore: DocumentAssessment['readability'] = finalWithheld
    ? { dimension: 'readability', available: false, withheldReason: finalWithheld, deductions: readability.findings }
    : { dimension: 'readability', available: true, score: scoreDimension('readability', allFindings), deductions: allFindings.filter((finding) => finding.dimension === 'readability') }

  const qualityScore: DocumentAssessment['quality'] = finalWithheld || qualityWithheld
    ? { dimension: 'quality', available: false, withheldReason: finalWithheld ?? qualityWithheld!, deductions: qualityFindings }
    : { dimension: 'quality', available: true, score: scoreDimension('quality', allFindings), deductions: allFindings.filter((finding) => finding.dimension === 'quality') }

  const overall = readabilityScore.available && qualityScore.available && !finalWithheld
    ? { score: overallScore(readabilityScore.score!, qualityScore.score!, profile.overall), weights: { readability: profile.overall.readabilityWeight, quality: profile.overall.qualityWeight } }
    : undefined

  return {
    engine: engineProvenance(profile),
    readability: readabilityScore,
    quality: qualityScore,
    overall,
    findings: allFindings,
    language,
    lines,
  }
}

export type AssessMatchInput = {
  readonly posting: string
  readonly evidence: readonly EvidenceUnit[]
  readonly now: { readonly year: number; readonly month: number }
}

function withheldMatch(profile: ScoringProfile, reason: WithheldReason, rationale: string, requirements: readonly Requirement[] = [], matches: readonly RequirementMatch[] = [], evidence: Finding['evidence'] = []): MatchAssessment {
  return {
    engine: engineProvenance(profile),
    requirements,
    matches,
    match: { dimension: 'match', available: false, withheldReason: reason, deductions: [] },
    findings: [{
      code: reason === 'language-coverage' ? 'posting.language' : reason === 'invalid-evidence' ? 'match.invalid-evidence'
        : reason === 'evidence-oversized' ? 'match.evidence-bounds' : 'posting.bounds',
      severity: 'high', dimension: 'match', points: 0, evidence, rationale,
    }],
  }
}

function documentLimit(): Finding {
  return { code: 'doc.bounds', severity: 'high', dimension: 'readability', points: 0, evidence: [],
    rationale: 'The extraction exceeds the supported experimental bounds or contains invalid positioned items.' }
}

export function assessMatch(input: AssessMatchInput, supplied: ScoringProfile = DEVELOPMENT_PROFILE): MatchAssessment {
  const profile = resolveProfile(supplied)
  if (!input || typeof input !== 'object') return withheldMatch(profile, 'unassessable-input', 'Assessment input is required.')
  const { posting, evidence, now } = input
  if (typeof posting !== 'string' || !validNow(now)) {
    return withheldMatch(profile, 'unassessable-input', 'The posting or assessment date is invalid.')
  }
  if (posting.length > profile.bounds.maxPostingChars) {
    return withheldMatch(profile, 'posting-oversized', 'The posting exceeds the experimental character limit.')
  }
  const budget = new WorkBudget(profile.bounds.maxWork)
  try {
    if (!posting.length) return withheldMatch(profile, 'empty-input', 'The posting has no extractable requirements.')
    const issue = evidenceIssue(evidence, profile.bounds, budget)
    if (issue) return withheldMatch(profile, issue, 'Evidence must use unique identifiers, supported data shapes, and bounded text.')
    budget.use(posting.length)
    if (!posting.trim()) return withheldMatch(profile, 'empty-input', 'The posting has no extractable requirements.')
    budget.use(posting.length)
    const segments = segmentPosting(posting, profile.bounds.maxRequirements)
    if (segments.length > profile.bounds.maxRequirements) {
      return withheldMatch(profile, 'work-limit', 'The posting exceeds the experimental segment limit.')
    }
    for (const segment of segments) {
      let line = segment.text.replace(/^[-•▪●*·◦]\s+|^\d+[.)]\s+/, '')
      while (line.length > 0 && '.!?'.includes(line[line.length - 1])) line = line.slice(0, -1)
      const verdict = assessBlockLanguage(line, profile.language, isTechnicalTerm, budget)
      if (verdict.verdict !== 'supported') {
        return withheldMatch(profile, 'language-coverage', 'A source posting block lacks supported English coverage.', [], [],
          [{ kind: 'span', start: segment.start, end: segment.end, excerpt: segment.text.slice(0, 120) }])
      }
    }
    // Unsupported prose in the evidence must not be interpreted by English
    // negation or qualification rules. Structured metadata cannot override it.
    budget.sort(evidence.length)
    const orderedEvidence = [...evidence].sort(byEvidenceId)
    for (const unit of orderedEvidence) {
      const verdict = assessBlockLanguage(unit.text, profile.language, isTechnicalTerm, budget)
      if (verdict.verdict !== 'supported') {
        return withheldMatch(profile, 'language-coverage', 'A resume evidence block lacks supported English coverage.', [], [],
          [{ kind: 'evidence', evidenceId: unit.id, excerpt: unit.text.slice(0, 120) }])
      }
    }
    const requirements = requirementsFromSegments(segments, budget)
    const evidenceIndex = prepareEvidence(orderedEvidence, profile.match, budget, now)
    const matches = requirements.map((requirement) => matchRequirement(requirement, evidenceIndex, profile.match, now, budget))
    budget.use(requirements.length + matches.length + 1)
    const match = scoreMatch({ requirements, matches, weights: profile.match })
    const stuffing = stuffingFinding(matches, evidenceIndex.stuffedIds, profile.match.stuffingSuspicionRatio)
    const findings = orderFindings([...match.deductions, ...(stuffing ? [stuffing] : [])])
    return { engine: engineProvenance(profile), requirements, matches, match: { ...match, deductions: findings }, findings }
  } catch (error) {
    if (!(error instanceof WorkLimitError)) throw error
    return withheldMatch(profile, 'work-limit', 'The assessment exceeded its experimental computation budget.')
  }
}

export { SKILL_ENTRIES, findSkillMentions, resolveSkill } from './taxonomy.ts'
export { parseDateRange, rangeMonths, checkChronology, totalMonthsMerged } from './dates.ts'
export { assessBlockLanguage } from './language.ts'
export { normalizeKey, tokenize, scriptProfile } from './unicode.ts'
export { detectSections, detectContact } from './sections.ts'
export { segmentPosting, extractRequirements } from './requirements.ts'
export { degreeRank } from './degrees.ts'
export { FINDING_CATALOG, catalogEntry } from './findings.ts'
export { reconstructLines } from './readability.ts'
export { deriveContentBlocks, evidenceToBlocks, assessCoverage } from './quality.ts'
export { validateProfile, ProfileValidationError } from './profile.ts'
export type { LanguagePolicy } from './language.ts'
