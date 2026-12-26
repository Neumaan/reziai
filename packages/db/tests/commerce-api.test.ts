import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { commercePolicySchema, commerceRouteApprovalDigest, commerceRouteSchema, commerceTransitionDigest } from '@resume-studio/config/commerce-route'
import { readCommerceCredentials } from '@resume-studio/config/commerce-deployment'
import { routes } from '@resume-studio/config/routes'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { authIngress } from '../../api-contract/src/auth.ts'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../auth/tests/fixtures.ts'
import { eligibilityPolicyFixture, eligibilityQualificationsFixture, syntheticMarketA } from '../../config/tests/eligibility-fixture.ts'
import { legalPolicyFixture, legalQualificationFixture } from '../../config/tests/legal-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../config/tests/privacy-fixture.ts'
import { createConfiguredApiServer } from '../../../apps/api/src/runtime-server.ts'
import { connectDatabase } from '../src/client.ts'
import { createCommerceStore } from '../src/commerce.ts'
import { createGovernanceAuthorityConnection, createPublicationGovernance } from '../src/governance.ts'
import { bindGovernanceLogins } from './governance-command-fixture.ts'
import { commerceDisposableFixture } from './commerce-disposable-fixture.ts'
import { commitCommerceWitnessPayment, installCommerceSettlementFixture } from './commerce-settlement-fixture.ts'
import { accounts, authIdentities, activeConfigPublications, paymentMerchantAccounts, sellerProfiles, settlementRouteVersions } from '../src/schema.ts'
import { settings } from './settings.ts'

const context = (timeoutMs = 10_000) => ({ deadline: Date.now() + timeoutMs, signal: AbortSignal.timeout(timeoutMs) })

// Checkpoint 12.1.4 acceptance (Topic 12.1 §5, §2.3, §1.4.9): the public offers projection
// endpoint and the account-scoped pass-status read exercised as real HTTP composition against
// a disposable PostgreSQL fixture — the sixth pool wired through the runtime server, the
// governance publication store, the restricted commerce role and the real Clerk-verified
// session path. The store-seam denial matrices (§1.4.9 identity/deployment isolation, SQL
// tampering, lock races) are verified by 12.1.2/12.1.3 and are not repeated here; this file
// supplies the API-level evidence the checkpoint adds on top: response allowlists, Journey 1.3
// pass-status coverage states, cross-account and cross-deployment denial over HTTP, pinned
// purchased terms across offer republication, and the offers projection's publication-cutover
// behavior.
test('12.1.4 API serves the allowlisted public offers projection and the account pass status over real HTTP', async (t) => {
  const { suffix, logins, deploymentId, closers, roleUrl, createLogin, setup } = commerceDisposableFixture(t, 'c14a')
  const admin = await setup()

  function connect(group: keyof typeof logins) {
    const pool = connectDatabase({ ...settings, connectionUrl: roleUrl(logins[group]) })
    closers.push(pool.close)
    return pool.db
  }
  const governanceDb = connect('governance')
  const bootstrapDb = connect('bootstrap')
  const policyDb = connect('policy')
  const eligibilityDb = connect('eligibility')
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
  const [ownerAccount, buyerAccount, otherAccount] = await admin.db.insert(accounts).values([{}, {}, {}]).returning()
  const ownerIdentity = { provider: 'clerk' as const, issuer: deployment.issuer, subject: `user_c14a_owner_${suffix}` }
  const buyer = { account: buyerAccount, identity: { provider: 'clerk' as const, issuer: deployment.issuer, subject: `user_c14a_buyer_${suffix}` } }
  const other = { account: otherAccount, identity: { ...buyer.identity, subject: `user_c14a_other_${suffix}` } }
  await admin.db.insert(authIdentities).values([
    { ...ownerIdentity, accountId: ownerAccount.id },
    { ...buyer.identity, accountId: buyer.account.id },
    { ...other.identity, accountId: other.account.id },
  ])
  const actor = (person = buyer) => ({ ...context(), accountId: person.account.id, identity: person.identity })
  const govActor = () => ({ ...context(20_000), identity: ownerIdentity, accountId: ownerAccount.id,
    identityPolicyVersion: verificationRuntimeFixture('test').policies.identity!.policy.version, sessionExpiresAt: Date.now() + 30_000 })

  const legal = legalPolicyFixture('test')
  const eligibility = eligibilityPolicyFixture('test')
  const baseRuntime = verificationRuntimeFixture('test')
  const governancePolicy = {
    schemaVersion: 1, environment: 'test' as const, version: 'governance.c14a.1', ownerRoles: ['founder'],
    roles: [{ id: 'founder', kind: 'founder' as const, permissions: [
      { action: 'governance.policy.change' as const },
      { action: 'governance.history.read' as const },
      { action: 'commerce.seller.transition' as const, section: 'commerce' },
      ...(['identity', 'presentation', 'privacy', 'eligibility', 'legal', 'commerce'] as const).flatMap((section) => ([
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
  const founderRef = `founder-c14a-${suffix}`
  await admin.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
    values ('test', ${deploymentId}, ${ownerAccount.id}, ${founderRef})`)
  const plan = {
    environment: 'test', deploymentId, ownerId: ownerAccount.id, requestId: randomUUID(),
    expectedActivePublication: null, reason: '12.1.4 API composition bootstrap',
    runtime: { ...baseRuntime, policies: {
      ...baseRuntime.policies, governance: governancePolicy, legal, eligibility, privacy: privacyPolicyFixture('test'),
    } },
    grants: [{ accountId: ownerAccount.id, roleId: 'founder', founderEvidence: founderRef }],
  }
  await admin.db.execute(sql`insert into config_bootstrap_approvals
    (environment, deployment_id, request_id, reference, approver_id, executor, expires_at, plan)
    values ('test', ${deploymentId}, ${plan.requestId}, ${plan.requestId}, ${ownerAccount.id}, 'fixture',
      now() + interval '10 minutes', ${JSON.stringify(plan)}::jsonb)`)
  const bootstrap = createPublicationGovernance(bootstrapDb, storeBinding)
  await bootstrap.bootstrap(context(), plan)
  const governance = createPublicationGovernance(governanceDb, storeBinding, authority)

  const [supplier] = await admin.db.insert(sellerProfiles).values({
    environment: 'test', founderAccountId: ownerAccount.id, supportContactRef: 'support.1', state: 'active', createdBy: ownerAccount.id,
  }).returning()
  const [merchant] = await admin.db.insert(paymentMerchantAccounts).values({
    environment: 'test', sellerId: supplier.id, provider: 'dodo', providerMerchantRef: `c14a-merchant-${suffix}`,
    apiCredentialRef: 'key.1', webhookSecretRef: 'hook.1', state: 'active',
  }).returning()
  const routeVersionId = randomUUID()
  const route = commerceRouteSchema.parse({
    routeKey: 'c14a-route', sellerProfileId: supplier.id, merchantAccountId: merchant.id,
    routeVersionId, provider: 'dodo', sellerOfRecord: { reference: 'disclosure.1', label: 'Verification Merchant of Record' },
    supportedMarkets: [syntheticMarketA], chargeCurrency: 'CAD', remittanceCurrency: 'USD', bankCreditCurrency: 'EUR',
    qualification: `c14a-route.${suffix}`,
  })
  const registry = {
    environment: 'test' as const, deploymentId, version: 1, founderAccountId: ownerAccount.id,
    supportContactRef: 'support.1', providerMerchantRef: merchant.providerMerchantRef,
    apiCredentialRef: 'key.1', webhookSecretRef: 'hook.1',
    settlementAccountRef: 'bank.1', evidenceRef: 'fixture.1',
  }
  const routeDigest = commerceRouteApprovalDigest(route, registry)
  async function currentPublication() {
    const [active] = await admin.db.select().from(activeConfigPublications)
    return active.publicationId
  }
  const release = await governance.approveCommerce(govActor(), {
    requestId: randomUUID(), expectedPublicationId: await currentPublication(), expectedDesignation: 1,
    purpose: 'commerce-route', targetEvidenceDigest: routeDigest, reason: 'Approve c14a route evidence',
  })
  await admin.db.insert(settlementRouteVersions).values({
    id: routeVersionId, environment: 'test', sellerId: supplier.id, merchantAccountId: merchant.id,
    routeKey: route.routeKey, version: 1, supportedMarkets: route.supportedMarkets, chargeCurrency: route.chargeCurrency,
    remittanceCurrency: route.remittanceCurrency, bankCreditCurrency: route.bankCreditCurrency,
    sellerDisclosureRef: route.sellerOfRecord.reference, sellerDisclosureLabel: route.sellerOfRecord.label,
    settlementAccountRef: registry.settlementAccountRef, evidenceRef: registry.evidenceRef,
    releaseApprovalId: release.targetId, digestSha256: routeDigest,
  })
  const { qualification, ...qualified } = route
  await admin.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
    values ('test', ${deploymentId}, ${qualification}, ${JSON.stringify({
      ...qualified, id: qualification, environment: 'test', kind: 'commerce-seller-route',
      source: 'local-publication', status: 'current', releaseOwnerApprovalDigest: routeDigest,
    })}::jsonb)`)

  const terms = legal.contractual.documents['refund-pass-terms']
  const offerFor = (amountMinor: number) => ({
    offerId: 'pass.synthetic', market: syntheticMarketA, currency: 'CAD', amountMinor, durationDays: 30,
    expiryTermsRef: terms.version, refundTermsRef: terms.version, providerPriceRef: 'fixture_price_1',
    routeVersionId,
    allowances: { allowancesSchemaVersion: 1, units: [
      { unit: 'ai.completions.budget', definitionVersion: 1, included: 4 },
      { unit: 'assessments.runs', definitionVersion: 1, included: 3 },
      { unit: 'exports.document.credits', definitionVersion: 1, included: 2 },
    ] },
  })
  const commercePolicyFor = (version: string, amountMinor: number) => commercePolicySchema.parse({
    schemaVersion: 1, environment: 'test', version, activeSellerProfileId: supplier.id,
    routes: [route],
    offers: { schemaVersion: 1, version, offers: [offerFor(amountMinor)] },
  })
  let publishedCommerce: ReturnType<typeof commercePolicyFor> | undefined
  let offersVersion: string | undefined

  // The server boots before any offers publication: the sixth pool, the governance publication
  // store and the commerce credentials are all wired (readyz green), while the public offers
  // projection stays closed (§2.3 — safe public content usable, checkout closed).
  const sessionSubjects = new Map<string, string>()
  const serverBindings = {
    ...fixtureBindings, APP_ENVIRONMENT: 'test',
    DATABASE_URL: roleUrl(logins.identity), GOVERNANCE_DATABASE_URL: roleUrl(logins.governance),
    GOVERNANCE_AUTHORITY_DATABASE_URL: roleUrl(logins.authority),
    GOVERNANCE_AUTHORITY_CONNECTION_BUDGET: JSON.stringify({ peakProcesses: 1, otherConnections: 5, reservedConnections: 3, connectionLimit: 100 }),
    PRIVACY_DATABASE_URL: roleUrl(logins.privacy), ELIGIBILITY_DATABASE_URL: roleUrl(logins.eligibility),
    POLICY_DATABASE_URL: roleUrl(logins.policy), COMMERCE_DATABASE_URL: roleUrl(logins.commerce),
    COMMERCE_CREDENTIALS_JSON: credentialJson, DEPLOYMENT_ID: deploymentId, DATABASE_POOL_MAX: '2',
  }
  const serverOptions = {
    listen: false as const, skipProviderBindingCheck: true,
    limiter: { reserve: async () => () => {} },
    report: () => {},
    transport: async (url: RequestInfo | URL) => {
      const id = new URL(String(url)).pathname.split('/').at(-1)!
      return Response.json(providerSession({ id, user_id: sessionSubjects.get(id), created_at: Date.now() - 60_000 }))
    },
  }
  const server = await createConfiguredApiServer(serverBindings, { ...serverOptions, listen: true, host: '127.0.0.1', port: 0 })
  closers.push(server.close)
  const origin = `http://127.0.0.1:${(server.app.server.address() as AddressInfo).port}`
  const gatewayHeaders = {
    [authIngress.gateway]: deployment.gatewaySecret,
    [authIngress.clientIp]: '127.0.0.1',
    origin: deployment.origin,
    'sec-fetch-site': 'same-origin',
  }
  function session(person: typeof buyer) {
    const sid = `sess_c14a_${person.identity.subject}`
    sessionSubjects.set(sid, person.identity.subject)
    return { ...gatewayHeaders, cookie: `__session=${sessionToken({ sub: person.identity.subject, sid })}` }
  }
  const buyerHeaders = session(buyer)
  const otherHeaders = session(other)
  const passRead = (headers: ReturnType<typeof session>) =>
    fetch(`${origin}${routes.apiPassStatus}`, { headers })
  const offersRead = (query = '') => fetch(`${origin}${routes.apiPublicOffers}${query}`)

  assert.equal((await fetch(`${origin}/readyz`)).status, 200)

  await t.test('offers endpoint: nothing published projects unavailable, safely and header-gated', async () => {
    const res = await offersRead()
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await res.json(), { status: 'unavailable' })
    // No caller input can steer the projection; unsupported methods never reach it.
    assert.deepEqual(await (await offersRead('?version=forged&market=SYNTH-BB')).json(), { status: 'unavailable' })
    assert.equal((await fetch(`${origin}${routes.apiPublicOffers}`, { method: 'POST' })).status, 404)
  })

  async function publishCommerce(next: NonNullable<typeof publishedCommerce>) {
    const { rows: designationRows } = await admin.db.execute<{ version: number }>(sql`
      select version from release_owner_designations where environment = 'test'
    `)
    const approval = await governance.approveCommerce(govActor(), {
      requestId: randomUUID(), expectedPublicationId: await currentPublication(), expectedDesignation: designationRows[0].version,
      purpose: 'commerce-transition', targetEvidenceDigest: commerceTransitionDigest(publishedCommerce, next, {}),
      reason: 'Approve synthetic c14a offers publication',
    })
    const publicationId = await currentPublication()
    const { rows } = await admin.db.execute<{ version: number }>(sql`
      select version from config_publications where id = ${publicationId}
    `)
    await governance.publishSettings(govActor(), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1, reason: 'Publish c14a commerce offers',
        expectedActivePublication: { kind: 'published', publication: { id: publicationId, version: rows[0].version } },
        changes: [{ section: 'commerce', values: {
          activeSellerProfileId: next.activeSellerProfileId, routes: next.routes,
          offers: { schemaVersion: 1, offers: next.offers!.offers },
        } }],
      },
      commerceTransition: { approvalId: approval.targetId, reconciliations: {} },
    })
    const previous = publishedCommerce
    publishedCommerce = next
    return previous
  }

  await publishCommerce(commercePolicyFor('offers.c14a', 1000))

  await t.test('offers endpoint: the allowlisted current publication, exactly', async () => {
    const res = await offersRead()
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const view = await res.json()
    assert.equal(view.status, 'available')
    assert.match(view.version, /^[a-z0-9][a-z0-9.-]{0,63}$/)
    offersVersion = view.version
    assert.deepEqual(view.offers, [{
      offerId: 'pass.synthetic', market: syntheticMarketA, currency: 'CAD', amountMinor: 1000,
      durationDays: 30, refundTermsRef: terms.version, expiryTermsSummary: terms.summary,
      sellerDisclosureLabel: route.sellerOfRecord.label,
    }])
    // The response allowlist carries no internal identifiers: the route version, the
    // provider price reference, the merchant account and credential references never appear.
    const serialized = JSON.stringify(await (await offersRead()).json())
    assert.doesNotMatch(serialized, new RegExp(`${routeVersionId}|fixture_price_1|${merchant.id}|key\\.1|hook\\.1`))
  })

  await installCommerceSettlementFixture(admin.db, [buyer.account, other.account])

  async function attest(person: typeof buyer) {
    const eligDigest = createHash('sha256').update(JSON.stringify({
      expectedMarketPolicyVersion: eligibility.markets[0].policyVersion,
      expectedStatementVersion: eligibility.markets[0].statement.version, market: syntheticMarketA,
    })).digest('hex')
    const { rows } = await eligibilityDb.execute<{ status: string }>(sql`
      select status from eligibility_access.append_eligibility(
        'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
        ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
        ${identityDeployment.providerTokenLifetimeMs}::bigint, ${person.identity.subject},
        'attested', ${syntheticMarketA}, ${eligibility.markets[0].policyVersion}, ${eligibility.markets[0].statement.version},
        ${randomUUID()}::uuid, ${eligDigest})
    `)
    assert.equal(rows[0].status, 'recorded')
  }

  async function accept(person: typeof buyer) {
    const { rows: bundleRows } = await admin.db.execute<{ contractual_version: string, bundle_digest: string }>(sql`
      select b.contractual_version, b.bundle_digest_sha256 as bundle_digest
      from public.policy_bundle_snapshots b
      where b.environment = 'test'
      and b.publication_id = (select publication_id from public.active_config_publications where environment = 'test')
      order by b.section_version desc limit 1
    `)
    const acceptanceDigest = createHash('sha256').update(JSON.stringify({
      expectedBundleDigest: bundleRows[0].bundle_digest, expectedContractualVersion: bundleRows[0].contractual_version,
      market: syntheticMarketA, offerId: 'pass.synthetic', sourceContext: 'checkout_gate',
    })).digest('hex')
    const { rows } = await policyDb.execute<{ status: string }>(sql`
      select status from policy_access.append_acceptance(
        'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
        ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
        ${identityDeployment.providerTokenLifetimeMs}::bigint, ${person.identity.subject},
        ${bundleRows[0].contractual_version}, ${bundleRows[0].bundle_digest},
        ${syntheticMarketA}, 'pass.synthetic', 'checkout_gate', ${randomUUID()}::uuid, ${acceptanceDigest})
    `)
    assert.equal(rows[0].status, 'recorded')
  }

  await attest(buyer)
  await accept(buyer)
  await attest(other)
  await accept(other)

  async function frozenPriceId() {
    const { rows } = await admin.db.execute<{ id: string, amount_minor: string }>(sql`
      select cp.id, cp.amount_minor::text as amount_minor
      from public.catalog_prices cp
      join public.config_publications p on p.environment = 'test' and p.catalog_id = cp.catalog_version_id
      join public.active_config_publications a on a.environment = 'test' and a.publication_id = p.id
      where cp.sku = 'pass.synthetic'
    `)
    return rows[0]
  }
  const frozen = await frozenPriceId()

  await t.test('pass-status endpoint: no effective pass serves the exact coverage state', async () => {
    const res = await passRead(buyerHeaders)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow')
    assert.ok(res.headers.get('content-security-policy'))
    assert.deepEqual(await res.json(), { status: 'no_effective_pass' })
    // An unauthenticated read never reaches the store (401), and a forged gateway never
    // reaches it either (403).
    assert.equal((await fetch(`${origin}${routes.apiPassStatus}`, { headers: { ...buyerHeaders, cookie: '' } })).status, 401)
    assert.equal((await fetch(`${origin}${routes.apiPassStatus}`, {
      headers: { ...buyerHeaders, [authIngress.gateway]: 'forged' },
    })).status, 403)
    assert.equal((await fetch(`${origin}${routes.apiPassStatus}`, { method: 'POST', headers: buyerHeaders })).status, 404)
    assert.equal((await fetch(`${origin}${routes.apiPassStatus}?market=SYNTH-AA`, { headers: buyerHeaders })).status, 400)
  })

  const admitted = await store.admitCheckout(actor(buyer), context(), {
    market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: frozen.id,
    requestId: randomUUID(), merchantAccountId: merchant.id,
    quotedAmountMinor: Number(frozen.amount_minor), quotedCurrency: 'CAD',
    quotedExpiresAt: new Date(Date.now() + 10 * 60_000),
  })
  assert.equal(admitted.status, 'admitted')

  await t.test('pass-status endpoint: a pending checkout is not a pass (Journey 1.3/1.4)', async () => {
    // The pass-status read stays the coverage view while the checkout is unresolved: the
    // client's pending state is its own checkout context, and new admissions block through
    // the typed pending_checkout denial at the offer seam (verified here at the store edge).
    assert.deepEqual(await (await passRead(buyerHeaders)).json(), { status: 'no_effective_pass' })
    await assert.rejects(
      store.resolveCatalogPrice(actor(buyer), context(), { market: syntheticMarketA, sku: 'pass.synthetic', currency: 'CAD' }),
      (error: unknown) => error instanceof Error && (error as { status?: string }).status === 'pending_checkout',
    )
    await assert.rejects(
      store.admitCheckout(actor(buyer), context(), {
        market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: frozen.id,
        requestId: randomUUID(), merchantAccountId: merchant.id,
        quotedAmountMinor: Number(frozen.amount_minor), quotedCurrency: 'CAD',
        quotedExpiresAt: new Date(Date.now() + 10 * 60_000),
      }),
      (error: unknown) => error instanceof Error && (error as { status?: string }).status === 'pending_checkout',
    )
  })

  const paymentId = await commitCommerceWitnessPayment(admin.db, merchant.id, admitted.checkoutId, buyer.account, Number(frozen.amount_minor), `txn-c14a-${suffix}`)
  const activation = await store.activatePass(actor(buyer), context(), { paymentId })
  assert.equal(activation.status, 'granted')

  await t.test('pass-status endpoint: the effective pass serves the Journey 1.3 expiry window', async () => {
    const res = await passRead(buyerHeaders)
    assert.equal(res.status, 200)
    const view = await res.json()
    assert.equal(view.status, 'effective')
    assert.equal(view.accountId, buyer.account.id)
    assert.equal(view.grantId, activation.grantId)
    assert.equal(Date.parse(view.endsAt) - Date.parse(view.startsAt), 30 * 86_400_000)
    assert.ok(Date.parse(view.startsAt) <= Date.now() && Date.now() < Date.parse(view.endsAt))
    assert.deepEqual(view.purchasedTerms, {
      durationDays: 30,
      allowances: { allowancesSchemaVersion: 1, units: [
        { unit: 'ai.completions.budget', definitionVersion: 1, included: 4 },
        { unit: 'assessments.runs', definitionVersion: 1, included: 3 },
        { unit: 'exports.document.credits', definitionVersion: 1, included: 2 },
      ] },
      refundTermsRef: terms.version, expiryTermsRef: terms.version,
    })
    // While the pass is effective, new purchases are blocked at the offer seam: checkout
    // eligibility opens at expiry (Journey 1.3).
    await assert.rejects(
      store.resolveCatalogPrice(actor(buyer), context(), { market: syntheticMarketA, sku: 'pass.synthetic', currency: 'CAD' }),
      (error: unknown) => error instanceof Error && (error as { status?: string }).status === 'active_pass',
    )
    // Cross-account isolation over HTTP: the other authenticated account reads only its own
    // coverage — never the buyer's grant, window or terms.
    const otherView = await (await passRead(otherHeaders)).json()
    assert.deepEqual(otherView, { status: 'no_effective_pass' })
  })

  await t.test('pass-status endpoint: purchased terms stay pinned across offer republication', async () => {
    const before = await (await passRead(buyerHeaders)).json()
    await publishCommerce(commercePolicyFor('offers.c14b', 2000))
    // The offers projection moved to the new publication version and price.
    const offers = await (await offersRead()).json()
    assert.equal(offers.status, 'available')
    assert.equal(offers.offers[0].amountMinor, 2000)
    // Publication changes are observable through the projection's own generated version key
    // (the RS-006 cache-invalidation input), never through internal identifiers.
    assert.notEqual(offers.version, offersVersion)
    offersVersion = offers.version
    // The effective pass keeps its original frozen terms and window (Gate 2 independence).
    assert.deepEqual(await (await passRead(buyerHeaders)).json(), before)
    await publishCommerce(commercePolicyFor('offers.c14a', 1000))
    assert.equal((await (await offersRead()).json()).offers[0].amountMinor, 1000)
  })

  await t.test('pass-status endpoint: a revoked identity denies with zero pass fields', async () => {
    const revoke = sql`update public.auth_identities set revoked_at = clock_timestamp()
      where issuer = ${buyer.identity.issuer} and subject = ${buyer.identity.subject}`
    await admin.db.execute(revoke)
    try {
      const res = await passRead(buyerHeaders)
      assert.equal(res.status, 403)
      assert.deepEqual(await res.json(), { status: 'access_denied' })
    } finally {
      await admin.db.execute(sql`update public.auth_identities set revoked_at = null
        where issuer = ${buyer.identity.issuer} and subject = ${buyer.identity.subject}`)
    }
    assert.equal((await passRead(buyerHeaders)).status, 200)
  })

  await t.test('an unapproved same-environment deployment serves no authenticated read at all', async () => {
    const unconsumedDeployment = `${deploymentId}-unconsumed`
    await admin.db.execute(sql`insert into config_bootstrap_approvals
      (environment, deployment_id, request_id, reference, approver_id, executor, expires_at, plan)
      values ('test', ${unconsumedDeployment}, ${randomUUID()}, ${unconsumedDeployment}, ${ownerAccount.id}, 'fixture',
        now() + interval '10 minutes', '{}'::jsonb)`)
    // The rogue deployment carries the same qualification evidence, so only the consumed
    // bootstrap approval is missing. It still fails closed before any authenticated read:
    // the publication store's current-pair read requires the deployment's consumed bootstrap
    // chain (§1.4.9 — exactly one authorized deployment per environment), so neither the
    // session nor the pass-status read ever reaches the store, and zero pass fields exist.
    await admin.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
      select environment, ${unconsumedDeployment}, id, evidence from identity_qualifications
      where environment = 'test' and deployment_id = ${deploymentId}`)
    const rogue = await createConfiguredApiServer({ ...serverBindings, DEPLOYMENT_ID: unconsumedDeployment },
      { ...serverOptions, listen: true, host: '127.0.0.1', port: 0 })
    closers.push(rogue.close)
    const rogueOrigin = `http://127.0.0.1:${(rogue.app.server.address() as AddressInfo).port}`
    assert.equal((await fetch(`${rogueOrigin}/readyz`)).status, 200)
    assert.equal((await fetch(`${rogueOrigin}${routes.authSession}`, { headers: buyerHeaders })).status, 503)
    const res = await fetch(`${rogueOrigin}${routes.apiPassStatus}`, { headers: buyerHeaders })
    assert.equal(res.status, 503)
    const body = await res.json()
    assert.equal(body.status, 'unavailable')
    assert.ok(body.trace)
    assert.equal(Object.keys(body).length, 2)
    // The public offers projection also stays fail-closed for the unapproved deployment:
    // safe public content, checkout closed (RS-006).
    assert.deepEqual(await (await fetch(`${rogueOrigin}${routes.apiPublicOffers}`)).json(), { status: 'unavailable' })
    // The one authorized deployment keeps serving both surfaces.
    assert.equal((await passRead(buyerHeaders)).status, 200)
    assert.equal((await (await offersRead()).json()).status, 'available')
  })

  await t.test('pass-status endpoint: the exact expiry boundary flips coverage (Journey 1.3)', async () => {
    // `other` has a fresh admission; a fixture-owner grant whose 30-day window ends shortly
    // after now exercises the half-open [starts_at, ends_at) boundary through real HTTP.
    const current = await frozenPriceId()
    const otherAdmission = await store.admitCheckout(actor(other), context(), {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: current.id,
      requestId: randomUUID(), merchantAccountId: merchant.id,
      quotedAmountMinor: Number(current.amount_minor), quotedCurrency: 'CAD',
      quotedExpiresAt: new Date(Date.now() + 10 * 60_000),
    })
    const otherPayment = await commitCommerceWitnessPayment(admin.db, merchant.id, otherAdmission.checkoutId,
      other.account, Number(current.amount_minor), `txn-c14a-b-${suffix}`)
    const boundaryGrant = randomUUID()
    // The evidence-atomic fixture discipline (I8): the grant row and its 'granted' ledger
    // event commit together through the migration's fixture seams, exactly one 30-day span
    // ending shortly after now (single clock reading).
    await admin.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'insert:' + boundaryGrant}, true)`)
      await tx.execute(sql`
        insert into public.access_grants (id, account_id, payment_id, starts_at, ends_at, state)
        select ${boundaryGrant}, ${other.account.id}, ${otherPayment},
          t.ends_at - interval '30 days', t.ends_at, 'granted'
        from (select clock_timestamp() + interval '1600 milliseconds' as ends_at) t
      `)
      await tx.execute(sql`select set_config('resume_studio.commerce_ledger_insert', ${boundaryGrant}, true)`)
      await tx.execute(sql`
        insert into public.access_grant_events
          (id, grant_id, account_id, payment_id, event_type, authority, case_ref, event_ref, reason, evidence_digest)
        values (${randomUUID()}, ${boundaryGrant}, ${other.account.id}, ${otherPayment},
          'granted', 'settlement', ${`case-c14a-${suffix}`}, ${`txn-c14a-b-${suffix}`},
          'Test-only boundary fixture evidence', decode(repeat('ab', 32), 'hex'))
      `)
    })
    const covering = await (await passRead(otherHeaders)).json()
    assert.equal(covering.status, 'effective')
    assert.equal(covering.grantId, boundaryGrant)
    // Deterministic boundary: poll the same endpoint until the half-open window closes.
    const deadline = Date.now() + 4_000
    let expired: { status?: string } | undefined
    while (Date.now() < deadline) {
      const view = await (await passRead(otherHeaders)).json()
      if (view.status === 'no_effective_pass') { expired = view; break }
      assert.equal(view.status, 'effective', 'the boundary read must never expose a third state')
    }
    assert.deepEqual(expired, { status: 'no_effective_pass' }, 'coverage must flip at ends_at')
    // After expiry the account has no effective pass, and its still-unresolved checkout
    // keeps new admissions blocked through the typed pending_checkout denial (I7 / Journey 1.4:
    // eligibility reopens at expiry or settlement resolution — the pass-status read stays the
    // coverage view either way).
    await assert.rejects(
      store.resolveCatalogPrice(actor(other), context(), { market: syntheticMarketA, sku: 'pass.synthetic', currency: 'CAD' }),
      (error: unknown) => error instanceof Error && (error as { status?: string }).status === 'pending_checkout',
    )
  })

  await t.test('offers endpoint: qualification revocation closes new-checkout offers only', async () => {
    await admin.db.execute(sql`
      update public.identity_qualifications set evidence = jsonb_set(evidence, '{status}', '"revoked"'::jsonb)
      where environment = 'test' and deployment_id = ${deploymentId} and id = ${qualification}
    `)
    assert.deepEqual(await (await offersRead()).json(), { status: 'unavailable' })
    // The effective pass and its pinned terms survive the offers closing (§2.3 isolation:
    // revoking offers disables only new-checkout resolution). The revocation is monotonic —
    // a re-qualified route ships as a new route version (Topic 2.2), never by restoring.
    const view = await (await passRead(buyerHeaders)).json()
    assert.equal(view.status, 'effective')
    assert.equal(view.purchasedTerms.refundTermsRef, terms.version)
  })
})
