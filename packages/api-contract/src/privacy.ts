import { oc } from '@orpc/contract'
import { z } from 'zod'
import { routes } from '@resume-studio/config/routes'

const policyVersion = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/)
const purpose = z.literal('optional-analytics')

export const consentGrantInput = z.strictObject({
  requestId: z.uuid(),
  purpose,
  decision: z.literal('granted'),
  expectedPolicyVersion: policyVersion,
})
export const consentWithdrawalInput = z.strictObject({
  requestId: z.uuid(),
  purpose,
  decision: z.literal('withdrawn'),
})
export const consentInput = z.discriminatedUnion('decision', [consentGrantInput, consentWithdrawalInput])
export type ConsentInput = z.output<typeof consentInput>

export const consentReceipt = z.strictObject({
  status: z.literal('recorded'),
  purpose,
  decision: z.enum(['granted', 'withdrawn']),
  policyVersion: policyVersion.nullable(),
  recordedAt: z.iso.datetime(),
})
export type ConsentReceipt = z.output<typeof consentReceipt>

export const privacyView = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('available'),
    policy: z.strictObject({
      version: policyVersion,
      notice: z.strictObject({ version: policyVersion, text: z.string() }),
      purposes: z.strictObject({
        'optional-analytics': z.strictObject({
          consent: z.literal('explicit-opt-in'),
          defaultDecision: z.literal('denied'),
          withdrawal: z.literal('immediate'),
          noticeVersion: policyVersion,
        }),
      }),
    }),
    consent: z.strictObject({
      status: z.enum(['granted', 'withdrawn', 'denied']),
      recordedAt: z.iso.datetime().optional(),
    }),
  }),
  z.strictObject({ status: z.literal('unavailable') }),
])
export type PrivacyView = z.output<typeof privacyView>

export const privacyError = z.strictObject({
  status: z.enum(['sign_in_required', 'session_expired', 'access_denied', 'enrollment_closed',
    'invalid_request', 'rate_limited', 'unavailable', 'stale_policy', 'idempotency_conflict']),
  trace: z.uuid().optional(),
})
export type PrivacyErrorBody = z.output<typeof privacyError>

export const privacyContract = {
  view: oc.route({ method: 'GET', path: routes.privacy }).output(privacyView),
  consent: oc.route({ method: 'POST', path: routes.privacyConsent }).input(consentInput).output(consentReceipt),
}
