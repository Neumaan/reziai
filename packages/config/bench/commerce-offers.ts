import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { commercePolicySchema } from '../src/commerce-route.ts'
import type { CommercePolicy } from '../src/commerce-route.ts'
import {
  commerceOffersSchema, publicOffersProjectionSchema, resolveCommerceOfferBindings,
} from '../src/commerce-offers.ts'
import { readRuntime, verificationRuntimeContext, verificationRuntimeFixture } from '../src/runtime.ts'
import type { RuntimeContext } from '../src/runtime.ts'
import { eligibilityPolicyFixture, eligibilityQualificationsFixture } from '../tests/eligibility-fixture.ts'
import { legalPolicyFixture, legalQualificationFixture } from '../tests/legal-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../tests/privacy-fixture.ts'

const deployment = {
  environment: 'test',
  issuer: 'https://verification.clerk.accounts.dev',
  providerTokenLifetimeMs: 60_000,
  providerMaxSessionAgeMs: 3_600_000,
  providerActivityQualified: false,
} as const

// Reproducible RS-005 Topic 12.1 commerce offers CPU benchmark using the synthetic fixture
// shapes. Records observed local p50/p95/p99 microseconds without defining acceptance
// thresholds.

const legal = legalPolicyFixture('test')
const terms = legal.contractual.documents['refund-pass-terms']
const routeVersionId = '00000000-0000-4000-8000-0000000000b1'
const route = {
  routeKey: 'bench-route', sellerProfileId: '00000000-0000-4000-8000-0000000000a1',
  merchantAccountId: '00000000-0000-4000-8000-0000000000a2', routeVersionId, provider: 'dodo',
  sellerOfRecord: { reference: 'disclosure.1', label: 'Benchmark Merchant of Record' },
  supportedMarkets: ['MKT-ALPHA'], chargeCurrency: 'CAD', remittanceCurrency: 'USD',
  bankCreditCurrency: 'EUR', qualification: 'bench-route-evidence.1',
}
const offerFor = (offerId: string, amountMinor: number) => ({
  offerId, market: 'MKT-ALPHA', currency: 'CAD', amountMinor, durationDays: 30,
  expiryTermsRef: terms.version, refundTermsRef: terms.version, providerPriceRef: 'bench_price_1',
  routeVersionId,
  allowances: { allowancesSchemaVersion: 1, units: [
    { unit: 'ai.completions.budget', definitionVersion: 1, included: 4 },
    { unit: 'assessments.runs', definitionVersion: 1, included: 3 },
    { unit: 'exports.document.credits', definitionVersion: 1, included: 2 },
  ] },
})

// Two offer sets: the shipped single-offer shape and a 64-offer maximum catalog.
const oneOfferPolicyRaw = {
  schemaVersion: 1, environment: 'test', version: 'commerce.bench.1',
  activeSellerProfileId: route.sellerProfileId, routes: [route],
  offers: { schemaVersion: 1, version: 'offers.bench.1', offers: [offerFor('pass.synthetic', 1000)] },
}
const maxOfferPolicyRaw = {
  ...oneOfferPolicyRaw,
  offers: { schemaVersion: 1, version: 'offers.bench.max',
    offers: Array.from({ length: 64 }, (_, index) => offerFor(`pass.bench-${index + 1}`, 1000 + index)) },
}

const oneOfferPolicy = commercePolicySchema.parse(oneOfferPolicyRaw) as CommercePolicy
const maxOfferPolicy = commercePolicySchema.parse(maxOfferPolicyRaw) as CommercePolicy

const commerceRuntime: RuntimeContext = {
  ...verificationRuntimeContext(deployment),
  supportedCapabilities: [...verificationRuntimeContext(deployment).supportedCapabilities,
    'commerce.seller-routes' as const, 'commerce.offers' as const],
  qualifications: verificationRuntimeContext(deployment).qualifications
    ?.map((qualification) => ({ ...qualification, source: 'local-publication' as const })),
  eligibilityQualifications: eligibilityQualificationsFixture('test', 'local-publication'),
  legalQualifications: [legalQualificationFixture('test', legal, { source: 'local-publication' })],
  privacyQualifications: [privacyQualificationFixture('test', { source: 'local-publication' })],
  commerceQualifications: (() => {
    const { qualification, ...routeBinding } = route
    return [{
      ...routeBinding, kind: 'commerce-seller-route', id: qualification, environment: 'test',
      source: 'local-publication', status: 'current', releaseOwnerApprovalDigest: 'a'.repeat(64),
    }]
  })(),
}
const commerceSnapshot = {
  environment: 'test', schemaVersion: 1,
  source: {
    kind: 'published' as const,
    publication: { id: '00000000-0000-4000-8000-0000000000f1', version: 7 },
    settings: { id: '00000000-0000-4000-8000-0000000000f2', version: 3 },
    catalog: { id: '00000000-0000-4000-8000-0000000000f3', version: 1 },
  },
  policies: { ...verificationRuntimeFixture('test').policies, legal,
    eligibility: eligibilityPolicyFixture('test'), privacy: privacyPolicyFixture('test'),
    commerce: oneOfferPolicy },
}
assert.equal(readRuntime(commerceSnapshot, { ...commerceRuntime, nowMs: Date.now() }).commerce?.offers?.offers.length, 1)

const projectionFixture = {
  version: 'offers.bench.1',
  offers: [{
    offerId: 'pass.synthetic', market: 'MKT-ALPHA', currency: 'CAD', amountMinor: 1000,
    durationDays: 30, refundTermsRef: terms.version, expiryTermsSummary: terms.summary,
    sellerDisclosureLabel: route.sellerOfRecord.label,
  }],
}
assert.equal(publicOffersProjectionSchema.safeParse(projectionFixture).success, true)
assert.equal(resolveCommerceOfferBindings(oneOfferPolicy.offers!, oneOfferPolicy.routes, legal)?.length, 1)
assert.equal(resolveCommerceOfferBindings(maxOfferPolicy.offers!, maxOfferPolicy.routes, legal)?.length, 64)
assert.equal(commerceOffersSchema.safeParse(oneOfferPolicyRaw.offers).success, true)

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
    unit: 'microseconds',
    errors: 0,
    p50: Number(samples[Math.floor(sampleCount * 0.50)].toFixed(2)),
    p95: Number(samples[Math.floor(sampleCount * 0.95)].toFixed(2)),
    p99: Number(samples[Math.floor(sampleCount * 0.99)].toFixed(2)),
  }))
}

measure('strict commerce policy parse (1 offer)', () => commercePolicySchema.parse(oneOfferPolicyRaw))
measure('strict commerce policy parse (64 offers)', () => commercePolicySchema.parse(maxOfferPolicyRaw))
measure('strict offers section parse (64 offers)', () => commerceOffersSchema.parse(maxOfferPolicyRaw.offers))
measure('offer/route binding resolution (1 offer)', () =>
  resolveCommerceOfferBindings(oneOfferPolicy.offers!, oneOfferPolicy.routes, legal))
measure('offer/route binding resolution (64 offers)', () =>
  resolveCommerceOfferBindings(maxOfferPolicy.offers!, maxOfferPolicy.routes, legal))
measure('scoped runtime read with commerce (1 offer)', () =>
  readRuntime(commerceSnapshot, { ...commerceRuntime, nowMs: Date.now() }))
measure('public offers projection parse', () => publicOffersProjectionSchema.parse(projectionFixture))
measure('public offers projection rejection (extra field)', () =>
  publicOffersProjectionSchema.safeParse({ ...projectionFixture, merchantAccountId: 'leaked' }))
