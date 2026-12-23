import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readRuntime, verificationRuntimeFixture } from '../src/runtime.ts'
import type { RuntimeContext } from '../src/runtime.ts'
import { capabilityIds } from '../src/capabilities.ts'

const deployment = {
  environment: 'test',
  issuer: 'https://verified.clerk.accounts.dev',
  providerMaxSessionAgeMs: 3_600_000,
  providerActivityQualified: false,
  providerTokenLifetimeMs: 60_000,
} as const
export const fixture = verificationRuntimeFixture(deployment.environment)
export const context: RuntimeContext = {
  environment: deployment.environment,
  supportedCapabilities: capabilityIds,
  identityDeployment: deployment,
  qualifications: [{
    kind: 'identity-verification',
    id: 'identity-verification-profile.1',
    ...deployment,
    inviteOnly: true,
    status: 'current',
  }],
}
test('reads one scoped versioned verification snapshot without exposing private fields in presentation', () => {
  const effective = readRuntime(fixture, context)
  assert.equal(effective.identity?.policy.version, 'identity-verification.1')
  assert.equal(effective.identity?.restrictedEnrollment, true)
  assert.equal(effective.presentation.version, 'presentation.1')
  assert.deepEqual(Object.keys(effective.presentation).sort(), ['brand', 'schemaVersion', 'version'])
  assert.doesNotMatch(JSON.stringify(effective.presentation), /clerk|rates|enrollment|qualification/i)
})

test('continues to read a stored version 1 presentation and refuses unsupported schemas or implicit defaults', () => {
  const storedV1 = {
    schemaVersion: 1, environment: 'staging', source: {
      kind: 'published', publication: { id: '50299c6c-357c-46ef-812e-cdc1ff2a2a19', version: 2 },
      settings: { id: '4e31bc75-fd19-49fd-a6cb-a4ebf9ca61d8', version: 2 },
      catalog: { id: '10685fa0-dfe2-4e03-884b-121c717aa3b4', version: 1 },
    },
    policies: { presentation: { schemaVersion: 1, version: 'presentation.17', brand: {
      '--rs-brand-canvas': '#FFFEFB', '--rs-brand-primary': '#112D55',
      '--rs-brand-accent': '#DE3546', '--rs-brand-highlight': '#F2C65F',
    } } },
  }
  const storedContext = { environment: 'staging', supportedCapabilities: ['public.presentation'] } as const
  const available = readRuntime(JSON.parse(JSON.stringify(storedV1)), storedContext)
  assert.equal(available.presentation.version, 'presentation.17')
  assert.equal(available.presentation.brand['--rs-brand-primary'], '#112D55')
  assert.equal(available.identity, undefined)
  const { clockSkewMs, ...incomplete } = fixture.policies.identity.policy
  const { maxRetries, ...incompleteRetry } = fixture.policies.identity.policy.retry
  for (const invalid of [
    { ...storedV1, schemaVersion: 2 },
    { ...storedV1, source: { ...storedV1.source, catalog: undefined } },
    { ...storedV1, policies: { ...storedV1.policies, experimental: {} } },
  ]) {
    assert.throws(() => readRuntime(invalid, storedContext), /configuration unavailable/)
  }
  for (const policy of [incomplete, { ...fixture.policies.identity.policy, retry: incompleteRetry }]) {
    assert.throws(() => readRuntime({ ...fixture, policies: {
      ...fixture.policies, identity: { ...fixture.policies.identity, policy },
    } }, context), /configuration unavailable/)
  }
  assert.throws(() => readRuntime(fixture, storedContext), /configuration unavailable/)
  assert.throws(() => readRuntime({ ...fixture, environment: 'production',
    policies: { presentation: fixture.policies.presentation } },
  { ...context, environment: 'production' }), /configuration unavailable/)
})

test('fails closed on invalid nowMs and missing or mismatched identityDeployment metadata', () => {
  const published = {
    ...fixture,
    source: {
      kind: 'published' as const,
      publication: { id: '50299c6c-357c-46ef-812e-cdc1ff2a2a19', version: 1 },
      settings: { id: '4e31bc75-fd19-49fd-a6cb-a4ebf9ca61d8', version: 1 },
      catalog: { id: '10685fa0-dfe2-4e03-884b-121c717aa3b4', version: 1 },
    },
  }
  const evidence = { ...context.qualifications![0], source: 'local-publication' as const, expiresAtMs: 1000 }
  const local = { ...context, qualifications: [evidence] }
  assert.equal(readRuntime(published, { ...local, nowMs: 0 }).identity?.policy.version, 'identity-verification.1')
  assert.equal(readRuntime(published, { ...local, nowMs: 999 }).identity?.policy.version, 'identity-verification.1')
  assert.throws(() => readRuntime(published, { ...local, nowMs: 1000 }), /configuration unavailable/)
  for (const invalidNowMs of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
    assert.throws(() => readRuntime(published, { ...local, nowMs: invalidNowMs }), /configuration unavailable/)
  }
  assert.throws(() => readRuntime(published, {
    ...local,
    nowMs: 0,
    identityDeployment: { ...deployment, providerMaxSessionAgeMs: fixture.policies.identity.policy.maxSessionAgeMs - 1 },
    qualifications: [{ ...evidence, providerMaxSessionAgeMs: fixture.policies.identity.policy.maxSessionAgeMs - 1 }],
  }), /configuration unavailable/)
  assert.throws(() => readRuntime(published, {
    ...local,
    nowMs: 0,
    identityDeployment: undefined,
  }), /configuration unavailable/)
})

test('requires publication-scoped qualification and keeps hosted identity policy gated', () => {
  const published = {
    ...fixture,
    source: { kind: 'published' as const,
      publication: { id: '50299c6c-357c-46ef-812e-cdc1ff2a2a19', version: 1 },
      settings: { id: '4e31bc75-fd19-49fd-a6cb-a4ebf9ca61d8', version: 1 },
      catalog: { id: '10685fa0-dfe2-4e03-884b-121c717aa3b4', version: 1 },
    },
  }
  const evidence = { ...context.qualifications![0], source: 'local-publication' as const }
  const local = { ...context, qualifications: [evidence] }
  assert.throws(() => readRuntime(published, context), /configuration unavailable/)
  assert.throws(() => readRuntime(fixture, local), /configuration unavailable/)
  assert.deepEqual(readRuntime(published, local), readRuntime(fixture, context))
  assert.throws(() => readRuntime(published, { ...local, qualifications: [{ ...evidence, expiresAtMs: 1 }] }), /configuration unavailable/)
  for (const environment of ['staging', 'production'] as const) {
    const hosted = { ...published, environment, policies: { ...published.policies, identity: {
      ...published.policies.identity, policy: { ...published.policies.identity.policy, environment, enrollment: 'closed' },
    } } }
    assert.throws(() => readRuntime(hosted, { ...local, environment,
      qualifications: [{ ...evidence, environment }],
      identityDeployment: { ...deployment, environment },
    }), /configuration unavailable/)
  }
})
