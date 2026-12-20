import assert from 'node:assert/strict'
import { test } from 'node:test'
import { privacyPolicySchema } from '../src/privacy-policy.ts'
import { admitOptionalAnalytics, telemetryMetadataSchema } from '../src/privacy.ts'
import { decodeRuntime, readRuntime, verificationRuntimeContext, verificationRuntimeFixture } from '../src/runtime.ts'
import type { RuntimeContext } from '../src/runtime.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from './privacy-fixture.ts'

const deployment = {
  environment: 'test' as const,
  issuer: 'https://verification.clerk.accounts.dev',
  providerMaxSessionAgeMs: 3_600_000,
  providerActivityQualified: false,
  providerTokenLifetimeMs: 60_000,
}
const baseRuntime = verificationRuntimeContext(deployment)
const privacy = privacyPolicyFixture('test')
const fixture = { ...verificationRuntimeFixture('test'), policies: {
  ...verificationRuntimeFixture('test').policies, privacy,
} }
const privacyContext: RuntimeContext = {
  ...baseRuntime,
  privacyQualifications: [privacyQualificationFixture('test')],
}

test('parses the strict privacy section and rejects defaults, markup and unknown purposes', () => {
  assert.deepEqual(privacyPolicySchema.parse(privacy), privacy)
  const valid = {
    schemaVersion: 1, version: 'privacy.2', environment: 'test',
    notice: { version: 'synthetic-notice.2', text: 'SYNTHETIC TEST NOTICE - revised' },
    purposes: { 'optional-analytics': { consent: 'explicit-opt-in', defaultDecision: 'denied',
      withdrawal: 'immediate', noticeVersion: 'synthetic-notice.2' } },
  }
  assert.equal(privacyPolicySchema.parse(valid).version, 'privacy.2')
  const invalid = [
    { ...valid, extra: true },
    { ...valid, environment: 'production' , policies: undefined },
    { ...valid, notice: { ...valid.notice, text: '<script>alert(1)</script>' } },
    { ...valid, notice: { ...valid.notice, text: '<b>notice</b>' } },
    { ...valid, notice: { ...valid.notice, text: '   ' } },
    { ...valid, notice: { ...valid.notice, text: 'line\u0000break' } },
    { ...valid, notice: { ...valid.notice, text: 'x'.repeat(16 * 1024 + 1) } },
    { ...valid, notice: { ...valid.notice, version: 'Bad Version' } },
    { ...valid, notice: { version: valid.notice.version } },
    { ...valid, purposes: { ...valid.purposes, 'hosted-ai': valid.purposes['optional-analytics'] } },
    { ...valid, purposes: { 'optional-analytics': { ...valid.purposes['optional-analytics'], defaultDecision: 'granted' } } },
    { ...valid, purposes: { 'optional-analytics': { ...valid.purposes['optional-analytics'], consent: 'implicit' } } },
    { ...valid, purposes: { 'optional-analytics': { ...valid.purposes['optional-analytics'], withdrawal: 'deferred' } } },
    { ...valid, purposes: { 'optional-analytics': { ...valid.purposes['optional-analytics'], noticeVersion: 'synthetic-notice.1' } } },
    { ...valid, purposes: { 'optional-analytics': { ...valid.purposes['optional-analytics'], extra: 'marketing' } } },
  ]
  for (const candidate of invalid) {
    assert.equal(privacyPolicySchema.safeParse(candidate).success, false, JSON.stringify(candidate))
  }
})

test('projects privacy only through an available qualified server capability', () => {
  const available = readRuntime(fixture, privacyContext)
  assert.deepEqual(available.privacy, privacy)
  assert.equal('privacy' in available.presentation, false)
  assert.equal(readRuntime(fixture, { ...privacyContext, privacyQualifications: [] }).privacy, undefined)
  const legacy = readRuntime(verificationRuntimeFixture('test'), privacyContext)
  assert.equal(legacy.privacy, undefined)
  const unqualified = readRuntime(fixture, { ...privacyContext, privacyQualifications: undefined })
  assert.equal(unqualified.identity?.policy.version, 'identity-verification.1')
  assert.equal(unqualified.privacy, undefined)
  for (const evidence of [
    { ...privacyQualificationFixture('test'), status: 'revoked' as const },
    { ...privacyQualificationFixture('test'), status: 'superseded' as const },
    { ...privacyQualificationFixture('test'), expiresAtMs: 10 },
    { ...privacyQualificationFixture('test'), environment: 'development' as const },
    { ...privacyQualificationFixture('test'), source: 'local-publication' as const },
    { ...privacyQualificationFixture('test'), kind: 'future-kind' },
  ]) {
    const projection = readRuntime(fixture, { ...privacyContext, nowMs: 10,
      privacyQualifications: [evidence as never] })
    assert.equal(projection.privacy, undefined)
    assert.equal(projection.identity?.policy.version, 'identity-verification.1')
  }
  assert.equal(readRuntime(fixture, { ...privacyContext,
    supportedCapabilities: privacyContext.supportedCapabilities.filter((id) => id !== 'privacy.controls'),
  }).privacy, undefined)
  const published = { ...fixture, source: { kind: 'published' as const,
    publication: { id: '50299c6c-357c-46ef-812e-cdc1ff2a2a19', version: 1 },
    settings: { id: '4e31bc75-fd19-49fd-a6cb-a4ebf9ca61d8', version: 1 },
    catalog: { id: '10685fa0-dfe2-4e03-884b-121c717aa3b4', version: 1 },
  } }
  const publishedContext = { ...privacyContext,
    qualifications: [{ ...privacyContext.qualifications![0], source: 'local-publication' as const }],
    privacyQualifications: [privacyQualificationFixture('test', 'local-publication')],
  }
  assert.deepEqual(readRuntime(published, publishedContext), readRuntime(fixture, privacyContext))
  const stagingContext: RuntimeContext = { ...privacyContext, environment: 'staging',
    identityDeployment: { ...deployment, environment: 'staging' },
    qualifications: [{ ...privacyContext.qualifications![0], environment: 'staging' }],
    privacyQualifications: [{ kind: 'privacy-controls', id: 'privacy-controls.1', environment: 'staging', status: 'current' }],
  }
  assert.equal(readRuntime({ ...fixture, environment: 'staging', policies: {
    ...fixture.policies, identity: { ...fixture.policies.identity, policy: {
      ...fixture.policies.identity!.policy, environment: 'staging', enrollment: 'closed' as const,
    } }, privacy: privacyPolicyFixture('staging'),
  } }, stagingContext).privacy, undefined)
})

test('isolates missing or malformed privacy on reads without weakening strict decoding', () => {
  const malformed = { ...fixture, policies: { ...fixture.policies, privacy: { ...privacy, notice: { ...privacy.notice, text: '<script>alert(1)</script>' } } } }
  assert.equal(decodeRuntime(malformed).success, false)
  const readable = readRuntime(malformed, privacyContext)
  assert.equal(readable.privacy, undefined)
  assert.equal(readable.identity?.policy.version, 'identity-verification.1')
  const foreign = { ...fixture, policies: { ...fixture.policies, privacy: privacyPolicyFixture('development') } }
  assert.equal(decodeRuntime(foreign).success, false)
  assert.equal(readRuntime(foreign, privacyContext).privacy, undefined)
  const missing = { ...fixture, policies: { ...fixture.policies, privacy: undefined } }
  assert.equal(readRuntime(missing, privacyContext).privacy, undefined)
  assert.equal(readRuntime(missing, privacyContext).identity?.policy.version, 'identity-verification.1')
})

test('admits optional analytics per operation only with current granted consent and safe metadata', () => {
  const metadata = { surface: 'workspace', outcome: 'completed', count: 100, durationMs: 600_000 }
  const candidate = { purpose: 'optional-analytics', metadata }
  const state = { policyAvailable: true, policyVersion: 'privacy.1',
    latestConsent: { decision: 'granted' as const, policyVersion: 'privacy.1' } }
  assert.deepEqual(admitOptionalAnalytics(candidate, state), {
    admitted: true, purpose: 'optional-analytics', policyVersion: 'privacy.1', metadata,
  })
  assert.equal(admitOptionalAnalytics({ purpose: 'optional-analytics', metadata: {
    surface: 'checker', outcome: 'unavailable',
  } }, state).admitted, true)
  for (const denied of [
    admitOptionalAnalytics(candidate, { ...state, latestConsent: null }),
    admitOptionalAnalytics(candidate, { ...state, latestConsent: { decision: 'withdrawn', policyVersion: null } }),
    admitOptionalAnalytics(candidate, { ...state, latestConsent: { decision: 'granted', policyVersion: 'privacy.0' } }),
    admitOptionalAnalytics(candidate, { ...state, policyAvailable: false }),
    admitOptionalAnalytics(candidate, { ...state, policyVersion: null }),
    admitOptionalAnalytics(candidate, { ...state, policyVersion: 'Bad Version' }),
  ]) {
    assert.equal(denied.admitted, false)
  }
  const prohibited = [
    { purpose: 'optional-analytics', metadata: { surface: 'workspace', outcome: 'completed', text: 'candidate@example.com' } },
    { purpose: 'optional-analytics', metadata: { surface: 'workspace', outcome: 'completed', prompt: 'my resume' } },
    { purpose: 'optional-analytics', metadata: { surface: 'workspace', outcome: 'completed', count: 0 } },
    { purpose: 'optional-analytics', metadata: { surface: 'workspace', outcome: 'completed', count: 101 } },
    { purpose: 'optional-analytics', metadata: { surface: 'workspace', outcome: 'completed', count: 1.5 } },
    { purpose: 'optional-analytics', metadata: { surface: 'workspace', outcome: 'completed', durationMs: -1 } },
    { purpose: 'optional-analytics', metadata: { surface: 'workspace', outcome: 'completed', durationMs: 600_001 } },
    { purpose: 'optional-analytics', metadata: { surface: 'workspace', outcome: 'completed', tags: ['x'] } },
    { purpose: 'optional-analytics', metadata: { surface: 'workspace', outcome: 'completed', nested: { value: 1 } } },
    { purpose: 'optional-analytics', metadata: { surface: 'workspace', outcome: 'completed', optional: null } },
    { purpose: 'optional-analytics', metadata: { surface: 'workspace', outcome: 'private-token' } },
    { purpose: 'optional-analytics', metadata: { surface: 'https://example.com', outcome: 'completed' } },
    { purpose: 'optional-analytics', metadata: { outcome: 'completed' } },
    { purpose: 'optional-analytics', metadata: { surface: 'workspace' } },
    { purpose: 'optional-analytics', metadata: { surface: 'workspace', outcome: 'completed', ...JSON.parse('{"__proto__":{"polluted":true}}') } },
    { purpose: 'hosted-ai', metadata },
    { purpose: 'optional-analytics', metadata, extra: 'resume text' },
    { purpose: 'optional-analytics', metadata: { surface: 'workspace', outcome: 'completed', count: '10' } },
  ]
  for (const invalid of prohibited) {
    assert.equal(admitOptionalAnalytics(invalid, state).admitted, false, JSON.stringify(invalid))
  }
  assert.equal(telemetryMetadataSchema.safeParse({ surface: 'workspace', outcome: 'failed' }).success, true)
})
