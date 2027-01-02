/** Validated, immutable experimental profile boundary. */
import type { ScoringProfile } from './types.ts'
import { ENGINE_VERSION, LANGUAGE_DETECTOR_VERSION, TAXONOMY_VERSION, TOKENIZER_VERSION } from './version.ts'

export class ProfileValidationError extends Error {
  readonly issues: readonly string[]
  constructor(issues: readonly string[]) {
    super(`invalid scoring profile: ${issues.join(', ')}`)
    this.name = 'ProfileValidationError'
    this.issues = issues
  }
}

// Technical ceilings on selectable development budgets. An individual
// charge is bounded by these before it can drive a scan or an allocation.
export const BOUND_CEILINGS = {
  maxItems: 20_000, maxItemChars: 2_048, maxDocumentChars: 120_000, maxLineChars: 4_096,
  maxPages: 24, maxPostingChars: 40_000, maxEvidenceUnits: 500, maxEvidenceUnitChars: 2_048,
  maxEvidenceChars: 100_000, maxRequirements: 200, maxWork: 2_000_000,
} as const satisfies Record<keyof ScoringProfile['bounds'], number>

const READABILITY_CODES = ['contact.email-missing', 'contact.phone-missing', 'section.missing',
  'section.summary-late', 'order.column-interleave', 'glyphs.suspicious', 'text.duplicated', 'text.header-footer-repeat'] as const
const QUALITY_CODES = ['summary.missing', 'bullets.weak-openers', 'bullets.too-long',
  'bullets.low-quantification', 'bullets.repeated-words', 'bullets.duplicate', 'dates.impossible-range',
  'dates.future-start', 'dates.inconsistent-formats', 'content.keyword-stuffing', 'entries.thin'] as const
type Data = Record<string, unknown>

function closed(value: unknown, keys: readonly string[], path: string): Data {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new ProfileValidationError([`${path} must be a data object`])
  }
  const ownKeys = Reflect.ownKeys(value)
  if (ownKeys.length !== keys.length || ownKeys.some((key) => typeof key !== 'string' || !keys.includes(key))) {
    throw new ProfileValidationError([`${path} requires exactly: ${keys.join(', ')}`])
  }
  const data: Data = Object.create(null)
  for (const key of keys) {
    const property = Object.getOwnPropertyDescriptor(value, key)
    if (!property || !('value' in property)) throw new ProfileValidationError([`${path}.${key} must be a data property`])
    data[key] = property.value
  }
  return data
}

function bounded(value: unknown, min: number, max: number, path: string, integer = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max
    || (integer && !Number.isSafeInteger(value))) {
    throw new ProfileValidationError([`${path} requires ${integer ? 'an integer' : 'a finite number'} in [${min}, ${max}]`])
  }
  return value === 0 ? 0 : value
}

function weights<Key extends string>(value: unknown, keys: readonly Key[], path: string, max: number): Readonly<Record<Key, number>> {
  const data = closed(value, keys, path)
  return Object.freeze(Object.fromEntries(keys.map((key) => [key, bounded(data[key], 0, max, `${path}.${key}`)]))) as Record<Key, number>
}

function label(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length > 100 || !value.trim()) {
    throw new ProfileValidationError([`${path} requires 1–100 characters`])
  }
  return value
}

export function resolveProfile(input: unknown): ScoringProfile {
  const schema = closed(input, ['id', 'version', 'audience', 'experimental', 'bounds', 'readability', 'quality', 'language', 'match', 'overall'], 'profile')
  const { audience, experimental } = schema
  if ((audience !== 'public' && audience !== 'paid') || experimental !== true) {
    throw new ProfileValidationError(['profile requires a known audience and experimental: true'])
  }
  const boundKeys = Object.keys(BOUND_CEILINGS) as (keyof typeof BOUND_CEILINGS)[]
  const limits = closed(schema.bounds, boundKeys, 'bounds')
  const bounds = Object.freeze(Object.fromEntries(boundKeys.map((key) =>
    [key, bounded(limits[key], 1, BOUND_CEILINGS[key], `bounds.${key}`, true)]))) as ScoringProfile['bounds']

  // At most 100 per deduction and at most 100 per requirement. The admitted
  // numbers of findings and requirements keep sums far below safe limits.
  const readability = weights(schema.readability, READABILITY_CODES, 'readability', 100)
  const quality = closed(schema.quality, ['weights', 'maxBulletWords', 'minQuantifiedRatio', 'repeatedWordRatio', 'nearDuplicateThreshold'], 'quality')
  const nearDuplicateThreshold = bounded(quality.nearDuplicateThreshold, Number.EPSILON, 1, 'quality.nearDuplicateThreshold')

  const language = closed(schema.language, ['scoringTarget', 'minBlockTokens', 'englishMinRatio', 'inconclusiveBand', 'incidentalNonLatinMax'], 'language')
  if (language.scoringTarget !== 'en') throw new ProfileValidationError(['language.scoringTarget must be en'])
  const englishMinRatio = bounded(language.englishMinRatio, Number.EPSILON, 1, 'language.englishMinRatio')
  const band = language.inconclusiveBand
  if (!Array.isArray(band) || Reflect.ownKeys(band).length !== 3 || band.length !== 2) {
    throw new ProfileValidationError(['language.inconclusiveBand must contain exactly two numbers'])
  }
  const entries = Object.getOwnPropertyDescriptors(band)
  const inconclusiveLow = bounded(entries[0]?.value, Number.EPSILON, englishMinRatio, 'language.inconclusiveBand[0]')
  const inconclusiveHigh = bounded(entries[1]?.value, Number.EPSILON, englishMinRatio, 'language.inconclusiveBand[1]')
  if (inconclusiveHigh <= inconclusiveLow) throw new ProfileValidationError(['language.inconclusiveBand must increase'])

  const match = closed(schema.match, ['mandatoryWeight', 'preferredWeight', 'unlabeledWeight', 'statusCredit', 'strengthFactor',
    'stuffingUnitSkillThreshold', 'stuffingSuspicionRatio'], 'match')
  const mandatoryWeight = bounded(match.mandatoryWeight, 0, 100, 'match.mandatoryWeight')
  const preferredWeight = bounded(match.preferredWeight, 0, 100, 'match.preferredWeight')
  const statusCredit = weights(match.statusCredit, ['confirmed', 'related', 'ambiguous', 'missing'], 'match.statusCredit', 1)
  const strengthFactor = weights(match.strengthFactor, ['demonstrated', 'listed', 'mentioned'], 'match.strengthFactor', 1)
  if (mandatoryWeight < preferredWeight) throw new ProfileValidationError(['match.mandatoryWeight must be at least preferredWeight'])
  if (statusCredit.confirmed < statusCredit.related
    || statusCredit.related < statusCredit.ambiguous || statusCredit.missing !== 0
    || strengthFactor.demonstrated < strengthFactor.listed || strengthFactor.listed < strengthFactor.mentioned) {
    throw new ProfileValidationError(['match credits must preserve support ordering'])
  }
  const overall = weights(schema.overall, ['readabilityWeight', 'qualityWeight'], 'overall', 1)
  if (Math.abs(overall.readabilityWeight + overall.qualityWeight - 1) > 1e-9) {
    throw new ProfileValidationError(['overall weights must sum to 1'])
  }

  return Object.freeze({
    id: label(schema.id, 'id'), version: label(schema.version, 'version'), audience, experimental, bounds, readability,
    quality: Object.freeze({
      weights: weights(quality.weights, QUALITY_CODES, 'quality.weights', 100),
      maxBulletWords: bounded(quality.maxBulletWords, 1, 512, 'quality.maxBulletWords', true),
      minQuantifiedRatio: bounded(quality.minQuantifiedRatio, 0, 1, 'quality.minQuantifiedRatio'),
      repeatedWordRatio: bounded(quality.repeatedWordRatio, 0, 1, 'quality.repeatedWordRatio'),
      nearDuplicateThreshold,
    }),
    language: Object.freeze({
      scoringTarget: 'en', englishMinRatio,
      minBlockTokens: bounded(language.minBlockTokens, 1, 32, 'language.minBlockTokens', true),
      inconclusiveBand: Object.freeze([inconclusiveLow, inconclusiveHigh] as const),
      incidentalNonLatinMax: bounded(language.incidentalNonLatinMax, 0, 3, 'language.incidentalNonLatinMax', true),
    }),
    match: Object.freeze({
      mandatoryWeight, preferredWeight,
      unlabeledWeight: bounded(match.unlabeledWeight, 0, 100, 'match.unlabeledWeight'),
      statusCredit, strengthFactor,
      stuffingUnitSkillThreshold: bounded(match.stuffingUnitSkillThreshold, 2, 100, 'match.stuffingUnitSkillThreshold', true),
      stuffingSuspicionRatio: bounded(match.stuffingSuspicionRatio, Number.EPSILON, 1 - Number.EPSILON, 'match.stuffingSuspicionRatio'),
    }),
    overall,
  })
}

/** Resolve first. Serialize the fixed schema order without a lossy hash. */
export function effectiveProfileIdentity(profile: ScoringProfile): string {
  const { id: _id, version: _version, ...effective } = profile
  return JSON.stringify([1, ENGINE_VERSION, LANGUAGE_DETECTOR_VERSION, TOKENIZER_VERSION, TAXONOMY_VERSION, effective])
}

export function validateProfile(profile: unknown): string[] {
  try {
    resolveProfile(profile)
    return []
  } catch (error) {
    if (error instanceof ProfileValidationError) return [...error.issues]
    throw error
  }
}
