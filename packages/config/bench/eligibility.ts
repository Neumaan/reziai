import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { validateDraft } from '../src/draft.ts'
import {
  eligibilityPolicySchema, eligibilityStatementDigest, rollbackEligibilityPolicy, versionEligibilityPolicy,
} from '../src/eligibility-policy.ts'
import type { EligibilityQualification } from '../src/eligibility-policy.ts'
import { assessEligibilityRead, readRuntime, verificationRuntimeContext, verificationRuntimeFixture } from '../src/runtime.ts'
import type { RuntimeContext } from '../src/runtime.ts'

// Reproducible RS-002 Topic 8.1 eligibility CPU benchmark using synthetic multi-market fixtures.
// Local CPU microbenchmark (single-threaded, concurrency 1): no acceptance thresholds, not a
// production performance measurement and not executed by CI. Percentiles use the
// nearest-rank convention — the p-th percentile of n ascending samples is the ceil(p·n)-th
// value — matching the PG16 benchmark family in packages/db/tests.

const deployment = {
  environment: 'test',
  issuer: 'https://verification.clerk.accounts.dev',
  providerTokenLifetimeMs: 60_000,
  providerMaxSessionAgeMs: 3_600_000,
  providerActivityQualified: false,
} as const

function buildSyntheticPolicy(marketCount: number, stmtSuffix = '1') {
  const markets = Array.from({ length: marketCount }, (_, index) => {
    const code = `MKT-${String(index + 1).padStart(2, '0')}`
    const text = `SYNTHETIC TEST STATEMENT (${code}) v${stmtSuffix} - local benchmark fixture only.`
    return {
      code,
      policyVersion: `elig-mkt-${index + 1}.${stmtSuffix}`,
      minimumAgeYears: index % 2 === 0 ? 18 : 21,
      statement: {
        version: `synthetic-stmt-${index + 1}.${stmtSuffix}`,
        text,
      },
      qualification: `qual-mkt-${index + 1}.1`,
    }
  })
  return {
    schemaVersion: 1 as const,
    version: `eligibility.${stmtSuffix}`,
    environment: 'test' as const,
    evidenceClass: 'self-attestation' as const,
    defaultDecision: 'denied' as const,
    markets,
  }
}

function buildQualifications(policy: ReturnType<typeof buildSyntheticPolicy>): EligibilityQualification[] {
  return policy.markets.map((market) => ({
    kind: 'market-adult-eligibility',
    id: market.qualification,
    environment: 'test',
    evidenceClass: 'self-attestation',
    status: 'current',
    markets: [{
      code: market.code,
      minimumAgeYears: market.minimumAgeYears,
      statementVersion: market.statement.version,
      statementDigest: eligibilityStatementDigest(market.statement.text),
    }],
  }))
}

const twoMarketRaw = buildSyntheticPolicy(2, '1')
const twoMarketPolicy = eligibilityPolicySchema.parse(twoMarketRaw)
const maxMarketRaw = buildSyntheticPolicy(64, '1')
const maxMarketPolicy = eligibilityPolicySchema.parse(maxMarketRaw)

const base = verificationRuntimeFixture('test')
const twoFixture = { ...base, policies: { ...base.policies, eligibility: twoMarketPolicy } }
const maxFixture = { ...base, policies: { ...base.policies, eligibility: maxMarketPolicy } }

const twoRuntime: RuntimeContext = {
  ...verificationRuntimeContext(deployment),
  eligibilityQualifications: buildQualifications(twoMarketRaw),
}
const maxRuntime: RuntimeContext = {
  ...verificationRuntimeContext(deployment),
  eligibilityQualifications: buildQualifications(maxMarketRaw),
}

const draftTwoJson = JSON.stringify({
  schemaVersion: 1,
  expectedActivePublication: twoFixture.source,
  reason: 'Benchmark market-local eligibility update preserving unrelated market',
  changes: [{
    section: 'eligibility',
    values: {
      evidenceClass: 'self-attestation',
      defaultDecision: 'denied',
      markets: [
        {
          code: twoMarketPolicy.markets[0].code,
          minimumAgeYears: 19,
          statement: twoMarketPolicy.markets[0].statement,
          qualification: twoMarketPolicy.markets[0].qualification,
        },
        {
          code: twoMarketPolicy.markets[1].code,
          minimumAgeYears: twoMarketPolicy.markets[1].minimumAgeYears,
          statement: twoMarketPolicy.markets[1].statement,
          qualification: twoMarketPolicy.markets[1].qualification,
        },
      ],
    },
  }],
})

// Revalidate first market qualification under age 19 for draft benchmark.
const draftTwoRuntime: RuntimeContext = {
  ...twoRuntime,
  eligibilityQualifications: [
    {
      ...twoRuntime.eligibilityQualifications![0],
      markets: [{
        ...twoRuntime.eligibilityQualifications![0].markets[0],
        minimumAgeYears: 19,
      }],
    },
    twoRuntime.eligibilityQualifications![1],
  ],
}
const draftTwoContext = { base: twoFixture, runtime: draftTwoRuntime, allowedSections: ['eligibility'] as const }

const invalidDraftJson = JSON.stringify({
  schemaVersion: 1,
  expectedActivePublication: twoFixture.source,
  reason: 'Benchmark rejection of 65-market overflow draft',
  changes: [{
    section: 'eligibility',
    values: {
      evidenceClass: 'self-attestation',
      defaultDecision: 'denied',
      markets: buildSyntheticPolicy(65, '1').markets.map(({ policyVersion: _pv, ...rest }) => rest),
    },
  }],
})

const updatedTwo = eligibilityPolicySchema.parse({
  ...twoMarketPolicy,
  markets: [
    { ...twoMarketPolicy.markets[0], minimumAgeYears: 19 },
    twoMarketPolicy.markets[1],
  ],
})

assert.equal(eligibilityPolicySchema.safeParse(twoMarketRaw).success, true)
assert.equal(eligibilityPolicySchema.safeParse(maxMarketRaw).success, true)
assert.equal(readRuntime(twoFixture, twoRuntime).eligibility?.markets.length, 2)
assert.equal(assessEligibilityRead(twoFixture, twoRuntime).status, 'available')
assert.equal(assessEligibilityRead(maxFixture, maxRuntime).status, 'available')
assert.equal(validateDraft(draftTwoJson, draftTwoContext).status, 'valid')
assert.equal(validateDraft(invalidDraftJson, { base: twoFixture, runtime: twoRuntime, allowedSections: ['eligibility'] }).status, 'invalid')

const warmupCount = 2_000
const sampleCount = 10_000

function measure(name: string, run: () => unknown) {
  for (let i = 0; i < warmupCount; i++) run()
  const samples = Array.from({ length: sampleCount }, () => {
    const start = performance.now()
    run()
    return (performance.now() - start) * 1000
  }).sort((a, b) => a - b)
  console.log(JSON.stringify({
    name,
    warmup: warmupCount,
    samples: sampleCount,
    concurrency: 1,
    unit: 'microseconds',
    percentile: 'nearest-rank',
    environment: `node ${process.version} ${process.platform}`,
    errors: 0,
    p50: Number(samples[Math.ceil(sampleCount * 0.50) - 1].toFixed(2)),
    p95: Number(samples[Math.ceil(sampleCount * 0.95) - 1].toFixed(2)),
    p99: Number(samples[Math.ceil(sampleCount * 0.99) - 1].toFixed(2)),
  }))
}

let seq = 0
const allocate = (code: string) => `bench-${code.toLowerCase()}.${++seq}`

measure('strict eligibility policy parse (2 markets)', () => eligibilityPolicySchema.parse(twoMarketRaw))
measure('strict eligibility policy parse (64 markets)', () => eligibilityPolicySchema.parse(maxMarketRaw))
measure('scoped runtime read (2 markets)', () => readRuntime(twoFixture, twoRuntime))
measure('scoped eligibility assessment (64 markets)', () => assessEligibilityRead(maxFixture, maxRuntime))
measure('validate market-local eligibility draft (2 markets)', () => validateDraft(draftTwoJson, draftTwoContext))
measure('reject over-limit 65-market eligibility draft', () =>
  validateDraft(invalidDraftJson, { base: twoFixture, runtime: twoRuntime, allowedSections: ['eligibility'] }))
measure('market-scoped versioning (2 markets)', () =>
  versionEligibilityPolicy(updatedTwo, twoMarketPolicy, `elig.${++seq}`, allocate))
measure('market-scoped rollback re-versioning (2 markets)', () =>
  rollbackEligibilityPolicy(twoMarketPolicy, updatedTwo, `elig.${++seq}`, allocate))
