import { identityPolicySchema } from './auth-policy.ts'

export function identityVerificationFixture(environment: 'development' | 'test' | 'staging') {
  return identityPolicySchema.parse({
    schemaVersion: 1,
    version: 'identity-verification.1',
    environment,
    enrollment: 'restricted-verification',
    maxSessionAgeMs: 3_600_000,
    rates: {
      ingress: { limit: 30, windowMs: 10_000, concurrency: 8 },
      provider: { limit: 80, windowMs: 10_000, concurrency: 10 },
      account: { limit: 20, windowMs: 10_000, concurrency: 4 },
      provisioning: { limit: 5, windowMs: 60_000, concurrency: 2 },
    },
  })
}
