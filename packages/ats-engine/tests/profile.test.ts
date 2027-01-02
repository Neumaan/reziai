import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEVELOPMENT_PROFILE, ProfileValidationError, assessMatch, validateProfile } from '../src/index.ts'
import type { ScoringProfile } from '../src/types.ts'

const now = { year: 2027, month: 1 }

function bullet(id: string, text: string): { id: string; kind: 'bullet'; section: string; text: string } {
  return { id, kind: 'bullet', section: 'experience', text }
}

test('invalid weights are rejected with a typed error', () => {
  const nanWeight: ScoringProfile = { ...DEVELOPMENT_PROFILE, match: { ...DEVELOPMENT_PROFILE.match, mandatoryWeight: Number.NaN } }
  assert.throws(() => assessMatch({ posting: 'Requirements:\n- Python required.', evidence: [bullet('b1', 'Built Python services.')], now }, nanWeight),
    (error: unknown) => error instanceof ProfileValidationError && error.issues.some((issue) => issue.includes('match.mandatoryWeight')),
    'NaN weights must raise ProfileValidationError mentioning the field')
})

test('negative and non-finite profile values are rejected', () => {
  for (const mutate of [
    (profile: ScoringProfile) => ({ ...profile, match: { ...profile.match, preferredWeight: -1 } }),
    (profile: ScoringProfile) => ({ ...profile, overall: { ...profile.overall, readabilityWeight: Number.POSITIVE_INFINITY } }),
    (profile: ScoringProfile) => ({ ...profile, readability: { ...profile.readability, 'contact.email-missing': -5 } }),
    (profile: ScoringProfile) => ({ ...profile, match: { ...profile.match, statusCredit: { ...profile.match.statusCredit, confirmed: 2 } } }),
    (profile: ScoringProfile) => ({ ...profile, match: { ...profile.match, stuffingSuspicionRatio: 0 } }),
  ]) {
    assert.ok(validateProfile(mutate(DEVELOPMENT_PROFILE)).length > 0, 'each invalid profile must produce issues')
  }
})

test('overall weights must sum to one', () => {
  const notSumming: ScoringProfile = { ...DEVELOPMENT_PROFILE, overall: { readabilityWeight: 0.5, qualityWeight: 0.4 } }
  const issues = validateProfile(notSumming)
  assert.ok(issues.some((issue) => issue.includes('sum to 1')), 'weights that do not sum to 1 are invalid')
})

test('missing and malformed profile fields are rejected', () => {
  const issues = validateProfile({ ...DEVELOPMENT_PROFILE, id: '' })
  assert.ok(issues.some((issue) => issue.includes('id')))
  const badBounds = validateProfile({ ...DEVELOPMENT_PROFILE, bounds: { ...DEVELOPMENT_PROFILE.bounds, maxItems: 0 } })
  assert.ok(badBounds.some((issue) => issue.includes('maxItems')))
  const badBand = validateProfile({ ...DEVELOPMENT_PROFILE, language: { ...DEVELOPMENT_PROFILE.language, inconclusiveBand: [0.3, 0.25] } })
  assert.ok(badBand.some((issue) => issue.includes('inconclusiveBand')))
})

test('profile identity and version are reported in provenance', () => {
  const alt: ScoringProfile = { ...DEVELOPMENT_PROFILE, id: 'alt-profile-v9', version: '9.9.9-alt' }
  const result = assessMatch({ posting: 'Requirements:\n- Python required.', evidence: [bullet('b1', 'Built Python services.')], now }, alt)
  assert.equal(result.engine.profile.id, 'alt-profile-v9')
  assert.equal(result.engine.profile.version, '9.9.9-alt')
  assert.equal(result.engine.profile.experimental, true)
})

test('mandatory weight must not be below preferred weight', () => {
  const inverted: ScoringProfile = { ...DEVELOPMENT_PROFILE, match: { ...DEVELOPMENT_PROFILE.match, mandatoryWeight: 0.5, preferredWeight: 1 } }
  assert.ok(validateProfile(inverted).some((issue) => issue.includes('mandatoryWeight')))
})

test('excessive credit cannot produce out-of-range scores after validation', () => {
  // Confirmed-credit above 1 is rejected at the profile gate.
  const excessive: ScoringProfile = { ...DEVELOPMENT_PROFILE, match: { ...DEVELOPMENT_PROFILE.match, statusCredit: { confirmed: 2.1, related: 0.5, ambiguous: 0.25, missing: 0 } } }
  assert.ok(validateProfile(excessive).some((issue) => issue.includes('statusCredit.confirmed')))
  // And valid profiles still produce scores within 0–100.
  const result = assessMatch({ posting: 'Requirements:\n- Python required.', evidence: [bullet('b1', 'Built Python services.')], now }, DEVELOPMENT_PROFILE)
  assert.ok(result.match.available)
  assert.ok(Number.isFinite(result.match.score!))
  assert.ok(result.match.score! >= 0 && result.match.score! <= 100)
})
