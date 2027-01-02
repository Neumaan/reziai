import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { authIngress } from '../../api-contract/src/auth.ts'
import {
  eligibilityPolicyFixture, eligibilityQualificationsFixture, syntheticMarketA,
} from '../../config/tests/eligibility-fixture.ts'
import { legalPolicyFixture, legalQualificationFixture } from '../../config/tests/legal-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../config/tests/privacy-fixture.ts'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../auth/tests/fixtures.ts'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { readCommerceCredentials } from '@resume-studio/config/commerce-deployment'
import {
  commercePolicySchema, commerceRouteApprovalDigest, commerceRouteSchema, commerceTransitionDigest,
} from '@resume-studio/config/commerce-route'
import { routes } from '@resume-studio/config/routes'
import { bindGovernanceLogins } from './governance-command-fixture.ts'
import { connectDatabase } from '../src/client.ts'
import { commerceAdmissionErrorMap, CommerceError, createCommerceStore } from '../src/commerce.ts'
import { createGovernanceAuthorityConnection, createPublicationGovernance } from '../src/governance.ts'
import { createPublicationStore } from '../src/publication.ts'
import { commitCommerceWitnessPayment, installCommerceSettlementFixture } from './commerce-settlement-fixture.ts'
import { commerceDisposableFixture } from './commerce-disposable-fixture.ts'
import { migrateThrough0013 } from './commerce-baseline-migrations.ts'
import { startCommerceBaselineApi } from './commerce-baseline-api-fixture.ts'
import {
  accounts, authIdentities, paymentMerchantAccounts, sellerProfiles, settlementRouteVersions,
} from '../src/schema.ts'
import { settings } from './settings.ts'

const context = (timeoutMs = 8_000) => ({ deadline: Date.now() + timeoutMs, signal: AbortSignal.timeout(timeoutMs) })

// Threshold-free reproducible Topic 12.1 PG16 store, activation and Fastify loopback latency
// benchmarks on the sixth commerce pool, including offers-endpoint contention.
test('Topic 12.1 commerce store, activation and Fastify loopback benchmarks', async (t) => {
  const { suffix, logins, deploymentId, closers, roleUrl, setup } = commerceDisposableFixture(t, 'c15b')
  const admin = await setup(migrateThrough0013)

  function connect(group: keyof typeof logins) {
    const pool = connectDatabase({ ...settings, connectionUrl: roleUrl(logins[group]) })
    closers.push(pool.close)
    return pool.db
  }
  const governanceDb = connect('governance')
  const bootstrapDb = connect('bootstrap')
  const eligibilityDb = connect('eligibility')
  const policyDb = connect('policy')
  const commerceDb = connect('commerce')

  const binding = { environment: 'test' as const, issuer: deployment.issuer, deploymentId }
  await bindGovernanceLogins(admin.db, logins, binding)
  const authority = createGovernanceAuthorityConnection({ ...settings, connectionUrl: roleUrl(logins.authority) })
  closers.push(authority.close)

  const credentialJson = JSON.stringify({
    api: { 'key.1': { provider: 'dodo', value: `dodo_test_${'a'.repeat(40)}` } },
    webhooks: { 'hook.1': { provider: 'dodo', value: `whsec_${'a'.repeat(40)}` } },
  })
  const credentials = readCommerceCredentials({ APP_ENVIRONMENT: 'test', COMMERCE_CREDENTIALS_JSON: credentialJson })
  const runtimeContext = verificationRuntimeContext(deployment)
  const identityDeployment = runtimeContext.identityDeployment!
  const storeBinding = {
    environment: 'test' as const, issuer: deployment.issuer, deploymentId,
    runtimeContext: { ...runtimeContext, supportedCapabilities: [...runtimeContext.supportedCapabilities,
      'commerce.seller-routes' as const, 'commerce.offers' as const] },
    commerceCredentials: credentials,
  }
  const store = createCommerceStore(commerceDb, storeBinding, credentials)
  const publicationStore = createPublicationStore(governanceDb, {
    environment: 'test', deploymentId, runtimeContext: storeBinding.runtimeContext,
  })

  const [ownerAccount, ...buyerAccounts] = await admin.db.insert(accounts).values(
    Array.from({ length: 31 }, () => ({}))).returning()
  const owner = { account: ownerAccount, identity: { provider: 'clerk' as const, issuer: deployment.issuer, subject: `user_c15b_owner_${suffix}` } }
  const buyers = buyerAccounts.map((account, index) => ({
    account, identity: { provider: 'clerk' as const, issuer: deployment.issuer, subject: `user_c15b_${index}_${suffix}` },
  }))
  await admin.db.insert(authIdentities).values([
    { ...owner.identity, accountId: owner.account.id },
    ...buyers.map(({ account, identity }) => ({ ...identity, accountId: account.id })),
  ])
  const govActor = () => ({ ...context(20_000), identity: owner.identity, accountId: owner.account.id,
    identityPolicyVersion: verificationRuntimeFixture('test').policies.identity!.policy.version, sessionExpiresAt: Date.now() + 30_000 })

  const legal = legalPolicyFixture('test')
  const eligibility = eligibilityPolicyFixture('test')
  const baseRuntime = verificationRuntimeFixture('test')
  const governancePolicy = {
    schemaVersion: 1 as const, environment: 'test' as const, version: 'governance.c15b.1', ownerRoles: ['founder'],
    roles: [{ id: 'founder', kind: 'founder' as const, permissions: [
      { action: 'governance.policy.change' as const },
      { action: 'governance.history.read' as const },
      { action: 'commerce.seller.transition' as const, section: 'commerce' as const },
      ...(['presentation', 'legal', 'commerce'] as const).flatMap((section) => ([
        { action: 'settings.validate' as const, section },
        { action: 'settings.publish' as const, section },
        { action: 'settings.rollback' as const, section },
        { action: 'settings.history.read' as const, section },
      ])),
    ] }],
  }
  const evidence = [
    { ...runtimeContext.qualifications![0], source: 'local-publication' },
    ...eligibilityQualificationsFixture('test', 'local-publication'),
    legalQualificationFixture('test', legal, { source: 'local-publication' }),
    { ...privacyQualificationFixture('test'), source: 'local-publication' },
  ]
  for (const row of evidence) {
    await admin.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
      values ('test', ${deploymentId}, ${row.id}, ${JSON.stringify(row)}::jsonb)`)
  }
  const founderRef = `founder-c15b-${suffix}`
  await admin.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
    values ('test', ${deploymentId}, ${owner.account.id}, ${founderRef})`)
  const plan = {
    environment: 'test' as const, deploymentId, ownerId: owner.account.id, requestId: randomUUID(),
    expectedActivePublication: null, reason: 'Commerce benchmark bootstrap',
    runtime: { ...baseRuntime, policies: {
      ...baseRuntime.policies, governance: governancePolicy, legal, eligibility, privacy: privacyPolicyFixture('test'),
    } },
    grants: [{ accountId: owner.account.id, roleId: 'founder', founderEvidence: founderRef }],
  }
  await admin.db.execute(sql`insert into config_bootstrap_approvals
    (environment, deployment_id, request_id, reference, approver_id, executor, expires_at, plan)
    values ('test', ${deploymentId}, ${plan.requestId}, ${plan.requestId}, ${owner.account.id}, 'fixture',
      now() + interval '10 minutes', ${JSON.stringify(plan)}::jsonb)`)
  const bootstrap = createPublicationGovernance(bootstrapDb, storeBinding)
  await bootstrap.bootstrap(context(), plan)
  const governance = createPublicationGovernance(governanceDb, storeBinding, authority)

  const [supplier] = await admin.db.insert(sellerProfiles).values({
    environment: 'test', founderAccountId: owner.account.id, supportContactRef: 'support.1', state: 'active', createdBy: owner.account.id,
  }).returning()
  const [merchant] = await admin.db.insert(paymentMerchantAccounts).values({
    environment: 'test', sellerId: supplier.id, provider: 'dodo', providerMerchantRef: `c15b-merchant-${suffix}`,
    apiCredentialRef: 'key.1', webhookSecretRef: 'hook.1', state: 'active',
  }).returning()
  const routeVersionId = randomUUID()
  const parsedRoute = commerceRouteSchema.parse({
    routeKey: 'c15b-route', sellerProfileId: supplier.id, merchantAccountId: merchant.id,
    routeVersionId, provider: 'dodo', sellerOfRecord: { reference: 'disclosure.1', label: 'Verification Merchant of Record' },
    supportedMarkets: [syntheticMarketA], chargeCurrency: 'CAD', remittanceCurrency: 'USD', bankCreditCurrency: 'EUR',
    qualification: `c15b-route.${suffix}`,
  })
  const registry = {
    environment: 'test' as const, deploymentId, version: 1, founderAccountId: owner.account.id,
    supportContactRef: 'support.1', providerMerchantRef: merchant.providerMerchantRef,
    apiCredentialRef: 'key.1', webhookSecretRef: 'hook.1',
    settlementAccountRef: 'bank.1', evidenceRef: 'fixture.1',
  }
  const routeDigest = commerceRouteApprovalDigest(parsedRoute, registry)
  const { rows: pubRows } = await admin.db.execute<{ id: string; version: number }>(sql`
    select p.id, p.version from active_config_publications a
    join config_publications p on p.environment = a.environment and p.id = a.publication_id
    where a.environment = 'test'
  `)
  const routeRelease = await governance.approveCommerce(govActor(), {
    requestId: randomUUID(), expectedPublicationId: pubRows[0].id, expectedDesignation: 1,
    purpose: 'commerce-route', targetEvidenceDigest: routeDigest, reason: 'Approve c15b route evidence',
  })
  await admin.db.insert(settlementRouteVersions).values({
    id: routeVersionId, environment: 'test', sellerId: supplier.id, merchantAccountId: merchant.id,
    routeKey: parsedRoute.routeKey, version: 1, supportedMarkets: parsedRoute.supportedMarkets,
    chargeCurrency: parsedRoute.chargeCurrency, remittanceCurrency: parsedRoute.remittanceCurrency,
    bankCreditCurrency: parsedRoute.bankCreditCurrency, sellerDisclosureRef: parsedRoute.sellerOfRecord.reference,
    sellerDisclosureLabel: parsedRoute.sellerOfRecord.label, settlementAccountRef: registry.settlementAccountRef,
    evidenceRef: registry.evidenceRef, releaseApprovalId: routeRelease.targetId, digestSha256: routeDigest,
  })
  const { qualification, ...qualifiedRoute } = parsedRoute
  await admin.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
    values ('test', ${deploymentId}, ${qualification}, ${JSON.stringify({
      ...qualifiedRoute, id: qualification, environment: 'test', kind: 'commerce-seller-route',
      source: 'local-publication', status: 'current', releaseOwnerApprovalDigest: routeDigest,
    })}::jsonb)`)

  const terms = legal.contractual.documents['refund-pass-terms']
  const commercePolicy = commercePolicySchema.parse({
    schemaVersion: 1, environment: 'test', version: 'commerce.c15b', activeSellerProfileId: supplier.id,
    routes: [parsedRoute],
    // Topic 12.3 §3.2 (checkpoint 12.3.2): the published quote policy travels
    // with the offer projection so the approval digest matches the candidate.
    checkout: { quoteWindowMinutes: 60 },
    offers: { schemaVersion: 1, version: 'offers.c15b', offers: [{
      offerId: 'pass.synthetic', market: syntheticMarketA, currency: 'CAD', amountMinor: 1000, durationDays: 30,
      expiryTermsRef: terms.version, refundTermsRef: terms.version, providerPriceRef: 'fixture_price_1',
      routeVersionId,
      allowances: { allowancesSchemaVersion: 1, units: [
        { unit: 'ai.completions.budget', definitionVersion: 1, included: 4 },
        { unit: 'assessments.runs', definitionVersion: 1, included: 3 },
        { unit: 'exports.document.credits', definitionVersion: 1, included: 2 },
      ] },
    }] },
  })
  const active = { kind: 'published' as const, publication: { id: pubRows[0].id, version: pubRows[0].version } }
  const commerceApproval = await governance.approveCommerce(govActor(), {
    requestId: randomUUID(), expectedPublicationId: active.publication.id, expectedDesignation: 1,
    purpose: 'commerce-transition',
    targetEvidenceDigest: commerceTransitionDigest(undefined, commercePolicy, {}),
    reason: 'Approve c15b commerce publication',
  })
  await governance.publishSettings(govActor(), {
    requestId: randomUUID(),
    proposal: {
      schemaVersion: 1, reason: 'Publish c15b commerce offers',
      expectedActivePublication: active,
      changes: [{ section: 'commerce', values: {
        activeSellerProfileId: commercePolicy.activeSellerProfileId, routes: commercePolicy.routes,
        checkout: { quoteWindowMinutes: 60 },
        offers: { schemaVersion: 1, offers: commercePolicy.offers!.offers },
      } }],
    },
    commerceTransition: { approvalId: commerceApproval.targetId, reconciliations: {} },
  })

  async function attest(who: (typeof buyers)[number]) {
    const eligDigest = createHash('sha256').update(JSON.stringify({
      expectedMarketPolicyVersion: eligibility.markets[0].policyVersion,
      expectedStatementVersion: eligibility.markets[0].statement.version,
      market: syntheticMarketA,
    })).digest('hex')
    const { rows } = await eligibilityDb.execute<{ status: string }>(sql`
      select status from eligibility_access.append_eligibility(
        'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
        ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
        ${identityDeployment.providerTokenLifetimeMs}::bigint, ${who.identity.subject},
        'attested', ${syntheticMarketA}, ${eligibility.markets[0].policyVersion}, ${eligibility.markets[0].statement.version},
        ${randomUUID()}::uuid, ${eligDigest})
    `)
    assert.equal(rows[0].status, 'recorded')
  }
  async function accept(who: (typeof buyers)[number]) {
    const { rows: bundleRows } = await admin.db.execute<{ contractual_version: string; bundle_digest: string }>(sql`
      select b.contractual_version, b.bundle_digest_sha256 as bundle_digest
      from public.policy_bundle_snapshots b
      where b.environment = 'test'
        and b.publication_id = (select publication_id from public.active_config_publications where environment = 'test')
      order by b.section_version desc limit 1
    `)
    const acceptanceDigest = createHash('sha256').update(JSON.stringify({
      expectedBundleDigest: bundleRows[0].bundle_digest,
      expectedContractualVersion: bundleRows[0].contractual_version,
      market: syntheticMarketA, offerId: 'pass.synthetic', sourceContext: 'checkout_gate',
    })).digest('hex')
    const { rows } = await policyDb.execute<{ status: string }>(sql`
      select status from policy_access.append_acceptance(
        'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
        ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
        ${identityDeployment.providerTokenLifetimeMs}::bigint, ${who.identity.subject},
        ${bundleRows[0].contractual_version}, ${bundleRows[0].bundle_digest},
        ${syntheticMarketA}, 'pass.synthetic', 'checkout_gate',
        ${randomUUID()}::uuid, ${acceptanceDigest})
    `)
    assert.equal(rows[0].status, 'recorded')
  }

  for (const who of buyers) {
    await attest(who)
    await accept(who)
  }
  await installCommerceSettlementFixture(admin.db, buyers.map(({ account }) => account))

  const actor = (who: (typeof buyers)[number]) => ({ ...context(), accountId: who.account.id, identity: who.identity })
  async function resolve(who: (typeof buyers)[number]) {
    return store.resolveCatalogPrice(actor(who), context(), { market: syntheticMarketA, sku: 'pass.synthetic', currency: 'CAD' })
  }
  async function admit(who: (typeof buyers)[number], quote: { priceId: string; merchantAccountId: string; amountMinor: number; currency: string }) {
    // The benchmark harness stays on the 0013 baseline, so admissions drive the prior
    // 16-argument contract (caller-supplied merchant and expiry) through the restricted
    // commerce login — the same typed-denial surfacing the historical store performed
    // before checkpoint 12.3.2 replaced the ABI. The replacement server-derived
    // admission is exercised on the fully migrated world by
    // commerce-store-entrypoints.test.ts.
    const { rows: [row] } = await commerceDb.execute<{
      outcome: string, checkout_id: string | null, account_id: string | null, expires_at: string | null
    }>(sql`
      select * from commerce_access.admit_checkout(
        'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
        ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
        ${identityDeployment.providerTokenLifetimeMs}::bigint, ${who.identity.subject},
        ${syntheticMarketA}, 'pass.synthetic', ${who.account.id}::uuid,
        ${quote.priceId}::uuid, ${randomUUID()}::uuid, ${quote.merchantAccountId}::uuid,
        ${quote.amountMinor}::bigint, ${quote.currency}, clock_timestamp() + interval '10 minutes')
    `)
    const denial = row?.outcome != null ? commerceAdmissionErrorMap[row.outcome] : undefined
    if (denial) throw new CommerceError(denial)
    if (row?.outcome !== 'admitted' || !row.checkout_id || row.account_id !== who.account.id || !row.expires_at) {
      throw new CommerceError('commerce_unavailable')
    }
    return { status: 'admitted' as const, checkoutId: row.checkout_id, expiresAt: new Date(row.expires_at) }
  }

  // The composed runtime server with the sixth pool, the offers projection and the pass read.
  const sessionSubjects = new Map<string, string>()
  const serverBindings = {
    ...fixtureBindings, APP_ENVIRONMENT: 'test',
    DATABASE_URL: roleUrl(logins.identity), GOVERNANCE_DATABASE_URL: roleUrl(logins.governance),
    GOVERNANCE_AUTHORITY_DATABASE_URL: roleUrl(logins.authority),
    GOVERNANCE_AUTHORITY_CONNECTION_BUDGET: JSON.stringify({ peakProcesses: 1, otherConnections: 5, reservedConnections: 3, connectionLimit: 100 }),
    PRIVACY_DATABASE_URL: roleUrl(logins.privacy), ELIGIBILITY_DATABASE_URL: roleUrl(logins.eligibility),
    POLICY_DATABASE_URL: roleUrl(logins.policy), COMMERCE_DATABASE_URL: roleUrl(logins.commerce),
    COMMERCE_CREDENTIALS_JSON: credentialJson, DEPLOYMENT_ID: deploymentId, DATABASE_POOL_MAX: '4',
  }
  const server = await startCommerceBaselineApi(serverBindings, async (url) => {
    const id = new URL(String(url)).pathname.split('/').at(-1)!
    return Response.json(providerSession({ id, user_id: sessionSubjects.get(id), created_at: Date.now() - 60_000 }))
  })
  closers.push(server.close)
  const origin = `http://127.0.0.1:${(server.app.server.address() as AddressInfo).port}`
  const gatewayHeaders = {
    [authIngress.gateway]: deployment.gatewaySecret,
    [authIngress.clientIp]: '127.0.0.1',
    origin: deployment.origin,
    'sec-fetch-site': 'same-origin',
  }
  function session(who: (typeof buyers)[number]) {
    const sid = `sess_c15b_${who.identity.subject}`
    sessionSubjects.set(sid, who.identity.subject)
    return { ...gatewayHeaders, cookie: `__session=${sessionToken({ sub: who.identity.subject, sid })}` }
  }
  const buyerHeaders = session(buyers[0])
  const offersRead = () => fetch(`${origin}${routes.apiPublicOffers}`)
  const passRead = () => fetch(`${origin}${routes.apiPassStatus}`, { headers: buyerHeaders })

  assert.equal((await offersRead()).status, 200)
  assert.equal((await passRead()).status, 200)

  async function measure(label: string, count: number, concurrency: number, run: (i: number) => Promise<void>) {
    const durations: number[] = []
    for (let i = 0; i < count; i += concurrency) {
      await Promise.all(Array.from({ length: Math.min(concurrency, count - i) }, async (_, idx) => {
        const start = performance.now()
        await run(i + idx)
        durations.push(performance.now() - start)
      }))
    }
    durations.sort((a, b) => a - b)
    const p = (f: number) => Number(durations[Math.ceil(count * f) - 1]!.toFixed(2))
    t.diagnostic(JSON.stringify({ label, count, concurrency, p50: p(0.5), p95: p(0.95), p99: p(0.99), max: p(1), unit: 'ms' }))
  }

  await measure('PostgreSQL commerceStore.resolveCatalogPrice', 100, 1, async () => {
    const quote = await resolve(buyers[0])
    assert.equal(quote.status, 'available')
    assert.equal(quote.amountMinor, 1000)
  })
  await measure('PostgreSQL publicationStore.readPublicOffers', 100, 1, async () => {
    const projection = await publicationStore.readPublicOffers()
    assert.equal(projection?.offers.length, 1)
  })

  // Admissions: 30 distinct accounts (each account admits exactly once), pre-witnessed for
  // the activation benchmark. The first account additionally activates for the pass reads.
  const quotes: Awaited<ReturnType<typeof resolve>>[] = []
  for (const who of buyers) quotes.push(await resolve(who))
  const admissions: Awaited<ReturnType<typeof admit>>[] = []
  await measure('PostgreSQL commerceAccess.admitCheckout (0013 baseline)', 30, 1, async (i) => {
    admissions[i] = await admit(buyers[i], quotes[i])
    assert.equal(admissions[i].status, 'admitted')
  })
  const payments: string[] = []
  for (let i = 0; i < 30; i++) {
    payments.push(await commitCommerceWitnessPayment(admin.db, merchant.id, admissions[i].checkoutId,
      buyers[i].account, 1000, `txn-c15b-${i}-${suffix}`))
  }
  await admin.db.execute(sql`update public.checkouts set state = 'succeeded' where state = 'pending'`)
  const effective = await store.activatePass(actor(buyers[0]), context(), { paymentId: payments[0] })
  assert.equal(effective.status, 'granted')

  await measure('PostgreSQL commerceStore.activatePass (distinct accounts)', 29, 1, async (i) => {
    const grant = await store.activatePass(actor(buyers[i + 1]), context(), { paymentId: payments[i + 1] })
    assert.equal(grant.status, 'granted')
  })
  await measure('PostgreSQL commerceStore.readPassStatus (effective)', 50, 1, async () => {
    const view = await store.readPassStatus(actor(buyers[0]), context())
    assert.equal(view.status, 'effective')
    assert.equal(view.pendingCheckout, false)
  })
  await measure('PostgreSQL commerceStore.effectivePass', 50, 1, async () => {
    const view = await store.effectivePass(actor(buyers[0]), context())
    assert.equal(view.status, 'effective')
  })
  await measure('Fastify GET /api/commerce/offers', 50, 1, async () => {
    const res = await offersRead()
    assert.equal(res.status, 200)
    const view = await res.json()
    assert.equal(view.offers.length, 1)
    assert.equal(view.offers[0].amountMinor, 1000)
  })
  await measure('Fastify GET /api/commerce/pass', 50, 1, async () => {
    const res = await passRead()
    assert.equal(res.status, 200)
    const view = await res.json()
    assert.equal(view.status, 'effective')
  })
  await measure('Fastify GET /api/commerce/offers contention', 48, 16, async () => {
    const res = await offersRead()
    assert.equal(res.status, 200)
  })
})
