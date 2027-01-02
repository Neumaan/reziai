import { z } from 'zod'

export const setupInput = z.strictObject({})
const policyVersion = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/)
export const verifiedAccount = z.strictObject({
  status: z.literal('verified'),
  accountId: z.uuid(),
  policyVersion,
})
export const sessionResult = z.discriminatedUnion('status', [
  verifiedAccount,
  z.strictObject({ status: z.literal('setup_required'), policyVersion }),
])
export const authError = z.strictObject({
  status: z.enum(['sign_in_required', 'session_expired', 'access_denied', 'enrollment_closed',
    'invalid_request', 'rate_limited', 'unavailable']),
  trace: z.uuid().optional(),
})

export const authIngress = Object.freeze({
  gateway: 'x-resume-auth-gateway',
  clientIp: 'x-resume-auth-client-ip',
  action: 'x-resume-auth-action',
  setup: 'setup',
  governance: 'governance',
  privacy: 'privacy',
  eligibility: 'eligibility',
  policy: 'policy',
  protected: 'protected',
  commerce: 'commerce',
  setupBodyLimit: 1024,
  privacyBodyLimit: 1024,
  eligibilityBodyLimit: 1024,
  policyBodyLimit: 1024,
  commerceBodyLimit: 1024,
})

export function clerkSessionCookie(header: string | null | undefined) {
  if (!header) return undefined
  const matches = header.split(';').map((part) => part.trim()).filter((part) => part.startsWith('__session='))
  if (matches.length !== 1) return undefined
  const value = matches[0].slice('__session='.length)
  return value.length <= 8192 && /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){2}$/.test(value) ? value : undefined
}
