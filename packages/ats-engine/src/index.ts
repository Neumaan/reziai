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
 *
 * Input trust rules enforced here (independent-review findings):
 * - Profiles are validated first (profile.ts); invalid profiles raise
 *   ProfileValidationError — never silently clamped.
 * - Actual collection sizes are authoritative: caller-reported metadata
 *   counts never decide bounds or emptiness.
 * - Bounds are enforced BEFORE expensive line reconstruction.
 * - Language coverage always evaluates the ORIGINAL extracted content,
 *   regardless of whether structured evidence is supplied, empty or
 *   incomplete; evidence blocks are added to, never substituted for, the
 *   extraction.
 * - Essential-field preservation uses explicit validation verdicts; the
 *   engine never infers authoritative preservation from the presence of a
 *   field-shaped string. Synthetic extraction comparison in this prototype
 *   does NOT implement RS-017 — authoritative production validation compares
 *   the actual exported bytes against the synced revision, current
 *   confirmed facts and applicable validated digest.
 */

import type {
  DocumentAssessment, EvidenceUnit, ExpectedFields, ExtractedDocument, Finding, MatchAssessment,
  Requirement, RequirementMatch, ScoringProfile, WithheldReason,
} from './types.ts'
import { assertValidProfile } from './profile.ts'
import { ProfileValidationError } from './profile.ts'
import { checkReadability } from './readability.ts'
import { checkQuality, deriveContentBlocks, assessCoverage, evidenceToBlocks, type ContentBlock } from './quality.ts'
import { extractRequirements } from './requirements.ts'
import { matchRequirement } from './matching.ts'
import { orderFindings, overallScore, scoreDimension, scoreMatch, stuffingFinding } from './scoring.ts'
import { ENGINE_NAME, ENGINE_VERSION, LANGUAGE_DETECTOR_VERSION, TAXONOMY_VERSION, TOKENIZER_VERSION } from './version.ts'

/**
 * Development scoring profile (EXPERIMENTAL — not for published scores).
 * Weights are engine-development defaults for tuning on development
 * fixtures; the frozen release profile is a product-owner decision gated
 * on independent validation (RS-007 launch gate). This profile is the single
 * source of every threshold — no fallback weights exist elsewhere.
 */
export const DEVELOPMENT_PROFILE: ScoringProfile = {
  id: 'dev-english-v0',
  version: '0.2.0-exp.1',
  audience: 'public',
  experimental: true,
  bounds: { maxItems: 20000, maxPages: 4, maxPostingChars: 40000, maxEvidenceUnits: 500, maxRequirements: 200 },
  readability: {
    'contact.email-missing': 8, 'contact.phone-missing': 4, 'contact.name-missing': 10,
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
}

/** Effective engine provenance for the supplied profile (never a fixed constant). */
function engineProvenance(profile: ScoringProfile) {
  return {
    name: ENGINE_NAME,
    engine: ENGINE_VERSION,
    detector: LANGUAGE_DETECTOR_VERSION,
    tokenizer: TOKENIZER_VERSION,
    taxonomy: TAXONOMY_VERSION,
    profile: { id: profile.id, version: profile.version, audience: profile.audience, experimental: profile.experimental },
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
    language: { scoringLanguage: 'english', uncoveredBlocks: [] },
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
export function assessDocument(input: AssessDocumentInput, profile: ScoringProfile = DEVELOPMENT_PROFILE): DocumentAssessment {
  assertValidProfile(profile)
  const { document, now } = input
  const inapplicable = input.inapplicableSections ?? new Set<string>()
  // Actual collection sizes are authoritative; reported metadata is advisory.
  const actualPages = new Set(document.items.map((item) => item.page)).size
  if (document.metadata.encrypted) {
    return withheldDocument(profile, 'unassessable-input', [{
      code: 'doc.encrypted', severity: 'export-blocker', dimension: 'readability', points: 0,
      evidence: [], rationale: 'The document is encrypted, so no text can be extracted or assessed.',
    }])
  }
  if (document.items.length === 0) {
    const reason: WithheldReason = document.metadata.imageOnly ? 'unassessable-input' : 'empty-input'
    return withheldDocument(profile, reason, [{
      code: 'doc.no-text', severity: 'export-blocker', dimension: 'readability', points: 0,
      evidence: [], rationale: 'No selectable text was found. The file may be image-only; text extraction and scoring cannot run.',
    }])
  }
  if (document.items.length > profile.bounds.maxItems || actualPages > profile.bounds.maxPages) {
    return withheldDocument(profile, 'unassessable-input', [{
      code: 'doc.bounds', severity: 'high', dimension: 'readability', points: 0,
      evidence: [], rationale: `The document exceeds the supported bounds (${document.items.length} items across ${actualPages} page(s); limits ${profile.bounds.maxItems} items / ${profile.bounds.maxPages} pages).`,
    }])
  }

  const readability = checkReadability(document, profile.readability, inapplicable)
  const lines = readability.lines

  const evidenceUnits = input.evidence ?? []
  const evidenceOk = evidenceUnits.length <= profile.bounds.maxEvidenceUnits
  const evidenceBlocks = evidenceOk ? evidenceToBlocks(evidenceUnits) : []

  // Essential-field preservation (RS-014): explicit verdicts only.
  const fieldFindings: Finding[] = []
  for (const [field, entry] of Object.entries(input.expected ?? {})) {
    if (!entry || typeof entry.value !== 'string') continue
    const verdict = entry.verdict ?? 'unknown'
    if (verdict === 'preserved') continue
    fieldFindings.push(fieldFinding(field, verdict === 'lost' || verdict === 'replaced' ? verdict : 'unknown'))
  }
  const preservationIssue = fieldFindings.length > 0

  // Language coverage ALWAYS includes the original extracted content;
  // evidence blocks are added, never substituted (review finding).
  const derivedBlocks = deriveContentBlocks(lines, readability.sections)
  const coverageBlocks: ContentBlock[] = [...derivedBlocks, ...evidenceBlocks]
  const language = assessCoverage(coverageBlocks, profile.language)

  const readabilityWithheld = readability.withheld
  const languageWithheld = language.scoringLanguage !== 'english'
  const qualityWithheld = !evidenceOk ? ('evidence-oversized' as WithheldReason)
    : languageWithheld ? ('language-coverage' as WithheldReason)
    : readabilityWithheld

  const qualityFindings = qualityWithheld ? [] : checkQuality(
    evidenceOk && evidenceBlocks.length > 0 ? evidenceBlocks : derivedBlocks,
    { ...profile.quality, stuffingUnitSkillThreshold: profile.match.stuffingUnitSkillThreshold },
    now,
  )

  const allFindings = orderFindings([...readability.findings, ...qualityFindings, ...fieldFindings])
  // Language coverage withholds quality and overall only; technical
  // readability stays visible when independently supported (RS-007 Q18).
  const finalWithheld: WithheldReason | undefined = preservationIssue ? 'essential-field-loss' : readabilityWithheld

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

function withheldMatch(profile: ScoringProfile, reason: WithheldReason, rationale: string, requirements: readonly Requirement[] = [], matches: readonly RequirementMatch[] = []): MatchAssessment {
  return {
    engine: engineProvenance(profile),
    requirements,
    matches,
    match: { dimension: 'match', available: false, withheldReason: reason, deductions: [] },
    findings: [{
      code: reason === 'posting-oversized' ? 'posting.bounds' : 'doc.bounds', severity: 'high', dimension: 'match', points: 0,
      evidence: [], rationale, guidance: 'Reduce the posting to its requirement sections and paste again.',
    }],
  }
}

/** Full job-match assessment (Layers C + D + E + F). Pure. */
export function assessMatch(input: AssessMatchInput, profile: ScoringProfile = DEVELOPMENT_PROFILE): MatchAssessment {
  assertValidProfile(profile)
  const posting = input.posting
  if (!posting.trim()) {
    return withheldMatch(profile, 'empty-input', 'The posting is empty; no requirements can be extracted and the match score is withheld.')
  }
  if (posting.length > profile.bounds.maxPostingChars) {
    return withheldMatch(profile, 'posting-oversized', `The posting exceeds the supported size (${posting.length} characters; limit ${profile.bounds.maxPostingChars}).`)
  }
  if (input.evidence.length > profile.bounds.maxEvidenceUnits) {
    return withheldMatch(profile, 'evidence-oversized', `The evidence set exceeds the supported size (${input.evidence.length} units; limit ${profile.bounds.maxEvidenceUnits}).`)
  }
  const requirements = extractRequirements(posting)
  if (requirements.length > profile.bounds.maxRequirements) {
    return withheldMatch(profile, 'unassessable-input', `The posting produced more than the supported number of distinct requirements (${requirements.length}; limit ${profile.bounds.maxRequirements}).`, requirements)
  }
  const matches = requirements.map((requirement) =>
    matchRequirement(requirement, input.evidence, { stuffingUnitSkillThreshold: profile.match.stuffingUnitSkillThreshold }, input.now))
  const match = scoreMatch({ requirements, matches, weights: profile.match })
  const stuffing = stuffingFinding(requirements, matches, profile.match.stuffingSuspicionRatio)
  const findings = orderFindings([...match.deductions, ...(stuffing ? [stuffing] : [])])
  return {
    engine: engineProvenance(profile),
    requirements,
    matches,
    match: { ...match, deductions: findings.filter((finding) => finding.dimension === 'match') },
    findings,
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
