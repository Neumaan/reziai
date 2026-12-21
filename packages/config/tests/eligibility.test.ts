import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import {
  eligibilityDraftValuesSchema, eligibilityPolicySchema, eligibilitySectionMaxMarkets,
  eligibilityStatementDigest, rollbackEligibilityPolicy, versionEligibilityPolicy,
} from '../src/eligibility-policy.ts'
import { draftEligibilityQualifications, validateDraft, versionDraftPolicies } from '../src/draft.ts'
import { governancePolicySchema } from '../src/governance.ts'
import { presentationProjection } from '../src/projection.ts'
import {
  assessCapabilities, assessEligibilityRead, decodeRuntime, decodeRuntimeForRead, readRuntime,
  verificationRuntimeContext, verificationRuntimeFixture,
} from '../src/runtime.ts'
import type { RuntimeContext } from '../src/runtime.ts'
import {
  eligibilityPolicyFixture, eligibilityQualificationRecordFixture, eligibilityQualificationsFixture,
  syntheticMarketA, syntheticMarketB, syntheticMarketC, syntheticStatementTextA, syntheticStatementTextB,
  syntheticStatementTextC,
} from './eligibility-fixture.ts'

const deployment = {
  environment: 'test' as const,
  issuer: 'https://verification.clerk.accounts.dev',
  providerMaxSessionAgeMs: 3_600_000,
  providerActivityQualified: false,
  providerTokenLifetimeMs: 60_000,
}

const baseContext = verificationRuntimeContext(deployment)
const eligibility = eligibilityPolicyFixture('test')
const fixture = {
  ...verificationRuntimeFixture('test'),
  policies: { ...verificationRuntimeFixture('test').policies, eligibility },
}
const eligibilityContext: RuntimeContext = {
  ...baseContext,
  eligibilityQualifications: eligibilityQualificationsFixture('test'),
}

test('pure SHA-256 helper matches node:crypto across empty, ASCII and multi-byte UTF-8 inputs', () => {
  for (const sample of ['', 'ascii', syntheticStatementTextA, 'Café · résumé · 日本語 · 🚀']) {
    assert.equal(
      eligibilityStatementDigest(sample),
      createHash('sha256').update(sample, 'utf8').digest('hex'),
    )
  }
})

test('parses strict eligibility policy/draft schemas and rejects invalid bounds, markup, defaults and forged literals', () => {
  assert.deepEqual(eligibilityPolicySchema.parse(eligibility), eligibility)
  assert.equal(eligibilitySectionMaxMarkets, 64)

  const reversedDraft = eligibilityDraftValuesSchema.parse({
    evidenceClass: 'self-attestation',
    defaultDecision: 'denied',
    markets: [
      {
        code: 'mkt-beta',
        minimumAgeYears: 21,
        statement: { version: 'synthetic-stmt-b.1', text: syntheticStatementTextB },
        qualification: 'qual-mkt-beta.1',
      },
      {
        code: 'mkt-alpha',
        minimumAgeYears: 18,
        statement: { version: 'synthetic-stmt-a.1', text: syntheticStatementTextA },
        qualification: 'qual-mkt-alpha.1',
      },
    ],
  })
  assert.deepEqual(reversedDraft.markets.map(({ code }) => code), [syntheticMarketA, syntheticMarketB])

  const maxMarkets = Array.from({ length: 64 }, (_, index) => ({
    code: `SYN-${String(index + 1).padStart(2, '0')}`,
    policyVersion: `elig-syn-${index + 1}.1`,
    minimumAgeYears: 18,
    statement: { version: 'stmt.1', text: `SYNTHETIC MARKET ${index + 1} STATEMENT` },
    qualification: `qual-${index + 1}.1`,
  }))
  assert.equal(eligibilityPolicySchema.parse({ ...eligibility, markets: maxMarkets }).markets.length, 64)
  assert.equal(eligibilityDraftValuesSchema.parse({
    evidenceClass: 'self-attestation',
    defaultDecision: 'denied',
    markets: maxMarkets.map(({ policyVersion: _pv, ...rest }) => rest),
  }).markets.length, 64)

  const invalidStored = [
    { ...eligibility, schemaVersion: 2 },
    { ...eligibility, extra: true },
    { ...eligibility, evidenceClass: 'independently-verified' },
    { ...eligibility, defaultDecision: 'allowed' },
    { ...eligibility, markets: [] },
    { ...eligibility, markets: [...maxMarkets, { ...maxMarkets[0], code: 'SYN-65' }] },
    { ...eligibility, markets: [eligibility.markets[0], eligibility.markets[0]] },
    { ...eligibility, markets: [{ ...eligibility.markets[0], code: 'mkt-alpha' }] },
    { ...eligibility, markets: [{ ...eligibility.markets[0], code: 'SYN--A' }] },
    { ...eligibility, markets: [{ ...eligibility.markets[0], code: 'A' }] },
    { ...eligibility, markets: [{ ...eligibility.markets[0], code: 'BAD_CODE' }] },
    { ...eligibility, markets: [{ ...eligibility.markets[0], minimumAgeYears: 17 }] },
    { ...eligibility, markets: [{ ...eligibility.markets[0], minimumAgeYears: 121 }] },
    { ...eligibility, markets: [{ ...eligibility.markets[0], minimumAgeYears: 18.5 }] },
    { ...eligibility, markets: [{ ...eligibility.markets[0], minimumAgeYears: undefined }] },
    { ...eligibility, markets: [{ ...eligibility.markets[0], statement: { version: 'stmt.1', text: '   ' } }] },
    { ...eligibility, markets: [{ ...eligibility.markets[0], statement: { version: 'stmt.1', text: '<script>x</script>' } }] },
    { ...eligibility, markets: [{ ...eligibility.markets[0], statement: { version: 'stmt.1', text: 'bad\u0000text' } }] },
    { ...eligibility, markets: [{ ...eligibility.markets[0], statement: { version: 'stmt.1', text: 'x'.repeat(8193) } }] },
    { ...eligibility, markets: [{ ...eligibility.markets[0], statement: { version: 'stmt.1', text: 'é'.repeat(4097) } }] },
  ]
  for (const candidate of invalidStored) {
    assert.equal(eligibilityPolicySchema.safeParse(candidate).success, false, JSON.stringify(candidate))
  }

  const invalidDrafts = [
    {
      evidenceClass: 'self-attestation',
      defaultDecision: 'denied',
      markets: [{ ...eligibility.markets[0] }],
    },
    {
      evidenceClass: 'independently-verified',
      defaultDecision: 'denied',
      markets: [{ ...eligibility.markets[0], policyVersion: undefined }],
    },
    {
      evidenceClass: 'self-attestation',
      defaultDecision: 'denied',
      markets: [
        { code: 'mkt-alpha', minimumAgeYears: 18, statement: { version: 'stmt.1', text: 'SYN A' }, qualification: 'q.1' },
        { code: 'MKT-ALPHA', minimumAgeYears: 18, statement: { version: 'stmt.1', text: 'SYN A' }, qualification: 'q.1' },
      ],
    },
  ]
  for (const draft of invalidDrafts) {
    assert.equal(eligibilityDraftValuesSchema.safeParse(draft).success, false, JSON.stringify(draft))
  }
})

test('validates per-market qualification bindings, isolates failures on read, and excludes eligibility from public projection', () => {
  const effective = readRuntime(fixture, eligibilityContext)
  assert.deepEqual(effective.eligibility, eligibility)
  assert.equal('eligibility' in effective.presentation, false)
  assert.doesNotMatch(JSON.stringify(presentationProjection(1, effective.presentation)), /eligibility|MKT-ALPHA|self-attestation/)

  // Legacy snapshots without eligibility parse cleanly and yield absent/undefined eligibility
  const legacy = verificationRuntimeFixture('test')
  assert.equal(readRuntime(legacy, eligibilityContext).eligibility, undefined)
  assert.deepEqual(assessEligibilityRead(legacy, eligibilityContext), { status: 'absent' })

  // Transient qualification store outage denies only eligibility, keeping identity and presentation available
  const outage = readRuntime(fixture, { ...eligibilityContext, eligibilityQualifications: undefined })
  assert.equal(outage.eligibility, undefined)
  assert.equal(outage.identity?.policy.version, 'identity-verification.1')
  assert.deepEqual(assessEligibilityRead(fixture, { ...eligibilityContext, eligibilityQualifications: undefined }), {
    status: 'unavailable',
    reason: 'current_context_unavailable',
    sectionVersion: eligibility.version,
    unavailableMarkets: [],
  })

  // Malformed or foreign-environment eligibility is rejected by strict decodeRuntime and isolated by readRuntime
  const malformed = {
    ...fixture,
    policies: { ...fixture.policies, eligibility: { ...eligibility, evidenceClass: 'independently-verified' } },
  }
  assert.equal(decodeRuntime(malformed).success, false)
  assert.equal(decodeRuntimeForRead(malformed).success, true)
  assert.equal(readRuntime(malformed, eligibilityContext).eligibility, undefined)
  assert.equal(readRuntime(malformed, eligibilityContext).identity?.policy.version, 'identity-verification.1')
  const foreign = {
    ...fixture,
    policies: { ...fixture.policies, eligibility: eligibilityPolicyFixture('development') },
  }
  assert.equal(decodeRuntime(foreign).success, false)
  assert.equal(readRuntime(foreign, eligibilityContext).eligibility, undefined)
  assert.equal(assessEligibilityRead(foreign, eligibilityContext).status, 'unavailable')

  // Market-local invalidation isolates only the invalidated market on read while unrelated qualified markets stay usable
  const onlyBetaValid: RuntimeContext = {
    ...eligibilityContext,
    eligibilityQualifications: [
      { ...eligibilityQualificationsFixture('test')[0], status: 'revoked' },
      eligibilityQualificationsFixture('test')[1],
    ],
  }
  const partialCapabilities = assessCapabilities(fixture.policies, onlyBetaValid, true)
  assert.equal(partialCapabilities.available.has('eligibility.adult-market'), false)
  assert.equal(partialCapabilities.findings[0].code, 'qualification_stale')

  const partialRead = readRuntime(fixture, onlyBetaValid)
  assert.deepEqual(partialRead.eligibility?.markets.map(({ code }) => code), [syntheticMarketB])
  const detailedRead = assessEligibilityRead(fixture, onlyBetaValid)
  assert.equal(detailedRead.status, 'available')
  if (detailedRead.status !== 'available') assert.fail()
  assert.deepEqual(detailedRead.qualifiedMarkets.map(({ code }) => code), [syntheticMarketB])
  assert.deepEqual(detailedRead.unavailableMarkets, [{ code: syntheticMarketA, reason: 'qualification_stale' }])

  // Mismatched statement digest, lower/different age, wrong environment, expired, or missing published source fail closed
  const badRecords = [
    eligibilityQualificationRecordFixture({
      id: 'qual-mkt-alpha.1',
      status: 'superseded',
      markets: [{ code: syntheticMarketA, minimumAgeYears: 18, statementVersion: 'synthetic-stmt-a.1', statementText: syntheticStatementTextA }],
    }),
    eligibilityQualificationRecordFixture({
      id: 'qual-mkt-alpha.1',
      expiresAtMs: 50,
      markets: [{ code: syntheticMarketA, minimumAgeYears: 18, statementVersion: 'synthetic-stmt-a.1', statementText: syntheticStatementTextA }],
    }),
    eligibilityQualificationRecordFixture({
      id: 'qual-mkt-alpha.1',
      markets: [{ code: syntheticMarketA, minimumAgeYears: 19, statementVersion: 'synthetic-stmt-a.1', statementText: syntheticStatementTextA }],
    }),
    eligibilityQualificationRecordFixture({
      id: 'qual-mkt-alpha.1',
      markets: [{ code: syntheticMarketA, minimumAgeYears: 18, statementVersion: 'synthetic-stmt-a.2', statementText: syntheticStatementTextA }],
    }),
    eligibilityQualificationRecordFixture({
      id: 'qual-mkt-alpha.1',
      markets: [{ code: syntheticMarketA, minimumAgeYears: 18, statementVersion: 'synthetic-stmt-a.1', statementText: 'TAMPERED TEXT' }],
    }),
    eligibilityQualificationRecordFixture({
      id: 'qual-mkt-alpha.1',
      environment: 'development',
      markets: [{ code: syntheticMarketA, minimumAgeYears: 18, statementVersion: 'synthetic-stmt-a.1', statementText: syntheticStatementTextA }],
    }),
  ]
  for (const record of badRecords) {
    const res = assessEligibilityRead(fixture, { ...eligibilityContext, nowMs: 50, eligibilityQualifications: [record] })
    assert.equal(res.status, 'unavailable')
  }

  // Published source requires source: 'local-publication' and hosting env (staging/production) denies capability
  const published = {
    ...fixture,
    source: {
      kind: 'published' as const,
      publication: { id: '50299c6c-357c-46ef-812e-cdc1ff2a2a19', version: 1 },
      settings: { id: '4e31bc75-fd19-49fd-a6cb-a4ebf9ca61d8', version: 1 },
      catalog: { id: '10685fa0-dfe2-4e03-884b-121c717aa3b4', version: 1 },
    },
  }
  const publishedContext: RuntimeContext = {
    ...eligibilityContext,
    qualifications: [{ ...eligibilityContext.qualifications![0], source: 'local-publication' }],
    eligibilityQualifications: eligibilityQualificationsFixture('test', 'local-publication'),
  }
  assert.deepEqual(readRuntime(published, publishedContext).eligibility, eligibility)
  assert.equal(readRuntime(published, {
    ...publishedContext,
    eligibilityQualifications: eligibilityQualificationsFixture('test'),
  }).eligibility, undefined)

  const stagingContext: RuntimeContext = {
    ...eligibilityContext,
    environment: 'staging',
    identityDeployment: { ...deployment, environment: 'staging' },
    qualifications: [{ ...eligibilityContext.qualifications![0], environment: 'staging' }],
  }
  assert.equal(readRuntime({
    ...fixture,
    environment: 'staging',
    policies: {
      ...fixture.policies,
      identity: {
        ...fixture.policies.identity,
        policy: { ...fixture.policies.identity!.policy, environment: 'staging', enrollment: 'closed' },
      },
      eligibility: { ...eligibility, environment: 'staging' },
    },
  }, stagingContext).eligibility, undefined)
})

test('validates eligibility drafts, extracts qualification IDs, restricts governance scope, and covers Scenarios 1-5 versioning/rollback', () => {
  const governancePolicy = governancePolicySchema.parse({
    schemaVersion: 1,
    version: 'roles.1',
    environment: 'test',
    ownerRoles: ['founder-policy'],
    roles: [
      {
        id: 'founder-policy',
        kind: 'founder',
        permissions: [
          { action: 'governance.policy.change' },
          { action: 'settings.validate', section: 'eligibility' },
          { action: 'settings.publish', section: 'eligibility' },
          { action: 'settings.rollback', section: 'eligibility' },
          { action: 'settings.history.read', section: 'eligibility' },
        ],
      },
    ],
  })
  assert.equal(governancePolicy.roles[0].permissions.length, 5)

  const draftJson = JSON.stringify({
    schemaVersion: 1,
    expectedActivePublication: fixture.source,
    reason: 'Update MKT-ALPHA only',
    changes: [{
      section: 'eligibility',
      values: {
        evidenceClass: 'self-attestation',
        defaultDecision: 'denied',
        markets: [
          {
            code: syntheticMarketA,
            minimumAgeYears: 19,
            statement: { version: 'synthetic-stmt-a.2', text: `${syntheticStatementTextA} v2` },
            qualification: 'qual-mkt-alpha.2',
          },
          {
            code: syntheticMarketB,
            minimumAgeYears: 21,
            statement: { version: 'synthetic-stmt-b.1', text: syntheticStatementTextB },
            qualification: 'qual-mkt-beta.1',
          },
        ],
      },
    }],
  })
  assert.deepEqual(draftEligibilityQualifications(draftJson), ['qual-mkt-alpha.2', 'qual-mkt-beta.1'])

  const contextWithA2: RuntimeContext = {
    ...eligibilityContext,
    eligibilityQualifications: [
      ...eligibilityQualificationsFixture('test'),
      eligibilityQualificationRecordFixture({
        id: 'qual-mkt-alpha.2',
        markets: [{
          code: syntheticMarketA,
          minimumAgeYears: 19,
          statementVersion: 'synthetic-stmt-a.2',
          statementText: `${syntheticStatementTextA} v2`,
        }],
      }),
      eligibilityQualificationRecordFixture({
        id: 'qual-mkt-gamma.1',
        markets: [{
          code: syntheticMarketC,
          minimumAgeYears: 20,
          statementVersion: 'synthetic-stmt-c.1',
          statementText: syntheticStatementTextC,
        }],
      }),
    ],
  }

  // Scenario 1: Market A changes while Market B keeps its exact policyVersion
  const s1Draft = validateDraft(draftJson, {
    base: fixture,
    runtime: contextWithA2,
    allowedSections: ['eligibility', 'presentation'],
  })
  assert.equal(s1Draft.status, 'valid')
  if (s1Draft.status !== 'valid') assert.fail(JSON.stringify(s1Draft))
  assert.deepEqual(s1Draft.effects, [{ section: 'eligibility', scope: 'server', capabilities: ['eligibility.adult-market'] }])
  let nextMarketSeq = 1
  const v2Policies = versionDraftPolicies(
    s1Draft.candidate,
    fixture.policies,
    s1Draft.effects,
    'eligibility.2',
    (code) => `elig-${code.toLowerCase()}.v${++nextMarketSeq}`,
  )
  assert.equal(v2Policies.eligibility?.version, 'eligibility.2')
  assert.equal(v2Policies.eligibility?.markets[0].code, syntheticMarketA)
  assert.equal(v2Policies.eligibility?.markets[0].policyVersion, 'elig-mkt-alpha.v2')
  assert.equal(v2Policies.eligibility?.markets[1].code, syntheticMarketB)
  assert.equal(v2Policies.eligibility?.markets[1].policyVersion, 'elig-mkt-beta.1')

  // Scenario 2: Adding Market C preserves A and B exact policyVersions
  const v2Snapshot = { ...fixture, policies: v2Policies }
  const addC = validateDraft(JSON.stringify({
    schemaVersion: 1,
    expectedActivePublication: v2Snapshot.source,
    reason: 'Add MKT-GAMMA',
    changes: [{
      section: 'eligibility',
      values: {
        evidenceClass: 'self-attestation',
        defaultDecision: 'denied',
        markets: [
          ...v2Policies.eligibility!.markets.map(({ policyVersion: _pv, ...rest }) => rest),
          {
            code: 'mkt-gamma',
            minimumAgeYears: 20,
            statement: { version: 'synthetic-stmt-c.1', text: syntheticStatementTextC },
            qualification: 'qual-mkt-gamma.1',
          },
        ],
      },
    }],
  }), { base: v2Snapshot, runtime: contextWithA2, allowedSections: ['eligibility'] })
  assert.equal(addC.status, 'valid')
  if (addC.status !== 'valid') assert.fail(JSON.stringify(addC))
  const v3Policies = versionDraftPolicies(
    addC.candidate,
    v2Policies,
    addC.effects,
    'eligibility.3',
    (code) => `elig-${code.toLowerCase()}.v${++nextMarketSeq}`,
  )
  assert.deepEqual(
    v3Policies.eligibility?.markets.map(({ code, policyVersion }) => [code, policyVersion]),
    [
      [syntheticMarketA, 'elig-mkt-alpha.v2'],
      [syntheticMarketB, 'elig-mkt-beta.1'],
      [syntheticMarketC, 'elig-mkt-gamma.v3'],
    ],
  )

  // Scenario 3: Unrelated presentation change leaves eligibility wrapper version and market policyVersions untouched
  const v3Snapshot = { ...fixture, policies: v3Policies }
  const presOnly = validateDraft(JSON.stringify({
    schemaVersion: 1,
    expectedActivePublication: v3Snapshot.source,
    reason: 'Highlight update',
    changes: [{
      section: 'presentation',
      values: { ...fixture.policies.presentation.brand, '--rs-brand-highlight': '#F8CC70' },
    }],
  }), { base: v3Snapshot, runtime: contextWithA2, allowedSections: ['presentation'] })
  assert.equal(presOnly.status, 'valid')
  if (presOnly.status !== 'valid') assert.fail(JSON.stringify(presOnly))
  const v4Policies = versionDraftPolicies(presOnly.candidate, v3Policies, presOnly.effects, 'presentation.2')
  assert.deepEqual(v4Policies.eligibility, v3Policies.eligibility)

  // Scenario 4: Remove Market A and re-add with identical content -> fresh policyVersion, never revives historical version
  const removeA = validateDraft(JSON.stringify({
    schemaVersion: 1,
    expectedActivePublication: v2Snapshot.source,
    reason: 'Remove MKT-ALPHA',
    changes: [{
      section: 'eligibility',
      values: {
        evidenceClass: 'self-attestation',
        defaultDecision: 'denied',
        markets: [{
          code: syntheticMarketB,
          minimumAgeYears: 21,
          statement: { version: 'synthetic-stmt-b.1', text: syntheticStatementTextB },
          qualification: 'qual-mkt-beta.1',
        }],
      },
    }],
  }), { base: v2Snapshot, runtime: contextWithA2, allowedSections: ['eligibility'] })
  assert.equal(removeA.status, 'valid')
  if (removeA.status !== 'valid') assert.fail(JSON.stringify(removeA))
  const withoutAPolicies = versionDraftPolicies(
    removeA.candidate,
    v2Policies,
    removeA.effects,
    'eligibility.4',
    (code) => `elig-${code.toLowerCase()}.v${++nextMarketSeq}`,
  )
  assert.deepEqual(withoutAPolicies.eligibility?.markets.map(({ code, policyVersion }) => [code, policyVersion]), [
    [syntheticMarketB, 'elig-mkt-beta.1'],
  ])
  const withoutASnapshot = { ...fixture, policies: withoutAPolicies }
  const reAddA = validateDraft(JSON.stringify({
    schemaVersion: 1,
    expectedActivePublication: withoutASnapshot.source,
    reason: 'Re-add MKT-ALPHA with original v1 content',
    changes: [{
      section: 'eligibility',
      values: {
        evidenceClass: 'self-attestation',
        defaultDecision: 'denied',
        markets: fixture.policies.eligibility.markets.map(({ policyVersion: _pv, ...rest }) => rest),
      },
    }],
  }), { base: withoutASnapshot, runtime: contextWithA2, allowedSections: ['eligibility'] })
  assert.equal(reAddA.status, 'valid')
  if (reAddA.status !== 'valid') assert.fail(JSON.stringify(reAddA))
  const reAddedPolicies = versionDraftPolicies(
    reAddA.candidate,
    withoutAPolicies,
    reAddA.effects,
    'eligibility.5',
    (code) => `elig-${code.toLowerCase()}.v${++nextMarketSeq}`,
  )
  assert.notEqual(reAddedPolicies.eligibility?.markets[0].policyVersion, 'elig-mkt-alpha.1')
  assert.notEqual(reAddedPolicies.eligibility?.markets[0].policyVersion, 'elig-mkt-alpha.v2')
  assert.equal(reAddedPolicies.eligibility?.markets[1].policyVersion, 'elig-mkt-beta.1')

  // Scenario 5: Market-scoped rollback discards historical target policyVersions and preserves unaffected markets
  const rolledBack = rollbackEligibilityPolicy(
    fixture.policies.eligibility,
    v2Policies.eligibility,
    'eligibility.6',
    (code) => `elig-${code.toLowerCase()}.v${++nextMarketSeq}`,
  )
  assert.ok(rolledBack)
  assert.equal(rolledBack.version, 'eligibility.6')
  assert.equal(rolledBack.markets[0].code, syntheticMarketA)
  assert.notEqual(rolledBack.markets[0].policyVersion, 'elig-mkt-alpha.1')
  assert.notEqual(rolledBack.markets[0].policyVersion, 'elig-mkt-alpha.v2')
  assert.equal(rolledBack.markets[1].code, syntheticMarketB)
  assert.equal(rolledBack.markets[1].policyVersion, 'elig-mkt-beta.1')

  // Rolling forward again to v2 assigns a fresh policyVersion rather than restoring v2's old elig-mkt-alpha.v2
  const rolledForward = rollbackEligibilityPolicy(
    v2Policies.eligibility,
    rolledBack,
    'eligibility.7',
    (code) => `elig-${code.toLowerCase()}.v${++nextMarketSeq}`,
  )
  assert.ok(rolledForward)
  assert.notEqual(rolledForward.markets[0].policyVersion, 'elig-mkt-alpha.v2')
  assert.equal(rolledForward.markets[1].policyVersion, 'elig-mkt-beta.1')

  // Draft permission, redaction, and no-op guarantees
  const deniedScope = validateDraft(draftJson, {
    base: fixture,
    runtime: contextWithA2,
    allowedSections: ['presentation'],
  })
  assert.equal(deniedScope.status, 'invalid')
  if (deniedScope.status === 'valid') assert.fail()
  assert.equal(deniedScope.findings[0].code, 'restricted_change')

  const noop = validateDraft(JSON.stringify({
    schemaVersion: 1,
    expectedActivePublication: fixture.source,
    reason: 'Normalized no-op',
    changes: [{
      section: 'eligibility',
      values: {
        evidenceClass: 'self-attestation',
        defaultDecision: 'denied',
        markets: [...fixture.policies.eligibility.markets]
          .reverse()
          .map(({ policyVersion: _pv, ...rest }) => ({ ...rest, code: rest.code.toLowerCase() })),
      },
    }],
  }), { base: fixture, runtime: contextWithA2, allowedSections: ['eligibility'] })
  assert.equal(noop.status, 'invalid')
  if (noop.status === 'valid') assert.fail()
  assert.equal(noop.findings[0].code, 'no_change')

  const redacted = validateDraft(JSON.stringify({
    schemaVersion: 1,
    expectedActivePublication: fixture.source,
    reason: 'Invalid markup + leaked token',
    changes: [{
      section: 'eligibility',
      values: {
        evidenceClass: 'self-attestation',
        defaultDecision: 'denied',
        markets: [{
          code: syntheticMarketA,
          policyVersion: 'forged-version',
          minimumAgeYears: 18,
          statement: { version: 'stmt.1', text: '<b>SECRET-TEXT-123</b>' },
          qualification: 'qual-mkt-alpha.1',
        }],
      },
    }],
  }), { base: fixture, runtime: contextWithA2, allowedSections: ['eligibility'] })
  assert.equal(redacted.status, 'invalid')
  if (redacted.status === 'valid') assert.fail()
  assert.doesNotMatch(JSON.stringify(redacted), /SECRET-TEXT-123|forged-version|MKT-ALPHA|qual-mkt-alpha/)
})

test('rejects production fixtures, enforces shared multi-market qualification revocation isolation and handles empty rollback', () => {
  const productionSnapshot = {
    ...fixture,
    environment: 'production' as const,
    policies: {
      ...fixture.policies,
      identity: {
        ...fixture.policies.identity,
        policy: { ...fixture.policies.identity!.policy, environment: 'production' as const, enrollment: 'closed' as const },
      },
      eligibility: { ...eligibility, environment: 'production' as const },
    },
  }
  const prodContext: RuntimeContext = {
    ...eligibilityContext,
    environment: 'production',
    identityDeployment: { ...deployment, environment: 'production' },
    qualifications: [{ ...eligibilityContext.qualifications![0], environment: 'production' }],
  }
  assert.throws(() => readRuntime(productionSnapshot, prodContext), /configuration unavailable/)
  assert.equal(assessEligibilityRead(productionSnapshot, prodContext).status, 'unavailable')

  // Multi-market qualification record: revoking qual-shared invalidates A & C while B on qual-mkt-beta.1 remains qualified
  const sharedPolicy = eligibilityPolicySchema.parse({
    schemaVersion: 1,
    version: 'eligibility.shared.1',
    environment: 'test',
    evidenceClass: 'self-attestation',
    defaultDecision: 'denied',
    markets: [
      { ...eligibility.markets[0], qualification: 'qual-shared.1' },
      eligibility.markets[1],
      {
        code: syntheticMarketC,
        policyVersion: 'elig-mkt-gamma.1',
        minimumAgeYears: 20,
        statement: { version: 'synthetic-stmt-c.1', text: syntheticStatementTextC },
        qualification: 'qual-shared.1',
      },
    ],
  })
  const sharedFixture = { ...fixture, policies: { ...fixture.policies, eligibility: sharedPolicy } }
  const revokedSharedQual = eligibilityQualificationRecordFixture({
    id: 'qual-shared.1',
    status: 'revoked',
    markets: [
      { code: syntheticMarketA, minimumAgeYears: 18, statementVersion: 'synthetic-stmt-a.1', statementText: syntheticStatementTextA },
      { code: syntheticMarketC, minimumAgeYears: 20, statementVersion: 'synthetic-stmt-c.1', statementText: syntheticStatementTextC },
    ],
  })
  const evalShared = assessEligibilityRead(sharedFixture, {
    ...eligibilityContext,
    eligibilityQualifications: [revokedSharedQual, eligibilityQualificationsFixture('test')[1]],
  })
  assert.equal(evalShared.status, 'available')
  if (evalShared.status !== 'available') assert.fail()
  assert.deepEqual(evalShared.qualifiedMarkets.map(({ code }) => code), [syntheticMarketB])
  assert.deepEqual(evalShared.unavailableMarkets, [
    { code: syntheticMarketA, reason: 'qualification_stale' },
    { code: syntheticMarketC, reason: 'qualification_stale' },
  ])

  // Draft rejects stale base, unavailable qualification context, and leaves original fixture unchanged
  const draftPayload = JSON.stringify({
    schemaVersion: 1,
    expectedActivePublication: fixture.source,
    reason: 'Attempt invalid publication',
    changes: [{
      section: 'eligibility',
      values: {
        evidenceClass: 'self-attestation',
        defaultDecision: 'denied',
        markets: [{
          code: syntheticMarketA,
          minimumAgeYears: 18,
          statement: { version: 'synthetic-stmt-a.1', text: syntheticStatementTextA },
          qualification: 'qual-missing.1',
        }],
      },
    }],
  })
  assert.equal(validateDraft(draftPayload, {
    base: fixture,
    runtime: { ...eligibilityContext, eligibilityQualifications: undefined },
    allowedSections: ['eligibility'],
  }).status, 'unavailable')
  const missingQual = validateDraft(draftPayload, {
    base: fixture,
    runtime: eligibilityContext,
    allowedSections: ['eligibility'],
  })
  assert.equal(missingQual.status, 'invalid')
  if (missingQual.status === 'valid') assert.fail()
  assert.equal(missingQual.findings[0].code, 'qualification_missing')
  assert.equal(validateDraft(JSON.stringify({
    ...JSON.parse(draftPayload),
    expectedActivePublication: { kind: 'fixture', id: 'obsolete.1' },
  }), { base: fixture, runtime: eligibilityContext, allowedSections: ['eligibility'] }).status, 'stale')
  assert.deepEqual(readRuntime(fixture, eligibilityContext).eligibility, eligibility)

  // Rollback to pre-eligibility target drops eligibility cleanly
  assert.equal(rollbackEligibilityPolicy(undefined, eligibility, 'elig.8', (c) => `elig-${c}.8`), undefined)
})
