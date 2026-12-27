import { performance } from 'node:perf_hooks'
import { validateDraft } from '../src/draft.ts'
import { legalPolicySchema, rollbackLegalPolicy, versionLegalPolicy } from '../src/legal-policy.ts'
import { createLegalProjectionCache, legalProjectionSnapshot, publicLegalProjection } from '../src/projection.ts'
import { assessLegalRead, readRuntime, verificationRuntimeContext, verificationRuntimeFixture } from '../src/runtime.ts'
import { legalDraftFixture, legalPolicyFixture, legalQualificationFixture } from '../tests/legal-fixture.ts'

// Reproducible RS-004 Topic 3.2 legal policy CPU benchmark using synthetic fixtures.
// Local CPU microbenchmark (single-threaded, concurrency 1): no acceptance thresholds, not a
// production performance measurement and not executed by CI. Percentiles use the
// nearest-rank convention — the p-th percentile of n ascending samples is the ceil(p·n)-th
// value — matching the PG16 benchmark family in packages/db/tests.

const deployment = {
  environment: 'test',
  issuer: 'https://verification.clerk.accounts.dev',
  providerMaxSessionAgeMs: 3_600_000,
  providerActivityQualified: false,
  providerTokenLifetimeMs: 60_000,
} as const

const base = verificationRuntimeFixture('test')
const policyV1 = legalPolicyFixture('test', {
  acceptanceScope: {
    marketScope: { kind: 'explicit', markets: ['US', 'CA', 'GB', 'AU'] },
    offerScope: { kind: 'explicit', offerIds: ['pass-30d.1'] },
  },
})
const fixtureSnap = { ...base, policies: { ...base.policies, legal: policyV1 } }
const qualV1 = legalQualificationFixture('test', policyV1, { allowClarificationNoReacceptance: true })
const runtimeCtx = { ...verificationRuntimeContext(deployment), legalQualifications: [qualV1] }

const noticeDraft = legalDraftFixture({
  noticeDocumentVersion: 'synthetic-privacy-notice.2',
  noticeText: 'SYNTHETIC BENCHMARK NOTICE v2 - informational update only.',
  noticeKind: 'clarification',
  acceptanceScope: policyV1.contractual.acceptanceScope,
})
const noticeTargetPolicy = legalPolicyFixture('test', {
  noticeDocumentVersion: 'synthetic-privacy-notice.2',
  noticeText: 'SYNTHETIC BENCHMARK NOTICE v2 - informational update only.',
  noticeKind: 'clarification',
  acceptanceScope: policyV1.contractual.acceptanceScope,
})
const qualNotice = legalQualificationFixture('test', noticeTargetPolicy, { allowClarificationNoReacceptance: true })
const draftNoticeJson = JSON.stringify({
  schemaVersion: 1,
  expectedActivePublication: fixtureSnap.source,
  reason: 'Benchmark notice-only draft validation',
  changes: [{ section: 'legal', values: noticeDraft }],
})

const invalidDraftJson = JSON.stringify({
  schemaVersion: 1,
  expectedActivePublication: fixtureSnap.source,
  reason: 'Benchmark invalid draft rejection',
  changes: [{ section: 'legal', values: { ...noticeDraft, extraField: true } }],
})

const pubProj = publicLegalProjection(2, policyV1)
const pubSnap = legalProjectionSnapshot('test', pubProj)

function measure(name: string, warmup: number, samples: number, fn: (iteration: number) => void) {
  for (let i = 0; i < warmup; i += 1) fn(i)
  const timings = new Float64Array(samples)
  for (let i = 0; i < samples; i += 1) {
    const start = performance.now()
    fn(i)
    timings[i] = (performance.now() - start) * 1000
  }
  timings.sort()
  const percentile = (p: number) => Number(timings[Math.ceil(samples * p) - 1].toFixed(2))
  console.log(JSON.stringify({
    name,
    warmup,
    samples,
    concurrency: 1,
    unit: 'microseconds',
    percentile: 'nearest-rank',
    environment: `node ${process.version} ${process.platform}`,
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
  }))
}

measure('legalPolicySchema.parse', 2000, 10000, () => {
  legalPolicySchema.parse(policyV1)
})

measure('assessLegalRead qualified snapshot', 2000, 10000, () => {
  const result = assessLegalRead(fixtureSnap, runtimeCtx)
  if (result.status !== 'available') throw new Error(`Expected available, got ${result.status}`)
})

measure('readRuntime with qualified legal section', 2000, 10000, () => {
  readRuntime(fixtureSnap, runtimeCtx)
})

measure('validateDraft notice-only legal update', 2000, 10000, () => {
  const result = validateDraft(draftNoticeJson, {
    base: fixtureSnap,
    runtime: { ...runtimeCtx, legalQualifications: [qualNotice] },
    allowedSections: ['legal'],
  })
  if (result.status !== 'valid') throw new Error(`Expected valid draft, got ${result.status}`)
})

measure('validateDraft reject extra-field legal draft', 2000, 10000, () => {
  const result = validateDraft(invalidDraftJson, {
    base: fixtureSnap,
    runtime: runtimeCtx,
    allowedSections: ['legal'],
  })
  if (result.status !== 'invalid') throw new Error(`Expected invalid draft, got ${result.status}`)
})

measure('versionLegalPolicy notice-only update', 2000, 10000, (i) => {
  versionLegalPolicy(noticeTargetPolicy, policyV1, `legal.${i + 2}`, () => `track-${i + 2}`)
})

measure('rollbackLegalPolicy contractual non-revival', 2000, 10000, (i) => {
  rollbackLegalPolicy(policyV1, noticeTargetPolicy, `legal.rb.${i + 2}`, () => `rb-${i + 2}`)
})

measure('publicLegalProjection + cache admission', 2000, 10000, () => {
  const cache = createLegalProjectionCache('test')
  cache.admit(pubSnap)
})
