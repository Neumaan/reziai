import { provisionDodoBinding } from './provider-fixture.ts'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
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
import { forwardAuth } from '../../../apps/marketing/src/auth-gateway.ts'
import { createConfiguredApiServer } from '../../../apps/api/src/runtime-server.ts'
import { connectDatabase } from '../src/client.ts'
import { commerceAdmissionErrorMap, CommerceError, createCommerceStore } from '../src/commerce.ts'
import { createGovernanceAuthorityConnection, createPublicationGovernance } from '../src/governance.ts'
import { bindGovernanceLogins } from './governance-command-fixture.ts'
import { bootstrapCommerceDevelopment } from './commerce-development-fixture.ts'
import { commerceDisposableFixture } from './commerce-disposable-fixture.ts'
import { migrateThrough0013 } from './commerce-baseline-migrations.ts'
import { startCommerceBaselineApi } from './commerce-baseline-api-fixture.ts'
import { verifyBillingMigration } from './billing-migration-fixture.ts'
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
  const { suffix, logins, deploymentId, closers, roleUrl, createLogin, setup, migrationOwner } = commerceDisposableFixture(t, 'c14a')
  const admin = await setup(migrateThrough0013)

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
    // Topic 12.3 §3.2 (checkpoint 12.3.2): the published quote policy travels
    // with the offer projection so the approval digest matches the candidate.
    checkout: { quoteWindowMinutes: 60 },
    offers: { schemaVersion: 1, version, offers: [offerFor(amountMinor)] },
  })
  let publishedCommerce: ReturnType<typeof commercePolicyFor> | undefined
  let offersVersion: string | undefined

  // The historical HTTP fixture starts before offers publication. Deployed startup
  // rejects 0013, and the post-upgrade subtest exercises the real runtime composition.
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
  await assert.rejects(createConfiguredApiServer({ ...serverBindings, COMMERCE_CREDENTIALS_JSON: undefined }, serverOptions), /API startup failed/,
    'runtime startup requires migration 0014')
  const server = await startCommerceBaselineApi(serverBindings, serverOptions.transport)
  const httpServers = [server.close]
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
  const gatewayPassRead = (headers: ReturnType<typeof session>, upstreamOrigin = origin, environment = 'test') =>
    forwardAuth(new Request(deployment.origin + routes.apiPassStatus, {
      headers: { cookie: headers.cookie, origin: deployment.origin, 'sec-fetch-site': 'same-origin' },
    }), { ...fixtureBindings, APP_ENVIRONMENT: environment, AUTH_API_ORIGIN: 'http://localhost:8788' },
    (target, init) => fetch(new URL(new URL(String(target)).pathname, upstreamOrigin), init))
  async function assertPassView(headers: ReturnType<typeof session>, expected: unknown) {
    for (const read of [passRead, gatewayPassRead]) {
      const res = await read(headers)
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('cache-control'), 'no-store')
      assert.deepEqual(await res.json(), expected)
    }
  }
  async function waitForDatabaseTime(at: Date) {
    await admin.db.execute(sql`select pg_sleep(greatest(0, extract(epoch from (${at}::timestamptz - clock_timestamp()))))`)
  }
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
          checkout: { quoteWindowMinutes: 60 },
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

  // This fixture's world stays at the 0013 baseline until the 6.6.1 upgrade subtest, so
  // its admissions drive the prior 16-argument contract (caller-supplied merchant and
  // expiry) through the restricted commerce login — the same typed-denial surfacing the
  // historical store performed before checkpoint 12.3.2 replaced the ABI. The replacement
  // server-derived admission is exercised on the fully migrated world by
  // commerce-store-entrypoints.test.ts.
  async function legacyAdmit(person: { account: { id: string }, identity: typeof buyer.identity }, quote: {
    priceId: string, amountMinor: number, currency?: string, merchantAccountId?: string, expiresAt?: Date
  }) {
    const { rows: [row] } = await commerceDb.execute<{
      outcome: string, checkout_id: string | null, account_id: string | null, expires_at: string | null
    }>(sql`
      select * from commerce_access.admit_checkout(
        'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
        ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
        ${identityDeployment.providerTokenLifetimeMs}::bigint, ${person.identity.subject},
        ${syntheticMarketA}, 'pass.synthetic', ${person.account.id}::uuid,
        ${quote.priceId}::uuid, ${randomUUID()}::uuid, ${quote.merchantAccountId ?? merchant.id}::uuid,
        ${quote.amountMinor}::bigint, ${quote.currency ?? 'CAD'},
        ${quote.expiresAt ?? sql`clock_timestamp() + interval '10 minutes'`})
    `)
    const denial = row?.outcome != null ? commerceAdmissionErrorMap[row.outcome] : undefined
    if (denial) throw new CommerceError(denial)
    if (row?.outcome !== 'admitted' || !row.checkout_id || row.account_id !== person.account.id || !row.expires_at) {
      throw new CommerceError('commerce_unavailable')
    }
    return { status: 'admitted' as const, checkoutId: row.checkout_id, expiresAt: new Date(row.expires_at) }
  }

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
    assert.deepEqual(await res.json(), { status: 'no_effective_pass', pendingCheckout: false })
    // An unauthenticated read never reaches the store (401), and a forged gateway never
    // reaches it either (403).
    assert.equal((await fetch(`${origin}${routes.apiPassStatus}`, { headers: { ...buyerHeaders, cookie: '' } })).status, 401)
    assert.equal((await fetch(`${origin}${routes.apiPassStatus}`, {
      headers: { ...buyerHeaders, [authIngress.gateway]: 'forged' },
    })).status, 403)
    assert.equal((await fetch(`${origin}${routes.apiPassStatus}`, { method: 'POST', headers: buyerHeaders })).status, 404)
    assert.equal((await fetch(`${origin}${routes.apiPassStatus}?market=SYNTH-AA`, { headers: buyerHeaders })).status, 400)
  })

  // Topic 12.3 §3.3 (checkpoint 12.3.2): the quote window is server-derived from the
  // published policy and frozen with its publication pin, so the short-window fixture
  // row is inserted directly by the owner with the buyer's acceptance pins (the
  // insert-guard GUC discipline); the expiry boundary stays controlled. The store's
  // server-derived window is exercised in commerce-store-entrypoints.test.ts.
  const { rows: [{ expires_at: expiresAt }] } = await admin.db.execute<{ expires_at: string }>(sql`
    select clock_timestamp() + interval '2 seconds' as expires_at
  `)
  const quoteExpiry = new Date(expiresAt)
  const admitted = await (async () => {
    const { rows: [pins] } = await admin.db.execute<{
      acceptance_id: string, publication_id: string, catalog_id: string, contractual_version: string,
      material_version: string, bundle_digest: string, document_versions: unknown, notice_version: string | null
    }>(sql`
      select e.id as acceptance_id, e.publication_id, e.catalog_id, e.contractual_version,
        e.material_version, e.bundle_digest_sha256 as bundle_digest, e.document_versions,
        e.notice_document_version as notice_version
      from public.policy_acceptance_events e
      where e.account_id = ${buyer.account.id} and e.publication_id is not null
      order by e.occurred_at desc limit 1
    `)
    const id = randomUUID()
    await admin.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('resume_studio.commerce_checkout_insert', 'on', true)`)
      await tx.execute(sql`insert into public.checkouts (id, account_id, catalog_price_id, route_version_id,
          request_id, merchant_account_id, provider_checkout_ref, state, quoted_amount_minor, quoted_currency,
          created_at, expires_at, updated_at, acceptance_id, policy_publication_id, accepted_contractual_version,
          accepted_material_version, accepted_bundle_digest, accepted_document_versions, accepted_notice_version,
          catalog_id)
        values (${id}, ${buyer.account.id}, ${frozen.id}, ${routeVersionId}, ${randomUUID()},
          ${merchant.id}, null, 'pending', ${frozen.amount_minor}, 'CAD',
          clock_timestamp(), ${quoteExpiry}, clock_timestamp(), ${pins.acceptance_id},
          ${pins.publication_id}, ${pins.contractual_version}, ${pins.material_version}, ${pins.bundle_digest},
          ${JSON.stringify(pins.document_versions)}::jsonb, ${pins.notice_version}, ${pins.catalog_id})`)
    })
    return { status: 'admitted' as const, checkoutId: id }
  })()
  assert.equal(admitted.status, 'admitted')

  await t.test('pass-status endpoint: unresolved checkout survives quote expiry and is account-isolated', async () => {
    const pending = { status: 'no_effective_pass', pendingCheckout: true }
    await assertPassView(buyerHeaders, pending)
    await assertPassView(otherHeaders, { status: 'no_effective_pass', pendingCheckout: false })
    await waitForDatabaseTime(quoteExpiry)
    await assertPassView(buyerHeaders, pending)
    await assert.rejects(
      store.resolveCatalogPrice(actor(buyer), context(), { market: syntheticMarketA, sku: 'pass.synthetic', currency: 'CAD' }),
      (error: unknown) => error instanceof Error && (error as { status?: string }).status === 'pending_checkout',
    )
    await assert.rejects(
      legacyAdmit(buyer, { priceId: frozen.id, amountMinor: Number(frozen.amount_minor) }),
      (error: unknown) => error instanceof Error && (error as { status?: string }).status === 'pending_checkout',
    )
  })

  const paymentId = await commitCommerceWitnessPayment(admin.db, merchant.id, admitted.checkoutId,
    buyer.account, Number(frozen.amount_minor), `txn-c14a-${suffix}`)
  let activatedGrant: string
  await t.test('a gateway read spanning fixture settlement observes one authorized snapshot', async () => {
    const signature = 'commerce_access.effective_pass(public.governance_environment, text, text, text, uuid)'
    const { rows: [{ definition }] } = await admin.db.execute<{ definition: string }>(sql`
      select pg_get_functiondef(${signature}::regprocedure) as definition
    `)
    const gate = 2081301
    // Pause the actual coverage function after the enclosing status SELECT has its snapshot.
    const probe = definition.replace('\nBEGIN\n', `\nBEGIN\n  PERFORM pg_advisory_xact_lock(${gate});\n`)
    assert.notEqual(probe, definition)
    await admin.db.execute(sql.raw(probe))
    let inFlight: Promise<Response> | undefined
    try {
      await admin.db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(${gate}::bigint)`)
        const { rows: [{ pid }] } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
        inFlight = gatewayPassRead(buyerHeaders)
        const deadline = Date.now() + 4_000
        let waiting = false
        do {
          const { rows } = await admin.db.execute<{ waiting: boolean }>(sql`
            select exists (select from pg_stat_activity where usename = ${logins.commerce}
              and query like '%commerce_access.read_pass_status%' and ${pid} = any(pg_blocking_pids(pid))) as waiting
          `)
          waiting = rows[0].waiting
          if (waiting) break
          await delay(10)
        } while (Date.now() < deadline)
        assert.ok(waiting, 'HTTP status SQL must reach the snapshot rendezvous before settlement')

        // Only the disposable owner composes the verified settlement fixture and terminal
        // checkout update. The application still has no settlement authority or writer.
        const { rows: [grant] } = await tx.execute<{ outcome: string; grant_id: string }>(sql`
          select * from commerce_access.activate_pass('test', ${paymentId}::uuid)
        `)
        assert.equal(grant.outcome, 'granted')
        activatedGrant = grant.grant_id
        // The pre-0014 baseline has no checkout resolution guard yet; the 6.6.1
        // upgrade subtest below proves the migrated world enforces it.
        await tx.execute(sql`update public.checkouts set state = 'succeeded' where id = ${admitted.checkoutId}`)
      })
      assert.ok(inFlight)
      const prior = await inFlight
      assert.equal(prior.status, 200)
      assert.deepEqual(await prior.json(), { status: 'no_effective_pass', pendingCheckout: true },
        'the in-flight read must not mix the committed grant with old checkout state')
    } finally {
      try {
        await inFlight
      } finally {
        await admin.db.execute(sql.raw(definition))
      }
    }
  })

  await t.test('pass-status endpoint: the effective pass serves the Journey 1.3 expiry window', async () => {
    const res = await passRead(buyerHeaders)
    assert.equal(res.status, 200)
    const view = await res.json()
    assert.equal(view.status, 'effective')
    assert.equal(view.accountId, buyer.account.id)
    assert.equal(view.pendingCheckout, false, 'settlement commit resolves the checkout without losing coverage')
    await assertPassView(buyerHeaders, view)
    assert.equal(view.grantId, activatedGrant)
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
    assert.deepEqual(otherView, { status: 'no_effective_pass', pendingCheckout: false })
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

  await t.test('gateway distinguishes unauthorized deployments from genuine database failures', async () => {
    const unconsumedDeployment = `${deploymentId}-unconsumed`
    await admin.db.execute(sql`insert into config_bootstrap_approvals
      (environment, deployment_id, request_id, reference, approver_id, executor, expires_at, plan)
      values ('test', ${unconsumedDeployment}, ${randomUUID()}, ${unconsumedDeployment}, ${ownerAccount.id}, 'fixture',
        now() + interval '10 minutes', '{}'::jsonb)`)
    // The rogue deployment has the same qualification evidence but no consumed approval.
    await admin.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
      select environment, ${unconsumedDeployment}, id, evidence from identity_qualifications
      where environment = 'test' and deployment_id = ${deploymentId}`)
    const rogue = await startCommerceBaselineApi({ ...serverBindings, DEPLOYMENT_ID: unconsumedDeployment },
      serverOptions.transport)
    closers.push(rogue.close)
    httpServers.push(rogue.close)
    const rogueOrigin = `http://127.0.0.1:${(rogue.app.server.address() as AddressInfo).port}`
    assert.equal((await fetch(`${rogueOrigin}/readyz`)).status, 200)
    assert.equal((await fetch(`${rogueOrigin}${routes.authSession}`, { headers: buyerHeaders })).status, 503)
    const readBoth = (upstreamOrigin: string) => Promise.all([
      fetch(`${upstreamOrigin}${routes.apiPassStatus}`, { headers: buyerHeaders }),
      gatewayPassRead(buyerHeaders, upstreamOrigin),
    ])
    const assertDenied = async (upstreamOrigin: string) => {
      for (const res of await readBoth(upstreamOrigin)) {
        assert.equal(res.status, 403)
        assert.deepEqual(await res.json(), { status: 'access_denied' })
      }
    }
    await assertDenied(rogueOrigin)

    const revokeDeployment = (revoked: boolean) => admin.db.execute(sql`update public.config_bootstrap_approvals
      set revoked_at = case when ${revoked} then clock_timestamp() else null end
      where environment = 'test' and deployment_id = ${deploymentId}`)
    await revokeDeployment(true)
    try {
      await assertDenied(origin)
    } finally {
      await revokeDeployment(false)
    }

    // Break an actual runtime-read permission while keeping consumed deployment evidence.
    const reader = sql.raw('governance_access.lock_identity_qualification(public.governance_environment, text, text)')
    await admin.db.execute(sql`revoke execute on function ${reader} from resume_governance_runtime`)
    try {
      for (const res of await readBoth(origin)) {
        assert.equal(res.status, 503)
        const body = await res.json()
        assert.equal(body.status, 'unavailable')
        assert.ok(body.trace)
        assert.deepEqual(Object.keys(body).sort(), ['status', 'trace'])
      }
    } finally {
      await admin.db.execute(sql`grant execute on function ${reader} to resume_governance_runtime`)
    }
    // The public offers projection also stays fail-closed for the unapproved deployment:
    // safe public content, checkout closed (RS-006).
    assert.deepEqual(await (await fetch(`${rogueOrigin}${routes.apiPublicOffers}`)).json(), { status: 'unavailable' })
    // The one authorized deployment keeps serving both surfaces.
    assert.equal((await passRead(buyerHeaders)).status, 200)
    assert.equal((await (await offersRead()).json()).status, 'available')
  })

  let devOrigin: string
  await t.test('an independently consumed development deployment denies the test-account grant', async () => {
    const developmentId = `srv-c14a-dev.${suffix}`
    const login = `c14a_dev_bootstrap_${suffix}`
    await createLogin(login, 'resume_governance_bootstrap')
    const bootstrapConnection = connectDatabase({ ...settings, connectionUrl: roleUrl(login) })
    closers.push(bootstrapConnection.close)
    await bootstrapCommerceDevelopment(admin.db, bootstrapConnection.db, login, {
      deploymentId: developmentId, ownerId: ownerAccount.id, suffix, credentialJson, context: context(),
    })
    const dev = await startCommerceBaselineApi(
      { ...serverBindings, APP_ENVIRONMENT: 'development', DEPLOYMENT_ID: developmentId },
      serverOptions.transport,
    )
    closers.push(dev.close)
    httpServers.push(dev.close)
    devOrigin = `http://127.0.0.1:${(dev.app.server.address() as AddressInfo).port}`
    const ownerHeaders = session({ account: ownerAccount, identity: ownerIdentity })
    const own = await gatewayPassRead(ownerHeaders, devOrigin, 'development')
    assert.equal(own.status, 200)
    assert.deepEqual(await own.json(), { status: 'no_effective_pass', pendingCheckout: false })
    const foreign = await gatewayPassRead(buyerHeaders, devOrigin, 'development')
    assert.equal(foreign.status, 403)
    assert.deepEqual(await foreign.json(), { status: 'access_denied' })
  })

  await t.test('pass-status endpoint: the exact expiry boundary flips coverage (Journey 1.3)', async () => {
    // `other` has a fresh admission; a fixture-owner grant whose 30-day window ends shortly
    // after now exercises the half-open [starts_at, ends_at) boundary through real HTTP.
    const current = await frozenPriceId()
    const otherAdmission = await legacyAdmit(other, { priceId: current.id, amountMinor: Number(current.amount_minor) })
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
          t.ends_at - interval '720 hours', t.ends_at, 'granted'
        from (select clock_timestamp() + interval '3 seconds' as ends_at) t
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
    assert.equal(covering.pendingCheckout, true)
    await admin.db.execute(sql`select pg_sleep(greatest(0, extract(epoch from (ends_at - clock_timestamp()))))
      from public.access_grants where id = ${boundaryGrant}`)
    await assertPassView(otherHeaders, { status: 'no_effective_pass', pendingCheckout: true })
    await assert.rejects(
      store.resolveCatalogPrice(actor(other), context(), { market: syntheticMarketA, sku: 'pass.synthetic', currency: 'CAD' }),
      (error: unknown) => error instanceof Error && (error as { status?: string }).status === 'pending_checkout',
    )
  })

  await t.test('pass-status endpoint: a terminal failed checkout clears pending after expiry', async () => {
    await assertPassView(otherHeaders, { status: 'no_effective_pass', pendingCheckout: true })
    const foreignPending = await gatewayPassRead(otherHeaders, devOrigin, 'development')
    assert.equal(foreignPending.status, 403)
    assert.deepEqual(await foreignPending.json(), { status: 'access_denied' })
    await admin.db.transaction(async (tx) => {
      await tx.execute(sql`select id from public.accounts where id = ${other.account.id} for update`)
      // The pre-0014 baseline has no checkout resolution guard yet; the 6.6.1
      // upgrade subtest below proves the migrated world enforces it.
      await tx.execute(sql`update public.checkouts set state = 'failed' where account_id = ${other.account.id} and state = 'pending'`)
    })
    await assertPassView(otherHeaders, { status: 'no_effective_pass', pendingCheckout: false })
    const foreignResolved = await gatewayPassRead(otherHeaders, devOrigin, 'development')
    assert.equal(foreignResolved.status, 200)
    assert.deepEqual(await foreignResolved.json(), { status: 'no_effective_pass', pendingCheckout: false })
  })

  await t.test('6.6.1 upgrades populated 0013 ledgers and exercises real billing SQL under restricted logins', async (subtest) => {
    // The fixture admits both before the upgrade (0013 baseline: legacy 16-argument
    // contract) and after it (migrated world: the replacement server-derived ABI).
    let migrationUpgraded = false
    await verifyBillingMigration(subtest, {
      owner: admin.db, commerce: commerceDb, governance: governanceDb,
      ownerSettings: { ...settings, connectionUrl: roleUrl(migrationOwner) },
      merchantId: merchant.id, deploymentId,
      admit: async () => {
        const [account] = await admin.db.insert(accounts).values({}).returning()
        const identity = { ...buyer.identity, subject: `billing_test_${randomUUID()}` }
        await admin.db.insert(authIdentities).values({ ...identity, accountId: account.id })
        const person = { account, identity }
        const price = await frozenPriceId()
        await attest(person)
        await accept(person)
        const checkout = migrationUpgraded
          ? await store.admitCheckout(actor(person), context(), {
              market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: price.id,
              requestId: randomUUID(), quotedAmountMinor: Number(price.amount_minor),
              quotedCurrency: 'CAD',
            })
          : await legacyAdmit(person, { priceId: price.id, amountMinor: Number(price.amount_minor) })
        return { id: checkout.checkoutId, account: account.id, amount: Number(price.amount_minor) }
      },
      afterUpgrade: async () => {
        await provisionDodoBinding(admin.db, deploymentId, merchant.id)
        migrationUpgraded = true
      },
      prepareForUpgrade: async () => {
        const view = await (await passRead(buyerHeaders)).json()
        assert.equal(view.status, 'effective')
        assert.equal(view.purchasedTerms.refundTermsRef, terms.version)
        assert.equal((await offersRead()).status, 200)
        // Stop the configuration outbox worker before taking its migration snapshot.
        for (const close of httpServers) {
          await close()
          closers.splice(closers.indexOf(close), 1)
        }
      },
    })
    const postMigrationServer = await createConfiguredApiServer({ ...serverBindings, COMMERCE_CREDENTIALS_JSON: undefined }, {
      ...serverOptions, listen: true, host: '127.0.0.1', port: 0,
    })
    closers.push(postMigrationServer.close)
    const postMigrationOrigin = `http://127.0.0.1:${(postMigrationServer.app.server.address() as AddressInfo).port}`
    assert.equal((await fetch(`${postMigrationOrigin}/readyz`)).status, 200)
    await admin.db.execute(sql`
      update public.identity_qualifications set evidence = jsonb_set(evidence, '{status}', '"revoked"'::jsonb)
      where environment = 'test' and deployment_id = ${deploymentId} and id = ${qualification}
    `)
    assert.deepEqual(await (await fetch(`${postMigrationOrigin}${routes.apiPublicOffers}`)).json(),
      { status: 'unavailable' })
    const passAfterRouteRevocation = await (await fetch(`${postMigrationOrigin}${routes.apiPassStatus}`,
      { headers: buyerHeaders })).json()
    assert.equal(passAfterRouteRevocation.status, 'effective')
    assert.equal(passAfterRouteRevocation.purchasedTerms.refundTermsRef, terms.version)
  })

  await t.test('the runtime owns the bounded expiry pass and resolves an abandoned checkout at startup', async () => {
    // Topic 12.3 §2.7 acceptance: the real runtime composition starts the pass after the
    // sixth-pool readiness check with no verifier configured. The abandoned expired
    // admissible checkout is seeded before startup, so the runtime's own startup pass —
    // not a buyer or provider call — resolves it and releases the account-wide block
    // (observed through the ownership-bound pass-status projection, which stays live
    // after the route revocation above).
    const [account] = await admin.db.insert(accounts).values({}).returning()
    const identity = { ...buyer.identity, subject: `user_c14a_sweep_${randomUUID()}` }
    await admin.db.insert(authIdentities).values({ ...identity, accountId: account.id })
    const person = { account, identity }
    const price = await frozenPriceId()
    await attest(person)
    await accept(person)
    const { rows: [pins] } = await admin.db.execute<{
      acceptance_id: string, publication_id: string, catalog_id: string, contractual_version: string,
      material_version: string, bundle_digest: string, document_versions: unknown, notice_version: string | null
    }>(sql`
      select e.id as acceptance_id, e.publication_id, e.catalog_id, e.contractual_version,
        e.material_version, e.bundle_digest_sha256 as bundle_digest, e.document_versions,
        e.notice_document_version as notice_version
      from public.policy_acceptance_events e
      where e.account_id = ${person.account.id} and e.publication_id is not null
      order by e.occurred_at desc limit 1
    `)
    const abandoned = randomUUID()
    await admin.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('resume_studio.commerce_checkout_insert', 'on', true)`)
      await tx.execute(sql`insert into public.checkouts (id, account_id, catalog_price_id, route_version_id,
          request_id, merchant_account_id, provider_checkout_ref, state, quoted_amount_minor, quoted_currency,
          created_at, expires_at, updated_at, acceptance_id, policy_publication_id, accepted_contractual_version,
          accepted_material_version, accepted_bundle_digest, accepted_document_versions, accepted_notice_version,
          catalog_id)
        values (${abandoned}, ${person.account.id}, ${price.id}, ${routeVersionId}, ${randomUUID()},
          ${merchant.id}, null, 'pending', ${price.amount_minor}, 'CAD',
          clock_timestamp(), clock_timestamp() - interval '1 second', clock_timestamp(), ${pins.acceptance_id},
          ${pins.publication_id}, ${pins.contractual_version}, ${pins.material_version}, ${pins.bundle_digest},
          ${JSON.stringify(pins.document_versions)}::jsonb, ${pins.notice_version}, ${pins.catalog_id})`)
    })
    // The account-wide admission block is live before the runtime starts.
    assert.deepEqual(await store.readPassStatus(actor(person), context()),
      { status: 'no_effective_pass', pendingCheckout: true })
    const sweepServer = await createConfiguredApiServer({ ...serverBindings, COMMERCE_CREDENTIALS_JSON: undefined }, {
      ...serverOptions, listen: true, host: '127.0.0.1', port: 0,
    })
    closers.push(sweepServer.close)
    assert.equal((await fetch(`http://127.0.0.1:${(sweepServer.app.server.address() as AddressInfo).port}/readyz`)).status, 200)
    const deadline = Date.now() + 15_000
    let resolved: { state: string } | undefined
    while (Date.now() < deadline) {
      const { rows: [row] } = await admin.db.execute<{ state: string }>(sql`
        select state from public.checkouts where id = ${abandoned}`)
      resolved = row
      if (row?.state === 'unfulfilled') break
      await delay(100)
    }
    assert.equal(resolved?.state, 'unfulfilled')
    const { rows: [dispatch] } = await admin.db.execute<{ dispatch_state: string; provider_checkout_ref: string | null }>(sql`
      select dispatch_state, provider_checkout_ref from public.checkout_dispatch_state where checkout_id = ${abandoned}`)
    assert.deepEqual(dispatch, { dispatch_state: 'not_dispatched', provider_checkout_ref: null })
    assert.deepEqual((await admin.db.execute<{ payments: number; grants: number }>(sql`
      select (select count(*)::int from public.payments p where p.checkout_id = ${abandoned}) as payments,
        (select count(*)::int from public.access_grants g where g.account_id = ${person.account.id}) as grants`)).rows[0],
    { payments: 0, grants: 0 })
    // The guarded expiry transition alone released the account-wide admission block.
    assert.deepEqual(await store.readPassStatus(actor(person), context()),
      { status: 'no_effective_pass', pendingCheckout: false })
  })
})
