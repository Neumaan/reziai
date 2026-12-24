import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { draftLegalQualification, validateDraft, versionDraftPolicies } from '../src/draft.ts'
import {
  legalPolicySchema,
  legalQualificationSchema,
  localLegalQualification,
  rollbackLegalPolicy,
  sameLegalContractualContent,
  sameLegalNoticeContent,
} from '../src/legal-policy.ts'
import {
  createLegalProjectionCache,
  legalProjectionSchema,
  legalProjectionSnapshot,
  publicLegalProjection,
  seedLegalProjection,
  seedLegalProjectionSnapshot,
} from '../src/projection.ts'
import {
  assessLegalRead,
  decodeRuntime,
  decodeRuntimeForRead,
  readRuntime,
  verificationRuntimeContext,
  verificationRuntimeFixture,
} from '../src/runtime.ts'
import { sha256Hex } from '../src/sha256.ts'
import { legalDraftFixture, legalPolicyFixture, legalQualificationFixture } from './legal-fixture.ts'

const deployment = {
  environment: 'test',
  issuer: 'https://verification.clerk.accounts.dev',
  providerMaxSessionAgeMs: 3_600_000,
  providerActivityQualified: false,
  providerTokenLifetimeMs: 60_000,
} as const

const baseFixture = verificationRuntimeFixture('test')
const baseContext = verificationRuntimeContext(deployment)

test('RS-004 3.2.1 validates strict legal policy, SHA-256 digests, timestamps, and F-04 locks', () => {
  assert.equal(sha256Hex('legal-test-utf8-\u00e9'), createHash('sha256').update('legal-test-utf8-\u00e9').digest('hex'))
  const v1 = legalPolicyFixture('test')
  assert.equal(v1.contractual.bundleDigestSha256.length, 64)
  assert.equal(v1.notice.digestSha256.length, 64)
  const unsortedScope = legalPolicyFixture('test', {
    acceptanceScope: {
      marketScope: { kind: 'explicit', markets: ['US', 'CA', 'GB', 'AU'] },
      offerScope: { kind: 'explicit', offerIds: ['pass-30d.2', 'pass-30d.1'] },
    },
  })
  assert.deepEqual(
    unsortedScope.contractual.acceptanceScope.marketScope.kind === 'explicit'
      ? unsortedScope.contractual.acceptanceScope.marketScope.markets
      : [],
    ['AU', 'CA', 'GB', 'US'],
  )
  assert.deepEqual(
    unsortedScope.contractual.acceptanceScope.offerScope.kind === 'explicit'
      ? unsortedScope.contractual.acceptanceScope.offerScope.offerIds
      : [],
    ['pass-30d.1', 'pass-30d.2'],
  )

  // Reject markup, invalid digests, announced > effective, initial clarification without reacceptance, bad UTC dates
  const badInputs = [
    { ...v1, notice: { ...v1.notice, bodyPlainText: '<script>alert(1)</script>' } },
    { ...v1, contractual: { ...v1.contractual, bundleDigestSha256: '0'.repeat(64) } },
    { ...v1, contractual: { ...v1.contractual, changeNotice: { ...v1.contractual.changeNotice, kind: 'material', reacceptanceRequired: false } } },
    { ...v1, contractual: { ...v1.contractual, changeNotice: { ...v1.contractual.changeNotice, effectiveAt: '2026-12-19T00:00:00.000Z' } } },
    { ...v1, notice: { ...v1.notice, changeNotice: { ...v1.notice.changeNotice, announcedAt: '2026-02-31T00:00:00.000Z' } } },
    { ...v1, extra: true },
  ]
  for (const bad of badInputs) {
    assert.equal(legalPolicySchema.safeParse(bad).success, false)
  }

  // F-04 lock: localLegalQualification rejects staging/production and non-local provenance
  const stagedQual = { ...legalQualificationFixture('test', v1, { source: 'local-publication' }), environment: 'staging' }
  assert.equal(localLegalQualification.safeParse(stagedQual).success, false)
  assert.equal(legalQualificationSchema.safeParse(stagedQual).success, true)
  const runtimeSnapshot = { ...baseFixture, policies: { ...baseFixture.policies, legal: v1 } }
  assert.equal(decodeRuntime(runtimeSnapshot).success, true)
  const badLegalSnapshot = { ...baseFixture, policies: { ...baseFixture.policies, legal: { broken: true } } }
  assert.equal(decodeRuntime(badLegalSnapshot).success, false)
  assert.equal(decodeRuntimeForRead(badLegalSnapshot).success, true)

  // Published snapshots require source: 'local-publication', and staging/production remain denied
  const publishedSnapshot = {
    ...runtimeSnapshot,
    source: {
      kind: 'published' as const,
      publication: { id: '50299c6c-357c-46ef-812e-cdc1ff2a2a19', version: 1 },
      settings: { id: '4e31bc75-fd19-49fd-a6cb-a4ebf9ca61d8', version: 1 },
      catalog: { id: '10685fa0-dfe2-4e03-884b-121c717aa3b4', version: 1 },
    },
  }
  const pubRuntimeCtx = {
    ...baseContext,
    qualifications: [{ ...baseContext.qualifications![0], source: 'local-publication' as const }],
    legalQualifications: [legalQualificationFixture('test', v1, { source: 'local-publication' })],
  }
  assert.equal(readRuntime(publishedSnapshot, pubRuntimeCtx).legal?.version, v1.version)
  assert.equal(readRuntime(publishedSnapshot, {
    ...pubRuntimeCtx,
    legalQualifications: [legalQualificationFixture('test', v1)],
  }).legal, undefined)
  assert.equal(assessLegalRead({
    ...publishedSnapshot,
    environment: 'staging',
    policies: {
      ...publishedSnapshot.policies,
      identity: {
        ...publishedSnapshot.policies.identity,
        policy: { ...publishedSnapshot.policies.identity.policy, environment: 'staging', enrollment: 'closed' as const },
      },
      legal: legalPolicyFixture('test'),
    },
  }, {
    ...pubRuntimeCtx,
    environment: 'staging',
    identityDeployment: { ...deployment, environment: 'staging' },
    qualifications: [{ ...baseContext.qualifications![0], environment: 'staging', source: 'local-publication' as const }],
  }).status, 'unavailable')
})

test('RS-004 3.2.1 versions contractual vs notice independently, supports clarification epoch, and enforces non-revival rollback', () => {
  const v1 = legalPolicyFixture('test', {
    sectionVersion: 'legal.1',
    noticeVersion: 'notice-sec.1',
    contractualVersion: 'contract-sec.1',
    materialVersion: 'contract-sec.1',
    acceptanceScope: {
      marketScope: { kind: 'explicit', markets: ['CA', 'US'] },
      offerScope: { kind: 'explicit', offerIds: ['pass-30d.1'] },
    },
  })
  const qualV1 = legalQualificationFixture('test', v1, { allowClarificationNoReacceptance: true })
  const snap1 = { ...baseFixture, policies: { ...baseFixture.policies, legal: v1 } }
  const ctx1 = { ...baseContext, legalQualifications: [qualV1] }

  // 1. Standalone informational privacy notice edit (even with new qualification ID) preserves contractual version, materialVersion, and digest
  const noticeUpdateDraft = legalDraftFixture({
    qualification: 'legal-policy-acceptance.2',
    noticeDocumentVersion: 'synthetic-privacy-notice.2',
    noticeText: 'SYNTHETIC TEST NOTICE v2 - informational update only.',
    noticeKind: 'material',
    acceptanceScope: {
      marketScope: { kind: 'explicit', markets: ['us', 'ca'] },
      offerScope: { kind: 'explicit', offerIds: ['pass-30d.1'] },
    },
  })
  const noticeCandidate = validateDraft(JSON.stringify({
    schemaVersion: 1,
    expectedActivePublication: snap1.source,
    reason: 'Informational notice update without changing contractual terms',
    changes: [{ section: 'legal', values: noticeUpdateDraft }],
  }), { base: snap1, runtime: { ...ctx1, legalQualifications: [] }, allowedSections: ['legal'] })
  assert.equal(noticeCandidate.status, 'invalid')

  // Reject mutating notice text without bumping notice.documentVersion
  const unbumpedNoticeDraft = legalDraftFixture({
    noticeDocumentVersion: v1.notice.documentVersion,
    noticeText: 'SYNTHETIC TEST NOTICE - mutated without bumping version.',
    acceptanceScope: v1.contractual.acceptanceScope,
  })
  const rejectedUnbumpedNotice = validateDraft(JSON.stringify({
    schemaVersion: 1,
    expectedActivePublication: snap1.source,
    reason: 'Mutate notice text without bumping documentVersion',
    changes: [{ section: 'legal', values: unbumpedNoticeDraft }],
  }), { base: snap1, runtime: ctx1, allowedSections: ['legal'] })
  assert.equal(rejectedUnbumpedNotice.status, 'invalid')

  // Compute expected qual for updated notice with unchanged contractual
  const previewNoticeOnly = validateDraft(JSON.stringify({
    schemaVersion: 1,
    expectedActivePublication: snap1.source,
    reason: 'Preview updated notice',
    changes: [{ section: 'legal', values: noticeUpdateDraft }],
  }), { base: snap1, runtime: ctx1, allowedSections: ['legal'] })
  assert.equal(previewNoticeOnly.status, 'invalid') // notice digest mismatch against qualV1

  const nextNoticePolicy = legalPolicyFixture('test', {
    qualification: 'legal-policy-acceptance.2',
    noticeDocumentVersion: 'synthetic-privacy-notice.2',
    noticeText: 'SYNTHETIC TEST NOTICE v2 - informational update only.',
    noticeKind: 'material',
    acceptanceScope: v1.contractual.acceptanceScope,
  })
  const qualNoticeOnly = legalQualificationFixture('test', nextNoticePolicy, { allowClarificationNoReacceptance: true })
  const validNoticeEdit = validateDraft(JSON.stringify({
    schemaVersion: 1,
    expectedActivePublication: snap1.source,
    reason: 'Apply qualified notice update only',
    changes: [{ section: 'legal', values: noticeUpdateDraft }],
  }), { base: snap1, runtime: { ...baseContext, legalQualifications: [qualNoticeOnly] }, allowedSections: ['legal'] })
  assert.equal(validNoticeEdit.status, 'valid')
  if (validNoticeEdit.status !== 'valid') assert.fail(JSON.stringify(validNoticeEdit))
  assert.equal(draftLegalQualification(JSON.stringify({
    schemaVersion: 1,
    expectedActivePublication: snap1.source,
    reason: 'Extract legal qualification ID',
    changes: [{ section: 'legal', values: noticeUpdateDraft }],
  })), 'legal-policy-acceptance.2')
  const v2NoticeOnly = versionDraftPolicies(validNoticeEdit.candidate, snap1.policies, validNoticeEdit.effects, 'legal.2')
  assert.equal(v2NoticeOnly.legal?.version, 'legal.2')
  assert.notEqual(v2NoticeOnly.legal?.notice.version, v1.notice.version)
  assert.equal(v2NoticeOnly.legal?.contractual.version, v1.contractual.version)
  assert.equal(v2NoticeOnly.legal?.contractual.materialVersion, v1.contractual.materialVersion)
  assert.equal(v2NoticeOnly.legal?.contractual.bundleDigestSha256, v1.contractual.bundleDigestSha256)

  // 2. Contractual clarification (reacceptanceRequired=false) advances contractual.version & digest while keeping materialVersion!
  const clarificationDraft = legalDraftFixture({
    qualification: 'legal-policy-acceptance.3',
    noticeDocumentVersion: 'synthetic-privacy-notice.2',
    noticeText: 'SYNTHETIC TEST NOTICE v2 - informational update only.',
    noticeKind: 'material',
    tosVersion: 'synthetic-tos.2',
    tosText: 'SYNTHETIC TEST TERMS - typo clarification.',
    contractualKind: 'clarification',
    reacceptanceRequired: false,
    acceptanceScope: v1.contractual.acceptanceScope,
  })
  const expectedClarificationPolicy = legalPolicyFixture('test', {
    qualification: 'legal-policy-acceptance.3',
    noticeDocumentVersion: 'synthetic-privacy-notice.2',
    noticeText: 'SYNTHETIC TEST NOTICE v2 - informational update only.',
    noticeKind: 'material',
    tosVersion: 'synthetic-tos.2',
    tosText: 'SYNTHETIC TEST TERMS - typo clarification.',
    contractualKind: 'clarification',
    reacceptanceRequired: false,
    acceptanceScope: v1.contractual.acceptanceScope,
  })
  const qualClarDisallowed = legalQualificationFixture('test', expectedClarificationPolicy, {
    allowClarificationNoReacceptance: false,
  })
  const rejectedClar = validateDraft(JSON.stringify({
    schemaVersion: 1,
    expectedActivePublication: snap1.source,
    reason: 'Try clarification without qual allowance',
    changes: [{ section: 'legal', values: clarificationDraft }],
  }), {
    base: { ...snap1, policies: v2NoticeOnly },
    runtime: { ...baseContext, legalQualifications: [qualClarDisallowed] },
    allowedSections: ['legal'],
  })
  assert.equal(rejectedClar.status, 'invalid')

  // Clarification cannot silently alter acceptanceScope or linkedPrivacyNotice without reacceptanceRequired=true
  const scopeChangingClar = legalDraftFixture({
    qualification: 'legal-policy-acceptance.3',
    noticeDocumentVersion: 'synthetic-privacy-notice.2',
    noticeText: 'SYNTHETIC TEST NOTICE v2 - informational update only.',
    noticeKind: 'material',
    tosVersion: 'synthetic-tos.2',
    tosText: 'SYNTHETIC TEST TERMS - typo clarification.',
    contractualKind: 'clarification',
    reacceptanceRequired: false,
    acceptanceScope: { marketScope: { kind: 'explicit', markets: ['US'] }, offerScope: v1.contractual.acceptanceScope.offerScope },
  })
  const scopeChangingPolicy = legalPolicyFixture('test', {
    qualification: 'legal-policy-acceptance.3',
    noticeDocumentVersion: 'synthetic-privacy-notice.2',
    noticeText: 'SYNTHETIC TEST NOTICE v2 - informational update only.',
    noticeKind: 'material',
    tosVersion: 'synthetic-tos.2',
    tosText: 'SYNTHETIC TEST TERMS - typo clarification.',
    contractualKind: 'clarification',
    reacceptanceRequired: false,
    acceptanceScope: { marketScope: { kind: 'explicit', markets: ['US'] }, offerScope: v1.contractual.acceptanceScope.offerScope },
  })
  assert.equal(validateDraft(JSON.stringify({
    schemaVersion: 1,
    expectedActivePublication: snap1.source,
    reason: 'Reject scope narrowing disguised as clarification',
    changes: [{ section: 'legal', values: scopeChangingClar }],
  }), {
    base: { ...snap1, policies: v2NoticeOnly },
    runtime: { ...baseContext, legalQualifications: [legalQualificationFixture('test', scopeChangingPolicy, { allowClarificationNoReacceptance: true })] },
    allowedSections: ['legal'],
  }).status, 'invalid')

  const qualClarAllowed = legalQualificationFixture('test', expectedClarificationPolicy, {
    allowClarificationNoReacceptance: true,
  })
  const snap2 = { ...snap1, policies: v2NoticeOnly }
  const validClar = validateDraft(JSON.stringify({
    schemaVersion: 1,
    expectedActivePublication: snap2.source,
    reason: 'Publish qualified clarification',
    changes: [{ section: 'legal', values: clarificationDraft }],
  }), { base: snap2, runtime: { ...baseContext, legalQualifications: [qualClarAllowed] }, allowedSections: ['legal'] })
  assert.equal(validClar.status, 'valid')
  if (validClar.status !== 'valid') assert.fail(JSON.stringify(validClar))
  const v3Clar = versionDraftPolicies(validClar.candidate, snap2.policies, validClar.effects, 'legal.3')
  assert.notEqual(v3Clar.legal?.contractual.version, v1.contractual.version)
  assert.equal(v3Clar.legal?.contractual.materialVersion, v1.contractual.materialVersion)
  assert.equal(v3Clar.legal?.notice.version, v2NoticeOnly.legal?.notice.version)
  assert.equal(v3Clar.legal?.contractual.documents['refund-pass-terms'].version, v1.contractual.documents['refund-pass-terms'].version)

  // 3. Qualified linked privacy notice updates contractual bundleDigestSha256 and advances materialVersion
  const linkedDraft = legalDraftFixture({
    noticeDocumentVersion: 'synthetic-privacy-notice.3',
    noticeText: 'SYNTHETIC TEST NOTICE v3 - binding contractual privacy notice.',
    noticeKind: 'material',
    tosVersion: 'synthetic-tos.2',
    tosText: 'SYNTHETIC TEST TERMS - typo clarification.',
    contractualKind: 'material',
    reacceptanceRequired: true,
    requiresPrivacyNoticeBinding: true,
    acceptanceScope: v1.contractual.acceptanceScope,
  })
  const expectedLinkedPolicy = legalPolicyFixture('test', {
    noticeDocumentVersion: 'synthetic-privacy-notice.3',
    noticeText: 'SYNTHETIC TEST NOTICE v3 - binding contractual privacy notice.',
    noticeKind: 'material',
    tosVersion: 'synthetic-tos.2',
    tosText: 'SYNTHETIC TEST TERMS - typo clarification.',
    contractualKind: 'material',
    reacceptanceRequired: true,
    requiresPrivacyNoticeBinding: true,
    acceptanceScope: v1.contractual.acceptanceScope,
  })
  const qualLinked = legalQualificationFixture('test', expectedLinkedPolicy)
  const snap3 = { ...snap1, policies: v3Clar }
  const validLinked = validateDraft(JSON.stringify({
    schemaVersion: 1,
    expectedActivePublication: snap3.source,
    reason: 'Bind privacy notice materially to contractual terms',
    changes: [{ section: 'legal', values: linkedDraft }],
  }), { base: snap3, runtime: { ...baseContext, legalQualifications: [qualLinked] }, allowedSections: ['legal'] })
  assert.equal(validLinked.status, 'valid')
  if (validLinked.status !== 'valid') assert.fail(JSON.stringify(validLinked))
  const v4Linked = versionDraftPolicies(validLinked.candidate, snap3.policies, validLinked.effects, 'legal.4')
  assert.notEqual(v4Linked.legal?.contractual.materialVersion, v3Clar.legal?.contractual.materialVersion)
  assert.equal(v4Linked.legal?.contractual.linkedPrivacyNotice?.requiredNoticeDigestSha256,
    v4Linked.legal?.notice.digestSha256)

  // 4. Non-revival rollback: rolling back from v4Linked -> v1 text assigns fresh version & materialVersion + reacceptanceRequired=true
  let rbCounter = 0
  const rolledBack = rollbackLegalPolicy(v1, v4Linked.legal, 'legal.5', () => {
    rbCounter += 1
    return `rollback-v5-${rbCounter}`
  })
  assert.ok(rolledBack)
  assert.equal(rolledBack.version, 'legal.5')
  assert.notEqual(rolledBack.contractual.version, v1.contractual.version)
  assert.notEqual(rolledBack.contractual.materialVersion, v1.contractual.materialVersion)
  assert.notEqual(rolledBack.contractual.materialVersion, v4Linked.legal?.contractual.materialVersion)
  assert.equal(rolledBack.contractual.changeNotice.reacceptanceRequired, true)
  assert.equal(rolledBack.contractual.changeNotice.supersedesVersion, v4Linked.legal?.contractual.version)

  // 5. Notice-only rollback preserves identical contractual epoch untouched!
  assert.equal(sameLegalContractualContent(v1.contractual, v2NoticeOnly.legal?.contractual), true)
  assert.equal(sameLegalNoticeContent(v1.notice, v2NoticeOnly.legal?.notice), false)
  let noticeRbCount = 0
  const noticeRolledBack = rollbackLegalPolicy(v1, v2NoticeOnly.legal, 'legal.notice-rb', () => {
    noticeRbCount += 1
    return `notice-rb-${noticeRbCount}`
  })
  assert.ok(noticeRolledBack)
  assert.equal(noticeRolledBack.contractual.version, v2NoticeOnly.legal?.contractual.version)
  assert.equal(noticeRolledBack.contractual.materialVersion, v2NoticeOnly.legal?.contractual.materialVersion)
  assert.notEqual(noticeRolledBack.notice.version, v1.notice.version)
  assert.notEqual(noticeRolledBack.notice.version, v2NoticeOnly.legal?.notice.version)
})

test('RS-004 3.2.1 isolates legal policy failures from core runtime and validates allowlisted public projection cache', () => {
  const v1 = legalPolicyFixture('test')
  const qualExpired = legalQualificationFixture('test', v1, { expiresAtMs: 500 })
  const snapshot = { ...baseFixture, policies: { ...baseFixture.policies, legal: v1 } }

  // Absent legal -> legacy snapshots succeed cleanly while assessLegalRead returns 'absent'
  assert.deepEqual(assessLegalRead(baseFixture, { ...baseContext, legalQualifications: [] }), { status: 'absent' })

  // Expired legal qualification fails closed for legal only while preserving identity and presentation
  const expiredRead = readRuntime(snapshot, { ...baseContext, legalQualifications: [qualExpired], nowMs: 500 })
  assert.equal(expiredRead.identity?.policy.version, 'identity-verification.1')
  assert.equal(expiredRead.legal, undefined)
  const legalExpired = assessLegalRead(snapshot, { ...baseContext, legalQualifications: [qualExpired], nowMs: 500 })
  assert.equal(legalExpired.status, 'unavailable')
  if (legalExpired.status === 'unavailable') assert.equal(legalExpired.reason, 'qualification_stale')

  // PublicLegalProjection strips qualification IDs, validates UTC dates, and admits monotonically by publicationVersion
  const pub1 = publicLegalProjection(2, v1)
  assert.equal(legalProjectionSchema.safeParse({ ...pub1, qualification: v1.qualification }).success, false)
  assert.equal(legalProjectionSchema.safeParse({
    ...pub1,
    notice: { ...pub1.notice, changeNotice: { ...pub1.notice.changeNotice, announcedAt: '2026-02-31T00:00:00.000Z' } },
  }).success, false)
  const cache = createLegalProjectionCache('test')
  assert.deepEqual(cache.projection(), seedLegalProjection)
  assert.equal(cache.admit(legalProjectionSnapshot('development', pub1)).status, 'environment_mismatch')
  assert.equal(cache.admit({ ...legalProjectionSnapshot('test', pub1), scope: 'public.presentation' as 'public.legal' }).status,
    'scope_mismatch')
  assert.equal(cache.admit(legalProjectionSnapshot('test', pub1)).status, 'admitted')
  assert.equal(cache.admit(legalProjectionSnapshot('test', publicLegalProjection(1, v1))).status, 'stale')
  assert.equal(cache.admit(seedLegalProjectionSnapshot('test')).status, 'stale')
  // Duplicate exact publicationVersion returns duplicate, conflicting same publicationVersion returns conflict
  assert.equal(cache.admit(legalProjectionSnapshot('test', pub1)).status, 'duplicate')
  // Same-version unavailable transitions reflect expiry/revocation and transient lookup recovery
  const unavailable2 = legalProjectionSnapshot('test', publicLegalProjection(2, undefined))
  assert.equal(cache.admit(unavailable2).status, 'admitted')
  assert.equal(cache.projection().status, 'unavailable')
  assert.equal(cache.admit(legalProjectionSnapshot('test', pub1)).status, 'admitted')
  assert.equal(cache.projection().status, 'available')
  assert.equal(cache.admit(unavailable2).status, 'admitted')

  // Differing available content for an already-seen publication or policy version still conflicts
  const v1Changed = legalPolicyFixture('test', { noticeText: 'Changed same-version legal notice.' })
  assert.equal(cache.admit(legalProjectionSnapshot('test', publicLegalProjection(2, v1Changed))).status, 'conflict')
  assert.equal(cache.admit(legalProjectionSnapshot('test', publicLegalProjection(3, v1Changed))).status, 'conflict')
  assert.equal(cache.admit(unavailable2).status, 'duplicate')
  assert.equal(cache.admit(legalProjectionSnapshot('test', publicLegalProjection(4, v1))).status, 'admitted')
  assert.equal(cache.admit(unavailable2).status, 'stale')
})
