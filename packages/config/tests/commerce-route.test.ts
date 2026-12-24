import assert from 'node:assert/strict'
import { test } from 'node:test'
import { commercePolicySchema, commerceRouteMatchesQualification, localCommerceRouteQualification, publicCommerceRoute } from '../src/commerce-route.ts'
import { readRuntime, verificationRuntimeContext, verificationRuntimeFixture } from '../src/runtime.ts'

const supplier = '00000000-0000-4000-8000-000000000001'
const route = {
  routeKey: 'route.1',
  sellerProfileId: supplier,
  merchantAccountId: '00000000-0000-4000-8000-000000000002',
  routeVersionId: '00000000-0000-4000-8000-000000000003',
  provider: 'dodo',
  sellerOfRecord: { reference: 'seller-disclosure.1', label: 'Verification Merchant of Record' },
  supportedMarkets: ['MKT-ALPHA'],
  chargeCurrency: 'CAD',
  remittanceCurrency: 'USD',
  bankCreditCurrency: 'EUR',
  qualification: 'route-evidence.1',
}
const input = { schemaVersion: 1, environment: 'test', version: 'commerce.1', activeSellerProfileId: supplier, routes: [route] }

test('validates exact commerce route evidence and allowlists public disclosure', () => {
  const policy = commercePolicySchema.parse(input)
  const { qualification, ...binding } = policy.routes[0]
  const evidence = localCommerceRouteQualification.parse({
    ...binding, id: qualification, status: 'current', environment: 'test', kind: 'commerce-seller-route',
    source: 'local-publication', releaseOwnerApprovalDigest: 'a'.repeat(64),
  })
  assert.equal(commerceRouteMatchesQualification(policy.routes[0], evidence), true)
  assert.equal(commerceRouteMatchesQualification(policy.routes[0], { ...evidence, bankCreditCurrency: 'GBP' }), false)
  assert.deepEqual(publicCommerceRoute(policy.routes[0]), {
    sellerOfRecord: route.sellerOfRecord, supportedMarkets: route.supportedMarkets, chargeCurrency: route.chargeCurrency,
  })
  for (const invalid of [
    { ...input, environment: 'production' },
    { ...input, routes: [{ ...route, chargeCurrency: 'ZZZ' }] },
    { ...input, routes: [{ ...route, apiCredentialRef: 'private.1' }] },
    { ...input, routes: [route, { ...route, routeKey: 'route.2' }] },
  ]) assert.equal(commercePolicySchema.safeParse(invalid).success, false)
})

test('isolates unavailable or malformed commerce from existing capabilities', () => {
  const fixture = verificationRuntimeFixture('test')
  const context = verificationRuntimeContext({
    environment: 'test', issuer: 'https://verified.clerk.accounts.dev',
    providerMaxSessionAgeMs: 3_600_000, providerActivityQualified: false, providerTokenLifetimeMs: 60_000,
  })
  const current = readRuntime(fixture, context)
  for (const commerce of [input, { ...input, environment: 'production' }, { routes: null }]) {
    assert.deepEqual(readRuntime({ ...fixture, policies: { ...fixture.policies, commerce } }, context), current)
  }
})
