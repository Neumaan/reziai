import { z } from 'zod'
import { deploymentEnvironment } from './deployment.ts'
import { componentVersion } from './versions.ts'

export const eligibilitySectionMaxMarkets = 64
export const eligibilityMinAdultAge = 18
export const eligibilityMaxAdultAge = 120
export const eligibilityStatementBytes = 8 * 1024
export const eligibilityEvidenceClass = 'self-attestation' as const
export const eligibilityDefaultDecision = 'denied' as const

const encoder = new TextEncoder()
const marketCodePattern = /^[A-Z0-9]{2,16}(?:-[A-Z0-9]{1,16})*$/
const draftMarketCodePattern = /^[A-Za-z0-9]{2,16}(?:-[A-Za-z0-9]{1,16})*$/
const sha256Pattern = /^[0-9a-f]{64}$/

const sha256Constants = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function rotateRight(value: number, bits: number) {
  return (value >>> bits) | (value << (32 - bits))
}

// Pure ES2022 SHA-256 keeps packages/config dependency-free outside Zod and matches Node's UTF-8 digest.
export function eligibilityStatementDigest(text: string): string {
  const bytes = encoder.encode(text)
  const bitLength = BigInt(bytes.length) * 8n
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLength)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLength - 8, Number((bitLength >> 32n) & 0xffffffffn), false)
  view.setUint32(paddedLength - 4, Number(bitLength & 0xffffffffn), false)

  const state = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ])
  const words = new Uint32Array(64)

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) words[i] = view.getUint32(offset + i * 4, false)
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotateRight(words[i - 15], 7) ^ rotateRight(words[i - 15], 18) ^ (words[i - 15] >>> 3)
      const s1 = rotateRight(words[i - 2], 17) ^ rotateRight(words[i - 2], 19) ^ (words[i - 2] >>> 10)
      words[i] = (words[i - 16] + s0 + words[i - 7] + s1) >>> 0
    }
    let [a, b, c, d, e, f, g, h] = state
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + s1 + ch + sha256Constants[i] + words[i]) >>> 0
      const s0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (s0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    state[0] = (state[0] + a) >>> 0
    state[1] = (state[1] + b) >>> 0
    state[2] = (state[2] + c) >>> 0
    state[3] = (state[3] + d) >>> 0
    state[4] = (state[4] + e) >>> 0
    state[5] = (state[5] + f) >>> 0
    state[6] = (state[6] + g) >>> 0
    state[7] = (state[7] + h) >>> 0
  }

  return Array.from(state, (word) => word.toString(16).padStart(8, '0')).join('')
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

export const canonicalMarketCode = z.string().min(2).max(32).regex(marketCodePattern)
const draftMarketCode = z.string().trim().min(2).max(32).regex(draftMarketCodePattern)
  .transform((code) => code.toUpperCase())
export const adultMinimumAgeSchema = z.int().min(eligibilityMinAdultAge).max(eligibilityMaxAdultAge)
export const sha256HexSchema = z.string().regex(sha256Pattern)

const statementText = z.string().max(eligibilityStatementBytes).superRefine((text, ctx) => {
  if (!text.trim() || encoder.encode(text).byteLength > eligibilityStatementBytes) {
    ctx.addIssue({ code: 'custom', path: [], message: 'Statement text must be bounded plain text' })
  }
  if (/[<>]/.test(text) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
    ctx.addIssue({ code: 'custom', path: [], message: 'Statement text must not contain markup or control characters' })
  }
})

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
