import { z } from 'zod'
import { deploymentEnvironment } from './deployment.ts'
import { componentVersion } from './versions.ts'

const rate = z.strictObject({
  windowMs: z.int().min(1000).max(3_600_000),
  limit: z.int().min(1).max(10_000),
  concurrency: z.int().min(1).max(200),
})

const identityMetadata = {
  schemaVersion: z.literal(1),
  version: componentVersion,
  environment: deploymentEnvironment,
}

const storedRetry = z.strictObject({
  maxRetries: z.int().min(0).max(1),
  backoffMs: z.int().min(0).max(1000),
})

const storedValues = z.strictObject({
  enrollment: z.enum(['closed', 'restricted-verification']),
  clockSkewMs: z.int().min(0).max(5000),
  providerAttemptTimeoutMs: z.int().min(250).max(5000),
  authRequestDeadlineMs: z.int().min(500).max(10_000),
  maxSessionAgeMs: z.int().positive().max(86_400_000 * 365),
  maxProviderIdleMs: z.int().positive().optional(),
  retry: storedRetry,
  rates: z.strictObject({ ingress: rate, provider: rate, account: rate, provisioning: rate }),
})

export const identityDraftValuesSchema = storedValues.extend({
  clockSkewMs: storedValues.shape.clockSkewMs.default(5000),
  providerAttemptTimeoutMs: storedValues.shape.providerAttemptTimeoutMs.default(2000),
  authRequestDeadlineMs: storedValues.shape.authRequestDeadlineMs.default(3000),
  retry: storedRetry.extend({
    maxRetries: storedRetry.shape.maxRetries.default(0),
    backoffMs: storedRetry.shape.backoffMs.default(0),
  }).prefault({}),
})

type IdentityValues = z.output<typeof storedValues>

function checkIdentityPolicy(policy: IdentityValues & { environment: string }, ctx: z.RefinementCtx) {
  if (policy.environment === 'production' && policy.enrollment === 'restricted-verification') {
    ctx.addIssue({ code: 'custom', path: ['enrollment'], message: 'Verification enrollment requires a nonproduction environment' })
  }
  if (policy.maxProviderIdleMs !== undefined && policy.maxProviderIdleMs > policy.maxSessionAgeMs) {
    ctx.addIssue({ code: 'custom', path: ['maxProviderIdleMs'], message: 'Idle cap exceeds absolute cap' })
  }
  const { providerAttemptTimeoutMs, authRequestDeadlineMs, retry } = policy
  const providerBudget = providerAttemptTimeoutMs * (retry.maxRetries + 1) + retry.backoffMs * retry.maxRetries
  if (providerBudget >= authRequestDeadlineMs) {
    ctx.addIssue({ code: 'custom', path: ['retry'], message: 'Provider attempts must leave time for other request work' })
  }
}

export const identityPolicySchema = identityDraftValuesSchema.extend(identityMetadata).superRefine(checkIdentityPolicy)
export const storedIdentityPolicySchema = storedValues.extend(identityMetadata).superRefine(checkIdentityPolicy)

export type IdentityPolicy = z.output<typeof storedIdentityPolicySchema>
export type AuthRate = IdentityPolicy['rates'][keyof IdentityPolicy['rates']]
export const authProtocolLimits = Object.freeze({
  maxClockSkewMs: 5000,
  preAuthDeadlineMs: 5000,
  preAuthIngress: Object.freeze(rate.parse({ windowMs: 60_000, limit: 120, concurrency: 20 })),
})
export type IdentityPolicyDeployment = {
  environment: string
  providerMaxSessionAgeMs: number
  providerActivityQualified: boolean
}

export function identityPolicyMatchesDeployment(policy: IdentityPolicy, deployment: IdentityPolicyDeployment) {
  return policy.environment === deployment.environment && policy.maxSessionAgeMs <= deployment.providerMaxSessionAgeMs &&
    (policy.maxProviderIdleMs === undefined || deployment.providerActivityQualified)
}

export function readIdentityPolicy(input: unknown, deployment: IdentityPolicyDeployment) {
  const result = identityPolicySchema.safeParse(input)
  if (!result.success || !identityPolicyMatchesDeployment(result.data, deployment)) {
    throw new Error('Identity policy unavailable')
  }
  return result.data
}
