import { oc } from '@orpc/contract'
import { z } from 'zod'
import { routes } from '@resume-studio/config/routes'

const marketCode = z.string().min(2).max(32).regex(/^[A-Z0-9]{2,16}(?:-[A-Z0-9]{1,16})*$/)
const policyVersion = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/)
const evidenceClass = z.literal('self-attestation')

export const eligibilityAttestInput = z.strictObject({
  requestId: z.uuid(),
  action: z.literal('attest'),
  market: marketCode,
  expectedMarketPolicyVersion: policyVersion,
  expectedStatementVersion: policyVersion,
  confirm: z.literal(true),
})

export const eligibilityRevokeInput = z.strictObject({
  requestId: z.uuid(),
  action: z.literal('revoke'),
})

export const eligibilityInput = z.discriminatedUnion('action', [
  eligibilityAttestInput,
  eligibilityRevokeInput,
])
export type EligibilityInput = z.output<typeof eligibilityInput>

export const eligibilityReceipt = z.discriminatedUnion('decision', [
  z.strictObject({
    status: z.literal('recorded'),
    decision: z.literal('attested'),
    market: marketCode,
    evidenceClass,
    marketPolicyVersion: policyVersion,
    statementVersion: policyVersion,
    recordedAt: z.iso.datetime(),
  }),
  z.strictObject({
    status: z.literal('recorded'),
    decision: z.literal('revoked'),
    recordedAt: z.iso.datetime(),
  }),
])
export type EligibilityReceipt = z.output<typeof eligibilityReceipt>

export const projectedEligibilityMarket = z.strictObject({
  code: marketCode,
  marketPolicyVersion: policyVersion,
  minimumAgeYears: z.int().min(18).max(120),
  statement: z.strictObject({
    version: policyVersion,
    text: z.string(),
  }),
})
export type ProjectedEligibilityMarket = z.output<typeof projectedEligibilityMarket>

export const eligibilityView = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('eligible'),
    market: marketCode,
    marketPolicyVersion: policyVersion,
    evidenceClass,
    statementVersion: policyVersion,
    attestedAt: z.iso.datetime(),
  }),
  z.strictObject({
    status: z.literal('attestation_required'),
    markets: z.array(projectedEligibilityMarket),
  }),
  z.strictObject({
    status: z.literal('market_unavailable'),
    markets: z.array(projectedEligibilityMarket),
  }),
  z.strictObject({
    status: z.literal('policy_unavailable'),
  }),
])
export type EligibilityView = z.output<typeof eligibilityView>

export const eligibilityError = z.strictObject({
  status: z.enum([
    'sign_in_required',
    'session_expired',
    'access_denied',
    'enrollment_closed',
    'invalid_request',
    'rate_limited',
    'unavailable',
    'eligibility_required',
    'market_unavailable',
    'eligibility_unavailable',
    'stale_policy',
    'idempotency_conflict',
  ]),
  trace: z.uuid().optional(),
})
export type EligibilityErrorBody = z.output<typeof eligibilityError>

export const eligibilityContract = {
  view: oc.route({ method: 'GET', path: routes.eligibility }).output(eligibilityView),
  attestation: oc.route({ method: 'POST', path: routes.eligibilityAttestation }).input(eligibilityInput).output(eligibilityReceipt),
}
