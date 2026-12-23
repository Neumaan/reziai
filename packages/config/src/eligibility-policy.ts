import { z } from 'zod'
import { deploymentEnvironment } from './deployment.ts'
import { canonicalMarketCode, draftMarketCode, plainTextSchema, sha256Hex, sha256HexSchema } from './sha256.ts'
import { componentVersion } from './versions.ts'

export { canonicalMarketCode, sha256HexSchema } from './sha256.ts'
export const eligibilitySectionMaxMarkets = 64
export const eligibilityMinAdultAge = 18
export const eligibilityMaxAdultAge = 120
export const eligibilityStatementBytes = 8 * 1024
export const eligibilityEvidenceClass = 'self-attestation' as const
export const eligibilityDefaultDecision = 'denied' as const

export function eligibilityStatementDigest(text: string): string {
  return sha256Hex(text)
}

function compareCodes(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0
}

function normalizeUniqueMarkets<T extends { code: string }>(markets: readonly T[], ctx: z.RefinementCtx) {
  const seen = new Set<string>()
  for (const [index, market] of markets.entries()) {
    if (seen.has(market.code)) {
      ctx.addIssue({ code: 'custom', path: ['markets', index, 'code'], message: 'Duplicate market code' })
    }
    seen.add(market.code)
  }
}

export const adultMinimumAgeSchema = z.int().min(eligibilityMinAdultAge).max(eligibilityMaxAdultAge)

const statementText = plainTextSchema(eligibilityStatementBytes, 'Statement text')

export const eligibilityStatementSchema = z.strictObject({
  version: componentVersion,
  text: statementText,
})

const eligibilityDraftMarketSchema = z.strictObject({
  code: draftMarketCode,
  minimumAgeYears: adultMinimumAgeSchema,
  statement: eligibilityStatementSchema,
  qualification: componentVersion,
})

export const eligibilityMarketSchema = z.strictObject({
  code: canonicalMarketCode,
  policyVersion: componentVersion,
  minimumAgeYears: adultMinimumAgeSchema,
  statement: eligibilityStatementSchema,
  qualification: componentVersion,
})

export const eligibilityDraftValuesSchema = z.strictObject({
  evidenceClass: z.literal(eligibilityEvidenceClass),
  defaultDecision: z.literal(eligibilityDefaultDecision),
  markets: z.array(eligibilityDraftMarketSchema).min(1).max(eligibilitySectionMaxMarkets),
}).superRefine((values, ctx) => {
  normalizeUniqueMarkets(values.markets, ctx)
}).transform((values) => ({
  ...values,
  markets: [...values.markets].sort((left, right) => compareCodes(left.code, right.code)),
}))

export const eligibilityPolicySchema = z.strictObject({
  schemaVersion: z.literal(1),
  version: componentVersion,
  environment: deploymentEnvironment,
  evidenceClass: z.literal(eligibilityEvidenceClass),
  defaultDecision: z.literal(eligibilityDefaultDecision),
  markets: z.array(eligibilityMarketSchema).min(1).max(eligibilitySectionMaxMarkets),
}).superRefine((policy, ctx) => {
  normalizeUniqueMarkets(policy.markets, ctx)
}).transform((policy) => ({
  ...policy,
  markets: [...policy.markets].sort((left, right) => compareCodes(left.code, right.code)),
}))

const eligibilityQualificationMarketSchema = z.strictObject({
  code: canonicalMarketCode,
  minimumAgeYears: adultMinimumAgeSchema,
  statementVersion: componentVersion,
  statementDigest: sha256HexSchema,
})

function buildEligibilityQualificationSchema<EnvSchema extends z.ZodType<string>, SourceSchema extends z.ZodType<unknown>>(
  environment: EnvSchema,
  source: SourceSchema,
) {
  return z.strictObject({
    kind: z.literal('market-adult-eligibility'),
    id: componentVersion,
    environment,
    evidenceClass: z.literal(eligibilityEvidenceClass),
    status: z.enum(['current', 'revoked', 'superseded']),
    expiresAtMs: z.int().positive().optional(),
    markets: z.array(eligibilityQualificationMarketSchema).min(1).max(eligibilitySectionMaxMarkets),
    source,
  }).superRefine((record, ctx) => {
    normalizeUniqueMarkets(record.markets, ctx)
  }).transform((record) => ({
    ...record,
    markets: [...record.markets].sort((left, right) => compareCodes(left.code, right.code)),
  }))
}

export const eligibilityQualificationSchema = buildEligibilityQualificationSchema(
  deploymentEnvironment,
  z.literal('local-publication').optional(),
)

export const localEligibilityQualification = buildEligibilityQualificationSchema(
  z.enum(['test', 'development']),
  z.literal('local-publication'),
)

export type EligibilityMarket = z.output<typeof eligibilityMarketSchema>
export type EligibilityPolicy = z.output<typeof eligibilityPolicySchema>
export type EligibilityDraftValues = z.output<typeof eligibilityDraftValuesSchema>
export type EligibilityQualification = z.output<typeof eligibilityQualificationSchema>

type MarketComparable = Pick<EligibilityMarket, 'code' | 'minimumAgeYears' | 'statement' | 'qualification'>

export function sameEligibilityMarketContent(left: MarketComparable, right: MarketComparable) {
  return left.code === right.code &&
    left.minimumAgeYears === right.minimumAgeYears &&
    left.statement.version === right.statement.version &&
    left.statement.text === right.statement.text &&
    left.qualification === right.qualification
}

function sameEligibilitySharedFields(left: EligibilityPolicy, right: EligibilityPolicy) {
  return left.schemaVersion === right.schemaVersion &&
    left.environment === right.environment &&
    left.evidenceClass === right.evidenceClass &&
    left.defaultDecision === right.defaultDecision
}

export function sameEligibilityPolicyContent(left?: EligibilityPolicy, right?: EligibilityPolicy) {
  if (!left && !right) return true
  if (!left || !right) return false
  if (!sameEligibilitySharedFields(left, right) || left.markets.length !== right.markets.length) return false
  return left.markets.every((market, index) => sameEligibilityMarketContent(market, right.markets[index]))
}

export function versionEligibilityPolicy(
  candidate: EligibilityPolicy,
  previous: EligibilityPolicy | undefined,
  nextSectionVersion: string,
  nextMarketVersion: (marketCode: string) => string,
): EligibilityPolicy {
  if (previous && sameEligibilityPolicyContent(previous, candidate)) return previous
  const sharedUnchanged = previous !== undefined && sameEligibilitySharedFields(previous, candidate)
  const previousMarkets = new Map((previous?.markets ?? []).map((market) => [market.code, market]))
  return {
    ...candidate,
    version: nextSectionVersion,
    markets: candidate.markets.map((market) => {
      const prior = sharedUnchanged ? previousMarkets.get(market.code) : undefined
      const policyVersion = prior && sameEligibilityMarketContent(prior, market)
        ? prior.policyVersion : nextMarketVersion(market.code)
      return { ...market, policyVersion }
    }),
  }
}

export function rollbackEligibilityPolicy(
  target: EligibilityPolicy | undefined,
  current: EligibilityPolicy | undefined,
  nextSectionVersion: string,
  nextMarketVersion: (marketCode: string) => string,
): EligibilityPolicy | undefined {
  if (!target) return undefined
  if (current && sameEligibilityPolicyContent(current, target)) return current
  return versionEligibilityPolicy(target, current, nextSectionVersion, nextMarketVersion)
}
