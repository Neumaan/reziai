import assert from 'node:assert/strict'
import { test } from 'node:test'
import { foundationPresentation } from '../src/presentation.ts'
import { validateDraft } from '../src/draft.ts'
import { readRuntime, verificationRuntimeContext, verificationRuntimeFixture } from '../src/runtime.ts'
import { capabilityIds } from '../src/capabilities.ts'

const fixture = verificationRuntimeFixture('test')
const runtime = verificationRuntimeContext({
  environment: 'test',
  issuer: 'https://verification.clerk.accounts.dev',
  providerMaxSessionAgeMs: 3_600_000,
  providerActivityQualified: false,
  providerTokenLifetimeMs: 60_000,
})
const context = { base: fixture, runtime, allowedSections: ['identity', 'presentation'] as const }
const { schemaVersion, version, environment, ...effective } = fixture.policies.identity.policy
const { providerAttemptTimeoutMs, clockSkewMs, authRequestDeadlineMs, retry, ...authored } = effective
const base = {
  schemaVersion: 1,
  expectedActivePublication: fixture.source,
  reason: ' Try a tighter verification budget and update the highlight ',
}
const changes = [
  { section: 'identity', values: { ...authored, providerAttemptTimeoutMs: 1600 } },
  { section: 'presentation', values: { ...foundationPresentation.brand, '--rs-brand-highlight': '#f8cc70' } },
]

test('normalizes an authorized review deterministically, reports affected scopes, and leaves the base unchanged', () => {
  const propose = (edits: unknown) => validateDraft(JSON.stringify({ ...base, changes: edits }), context)
  const result = propose(changes)
  assert.equal(result.status, 'valid')
  if (result.status !== 'valid') assert.fail(JSON.stringify(result))
  assert.deepEqual(result, propose([
    { ...changes[1], values: { ...changes[1].values, '--rs-brand-highlight': '#F8CC70' } },
    { ...changes[0], values: { ...changes[0].values, clockSkewMs: 5000, authRequestDeadlineMs: 3000,
      retry: { backoffMs: 0, maxRetries: 0 } } },
  ]))
  assert.equal(result.candidate.identity?.policy.providerAttemptTimeoutMs, 1600)
  assert.equal(result.candidate.presentation.brand['--rs-brand-highlight'], '#F8CC70')
  assert.deepEqual(result.effects.map(({ section, scope }) => [section, scope]), [['presentation', 'public'], ['identity', 'server']])
  assert.deepEqual(runtime.supportedCapabilities.slice().sort(),
    capabilityIds.filter((id) => id !== 'commerce.seller-routes' && id !== 'commerce.offers').sort())
  assert.equal(readRuntime(fixture, runtime).identity?.policy.providerAttemptTimeoutMs, 2000)
  assert.equal(readRuntime(fixture, runtime).presentation.version, 'presentation.1')
})

function review(input: unknown, overrides: Partial<typeof context> = {}) {
  return validateDraft(JSON.stringify(input), { ...context, ...overrides })
}

test('separates missing current context, stale bases, no-ops, and unauthorized policy sections', () => {
  const proposal = { ...base, changes }
  for (const [result, status, code] of [
    [review(proposal, { base: undefined as never }), 'unavailable', 'current_context_unavailable'],
    [review({ ...proposal, expectedActivePublication: { ...fixture.source, id: 'obsolete.1' } }), 'stale', 'stale_base'],
    [review({ ...proposal, changes: [{ section: 'identity', values: authored }] }), 'invalid', 'no_change'],
    [review(proposal, { allowedSections: ['presentation'] }), 'invalid', 'restricted_change'],
    [review({ ...proposal, changes: [changes[0], changes[0]] }), 'invalid', 'policy_conflict'],
    [review({ ...proposal, schemaVersion: 2 }), 'invalid', 'unsupported_schema'],
  ] as const) {
    assert.equal(result.status, status)
    if (result.status === 'valid') assert.fail('operation should be blocked')
    assert.equal(result.findings[0].code, code)
  }
})

test('rejects unsafe draft content with deterministic redacted findings', () => {
  const inputs = [
    { value: { ...base, changes, capabilityIds: ['deferred.auto-apply'] }, code: 'unknown_field' },
    { value: { ...base, changes, currentOwner: 'private-owner', secret: 'private-secret', pause: false }, code: 'unknown_field' },
    { value: { ...base, changes: [{ section: 'identity', values: {
      ...authored, rates: { ...authored.rates, provider: { ...authored.rates.provider, 'private-key-name': 'private-secret' } },
    } }] }, code: 'unknown_field' },
    { value: { ...base, changes: [{ ...changes[0], values: { ...authored, providerAttemptTimeoutMs: 0 } }] }, code: 'unsafe_bound' },
    { value: { ...base, changes: [{ ...changes[0], values: { ...authored, providerAttemptTimeoutMs: 'private-secret' } }] }, code: 'invalid_type' },
    { value: { ...base, changes: [{ ...changes[0], values: { ...authored, retry: { maxRetries: 1 } } }] }, code: 'policy_conflict' },
    { value: { ...base, changes: [{ ...changes[1], values: {
      ...foundationPresentation.brand, '--rs-brand-primary': '#FFFFFF',
    } }] }, code: 'projection_invalid' },
    { value: { ...base, reason: 'é'.repeat(40_000), changes }, code: 'unsafe_bound' },
  ]
  for (const { value, code } of inputs) {
    const result = review(value)
    assert.equal(result.status, 'invalid')
    if (result.status === 'valid') assert.fail('draft should be invalid')
    assert.ok(result.findings.some((finding) => finding.code === code), JSON.stringify(result))
    assert.doesNotMatch(JSON.stringify(result), /private-|deferred\.auto/)
    assert.deepEqual(result, review(value))
  }
  const poison = '{"schemaVersion":1,"expectedActivePublication":{"kind":"fixture","id":"runtime-verification.1"},"reason":"Test","changes":[{"section":"identity","values":{"__proto__":{"secret":"private-secret"}}}]}'
  assert.equal(validateDraft(poison, context).status, 'invalid')
})

test('checks trusted deployment facts, eligibility, and dependency closure for the affected capabilities', () => {
  const proposal = { ...base, changes }
  const evidence = runtime.qualifications![0]
  const cases = [
    { runtime: { ...runtime, supportedCapabilities: ['public.presentation', 'identity.restricted-enrollment'] },
      code: 'dependency_unavailable' },
    { runtime: { ...runtime, supportedCapabilities: ['public.presentation', 'identity.session'] }, code: 'deployment_mismatch' },
    { runtime: { ...runtime, qualifications: [] }, code: 'qualification_missing' },
    { runtime: { ...runtime, qualifications: undefined }, code: 'current_context_unavailable' },
    { runtime: { ...runtime, qualifications: [{ ...evidence, status: 'revoked' }] }, code: 'qualification_stale' },
    { runtime: { ...runtime, qualifications: [{ ...evidence, expiresAtMs: 10 }], nowMs: 10 }, code: 'qualification_stale' },
    { runtime: { ...runtime, qualifications: [{ ...evidence, environment: 'staging' }] }, code: 'deployment_mismatch' },
    { runtime: { ...runtime, qualifications: [{ ...evidence, inviteOnly: false }] }, code: 'deployment_mismatch' },
    { runtime: { ...runtime, qualifications: [{ ...evidence, issuer: 'https://different.clerk.accounts.dev' }] },
      code: 'deployment_mismatch' },
    { runtime: { ...runtime, qualifications: [{ ...evidence, kind: 'future-kind' }] }, code: 'qualification_missing' },
  ] as const
  for (const testCase of cases) {
    const result = review(proposal, { runtime: testCase.runtime as typeof runtime })
    assert.notEqual(result.status, 'valid')
    if (result.status === 'valid') assert.fail('capability should be unavailable')
    assert.ok(result.findings.some((finding) => finding.code === testCase.code), JSON.stringify(result))
    assert.doesNotMatch(JSON.stringify(result), /clerk\.accounts\.dev/)
  }
  const close = review({ ...base, changes: [{ section: 'identity', values: { ...authored, enrollment: 'closed' } }] })
  assert.equal(close.status, 'valid')
  if (close.status !== 'valid') assert.fail()
  assert.ok(close.effects[0].capabilities.includes('identity.restricted-enrollment'))
})

test('accepts the transport limit and rejects oversized or overly large change lists before section validation', () => {
  const proposal = JSON.stringify({ ...base, changes })
  const inputAtLimit = proposal.padEnd(65_536)
  assert.equal(validateDraft(inputAtLimit, context).status, 'valid')
  assert.equal(validateDraft(inputAtLimit + ' ', context).status, 'invalid')
  const result = review({ ...base, changes: Array.from({ length: 10_000 }, () => null) })
  assert.equal(result.status, 'invalid')
  if (result.status === 'valid') assert.fail()
  assert.deepEqual(result.findings.map(({ code, path }) => [code, path]), [['unsafe_bound', 'changes']])
})

test('validates privacy drafts strictly, versions changed content and requires qualification', async () => {
  const { versionDraftPolicies } = await import('../src/draft.ts')
  const { privacyPolicyFixture, privacyQualificationFixture } = await import('./privacy-fixture.ts')
  const policy = privacyPolicyFixture('test')
  const privacyFixture = { ...fixture, policies: { ...fixture.policies, privacy: policy } }
  const privacyRuntime = { ...runtime, privacyQualifications: [privacyQualificationFixture('test')] }
  const privacyBase = {
    schemaVersion: 1,
    expectedActivePublication: privacyFixture.source,
    reason: 'Review synthetic privacy notice fixture',
    changes: [{ section: 'privacy', values: {
      notice: { version: 'synthetic-notice.2', text: 'SYNTHETIC TEST NOTICE - updated fixture' },
      purposes: { 'optional-analytics': { consent: 'explicit-opt-in', defaultDecision: 'denied',
        withdrawal: 'immediate', noticeVersion: 'synthetic-notice.2' } },
    } }],
  }
  const context = { base: privacyFixture, runtime: privacyRuntime, allowedSections: ['privacy'] as const }
  const valid = validateDraft(JSON.stringify(privacyBase), context)
  assert.equal(valid.status, 'valid')
  if (valid.status !== 'valid') assert.fail(JSON.stringify(valid))
  assert.deepEqual(valid.effects, [{ section: 'privacy', scope: 'server', capabilities: ['privacy.controls'] }])
  assert.equal(valid.candidate.privacy?.notice.version, 'synthetic-notice.2')
  const versioned = versionDraftPolicies(valid.candidate, privacyFixture.policies, valid.effects, 'privacy.2')
  assert.equal(versioned.privacy?.version, 'privacy.2')
  assert.equal(versioned.notice, undefined)
  assert.equal(versioned.presentation.version, 'presentation.1')
  assert.deepEqual(readRuntime(privacyFixture, privacyRuntime), {
    presentation: fixture.policies.presentation, identity: { policy: fixture.policies.identity.policy,
      restrictedEnrollment: true }, privacy: policy,
  })
  const cases = [
    [validateDraft(JSON.stringify(privacyBase), { ...context, allowedSections: ['presentation'] }), 'invalid', 'restricted_change'],
    [validateDraft(JSON.stringify({ ...privacyBase, changes: [{ ...privacyBase.changes[0], values: { ...policy,
      schemaVersion: undefined, version: undefined, environment: undefined } }] }), context), 'invalid', 'no_change'],
    [validateDraft(JSON.stringify({ ...privacyBase, changes: [{ section: 'privacy', values: {
      ...privacyBase.changes[0].values, notice: { version: 'synthetic-notice.2', text: '<b>markup</b>' },
    } }] }), context), 'invalid', 'policy_conflict'],
    [validateDraft(JSON.stringify({ ...privacyBase, changes: [{ section: 'privacy', values: {
      ...privacyBase.changes[0].values, purposes: { 'optional-analytics': {
        consent: 'explicit-opt-in', defaultDecision: 'denied', withdrawal: 'immediate', noticeVersion: 'synthetic-notice.1',
      } },
    } }] }), context), 'invalid', 'policy_conflict'],
    [validateDraft(JSON.stringify(privacyBase), { ...context, runtime: { ...privacyRuntime, privacyQualifications: [] } }),
      'invalid', 'qualification_missing'],
    [validateDraft(JSON.stringify(privacyBase), { ...context, runtime: { ...privacyRuntime, privacyQualifications: undefined } }),
      'invalid', 'qualification_missing'],
    [validateDraft(JSON.stringify(privacyBase), { ...context, runtime: {
      ...privacyRuntime, privacyQualifications: [{ ...privacyQualificationFixture('test'), status: 'revoked' as const }],
    } }), 'invalid', 'qualification_stale'],
    [validateDraft(JSON.stringify(privacyBase), { ...context, runtime: {
      ...privacyRuntime, supportedCapabilities: runtime.supportedCapabilities.filter((id) => id !== 'privacy.controls'),
    } }), 'invalid', 'deployment_mismatch'],
    [validateDraft(JSON.stringify(privacyBase), { ...context, runtime: {
      ...privacyRuntime, supportedCapabilities: runtime.supportedCapabilities.filter((id) => id !== 'identity.session'),
    } }), 'invalid', 'dependency_unavailable'],
    [validateDraft(JSON.stringify({ ...privacyBase, changes: [{ ...privacyBase.changes[0], values: {
      ...privacyBase.changes[0].values, extra: 'secret' } }] }), context), 'invalid', 'unknown_field'],
  ] as const
  for (const [result, status, code] of cases) {
    assert.equal(result.status, status)
    if (result.status === 'valid') assert.fail('privacy draft should fail')
    assert.ok(result.findings.some(({ code: findingCode }) => findingCode === code), JSON.stringify(result))
    assert.doesNotMatch(JSON.stringify(result), /synthetic-notice|markup|secret/)
  }
  const added = validateDraft(JSON.stringify({ ...privacyBase, changes: [{ ...privacyBase.changes[0], values: {
    notice: policy.notice, purposes: policy.purposes,
  } }] }), { ...context, base: fixture })
  assert.equal(added.status, 'valid')
  if (added.status === 'valid') assert.deepEqual(added.candidate.privacy, { ...policy, version: 'draft-preview.1' })
})

test('F-08 draft validator preserves array indices in findings and uses canonical comparison for unchanged()', async () => {
  const { eligibilityPolicyFixture, eligibilityQualificationRecordFixture, syntheticMarketA, syntheticMarketB,
    syntheticStatementTextA, syntheticStatementTextB } = await import('./eligibility-fixture.ts')
  const eligPolicy = eligibilityPolicyFixture('test', {
    markets: [
      { code: syntheticMarketA, minimumAgeYears: 18, statement: { version: 'stmt-a.1', text: syntheticStatementTextA }, qualification: 'qual-a.1' },
      { code: syntheticMarketB, minimumAgeYears: 21, statement: { version: 'stmt-b.1', text: syntheticStatementTextB }, qualification: 'qual-b.1' },
    ],
  })
  const eligFixture = { ...fixture, policies: { ...fixture.policies, eligibility: eligPolicy } }
  const eligRuntime = {
    ...runtime,
    eligibilityQualifications: [
      eligibilityQualificationRecordFixture({
        id: 'qual-a.1',
        markets: [{ code: syntheticMarketA, minimumAgeYears: 18, statementVersion: 'stmt-a.1', statementText: syntheticStatementTextA }],
      }),
      eligibilityQualificationRecordFixture({
        id: 'qual-b.1',
        markets: [{ code: syntheticMarketB, minimumAgeYears: 21, statementVersion: 'stmt-b.1', statementText: syntheticStatementTextB }],
      }),
    ],
  }
  const eligCtx = { base: eligFixture, runtime: eligRuntime, allowedSections: ['eligibility'] as const }

  // Invalid nested market field at index 1 MUST report index 1 cleanly in path
  const badMarket = validateDraft(JSON.stringify({
    schemaVersion: 1,
    expectedActivePublication: eligFixture.source,
    reason: 'Check array path index preservation',
    changes: [{
      section: 'eligibility',
      values: {
        evidenceClass: 'self-attestation',
        defaultDecision: 'denied',
        markets: [
          { code: syntheticMarketA, minimumAgeYears: 18, statement: { version: 'stmt-a.1', text: syntheticStatementTextA }, qualification: 'qual-a.1' },
          { code: syntheticMarketB, minimumAgeYears: 12, statement: { version: 'stmt-b.1', text: syntheticStatementTextB }, qualification: 'qual-b.1' },
        ],
      },
    }],
  }), eligCtx)
  assert.equal(badMarket.status, 'invalid')
  if (badMarket.status !== 'invalid') assert.fail()
  assert.ok(badMarket.findings.some(({ path }) => path === 'eligibility.markets.1.minimumAgeYears'), JSON.stringify(badMarket.findings))

  // Reordered keys (as returned from PostgreSQL jsonb) MUST match canonically in versionsMatch and unchanged()
  const basePolicy = fixture.policies.identity.policy
  const sourceRef = fixture.source as { kind: 'fixture'; id: string }
  const reorderedBaseIdentity = {
    ...fixture,
    source: { id: sourceRef.id, kind: 'fixture' as const },
    policies: {
      ...fixture.policies,
      identity: {
        ...fixture.policies.identity,
        policy: {
          version: basePolicy.version,
          schemaVersion: basePolicy.schemaVersion,
          environment: basePolicy.environment,
          enrollment: basePolicy.enrollment,
          maxSessionAgeMs: basePolicy.maxSessionAgeMs,
          clockSkewMs: basePolicy.clockSkewMs,
          providerAttemptTimeoutMs: basePolicy.providerAttemptTimeoutMs,
          authRequestDeadlineMs: basePolicy.authRequestDeadlineMs,
          retry: { maxRetries: basePolicy.retry.maxRetries, backoffMs: basePolicy.retry.backoffMs },
          rates: {
            provisioning: basePolicy.rates.provisioning,
            account: basePolicy.rates.account,
            provider: basePolicy.rates.provider,
            ingress: basePolicy.rates.ingress,
          },
        },
      },
    },
  }
  const reorderedProposal = validateDraft(JSON.stringify({
    schemaVersion: 1,
    expectedActivePublication: fixture.source,
    reason: 'Reordered keys same effective identity policy',
    changes: [{
      section: 'identity',
      values: {
        enrollment: basePolicy.enrollment,
        maxSessionAgeMs: basePolicy.maxSessionAgeMs,
        clockSkewMs: basePolicy.clockSkewMs,
        providerAttemptTimeoutMs: basePolicy.providerAttemptTimeoutMs,
        authRequestDeadlineMs: basePolicy.authRequestDeadlineMs,
        retry: basePolicy.retry,
        rates: basePolicy.rates,
      },
    }],
  }), { base: reorderedBaseIdentity, runtime, allowedSections: ['identity'] })
  assert.equal(reorderedProposal.status, 'invalid')
  if (reorderedProposal.status !== 'invalid') assert.fail()
  assert.ok(reorderedProposal.findings.some(({ code }) => code === 'no_change'), JSON.stringify(reorderedProposal.findings))
})
