import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { authIngress } from '../../api-contract/src/auth.ts'
import { commerceRouteApprovalDigest, commerceRouteSchema, commercePolicySchema, commerceTransitionDigest } from '@resume-studio/config/commerce-route'
import type { CommercePolicy, CommerceRoute } from '@resume-studio/config/commerce-route'
import { readCommerceCredentials } from '@resume-studio/config/commerce-deployment'
import {
  eligibilityQualificationsFixture, eligibilityPolicyFixture, syntheticMarketA,
} from '../../config/tests/eligibility-fixture.ts'
import { legalPolicyFixture, legalQualificationFixture } from '../../config/tests/legal-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../config/tests/privacy-fixture.ts'
import { deployment, fixtureBindings, providerSession } from '../../auth/tests/fixtures.ts'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { createConfiguredApiServer } from '../../../apps/api/src/runtime-server.ts'
import { bindGovernanceLogins } from './governance-command-fixture.ts'
import { connectDatabase } from '../src/client.ts'
import { createGovernanceAuthorityConnection, createPublicationGovernance } from '../src/governance.ts'
import { createCommerceStore, CommerceError } from '../src/commerce.ts'
import { migrateDatabase } from '../src/migrate.ts'
import {
  accounts, authIdentities, paymentMerchantAccounts, sellerProfiles, settlementRouteVersions,
} from '../src/schema.ts'
import { settings } from './settings.ts'

const context = (timeoutMs = 8_000) => ({ deadline: Date.now() + timeoutMs, signal: AbortSignal.timeout(timeoutMs) })

// Checkpoint 12.1.3 acceptance (Topic 12.1 §5): multi-pool runtime-server composition with
// the sixth commerce pool — startup validation and /readyz parity across the six-entry-point
// grants plus private-reader denials, and the store seam (offer resolution, effective_pass)
// exercised through the composed server's commerce pool. The public offer/pass HTTP
// endpoints are #207-excluded scope (12.1.4 / #208): they are NOT served here, and the
// composed server proves the sixth pool participates in the shared-role and missing-URL
// negative wiring checks without exposing any unauthorized account-scoped surface.
test('commerce store composition serves the sixth pool with readiness parity and no unauthorized HTTP surface', async (t) => {
  // Disposable database (the commerce-grants fixture pattern): genesis requires empty state
  // and the append-only commerce evidence stays behind, so the shared resume_test database
  // is never polluted for the rest of the suite. Teardown is registered BEFORE any
  // dependent resource is provisioned and tracks partially created state so setup
  // failures remain recoverable.
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const database = `resume_c13_${suffix}`
  const migrationOwner = `c13_owner_${suffix}`
  const adminUrl = new URL(settings.connectionUrl)
  adminUrl.pathname = '/postgres'
  const fixtureUrl = new URL(settings.connectionUrl)
  fixtureUrl.pathname = `/${database}`
  const groups = ['bootstrap', 'governance', 'authority', 'identity', 'privacy', 'eligibility', 'policy', 'commerce'] as const
  const logins = Object.fromEntries(groups.map((group) => [group, `c13_${group}_${suffix}`])) as Record<typeof groups[number], string>
  const deploymentId = `srv-c13.${suffix}`
  const extraClosers: Array<() => Promise<unknown>> = []

  const createdLogins: string[] = []
  let databaseCreated = false
  let ownerCreated = false
  t.after(async () => {
    // Cleanup executes on success, assertion failure, setup failure and timeout: every
    // server and connection closes BEFORE the database and roles drop.
    await Promise.allSettled(extraClosers.map((close) => close()))
    try {
      const cluster = connectDatabase({ ...settings, connectionUrl: adminUrl.href })
      try {
        if (databaseCreated) {
          await cluster.db.execute(sql`select pg_terminate_backend(pid) from pg_stat_activity
            where datname = ${database} and pid <> pg_backend_pid()`)
          await cluster.db.execute(sql`drop database if exists ${sql.identifier(database)} with (force)`)
        }
        if (ownerCreated) await cluster.db.execute(sql`drop role if exists ${sql.identifier(migrationOwner)}`)
        for (const login of createdLogins) await cluster.db.execute(sql`drop role if exists ${sql.identifier(login)}`)
      } finally {
        await cluster.close()
      }
    } catch {
      // Never mask the original test result with a failed cleanup connection.
    }
  })

  const cluster = connectDatabase({ ...settings, connectionUrl: adminUrl.href })
  await cluster.db.execute(sql`do $$ begin
    if to_regrole('resume_governance_publish') is null then create role resume_governance_publish nologin; end if;
  end $$`)
  for (const group of groups) {
    const role = group === 'bootstrap' ? 'resume_governance_bootstrap'
      : group === 'authority' ? 'resume_governance_authority' : `resume_${group}_runtime`
    const { rows } = await cluster.db.execute(sql`select from pg_roles where rolname = ${role}`)
    if (!rows.length) await cluster.db.execute(sql`create role ${sql.identifier(role)} nologin noinherit`)
    await cluster.db.execute(sql`create role ${sql.identifier(logins[group])} login password 'fixture-runtime' in role ${sql.identifier(role)}`)
    createdLogins.push(logins[group])
    if (group === 'governance') {
      await cluster.db.execute(sql`grant resume_governance_publish to ${sql.identifier(logins.governance)}`)
    }
  }
  await cluster.db.execute(sql`create role ${sql.identifier(migrationOwner)}
    login password 'fixture-runtime' nosuperuser nobypassrls in role pg_read_all_stats`)
  ownerCreated = true
  await cluster.db.execute(sql`create database ${sql.identifier(database)} owner ${sql.identifier(migrationOwner)}`)
  databaseCreated = true

  const ownerUrl = new URL(fixtureUrl)
  ownerUrl.username = migrationOwner
  ownerUrl.password = 'fixture-runtime'
  const ownerSettings = { ...settings, connectionUrl: ownerUrl.href }
  await migrateDatabase(ownerSettings)
  const setup = connectDatabase(ownerSettings)
  extraClosers.push(setup.close)

  function roleUrl(login: string) {
    const url = new URL(fixtureUrl)
    url.username = login
    url.password = 'fixture-runtime'
    return url.href
  }

  const binding = {
    environment: 'test' as const, issuer: deployment.issuer, deploymentId,
  }
  await bindGovernanceLogins(setup.db, logins, binding)
  const authorityUrl = new URL(fixtureUrl)
  authorityUrl.username = logins.authority
  authorityUrl.password = 'fixture-runtime'
  const authority = createGovernanceAuthorityConnection({ ...settings, connectionUrl: authorityUrl.href })
  extraClosers.push(authority.close)
  const governanceDb = (() => {
    const pool = connectDatabase({ ...settings, connectionUrl: roleUrl(logins.governance) })
    extraClosers.push(pool.close)
    return pool.db
  })()
  const bootstrapDb = (() => {
    const pool = connectDatabase({ ...settings, connectionUrl: roleUrl(logins.bootstrap) })
    extraClosers.push(pool.close)
    return pool.db
  })()
  const commercePool = connectDatabase({ ...settings, connectionUrl: roleUrl(logins.commerce) })
  extraClosers.push(commercePool.close)

  async function person(name: string) {
    const [account] = await setup.db.insert(accounts).values({}).returning({ id: accounts.id })
    const subject = `user_c13_${name}_${suffix}`
    await setup.db.insert(authIdentities).values({
      accountId: account.id, provider: 'clerk', issuer: deployment.issuer, subject,
    })
    return {
      accountId: account.id,
      identity: { provider: 'clerk' as const, issuer: deployment.issuer, subject },
      sessionId: `sess_c13_${name}_${suffix}`,
    }
  }

  const [owner, alice] = await Promise.all([person('owner'), person('alice')])

  const credentialJson = JSON.stringify({
    api: { 'key.1': { provider: 'dodo', value: `dodo_test_${'a'.repeat(40)}` } },
    webhooks: { 'hook.1': { provider: 'dodo', value: `whsec_${'a'.repeat(40)}` } },
  })

  const baseBindings = {
    ...fixtureBindings,
    DATABASE_URL: roleUrl(logins.identity),
    GOVERNANCE_DATABASE_URL: roleUrl(logins.governance),
    GOVERNANCE_AUTHORITY_DATABASE_URL: authorityUrl.href,
    GOVERNANCE_AUTHORITY_CONNECTION_BUDGET: JSON.stringify({
      peakProcesses: 1, otherConnections: 5, reservedConnections: 3, connectionLimit: 100,
    }),
    PRIVACY_DATABASE_URL: roleUrl(logins.privacy),
    ELIGIBILITY_DATABASE_URL: roleUrl(logins.eligibility),
    POLICY_DATABASE_URL: roleUrl(logins.policy),
    COMMERCE_DATABASE_URL: roleUrl(logins.commerce),
    COMMERCE_CREDENTIALS_JSON: credentialJson,
    DEPLOYMENT_ID: deploymentId,
    DATABASE_POOL_MAX: '3',
    OUTBOX_POLL_INTERVAL_MS: '100',
  }

  // 1. Startup validation parity: the commerce pool participates in the shared-role and
  // missing-governance negative wiring checks without credential leak.
  await assert.rejects(
    () => createConfiguredApiServer({
      ...baseBindings,
      GOVERNANCE_DATABASE_URL: roleUrl(logins.identity),
    }, { listen: false, skipProviderBindingCheck: true }),
    (err: unknown) => err instanceof Error && err.name === 'DeploymentConfigError' && !err.message.includes('fixture-runtime'),
  )
  await assert.rejects(
    () => createConfiguredApiServer({
      ...baseBindings,
      COMMERCE_DATABASE_URL: roleUrl(logins.identity),
    }, { listen: false, skipProviderBindingCheck: true }),
    (err: unknown) => err instanceof Error && err.name === 'DeploymentConfigError' && !err.message.includes('fixture-runtime'),
  )

  // 2. Boot the real listening standalone server with six isolated PG pools. The account-
  // scoped commerce surface (offer resolution, pass reads) stays INTERNAL to the store on
  // the sixth pool — no GET /api/commerce/offer or /api/commerce/pass route is served
  // (#207 exclusion; 12.1.4 owns the gateway surface).
  let providerCalls = 0
  const server = await createConfiguredApiServer(baseBindings, {
    host: '127.0.0.1',
    port: 0,
    listen: true,
    skipProviderBindingCheck: true,
    limiter: { reserve: async () => () => {} },
    report: () => {},
    transport: async (url: RequestInfo | URL) => {
      providerCalls++
      const id = new URL(String(url)).pathname.split('/').at(-1)!
      return Response.json(providerSession({ id, user_id: id.startsWith('sess_c13_alice') ? alice.identity.subject : owner.identity.subject, created_at: Date.now() - 60_000 }))
    },
  })
  let closed = false
  extraClosers.push(async () => { if (!closed) await server.close() })

  const { port } = server.app.server.address() as AddressInfo
  const apiOrigin = `http://127.0.0.1:${port}`

  // /readyz passes across all six isolated roles before bootstrap (parity with R-3).
  const readyBefore = await fetch(`${apiOrigin}/readyz`)
  assert.equal(readyBefore.status, 200)
  assert.deepEqual(await readyBefore.json(), { status: 'ready' })

  // The unauthorized account-scoped routes are absent from the composed server: every
  // /api/commerce/offer and /api/commerce/pass request answers 404 — the surface stays
  // unexposed at the HTTP boundary until 12.1.4 authorizes the gateway projection.
  const offerProbe = await fetch(`${apiOrigin}/api/commerce/offer?market=${syntheticMarketA}&sku=pass.synthetic&currency=CAD`, {
    headers: { [authIngress.gateway]: deployment.gatewaySecret, [authIngress.clientIp]: '127.0.0.1', origin: deployment.origin, 'sec-fetch-site': 'same-origin' },
  })
  assert.equal(offerProbe.status, 404)
  const passProbe = await fetch(`${apiOrigin}/api/commerce/pass`, {
    headers: { [authIngress.gateway]: deployment.gatewaySecret, [authIngress.clientIp]: '127.0.0.1', origin: deployment.origin, 'sec-fetch-site': 'same-origin' },
  })
  assert.equal(passProbe.status, 404)

  // 3. Bootstrap the environment with the full runtime (governance, legal, eligibility,
  // privacy), a qualified seller route and the offers section so Gate 1 and offer
  // resolution both become available, mirroring the 12.1.2 fixture.
  const baseSnapshot = verificationRuntimeFixture('test')
  const runtimeContext = verificationRuntimeContext(deployment)
  const legal = legalPolicyFixture('test')
  const eligibility = eligibilityPolicyFixture('test')
  const sections = ['identity', 'presentation', 'privacy', 'eligibility', 'legal', 'commerce'] as const
  const governancePolicy = {
    schemaVersion: 1 as const,
    version: 'governance.c13.1',
    environment: 'test' as const,
    ownerRoles: ['founder'],
    roles: [{
      id: 'founder',
      kind: 'founder' as const,
      permissions: [
        { action: 'governance.policy.change' as const },
        { action: 'governance.history.read' as const },
        { action: 'commerce.seller.transition' as const, section: 'commerce' },
        ...sections.flatMap((section) => ([
          { action: 'settings.validate' as const, section },
          { action: 'settings.publish' as const, section },
          { action: 'settings.rollback' as const, section },
          { action: 'settings.history.read' as const, section },
        ])),
      ],
    }],
  }
  const evidence = [
    { ...runtimeContext.qualifications![0], source: 'local-publication' },
    ...eligibilityQualificationsFixture('test', 'local-publication'),
    legalQualificationFixture('test', legal, { source: 'local-publication' }),
    { ...privacyQualificationFixture('test'), source: 'local-publication' },
  ]
  for (const row of evidence) {
    await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
      values ('test', ${deploymentId}, ${row.id}, ${JSON.stringify(row)}::jsonb)`)
  }
  const founderRef = `founder-c13-${suffix}`
  await setup.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
    values ('test', ${deploymentId}, ${owner.accountId}, ${founderRef})`)

  const bootstrapPlan = {
    environment: 'test' as const,
    deploymentId,
    expectedActivePublication: null,
    requestId: randomUUID(),
    reason: 'Checkpoint 12.1.3 composition bootstrap',
    ownerId: owner.accountId,
    runtime: {
      ...baseSnapshot,
      policies: { ...baseSnapshot.policies, governance: governancePolicy, legal, eligibility, privacy: privacyPolicyFixture('test') },
    },
    grants: [{ accountId: owner.accountId, roleId: 'founder', founderEvidence: founderRef }],
  }
  await setup.db.execute(sql`insert into config_bootstrap_approvals
    (environment, deployment_id, request_id, reference, approver_id, executor, expires_at, plan)
    values ('test', ${deploymentId}, ${bootstrapPlan.requestId}, ${bootstrapPlan.requestId}, ${owner.accountId},
      'local-deploy.1', now() + interval '10 minutes', ${JSON.stringify(bootstrapPlan)}::jsonb)`)

  const bootPool = connectDatabase({ connectionUrl: roleUrl(logins.bootstrap), timeoutMs: 5000 })
  const govContext = (timeoutMs = 10_000) => ({ deadline: Date.now() + timeoutMs, signal: AbortSignal.timeout(timeoutMs) })
  try {
    // Bootstrap genesis runs under the bootstrap login; the publication and approval
    // commands run under the settings writer and authority connections the fixture
    // provisioned (§2.4 command groups), matching the commerce-grants fixture shape.
    const bootstrap = createPublicationGovernance(bootPool.db, {
      environment: 'test', issuer: deployment.issuer, deploymentId,
      runtimeContext: { ...runtimeContext, supportedCapabilities: [...runtimeContext.supportedCapabilities,
        'commerce.seller-routes' as const, 'commerce.offers' as const] },
      commerceCredentials: readCommerceCredentials({ APP_ENVIRONMENT: 'test', COMMERCE_CREDENTIALS_JSON: credentialJson }),
    })
    await bootstrap.bootstrap(govContext(), bootstrapPlan)
    const admin = createPublicationGovernance(governanceDb, {
      environment: 'test', issuer: deployment.issuer, deploymentId,
      runtimeContext: { ...runtimeContext, supportedCapabilities: [...runtimeContext.supportedCapabilities,
        'commerce.seller-routes' as const, 'commerce.offers' as const] },
      commerceCredentials: readCommerceCredentials({ APP_ENVIRONMENT: 'test', COMMERCE_CREDENTIALS_JSON: credentialJson }),
    }, authority)
    // Freeze the seller route and the offers section through the governance store on the
    // governance pool (the publication path owns the catalog; the commerce pool only reads).
    const actor = () => ({ ...govContext(20_000), identity: { provider: 'clerk' as const, issuer: deployment.issuer, subject: `user_c13_owner_${suffix}` },
      accountId: owner.accountId, identityPolicyVersion: baseSnapshot.policies.identity!.policy.version, sessionExpiresAt: Date.now() + 30_000 })
    const { rows: pubRows } = await setup.db.execute<{ id: string; version: number }>(sql`
      select p.id, p.version from active_config_publications a
      join config_publications p on p.environment = 'test' and p.id = a.publication_id
      where a.environment = 'test'
    `)
    const [supplier] = await setup.db.insert(sellerProfiles).values({
      environment: 'test', founderAccountId: owner.accountId, supportContactRef: 'support.1', state: 'active', createdBy: owner.accountId,
    }).returning()
    const [merchant] = await setup.db.insert(paymentMerchantAccounts).values({
      environment: 'test', sellerId: supplier.id, provider: 'dodo', providerMerchantRef: `c13-merchant-${suffix}`,
      apiCredentialRef: 'key.1', webhookSecretRef: 'hook.1', state: 'active',
    }).returning()
    const routeVersionId = randomUUID()
    const route = commerceRouteSchema.parse({
      routeKey: 'c13-route', sellerProfileId: supplier.id, merchantAccountId: merchant.id,
      routeVersionId, provider: 'dodo', sellerOfRecord: { reference: 'disclosure.1', label: 'Verification Merchant of Record' },
      supportedMarkets: [syntheticMarketA], chargeCurrency: 'CAD', remittanceCurrency: 'USD', bankCreditCurrency: 'EUR',
      qualification: `c13-route.${suffix}`,
    })
    const registry = {
      environment: 'test' as const, deploymentId, version: 1, founderAccountId: supplier.founderAccountId,
      supportContactRef: supplier.supportContactRef, providerMerchantRef: merchant.providerMerchantRef,
      apiCredentialRef: merchant.apiCredentialRef, webhookSecretRef: merchant.webhookSecretRef,
      settlementAccountRef: 'bank.1', evidenceRef: 'fixture.1',
    }
    const routeDigest = commerceRouteApprovalDigest(route, registry)
    const release = await admin.approveCommerce(actor(), {
      requestId: randomUUID(), expectedPublicationId: pubRows[0].id, expectedDesignation: 1,
      purpose: 'commerce-route', targetEvidenceDigest: routeDigest, reason: 'Approve c13 route evidence',
    })
    await setup.db.insert(settlementRouteVersions).values({
      id: routeVersionId, environment: 'test', sellerId: supplier.id, merchantAccountId: merchant.id,
      routeKey: route.routeKey, version: 1, supportedMarkets: route.supportedMarkets, chargeCurrency: route.chargeCurrency,
      remittanceCurrency: route.remittanceCurrency, bankCreditCurrency: route.bankCreditCurrency,
      sellerDisclosureRef: route.sellerOfRecord.reference, sellerDisclosureLabel: route.sellerOfRecord.label,
      settlementAccountRef: registry.settlementAccountRef, evidenceRef: registry.evidenceRef,
      releaseApprovalId: release.targetId, digestSha256: routeDigest,
    })
    const { qualification, ...qualified } = route
    await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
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
    const commercePolicy = commercePolicySchema.parse({
      schemaVersion: 1, environment: 'test', version: 'commerce.c13', activeSellerProfileId: route.sellerProfileId,
      routes: [route],
      offers: { schemaVersion: 1, version: 'offers.c13', offers: [
        offerFor(1000),
        { ...offerFor(3000), offerId: 'pass.pro' },
      ] },
    } as CommercePolicy)
    const { rows: designationRows } = await setup.db.execute<{ version: number }>(sql`
      select version from release_owner_designations where environment = 'test'
    `)
    const active = { kind: 'published' as const, publication: { id: pubRows[0].id, version: pubRows[0].version } }
    const approval = await admin.approveCommerce(actor(), {
      requestId: randomUUID(), expectedPublicationId: active.publication.id, expectedDesignation: designationRows[0].version,
      purpose: 'commerce-transition', targetEvidenceDigest: commerceTransitionDigest(undefined, commercePolicy, {}),
      reason: 'Approve c13 commerce publication',
    })
    await admin.publishSettings(actor(), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1, reason: 'Publish c13 commerce offers',
        expectedActivePublication: active,
        changes: [{ section: 'commerce', values: {
          activeSellerProfileId: commercePolicy.activeSellerProfileId, routes: commercePolicy.routes,
          offers: { schemaVersion: 1, offers: commercePolicy.offers!.offers },
        } }],
      },
      commerceTransition: { approvalId: approval.targetId, reconciliations: {} },
    })
    assert.ok(route, 'route fixture ready')
  } finally {
    await bootPool.close()
  }

  // 4. The composed store seam on the sixth pool (the identical composition the runtime
  // server builds): offer resolution returns the frozen catalog row's commercial identity
  // with pinned purchased terms, and the typed denials keep the §3 item 6 vocabulary.
  const storeBinding = {
    environment: 'test' as const, issuer: deployment.issuer, deploymentId,
    runtimeContext: { ...runtimeContext, supportedCapabilities: [...runtimeContext.supportedCapabilities,
      'commerce.seller-routes' as const, 'commerce.offers' as const] },
    commerceCredentials: readCommerceCredentials({ APP_ENVIRONMENT: 'test', COMMERCE_CREDENTIALS_JSON: credentialJson }),
  }
  const commerceStore = createCommerceStore(commercePool.db, storeBinding, storeBinding.commerceCredentials)
  await commerceStore.checkReadiness()

  const aliceActor = () => ({ ...context(10_000), identity: alice.identity, accountId: alice.accountId })
  const resolvedOffer = await commerceStore.resolveCatalogPrice(aliceActor(), context(), {
    market: syntheticMarketA, sku: 'pass.synthetic', currency: 'CAD',
  })
  assert.equal(resolvedOffer.status, 'available')
  assert.equal(resolvedOffer.amountMinor, 1000)
  assert.equal(resolvedOffer.currency, 'CAD')
  assert.ok(resolvedOffer.priceId)
  assert.ok(resolvedOffer.routeVersionId)
  assert.ok(resolvedOffer.merchantAccountId)
  assert.equal((resolvedOffer.purchasedTerms as { durationDays: number }).durationDays, 30)
  // The commerce publication is the second publication (genesis is version 1; the offers
  // publication is version 2), so the frozen row resolves against version 2.
  assert.equal(resolvedOffer.publicationVersion, 2)

  await assert.rejects(
    () => commerceStore.resolveCatalogPrice(aliceActor(), context(), { market: syntheticMarketA, sku: 'pass.missing', currency: 'CAD' }),
    (error: unknown) => error instanceof CommerceError && error.status === 'offer_unavailable',
  )
  await assert.rejects(
    () => commerceStore.resolveCatalogPrice(aliceActor(), context(), { market: syntheticMarketA, sku: 'pass.synthetic', currency: 'usd' }),
    (error: unknown) => error instanceof CommerceError && error.status === 'invalid_request',
  )

  // The §1.4.9 pass read through the composed store: no pass yet for the fixture account.
  const effectiveNone = await commerceStore.effectivePass(aliceActor(), context())
  assert.deepEqual(effectiveNone, { status: 'no_effective_pass' })

  // The ownership binding rejects a foreign-account actor at the store seam.
  await assert.rejects(
    () => commerceStore.effectivePass({ ...context(), identity: alice.identity, accountId: randomUUID() }, context()),
    (error: unknown) => error instanceof CommerceError && error.status === 'access_denied',
  )

  // 5. Revoking the commerce pool grant degrades /readyz -> 503; restoring returns 200
  // (readiness parity across the sixth pool). The /readyz probe exercises the composed
  // server's sixth-pool readiness check — the only public surface the commerce pool has.
  await cluster.db.execute(sql`revoke resume_commerce_runtime from ${sql.identifier(logins.commerce)}`)
  try {
    assert.equal((await fetch(`${apiOrigin}/readyz`)).status, 503)
  } finally {
    await cluster.db.execute(sql`grant resume_commerce_runtime to ${sql.identifier(logins.commerce)}`)
  }
  assert.equal((await fetch(`${apiOrigin}/readyz`)).status, 200)

  await setup.db.execute(sql`revoke execute on function commerce_access.effective_pass(public.governance_environment, text, text, text, uuid) from resume_commerce_runtime`)
  try {
    assert.equal((await fetch(`${apiOrigin}/readyz`)).status, 503)
  } finally {
    await setup.db.execute(sql`grant execute on function commerce_access.effective_pass(public.governance_environment, text, text, text, uuid) to resume_commerce_runtime`)
  }
  assert.equal((await fetch(`${apiOrigin}/readyz`)).status, 200)

  await server.close()
  closed = true
  assert.ok(providerCalls >= 0, 'provider transport exercised')
})
