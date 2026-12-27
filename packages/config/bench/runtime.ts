import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { readIdentityPolicy } from '../src/auth-policy.ts'
import { validateDraft } from '../src/draft.ts'
import { readRuntime, verificationRuntimeContext, verificationRuntimeFixture } from '../src/runtime.ts'

const fixture = verificationRuntimeFixture('test')
const deployment = {
  environment: 'test',
  issuer: 'https://verification.clerk.accounts.dev',
  providerTokenLifetimeMs: 60_000,
  providerMaxSessionAgeMs: 3_600_000,
  providerActivityQualified: false,
} as const
const runtime = verificationRuntimeContext(deployment)
const context = { base: fixture, runtime, allowedSections: ['presentation', 'identity'] as const }
const policy = fixture.policies.identity.policy
const { environment, schemaVersion, version, ...values } = policy
const proposal = {
  schemaVersion: 1,
  expectedActivePublication: fixture.source,
  reason: 'Benchmark a revised palette and identity verification budget',
  changes: [
    { section: 'presentation', values: { ...fixture.policies.presentation.brand, '--rs-brand-highlight': '#F8CC70' } },
    { section: 'identity', values: { ...values, providerAttemptTimeoutMs: 1600 } },
  ],
}
const valid = JSON.stringify(proposal)
const atLimit = valid.padEnd(65_536)
const invalid = JSON.stringify({
  ...proposal,
  changes: [proposal.changes[0], { section: 'identity', values: { ...values, providerAttemptTimeoutMs: 0 } }],
})

assert.equal(readRuntime(fixture, runtime).identity?.policy.version, version)
assert.equal(validateDraft(valid, context).status, 'valid')
assert.equal(validateDraft(atLimit, context).status, 'valid')
assert.equal(validateDraft(invalid, context).status, 'invalid')

const sampleCount = 20_000
// Reproducible runtime CPU benchmark on the verification fixtures. Local microbenchmark
// (single-threaded, concurrency 1): no acceptance thresholds, not a production performance
// measurement and not executed by CI. Percentiles use the nearest-rank convention — the
// p-th percentile of n ascending samples is the ceil(p·n)-th value — matching the PG16
// benchmark family in packages/db/tests.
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

measure('existing Topic 8.1 identity policy parser', () => readIdentityPolicy(policy, deployment))
measure('scoped runtime read', () => readRuntime(fixture, runtime))
measure('validate two changed sections', () => validateDraft(valid, context))
measure('validate a draft at the 64 KiB transport limit', () => validateDraft(atLimit, context))
measure('reject invalid identity budget', () => validateDraft(invalid, context))
