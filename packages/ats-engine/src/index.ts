/**
 * Public API of the isolated ATS engine prototype.
 *
 * INTEGRATION GATES (do not bypass):
 * - This package is an isolated prototype (checkpoint C-1). It is NOT wired
 *   to any production route, browser surface, entitlement or export path.
 * - Final scoring weights and the frozen rubric require product-owner
 *   approval after the independent 60-case validation protocol.
 * - Production integration must go through the RS-003 configuration
 *   contract (versioned profile → typed policy) and the review-gated PR
 *   process; see README.md.
 */

import type {
  DocumentAssessment, EvidenceUnit, ExpectedFields, ExtractedDocument, MatchAssessment,
  ScoringProfile, WithheldReason,
} from './types.ts'
import { checkReadability, reconstructLines } from './readability.ts'
import { checkQuality, deriveContentBlocks, assessCoverage, evidenceToBlocks, type ContentBlock } from './quality.ts'
import { extractRequirements } from './requirements.ts'
import { matchRequirement } from './matching.ts'
import { orderFindings, overallScore, scoreDimension, scoreMatch, stuffingFinding } from './scoring.ts'
import { ENGINE_NAME, ENGINE_VERSION, LANGUAGE_DETECTOR_VERSION, TAXONOMY_VERSION } from './version.ts'
import { rangeMonths } from './dates.ts'
import { detectContact } from './sections.ts'

/**
 * Development scoring profile (EXPERIMENTAL — not for published scores).
 * Weights are engine-development defaults for tuning on development
 * fixtures; the frozen release profile is a product-owner decision gated
 * on independent validation (RS-007 launch gate).
 */
export const DEVELOPMENT_PROFILE: ScoringProfile = {
  id: 'dev-english-v0',
  version: '0.1.0-exp.1',
  audience: 'public',
  experimental: true,
  bounds: { maxItems: 20000, maxPages: 4, maxPostingChars: 40000, maxEvidenceUnits: 500 },
  readability: {
    'contact.email-missing': 8, 'contact.phone-missing': 4, 'contact.name-missing': 10,
    'section.missing': 5, 'section.summary-late': 2, 'order.column-interleave': 12,
    'glyphs.suspicious': 6, 'text.duplicated': 10, 'text.header-footer-repeat': 0,
  },
  quality: {
    'summary.missing': 4, 'bullets.weak-openers': 6, 'bullets.too-long': 2,
    'bullets.low-quantification': 6, 'bullets.repeated-words': 3, 'bullets.duplicate': 4,
    'dates.impossible-range': 5, 'dates.future-start': 5, 'dates.inconsistent-formats': 3,
    'content.keyword-stuffing': 5, 'entries.thin': 2,
  },
  language: { scoringTarget: 'en', minBlockTokens: 12, englishMinRatio: 0.28, inconclusiveBand: [0.2, 0.28] },
  match: {
    mandatoryWeight: 3, preferredWeight: 1, unlabeledWeight: 2,
    statusCredit: { confirmed: 1, related: 0.5, ambiguous: 0.25, missing: 0 },
    strengthFactor: { demonstrated: 1, listed: 0.7, mentioned: 0.4 },
    stuffingUnitSkillThreshold: 5, stuffingSuspicionRatio: 0.6,
  },
  overall: { readabilityWeight: 0.7, qualityWeight: 0.3 },
}

export const RUBRIC_VERSION = DEVELOPMENT_PROFILE.version

export type AssessDocumentInput = {
  readonly document: ExtractedDocument
  /**
   * Structured evidence when available (paid/editor path). When absent, the
   * public path derives blocks from the extracted lines.
   */
  readonly evidence?: readonly EvidenceUnit[]
  /** Expected essential fields for export essential-field-loss detection. */
  readonly expected?: ExpectedFields
  /** Sections the candidate/editor marked inapplicable (fairness rule). */
  readonly inapplicableSections?: ReadonlySet<string>
  /** Deterministic "now" supplied by the caller (engine has no clock). */
  readonly now: { readonly year: number; readonly month: number }
}

/**
 * Full document assessment (Layers A + B + E + F).
 * Pure: same input + same profile → identical output.
 */
export function assessDocument(input: AssessDocumentInput, profile: ScoringProfile = DEVELOPMENT_PROFILE): DocumentAssessment {
  const { document, expected, now } = input
  const inapplicable = input.inapplicableSections ?? new Set<string>()
  const readability = checkReadability(document, profile.readability, profile.bounds, inapplicable)
  const lines = readability.lines

  const blocks: ContentBlock[] = input.evidence ? evidenceToBlocks(input.evidence) : deriveContentBlocks(lines, readability.sections)
  const language = assessCoverage(blocks, profile.language)

  const withheld: WithheldReason | undefined = readability.withheld
    ? readability.withheld
    : language.scoringLanguage !== 'english' ? 'language-coverage'
    : undefined

  const qualityFindings = withheld ? [] : checkQuality(blocks, {
    weights: profile.quality,
    maxBulletWords: 32,
    minQuantifiedRatio: 0.4,
    repeatedWordRatio: 0.6,
    nearDuplicateThreshold: 0.8,
    stuffingUnitSkillThreshold: profile.match.stuffingUnitSkillThreshold,
  }, now)

  // Essential-field loss (RS-014): a field the caller says exists in the draft
  // must be findable in the actual exported file, else withhold everything.
  const lostFields = detectEssentialFieldLoss(document, expected)
  const essentialLossFindings = lostFields.map((field) => ({
    code: 'export.essential-field-loss', severity: 'export-blocker' as const, dimension: 'readability' as const, points: 0,
    evidence: [],
    rationale: `The ${field} from the synced draft was not found in the exported file. Affected and overall scores are withheld until the export preserves it.`,
    guidance: 'Fix the export so the field appears in the actual file (fonts, layering or layout may be dropping it).',
    target: { type: 'preview' as const },
  }))

  const allFindings = orderFindings([...readability.findings, ...qualityFindings, ...essentialLossFindings])
  const finalWithheld: WithheldReason | undefined = lostFields.length > 0 ? 'essential-field-loss' : withheld

  // Language coverage withholds quality and overall only; technical
  // readability stays visible when independently supported (RS-007 Q18).
  const readabilityWithheld = finalWithheld && finalWithheld !== 'language-coverage' ? finalWithheld : undefined
  const readabilityScore: DocumentAssessment['readability'] = readabilityWithheld
    ? { dimension: 'readability', available: false, withheldReason: readabilityWithheld, deductions: readability.findings }
    : { dimension: 'readability', available: true, score: scoreDimension('readability', allFindings), deductions: allFindings.filter((finding) => finding.dimension === 'readability') }

  const qualityScore: DocumentAssessment['quality'] = finalWithheld
    ? { dimension: 'quality', available: false, withheldReason: finalWithheld, deductions: qualityFindings }
    : { dimension: 'quality', available: true, score: scoreDimension('quality', allFindings), deductions: allFindings.filter((finding) => finding.dimension === 'quality') }

  const overall = readabilityScore.available && qualityScore.available && !finalWithheld
    ? { score: overallScore(readabilityScore.score!, qualityScore.score!, profile.overall), weights: { readability: profile.overall.readabilityWeight, quality: profile.overall.qualityWeight } }
    : undefined

  return {
    engine: { name: ENGINE_NAME, engine: ENGINE_VERSION, detector: LANGUAGE_DETECTOR_VERSION, taxonomy: TAXONOMY_VERSION, rubric: RUBRIC_VERSION, profile: profile.id },
    readability: readabilityScore,
    quality: qualityScore,
    overall,
    findings: allFindings,
    language,
    lines,
  }
}

function detectEssentialFieldLoss(document: ExtractedDocument, expected: ExpectedFields | undefined): string[] {
  if (!expected) return []
  const text = document.items.map((item) => item.text).join('\n')
  const contact = detectContact(reconstructLines(document))
  const losses: string[] = []
  if (expected.name && !contact.name) losses.push('name')
  if (expected.email && !contact.email) losses.push('email')
  if (expected.phone && !contact.phone) losses.push('phone')
  if (expected.location && !contact.location && !text.includes(expected.location)) losses.push('location')
  if (expected.headline && !text.includes(expected.headline)) losses.push('headline')
  if (expected.experience && !text.includes(expected.experience)) losses.push('experience')
  if (expected.education && !text.includes(expected.education)) losses.push('education')
  if (expected.skills && !text.includes(expected.skills)) losses.push('skills')
  return losses
}

export type AssessMatchInput = {
  readonly posting: string
  readonly evidence: readonly EvidenceUnit[]
  readonly now: { readonly year: number; readonly month: number }
}

/** Full job-match assessment (Layers C + D + E + F). Pure. */
export function assessMatch(input: AssessMatchInput, profile: ScoringProfile = DEVELOPMENT_PROFILE): MatchAssessment {
  const requirements = extractRequirements(input.posting, profile.bounds.maxPostingChars)
  const matches = requirements.map((requirement) =>
    matchRequirement(requirement, input.evidence, { stuffingUnitSkillThreshold: profile.match.stuffingUnitSkillThreshold }, input.now, rangeMonths))
  const match = scoreMatch({ requirements, matches, weights: profile.match })
  const stuffing = stuffingFinding(requirements, matches, profile.match.stuffingSuspicionRatio)
  const findings = orderFindings([...match.deductions, ...(stuffing ? [stuffing] : [])])
  return {
    engine: { name: ENGINE_NAME, engine: ENGINE_VERSION, taxonomy: TAXONOMY_VERSION, rubric: RUBRIC_VERSION, profile: profile.id },
    requirements,
    matches,
    match: { ...match, deductions: findings.filter((finding) => finding.dimension === 'match') },
    findings,
  }
}

export { SKILL_ENTRIES, findSkillMentions, resolveSkill } from './taxonomy.ts'
export { parseDateRange, rangeMonths, checkChronology } from './dates.ts'
export { assessBlockLanguage } from './language.ts'
export { normalizeKey, tokenize, scriptProfile } from './unicode.ts'
export { detectSections, detectContact } from './sections.ts'
export { segmentPosting } from './requirements.ts'
export { FINDING_CATALOG, catalogEntry } from './findings.ts'
export { reconstructLines } from './readability.ts'
export { deriveContentBlocks, evidenceToBlocks, assessCoverage } from './quality.ts'
