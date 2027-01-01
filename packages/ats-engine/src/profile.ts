/**
 * Scoring-profile validation. Profiles are untrusted configuration: every
 * value used in scoring is checked here before any assessment runs. Invalid
 * profiles are rejected with a typed error listing the exact issues; the
 * engine never silently clamps invalid values into apparently valid results.
 */

import type { ScoringProfile } from './types.ts'

/** Typed rejection for an invalid scoring profile. */
export class ProfileValidationError extends Error {
  readonly issues: readonly string[]
  constructor(issues: readonly string[]) {
    super(`invalid scoring profile: ${issues.join('; ')}`)
    this.name = 'ProfileValidationError'
    this.issues = issues
  }
}

function requireNonNegative(name: string, value: number, issues: string[]): void {
  if (!Number.isFinite(value) || value < 0) issues.push(`${name} must be a finite non-negative number`)
}

function requireUnit(name: string, value: number, issues: string[]): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) issues.push(`${name} must be a finite number in [0, 1]`)
}

function requirePositiveInt(name: string, value: number, issues: string[]): void {
  if (!Number.isSafeInteger(value) || value < 1) issues.push(`${name} must be a positive integer`)
}

/** Validate a scoring profile; returns the list of issues (empty when valid). */
export function validateProfile(profile: ScoringProfile): string[] {
  const issues: string[] = []
  if (!profile || typeof profile !== 'object') return ['profile must be an object']
  if (typeof profile.id !== 'string' || profile.id.trim() === '') issues.push('id must be a non-empty string')
  if (typeof profile.version !== 'string' || profile.version.trim() === '') issues.push('version must be a non-empty string')
  if (profile.audience !== 'public' && profile.audience !== 'paid') issues.push('audience must be "public" or "paid"')
  if (typeof profile.experimental !== 'boolean') issues.push('experimental must be a boolean')
  const bounds = profile.bounds
  if (!bounds || typeof bounds !== 'object') {
    issues.push('bounds must be an object')
  } else {
    requirePositiveInt('bounds.maxItems', bounds.maxItems, issues)
    requirePositiveInt('bounds.maxPages', bounds.maxPages, issues)
    requirePositiveInt('bounds.maxPostingChars', bounds.maxPostingChars, issues)
    requirePositiveInt('bounds.maxEvidenceUnits', bounds.maxEvidenceUnits, issues)
    requirePositiveInt('bounds.maxRequirements', bounds.maxRequirements, issues)
  }
  const readability = profile.readability
  if (!readability || typeof readability !== 'object') {
    issues.push('readability weights must be an object')
  } else {
    for (const [code, points] of Object.entries(readability)) {
      if (!Number.isFinite(points) || points < 0) issues.push(`readability.${code} must be a finite non-negative number`)
    }
  }
  const quality = profile.quality
  if (!quality || typeof quality !== 'object') {
    issues.push('quality policy must be an object')
  } else {
    for (const [code, points] of Object.entries(quality.weights ?? {})) {
      if (!Number.isFinite(points) || points < 0) issues.push(`quality.weights.${code} must be a finite non-negative number`)
    }
    requirePositiveInt('quality.maxBulletWords', quality.maxBulletWords, issues)
    requireUnit('quality.minQuantifiedRatio', quality.minQuantifiedRatio, issues)
    requireUnit('quality.repeatedWordRatio', quality.repeatedWordRatio, issues)
    if (!Number.isFinite(quality.nearDuplicateThreshold) || quality.nearDuplicateThreshold <= 0 || quality.nearDuplicateThreshold > 1) {
      issues.push('quality.nearDuplicateThreshold must be a finite number in (0, 1]')
    }
  }
  const language = profile.language
  if (!language || typeof language !== 'object') {
    issues.push('language policy must be an object')
  } else {
    if (language.scoringTarget !== 'en') issues.push('language.scoringTarget must be "en" for the V1.0 English-only profile')
    requirePositiveInt('language.minBlockTokens', language.minBlockTokens, issues)
    requireUnit('language.englishMinRatio', language.englishMinRatio, issues)
    const [low, high] = language.inconclusiveBand ?? []
    if (!Number.isFinite(low) || !Number.isFinite(high) || low <= 0 || low >= high || high > language.englishMinRatio) {
      issues.push('language.inconclusiveBand must satisfy 0 < band[0] < band[1] <= englishMinRatio')
    }
    if (!Number.isSafeInteger(language.incidentalNonLatinMax) || language.incidentalNonLatinMax < 0) {
      issues.push('language.incidentalNonLatinMax must be a non-negative integer')
    }
  }
  const match = profile.match
  if (!match || typeof match !== 'object') {
    issues.push('match policy must be an object')
  } else {
    requireNonNegative('match.mandatoryWeight', match.mandatoryWeight, issues)
    requireNonNegative('match.preferredWeight', match.preferredWeight, issues)
    requireNonNegative('match.unlabeledWeight', match.unlabeledWeight, issues)
    if (match.mandatoryWeight < match.preferredWeight) issues.push('match.mandatoryWeight must be >= match.preferredWeight')
    for (const status of ['confirmed', 'related', 'ambiguous', 'missing'] as const) {
      requireUnit(`match.statusCredit.${status}`, match.statusCredit?.[status], issues)
    }
    for (const strength of ['demonstrated', 'listed', 'mentioned'] as const) {
      requireUnit(`match.strengthFactor.${strength}`, match.strengthFactor?.[strength], issues)
    }
    requirePositiveInt('match.stuffingUnitSkillThreshold', match.stuffingUnitSkillThreshold, issues)
    if (!Number.isFinite(match.stuffingSuspicionRatio) || match.stuffingSuspicionRatio <= 0 || match.stuffingSuspicionRatio >= 1) {
      issues.push('match.stuffingSuspicionRatio must be a finite number in (0, 1)')
    }
  }
  const overall = profile.overall
  if (!overall || typeof overall !== 'object') {
    issues.push('overall policy must be an object')
  } else {
    requireNonNegative('overall.readabilityWeight', overall.readabilityWeight, issues)
    requireNonNegative('overall.qualityWeight', overall.qualityWeight, issues)
    const sum = overall.readabilityWeight + overall.qualityWeight
    if (Number.isFinite(sum) && Math.abs(sum - 1) > 1e-9) issues.push('overall weights must sum to 1')
  }
  return issues
}

/** Reject an invalid profile with a typed error; valid profiles pass through. */
export function assertValidProfile(profile: ScoringProfile): void {
  const issues = validateProfile(profile)
  if (issues.length > 0) throw new ProfileValidationError(issues)
}
