import { oc } from '@orpc/contract'
import { z } from 'zod'
import {
  publicLegalContractualProjectionSchema, publicLegalNoticeProjectionSchema,
} from '@resume-studio/config/projection'
import { routes } from '@resume-studio/config/routes'
import { componentVersion } from '@resume-studio/config/versions'

const canonicalMarketCode = z.string().min(2).max(32).regex(/^[A-Z0-9]{2,16}(?:-[A-Z0-9]{1,16})*$/)
const digestSha256 = z.string().regex(/^[0-9a-f]{64}$/)

export const policySourceContext = z.enum(['checkout_gate', 'settings', 'reacceptance_notice'])
export type PolicySourceContext = z.output<typeof policySourceContext>

export const policyQueryInput = z.strictObject({
  market: canonicalMarketCode.optional(),
  offerId: componentVersion.optional(),
})
export type PolicyQueryInput = z.output<typeof policyQueryInput>

export const policyAcceptanceInput = z.strictObject({
  requestId: z.uuid(),
  expectedContractualVersion: componentVersion,
  expectedBundleDigest: digestSha256,
  market: canonicalMarketCode.optional(),
  offerId: componentVersion.optional(),
  sourceContext: policySourceContext,
})
export type PolicyAcceptanceInput = z.output<typeof policyAcceptanceInput>

export const policyDocumentVersions = z.strictObject({
  'terms-of-service': z.strictObject({ version: componentVersion, digestSha256 }),
  'refund-pass-terms': z.strictObject({ version: componentVersion, digestSha256 }),
})

export const policyAcceptanceSummary = z.strictObject({
  acceptanceId: z.uuid(),
  sourceContext: policySourceContext,
  sectionVersion: componentVersion,
  contractualVersion: componentVersion,
  materialVersion: componentVersion,
  bundleDigestSha256: digestSha256,
  documentVersions: policyDocumentVersions,
  noticeDocumentVersion: componentVersion.nullable(),
  noticeDigestSha256: digestSha256.nullable(),
  acceptedMarket: canonicalMarketCode.nullable(),
  acceptedOfferId: componentVersion.nullable(),
  acceptedAt: z.iso.datetime(),
})
export type PolicyAcceptanceSummary = z.output<typeof policyAcceptanceSummary>

export const policyAcceptanceReceipt = z.strictObject({
  status: z.literal('recorded'),
  decision: z.literal('accepted'),
  acceptanceId: z.uuid(),
  sourceContext: policySourceContext,
  sectionVersion: componentVersion,
  contractualVersion: componentVersion,
  materialVersion: componentVersion,
  bundleDigestSha256: digestSha256,
  documentVersions: policyDocumentVersions,
  noticeDocumentVersion: componentVersion.nullable(),
  noticeDigestSha256: digestSha256.nullable(),
  acceptedMarket: canonicalMarketCode.nullable(),
  acceptedOfferId: componentVersion.nullable(),
  acceptedAt: z.iso.datetime(),
})
export type PolicyAcceptanceReceipt = z.output<typeof policyAcceptanceReceipt>

export const policyView = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('available'),
    acceptanceStatus: z.enum(['accepted_current', 'acceptance_required', 'stale_version', 'scope_mismatch']),
    appliesToClarification: z.boolean(),
    requestedScopeSupported: z.boolean(),
    purchasedTermsPreserved: z.boolean(),
    policy: z.strictObject({
      policyVersion: componentVersion,
      notice: publicLegalNoticeProjectionSchema,
      contractual: publicLegalContractualProjectionSchema,
    }),
    latestAcceptance: policyAcceptanceSummary.nullable(),
  }),
  z.strictObject({
    status: z.literal('unavailable'),
  }),
])
export type PolicyView = z.output<typeof policyView>

export const policyError = z.strictObject({
  status: z.enum([
    'sign_in_required',
    'session_expired',
    'access_denied',
    'enrollment_closed',
    'invalid_request',
    'rate_limited',
    'unavailable',
    'stale_policy',
    'idempotency_conflict',
    'scope_unavailable',
    'scope_mismatch',
    'acceptance_required',
    'eligibility_required',
    'market_unavailable',
    'policy_unavailable',
  ]),
  trace: z.uuid().optional(),
})
export type PolicyErrorBody = z.output<typeof policyError>

export const policyContract = {
  view: oc.route({ method: 'GET', path: routes.policy }).output(policyView),
  acceptance: oc.route({ method: 'POST', path: routes.policyAcceptance }).input(policyAcceptanceInput).output(policyAcceptanceReceipt),
}
