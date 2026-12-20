import assert from 'node:assert/strict'
import { test } from 'node:test'
import { identityPolicySchema } from '../src/auth-policy.ts'
import { identityVerificationFixture } from '../src/auth-fixture.ts'

test('validates the single identity policy contract and preserves its approved technical defaults', () => {
  const policy = identityVerificationFixture('test')
  assert.equal(policy.clockSkewMs, 5000)
  assert.equal(policy.providerAttemptTimeoutMs, 2000)
  assert.equal(policy.authRequestDeadlineMs, 3000)
  assert.equal(policy.retry.maxRetries, 0)
  assert.throws(() => identityPolicySchema.parse({ ...policy, retry: { maxRetries: 1, backoffMs: 100 } }))
  assert.throws(() => identityPolicySchema.parse({ ...policy, environment: 'production' }))
  assert.throws(() => identityPolicySchema.parse({ ...policy, maxProviderIdleMs: policy.maxSessionAgeMs + 1 }))
  assert.throws(() => identityPolicySchema.parse({ ...policy, checkout: 'enabled' }))
})
