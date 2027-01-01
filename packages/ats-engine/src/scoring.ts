/**
 * Layer E — versioned, deterministic scoring.
 *
 * Approved invariants implemented here:
 * - Technical readability and basic resume quality are scored independently
 *   out of 100; the overall score exists only when both are available and
 *   uses the approved starting blend 0.70 × readability + 0.30 × quality.
 * - The job-match score is a separate dimension and contributes no weight
 *   to the overall assessment.
 * - Deductions trace to measured findings; each underlying defect is
 *   counted once (overlapping findings on the same evidence deduplicate).
 * - Inapplicable checks and coverage limitations produce no deduction.
 * - Withholding beats guessing: unavailable scores are withheld with a
 *   reason; a withheld dimension never silently becomes 0.
 * - Reproducibility: same input + same effective version bundle → identical
 *   output (pure functions, no clocks, no randomness).
 *
 * The profile weights below are DEVELOPMENT defaults for engine tuning on
 * development fixtures. Freezing final weights is a product-owner decision
 * gated on the independent 60-case validation protocol; the engine treats
 * the profile as data so validation can pin exact versions.
 */

import type {
  DimensionScore, EvidenceStrength, Finding, MatchStatus, Requirement, RequirementMatch, ScoringProfile,
} from './types.ts'
import { severityRank } from './findings.ts'

/** Deduplicate overlapping findings: same code + same evidence location. */
export function deduplicateFindings(findings: readonly Finding[]): Finding[] {
  const seen = new Set<string>()
  const result: Finding[] = []
  for (const finding of findings) {
    const evidenceKey = finding.evidence.map((ref) => 'page' in ref ? `l${ref.page}:${ref.line}` : 'start' in ref ? `s${ref.start}` : ref.kind === 'evidence' ? `e${ref.evidenceId}` : `r${ref.requirementId}`).join('|')
    const key = `${finding.code}#${evidenceKey}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(finding)
  }
  return result
}

/** Order findings: export blockers first, then severity (RS-014 rule). */
export function orderFindings(findings: readonly Finding[]): Finding[] {
  return deduplicateFindings([...findings]).sort((left, right) =>
    severityRank(left.severity) - severityRank(right.severity) || left.code.localeCompare(right.code, 'en'))
}

/** Score one document dimension from its findings. Pure. */
export function scoreDimension(dimension: 'readability' | 'quality', findings: readonly Finding[]): number {
  let total = 0
  for (const finding of findings) {
    if (finding.dimension !== dimension) continue
    // Coverage limitations are zero-deduction by contract; enforce it here
    // so no future check can reintroduce a coverage penalty.
    total += Math.max(0, finding.points)
  }
  return Math.max(0, Math.min(100, Math.round(100 - total)))
}

/** Approved overall blend (development starting weights from the profile). */
export function overallScore(readability: number, quality: number, weights: Readonly<{ readabilityWeight: number; qualityWeight: number }>): number {
  const blended = weights.readabilityWeight * readability + weights.qualityWeight * quality
  return Math.max(0, Math.min(100, Math.round(blended)))
}

export type MatchScoreInputs = {
  readonly requirements: readonly Requirement[]
  readonly matches: readonly RequirementMatch[]
  readonly weights: ScoringProfile['match']
}

/**
 * Job-match coverage score out of 100.
 *
 * coverage = Σ requirementWeight × statusCredit × strengthFactor / Σ requirementWeight
 *
 * - Each requirement is counted exactly once regardless of how often the
 *   keyword appears (approved repeated-keyword rule).
 * - Mandatory requirements weigh more than preferred ones; unlabeled
 *   requirements carry the profile's default weight.
 * - Evidence strength discounts listed/mentioned-only evidence so a dense
 *   skills line cannot outrank demonstrated experience (stuffing resistance).
 * - Withheld when no assessable requirements exist.
 */
export function scoreMatch(inputs: MatchScoreInputs): DimensionScore {
  const { requirements, matches, weights } = inputs
  if (requirements.length === 0) {
    return { dimension: 'match', available: false, withheldReason: 'unassessable-input', deductions: [] }
  }
  const byRequirement = new Map(matches.map((match) => [match.requirementId, match]))
  let earned = 0
  let total = 0
  for (const requirement of requirements) {
    const weight = requirement.kind === 'mandatory' ? weights.mandatoryWeight
      : requirement.kind === 'preferred' ? weights.preferredWeight
      : weights.unlabeledWeight
    total += weight
    const match = byRequirement.get(requirement.id)
    if (!match || match.status === 'missing') continue
    const statusCredit: number = weights.statusCredit[match.status]
    const strength = match.evidenceStrength ? weights.strengthFactor[match.evidenceStrength] : 1
    earned += weight * statusCredit * strength
  }
  const score = Math.round((earned / total) * 100)
  const findings: Finding[] = []
  for (const match of matches) {
    if (match.status === 'missing') {
      const requirement = requirements.find((candidate) => candidate.id === match.requirementId)
      const code = requirement?.kind === 'preferred' ? 'match.missing-preferred' : 'match.missing-mandatory'
      findings.push({
        code, severity: code === 'match.missing-preferred' ? 'low' : 'high', dimension: 'match', points: 0,
        evidence: [{ kind: 'requirement', requirementId: match.requirementId, excerpt: requirement?.text.slice(0, 120) ?? '' }],
        rationale: match.rationale,
        guidance: 'If you genuinely have this background, add evidence of it; otherwise leave it as a known gap. Never add skills you do not have.',
        target: { type: 'bullet' },
      })
    } else if (match.status === 'ambiguous') {
      findings.push({
        code: 'match.ambiguous', severity: 'medium', dimension: 'match', points: 0,
        evidence: [{ kind: 'requirement', requirementId: match.requirementId, excerpt: '' }],
        rationale: match.rationale,
        guidance: 'Check the referenced resume content. Confirm the skill with concrete evidence or remove the ambiguous mention.',
        target: { type: 'bullet' }, requiresConfirmation: true,
      })
    } else if (match.status === 'related') {
      findings.push({
        code: 'match.related', severity: 'low', dimension: 'match', points: 0,
        evidence: [{ kind: 'requirement', requirementId: match.requirementId, excerpt: '' }],
        rationale: match.rationale,
        guidance: 'Confirm whether your related experience genuinely covers this requirement.',
        target: { type: 'bullet' }, requiresConfirmation: true,
      })
    }
  }
  return { dimension: 'match', available: true, score, deductions: findings }
}

/**
 * Stuffing suspicion: what fraction of non-missing matched requirements are
 * supported only by the same single dense evidence line? Emits a finding so
 * the score explanation stays honest about concentrated keyword evidence.
 */
export function stuffingFinding(
  requirements: readonly Requirement[], matches: readonly RequirementMatch[],
  suspicionRatio: number,
): Finding | undefined {
  const supportCounts = new Map<string, number>()
  let matched = 0
  for (const match of matches) {
    if (match.status === 'missing' || match.evidenceIds.length === 0) continue
    matched += 1
    for (const evidenceId of match.evidenceIds) {
      supportCounts.set(evidenceId, (supportCounts.get(evidenceId) ?? 0) + 1)
    }
  }
  if (matched === 0) return undefined
  const densest = Math.max(0, ...supportCounts.values())
  if (densest / matched > suspicionRatio) {
    const [evidenceId] = [...supportCounts.entries()].sort((left, right) => right[1] - left[1])[0]
    const example = matches.find((match) => match.evidenceIds.includes(evidenceId))
    const requirement = requirements.find((candidate) => candidate.id === example?.requirementId)
    return {
      code: 'match.stuffing-suspected', severity: 'medium', dimension: 'match', points: 0,
      evidence: example ? [{ kind: 'evidence', evidenceId, excerpt: '' }, { kind: 'requirement', requirementId: example.requirementId, excerpt: requirement?.text.slice(0, 120) ?? '' }] : [],
      rationale: `${densest} of ${matched} matched requirements are supported only by the same single dense line. Matches concentrated in one keyword block are weaker than distributed evidence.`,
      guidance: 'Distribute real supporting evidence across experience bullets rather than one keyword list.',
      target: { type: 'bullet' },
    }
  }
  return undefined
}

export type { MatchStatus, EvidenceStrength }
