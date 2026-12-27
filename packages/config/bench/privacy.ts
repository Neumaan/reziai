import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { validateDraft } from '../src/draft.ts'
import { admitOptionalAnalytics } from '../src/privacy.ts'
import { privacyPolicySchema } from '../src/privacy-policy.ts'
import { readRuntime, verificationRuntimeContext, verificationRuntimeFixture } from '../src/runtime.ts'
import type { RuntimeContext } from '../src/runtime.ts'

// Reproducible Topic 15.1 privacy benchmark. It uses in-memory fixtures and records local
// CPU time only (single-threaded, concurrency 1); no acceptance threshold is defined here,
// it is not a production performance measurement and it is not executed by CI. Percentiles
// use the nearest-rank convention — the p-th percentile of n ascending samples is the
// ceil(p·n)-th value — matching the PG16 benchmark family in packages/db/tests.

const deployment = {
  environment: 'test',
  issuer: 'https://verification.clerk.accounts.dev',
  providerTokenLifetimeMs: 60_000,
  providerMaxSessionAgeMs: 3_600_000,
  providerActivityQualified: false,
} as const
const policy = privacyPolicySchema.parse({
  schemaVersion: 1,
  version: 'privacy.1',
  environment: 'test',
  notice: { version: 'synthetic-notice.1', text: 'SYNTHETIC TEST NOTICE - local benchmark fixture only.' },
  purposes: {
    'optional-analytics': {
      consent: 'explicit-opt-in',
      defaultDecision: 'denied',
      withdrawal: 'immediate',
      noticeVersion: 'synthetic-notice.1',
    },
  },
})
const base = verificationRuntimeFixture('test')
const fixture = { ...base, policies: { ...base.policies, privacy: policy } }
const runtime: RuntimeContext = {
  ...verificationRuntimeContext(deployment),
  privacyQualifications: [{
    kind: 'privacy-controls',
    id: 'privacy-controls.1',
    environment: 'test',
    status: 'current',
  }],
}
const draftContext = { base: fixture, runtime, allowedSections: ['privacy'] as const }
const proposal = {
  schemaVersion: 1,
  expectedActivePublication: fixture.source,
  reason: 'Benchmark a revised privacy notice and consent policy',
  changes: [{
    section: 'privacy',
    values: {
      notice: { version: 'synthetic-notice.2', text: 'SYNTHETIC TEST NOTICE - revised benchmark fixture only.' },
      purposes: {
        'optional-analytics': {
          consent: 'explicit-opt-in',
          defaultDecision: 'denied',
          withdrawal: 'immediate',
          noticeVersion: 'synthetic-notice.2',
        },
      },
    },
  }],
}
const valid = JSON.stringify(proposal)
const candidate = { purpose: 'optional-analytics', metadata: { surface: 'workspace', outcome: 'completed', count: 1, durationMs: 25 } }
const invalidCandidate = { purpose: 'optional-analytics', metadata: { surface: 'workspace', outcome: 'completed', text: 'resume text' } }
const granted = {
  policyAvailable: true,
  policyVersion: 'privacy.1',
  latestConsent: { decision: 'granted', policyVersion: 'privacy.1' },
} as const
const withdrawn = {
  policyAvailable: true,
  policyVersion: 'privacy.1',
  latestConsent: { decision: 'withdrawn', policyVersion: null },
} as const

assert.equal(privacyPolicySchema.safeParse(policy).success, true)
assert.equal(readRuntime(fixture, runtime).privacy?.version, 'privacy.1')
assert.equal(validateDraft(valid, draftContext).status, 'valid')
assert.equal(admitOptionalAnalytics(candidate, granted).admitted, true)
assert.equal(admitOptionalAnalytics(candidate, withdrawn).admitted, false)
assert.equal(admitOptionalAnalytics(invalidCandidate, granted).admitted, false)

const sampleCount = 20_000
function measure(name: string, run: () => unknown) {
  for (let index = 0; index < 5_000; index++) run()
  const samples = Array.from({ length: sampleCount }, () => {
    const started = performance.now()
    run()
    return (performance.now() - started) * 1000
  }).sort((left, right) => left - right)
  console.log(JSON.stringify({
    name, samples: sampleCount, concurrency: 1, unit: 'microseconds',
    percentile: 'nearest-rank', environment: `node ${process.version} ${process.platform}`,
    p50: Number(samples[Math.ceil(sampleCount * 0.50) - 1].toFixed(2)),
    p95: Number(samples[Math.ceil(sampleCount * 0.95) - 1].toFixed(2)),
    p99: Number(samples[Math.ceil(sampleCount * 0.99) - 1].toFixed(2)),
  }))
}

measure('parse strict privacy policy', () => privacyPolicySchema.safeParse(policy))
measure('scoped runtime read with privacy', () => readRuntime(fixture, runtime))
measure('validate changed privacy draft', () => validateDraft(valid, draftContext))
measure('admit optional analytics with current grant', () => admitOptionalAnalytics(candidate, granted))
measure('deny optional analytics after withdrawal', () => admitOptionalAnalytics(candidate, withdrawn))
measure('reject prohibited telemetry metadata', () => admitOptionalAnalytics(invalidCandidate, granted))
