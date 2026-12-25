import assert from 'node:assert/strict'
import { test } from 'node:test'
import { capabilityRegistry } from '../src/capabilities.ts'
import {
  commerceOffersSchema, publicOffersProjectionSchema, resolveCommerceOfferBindings, sameCommerceOffersContent,
  summarizeCommerceOffers,
} from '../src/commerce-offers.ts'
import type { CommerceOffersPolicy } from '../src/commerce-offers.ts'
import { commerceRouteSchema, localCommerceRouteQualification, versionCommercePolicy } from '../src/commerce-route.ts'
import type { CommerceRoute } from '../src/commerce-route.ts'
import { publicationDiff, validateDraft, versionDraftPolicies } from '../src/draft.ts'
import {
  assessEligibilityRead, assessLegalRead, baseReference, decodeRuntime, readRuntime,
  verificationRuntimeContext, verificationRuntimeFixture,
} from '../src/runtime.ts'
import type { RuntimeContext, RuntimeSnapshot } from '../src/runtime.ts'
import type { LegalPolicy } from '../src/legal-policy.ts'
import { eligibilityPolicyFixture, eligibilityQualificationsFixture, syntheticMarketA, syntheticMarketB } from './eligibility-fixture.ts'
import { legalPolicyFixture, legalQualificationFixture } from './legal-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from './privacy-fixture.ts'

const nowMs = Date.parse('2026-12-25T12:00:00Z')
const supplier = '00000000-0000-4000-8000-000000000001'
const route = commerceRouteSchema.parse({
  routeKey: 'route.1', sellerProfileId: supplier, merchantAccountId: '00000000-0000-4000-8000-000000000002',
  routeVersionId: '00000000-0000-4000-8000-000000000003', provider: 'dodo',
  sellerOfRecord: { reference: 'disclosure.1', label: 'Verification Merchant of Record' },
  supportedMarkets: [syntheticMarketA], chargeCurrency: 'CAD', remittanceCurrency: 'USD', bankCreditCurrency: 'EUR',
  qualification: 'route-evidence.1',
})
const { qualification, ...routeBinding } = route
const evidence = localCommerceRouteQualification.parse({
  ...routeBinding, id: qualification, status: 'current', environment: 'test', kind: 'commerce-seller-route',
  source: 'local-publication', releaseOwnerApprovalDigest: 'a'.repeat(64), expiresAtMs: nowMs + 1000,
})
const legal = legalPolicyFixture('test')
const terms = legal.contractual.documents['refund-pass-terms']
const offer = {
  offerId: 'pass.synthetic', market: syntheticMarketA, currency: 'CAD', amountMinor: 1000, durationDays: 30,
  expiryTermsRef: terms.version, refundTermsRef: terms.version, providerPriceRef: 'private_price_1',
  routeVersionId: route.routeVersionId,
  allowances: { allowancesSchemaVersion: 1, units: [
    { unit: 'exports.document.credits', definitionVersion: 1, included: 2 },
    { unit: 'assessments.runs', definitionVersion: 1, included: 3 },
    { unit: 'ai.completions.budget', definitionVersion: 1, included: 4 },
  ] },
}
const offers = { schemaVersion: 1, version: 'offers.1', offers: [offer] }
const fixture = verificationRuntimeFixture('test')
const verified = verificationRuntimeContext({
  environment: 'test', issuer: 'https://verification.clerk.accounts.dev',
  providerMaxSessionAgeMs: 3_600_000, providerActivityQualified: false, providerTokenLifetimeMs: 60_000,
})
const runtime: RuntimeContext = {
  ...verified, nowMs, supportedCapabilities: [...verified.supportedCapabilities, 'commerce.seller-routes', 'commerce.offers'],
  qualifications: verified.qualifications?.map((entry) => ({ ...entry, source: 'local-publication' })),
  eligibilityQualifications: eligibilityQualificationsFixture('test', 'local-publication'),
  legalQualifications: [legalQualificationFixture('test', legal, { source: 'local-publication' })],
  privacyQualifications: [privacyQualificationFixture('test', 'local-publication')],
  commerceQualifications: [evidence],
}
const commerce = { schemaVersion: 1, environment: 'test', version: 'commerce.1', activeSellerProfileId: supplier, routes: [route] }
const input = {
  ...fixture,
  source: {
    kind: 'published', publication: { id: '00000000-0000-4000-8000-000000000011', version: 1 },
    settings: { id: '00000000-0000-4000-8000-000000000012', version: 1 },
    catalog: { id: '00000000-0000-4000-8000-000000000013', version: 1 },
  },
  policies: {
    ...fixture.policies, eligibility: eligibilityPolicyFixture('test'), legal, commerce,
    privacy: privacyPolicyFixture('test'),
  },
}
const withOffers = (section: unknown = offers) => ({
  ...input, policies: { ...input.policies, commerce: { ...commerce, offers: section } },
})

function decode(input: unknown): RuntimeSnapshot {
  const snapshot = decodeRuntime(input)
  if (!snapshot.success) assert.fail(snapshot.error.message)
  return snapshot.data
}

function draftFor(section: unknown, base = decode(input), context: RuntimeContext = runtime) {
  return validateDraft(JSON.stringify({
    schemaVersion: 1, expectedActivePublication: baseReference(base), reason: 'Review synthetic pass offer',
    changes: [{ section: 'commerce', values: { activeSellerProfileId: supplier, routes: [route], offers: section } }],
  }), { base, runtime: context, allowedSections: ['commerce'] })
}

// Pure coherence resolution: parse the offers policy first, then bind each offer to its exact
// configured route. The authoritative DB projector and runtime validation share this resolver.
function resolve(section: unknown, routes: readonly CommerceRoute[] = [route], legalPolicy: LegalPolicy = legal) {
  const policy = commerceOffersSchema.safeParse(section)
  return policy.success ? resolveCommerceOfferBindings(policy.data, routes, legalPolicy) : undefined
}

test('validates a scoped RS-003 draft, allocates offer versions, and binds offers to exact routes', () => {
  const { version: _version, ...authored } = offers
  const base = decode(input)
  const draft = draftFor(authored, base)
  if (draft.status !== 'valid') assert.fail(JSON.stringify(draft))
  assert.deepEqual(draft.effects, [{ section: 'commerce', scope: 'server', capabilities: ['commerce.seller-routes', 'commerce.offers'] }])
  const published = { ...base, policies: versionDraftPolicies(draft.candidate, base.policies, draft.effects, 'publish.2') }
  const next = readRuntime(published, runtime).commerce
  assert.equal(next?.offers?.version, 'publish.2')
  // Runtime validation and the DB projector share the pure resolver (route, currency, market,
  // terms and offer-scope checks); the allowlisted public DTO is built and parsed exclusively
  // inside the authoritative DB projector.
  const policy: CommerceOffersPolicy = next?.offers ?? offers
  assert.deepEqual(resolve(policy, next?.routes), [{ offer: policy.offers[0], route }])
  assert.equal(publicOffersProjectionSchema.safeParse({
    version: 'offers.1',
    offers: [{
      offerId: offer.offerId, market: offer.market, currency: offer.currency, amountMinor: offer.amountMinor,
      durationDays: 30, refundTermsRef: terms.version, expiryTermsSummary: terms.summary,
      sellerDisclosureLabel: route.sellerOfRecord.label,
    }],
  }).success, true)
  assert.equal(publicOffersProjectionSchema.safeParse({
    version: 'offers.1',
    offers: [{
      offerId: offer.offerId, market: offer.market, currency: offer.currency, amountMinor: offer.amountMinor,
      durationDays: 30, refundTermsRef: terms.version, expiryTermsSummary: terms.summary,
      sellerDisclosureLabel: route.sellerOfRecord.label, providerPriceRef: offer.providerPriceRef, routeVersionId: route.routeVersionId,
    }],
  }).success, false)
  const summary = summarizeCommerceOffers(undefined, next?.offers)
  assert.deepEqual(publicationDiff.parse({
    sections: ['commerce'], versions: [{ section: 'commerce', before: 'commerce.1', after: 'publish.2' }], offers: summary,
  }).offers, { before: null, after: 'publish.2' })
  const clock = { ...runtime, nowMs: evidence.expiresAtMs }
  assert.equal(readRuntime(published, clock).commerce, undefined)
  assert.notEqual(draftFor(authored, base, clock).status, 'valid')
  assert.equal(draftFor({ ...authored, offers: [{ ...offer, allowances: { ...offer.allowances, units: [...offer.allowances.units].reverse() } }] },
    published).status, 'invalid')
  assert.equal(versionCommercePolicy(next!, next, 'publish.3').offers?.version, 'publish.2')
  assert.equal(draftFor(authored, base, { ...runtime, supportedCapabilities: verified.supportedCapabilities }).status, 'invalid')
  const repriced = draftFor({ ...authored, offers: [{ ...offer, amountMinor: 1250 }] }, published)
  if (repriced.status !== 'valid') assert.fail(JSON.stringify(repriced))
  const repricedPolicies = versionDraftPolicies(repriced.candidate, published.policies, repriced.effects, 'publish.3')
  assert.equal(repricedPolicies.commerce?.offers?.version, 'publish.3')
  assert.deepEqual(summarizeCommerceOffers(next?.offers, repricedPolicies.commerce?.offers), {
    before: 'publish.2', after: 'publish.3',
  })
})

test('rejects malformed offers and allowance definitions without accepting caller-supplied registries', () => {
  for (const bad of [
    { ...offer, amountMinor: 0 }, { ...offer, durationDays: 31 }, { ...offer, market: 'invalid market' },
    { ...offer, currency: 'ZZZ' }, { ...offer, providerPriceRef: 'https://example.test/price' },
    { ...offer, allowances: { ...offer.allowances, allowancesSchemaVersion: undefined } },
    { ...offer, allowances: { ...offer.allowances, allowancesSchemaVersion: 2 } },
    { ...offer, allowances: { ...offer.allowances, units: offer.allowances.units.slice(1) } },
    ...[
      { unit: 'unknown.unit' }, { definitionVersion: undefined }, { definitionVersion: 2 },
      { included: 0 }, { included: -1 }, { definition: { period: 'day' } },
    ].map((extra) => ({ ...offer, allowances: {
      ...offer.allowances, units: [{ ...offer.allowances.units[0], ...extra }, ...offer.allowances.units.slice(1)],
    } })),
  ]) assert.equal(commerceOffersSchema.safeParse({ ...offers, offers: [bad] }).success, false)
  assert.equal(commerceOffersSchema.safeParse({ ...offers, offers: [offer, offer] }).success, false)
  assert.equal(commerceOffersSchema.safeParse({ ...offers, allowanceDefinitions: {} }).success, false)
})

test('fails closed on unmatched route, legal terms and production fixtures while preserving unrelated reads', () => {
  const prior = readRuntime(input, runtime)
  assert.ok(prior.identity && prior.privacy && prior.eligibility && prior.legal && prior.commerce)
  for (const invalid of [
    { ...offer, market: syntheticMarketB }, { ...offer, currency: 'USD' }, { ...offer, expiryTermsRef: 'other.1' },
    { ...offer, routeVersionId: '00000000-0000-4000-8000-000000000004' }, { ...offer, allowances: null },
  ]) {
    const snapshot = withOffers({ ...offers, offers: [invalid] })
    assert.equal(resolve({ ...offers, offers: [invalid] }), undefined)
    assert.deepEqual(readRuntime(snapshot, runtime), prior)
    assert.equal(assessLegalRead(snapshot, runtime).status, 'available')
    assert.equal(assessEligibilityRead(snapshot, runtime).status, 'available')
    assert.equal(draftFor({ schemaVersion: 1, offers: [invalid] }).status, 'invalid')
  }
  assert.deepEqual(capabilityRegistry['commerce.offers'].dependencies,
    ['identity.session', 'eligibility.adult-market', 'policy.acceptance', 'commerce.seller-routes'])
  const production = { ...withOffers(), environment: 'production', policies: {
    presentation: fixture.policies.presentation, commerce: { ...commerce, environment: 'production', offers },
  } }
  assert.equal(decodeRuntime(production).success, false)
})

test('offer binding resolution is pure coherence and confers no authorization', () => {
  // The resolver is the shared coherence check (exact route match, currency, market, terms and
  // offer scope). It never mints or inspects authorization evidence: public offer projection is
  // decided exclusively by the authoritative DB projector, which asserts the registry itself.
  const policy = commerceOffersSchema.parse(offers)
  const secondRoute = commerceRouteSchema.parse({ ...route, routeKey: 'route.2',
    routeVersionId: '00000000-0000-4000-8000-000000000004', qualification: 'route-evidence.2' })
  assert.deepEqual(resolveCommerceOfferBindings(policy, [route], legal), [{ offer: policy.offers[0], route }])
  // No configured route carries the offer's route version.
  assert.equal(resolveCommerceOfferBindings(policy, [secondRoute], legal), undefined)
  // Two configured routes claim the same route version: the match is ambiguous.
  assert.equal(resolveCommerceOfferBindings(policy, [route, { ...route, qualification: 'route-evidence.2' }], legal), undefined)
  // The legal offer scope must still admit the offer.
  const scoped = legalPolicyFixture('test', { acceptanceScope: {
    marketScope: { kind: 'all-qualified' }, offerScope: { kind: 'explicit', offerIds: ['other.pass'] },
  } })
  assert.equal(resolveCommerceOfferBindings(policy, [route], scoped), undefined)
  // The deployed capability list keeps offers out of the runtime projection entirely.
  assert.ok(readRuntime(withOffers(), runtime).commerce?.offers)
  assert.equal(readRuntime(withOffers(), { ...runtime, supportedCapabilities: verified.supportedCapabilities }).commerce, undefined)
})

test('offer content comparison is independent of commerce-section presence', () => {
  const current = commerceOffersSchema.parse(offers)
  const repriced = commerceOffersSchema.parse({ ...offers, offers: [{ ...offer, amountMinor: 1250 }] })
  assert.equal(sameCommerceOffersContent(undefined, undefined), true)
  assert.equal(sameCommerceOffersContent(current, current), true)
  assert.equal(sameCommerceOffersContent(undefined, current), false)
  assert.equal(sameCommerceOffersContent(current, undefined), false)
  assert.equal(sameCommerceOffersContent(current, repriced), false)
})

test('runtime validation fails closed when the authoritative route registry withdraws a qualification', () => {
  // The publication projector drops qualifications whose registry rows became unqualified (e.g.
  // an inactive merchant) before any projection runs; runtime validation then fails closed on
  // that withdrawn evidence while unrelated reads stay available (Topic 12.1 §2.2–§2.3).
  const withdrawn: RuntimeContext = { ...runtime, commerceQualifications: [] }
  assert.equal(readRuntime(withOffers(), withdrawn).commerce, undefined)
  assert.equal(assessLegalRead(withOffers(), withdrawn).status, 'available')
  assert.equal(assessEligibilityRead(withOffers(), withdrawn).status, 'available')
  assert.ok(readRuntime(withOffers(), runtime).commerce?.offers)
})
