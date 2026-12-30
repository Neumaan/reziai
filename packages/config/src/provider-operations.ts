import { z } from 'zod'

// Topic 7.8 §2.1. These ceilings constrain published policy. A missing
// projection leaves the provider capability unavailable.
export const providerOperationCeilings = {
  ingressSourcePerMinute: 60,
  ingressDeploymentPerMinute: 120,
  ingressConcurrent: 4,
  ingressDeadlineMs: 5_000,
  providerDeadlineMs: 10_000,
  providerConnectMs: 3_000,
  providerAttemptMs: 4_000,
  providerAttempts: 2,
  providerStartsPerSecond: 10,
  providerStartsPerMinute: 60,
  providerConcurrent: 2,
} as const

function limit(key: keyof typeof providerOperationCeilings) {
  return z.int().min(1).max(providerOperationCeilings[key])
}

export const providerOperationsSchema = z.strictObject({
  ingressSourcePerMinute: limit('ingressSourcePerMinute'),
  ingressDeploymentPerMinute: limit('ingressDeploymentPerMinute'),
  ingressConcurrent: limit('ingressConcurrent'),
  ingressDeadlineMs: limit('ingressDeadlineMs'),
  providerDeadlineMs: limit('providerDeadlineMs'),
  providerConnectMs: limit('providerConnectMs'),
  providerAttemptMs: limit('providerAttemptMs'),
  providerAttempts: limit('providerAttempts'),
  providerStartsPerSecond: limit('providerStartsPerSecond'),
  providerStartsPerMinute: limit('providerStartsPerMinute'),
  providerConcurrent: limit('providerConcurrent'),
})

export type ProviderOperations = z.output<typeof providerOperationsSchema>
