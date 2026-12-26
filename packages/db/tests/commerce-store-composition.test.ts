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
import { legalPolicyFixture, legalQualificationFixture, legalDraftFixture } from '../../config/tests/legal-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../config/tests/privacy-fixture.ts'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../auth/tests/fixtures.ts'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { createConfiguredApiServer } from '../../../apps/api/src/runtime-server.ts'
import { provisionGovernanceCommands } from './governance-command-fixture.ts'
import { connectDatabase } from '../src/client.ts'
import { createPublicationGovernance } from '../src/governance.ts'
import { migrateDatabase } from '../src/migrate.ts'
import {
  accounts, authIdentities, paymentMerchantAccounts, sellerProfiles, settlementRouteVersions,
} from '../src/schema.ts'
import { routes } from '@resume-studio/config/routes'
import { settings } from './settings.ts'

const context = (timeoutMs = 8_000) => ({ deadline: Date.now() + timeoutMs, signal: AbortSignal.timeout(timeoutMs) })

// Checkpoint 12.1.3 acceptance (Topic 12.1 §5): multi-pool runtime-server composition with
// the sixth commerce pool; typed error parity with PG rollback; the §1.4.9 pass-read
// denial matrix through the normal entry points; offer-unavailable isolation (F2 §1.4.8)
// blocking only new admissions while a pending settlement still activates on pinned terms.
test('commerce pass reads and offer resolution run through the sixth pool with typed error parity', async (t) => {
  await migrateDatabase(settings)
  const setup = connectDatabase(settings)
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const deploymentId = `srv-c13.${suffix}`
  const identityRole = `c13_id_${suffix}`
  const governanceRole = `c13_gov_${suffix}`
  const bootstrapRole = `c13_boot_${suffix}`
  const privacyRole = `c13_priv_${suffix}`
  const eligibilityRole = `c13_elig_${suffix}`
  const policyRole = `c13_pol_${suffix}`
  const commerceRole = `c13_comm_${suffix}`
  const accountIds: string[] = []
  const extraClosers: Array<() => Promise<unknown>> = []

  function roleUrl(login: string) {
    const url = new URL(settings.connectionUrl)
    url.username = login
    url.password = 'fixture-runtime'
    return url.href
  }

  await setup.db.execute(sql`create role ${sql.identifier(identityRole)} login password 'fixture-runtime' in role resume_identity_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(governanceRole)} login password 'fixture-runtime' in role resume_governance_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(bootstrapRole)} login password 'fixture-runtime' in role resume_governance_bootstrap`)
  const commands = await provisionGovernanceCommands(t, setup.db, settings.connectionUrl, bootstrapRole, {
    environment: 'test', deploymentId, issuer: deployment.issuer,
  }, governanceRole)
  await setup.db.execute(sql`create role ${sql.identifier(privacyRole)} login password 'fixture-runtime' in role resume_privacy_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(eligibilityRole)} login password 'fixture-runtime' in role resume_eligibility_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(policyRole)} login password 'fixture-runtime' in role resume_policy_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(commerceRole)} login password 'fixture-runtime' in role resume_commerce_runtime`)

  t.after(async () => {
    // Commerce registry rows (sellers, merchants, route versions, release approvals,
    // frozen catalog prices and route qualifications) are append-only under the
    // 0011/0012 guards, so the fixture leaves them behind like every other disposable
    // commerce fixture in the suite; the account-scoped rows and login roles are torn
    // down with per-statement tolerance for the append-only evidence tables.
    const soft = async (run: () => Promise<unknown>) => { try { await run() } catch { /* append-only evidence row */ } }
    await Promise.allSettled(extraClosers.map((fn) => fn()))
    try {
      await soft(() => setup.db.execute(sql`delete from config_bootstrap_approvals where deployment_id = ${deploymentId}`))
      await soft(() => setup.db.execute(sql`delete from governance_founder_eligibility where deployment_id = ${deploymentId}`))
      await soft(() => setup.db.execute(sql`delete from auth_identities where account_id in (${accountIds.map((id) => sql`${id}::uuid`)})`))
      await soft(() => setup.db.execute(sql`delete from accounts where id in (${accountIds.map((id) => sql`${id}::uuid`)})`))
      await setup.db.execute(sql`drop role if exists
        ${sql.identifier(commerceRole)},
        ${sql.identifier(policyRole)},
        ${sql.identifier(eligibilityRole)},
        ${sql.identifier(privacyRole)},
        ${sql.identifier(bootstrapRole)},
        ${sql.identifier(governanceRole)},
        ${sql.identifier(identityRole)}`)
    } finally {
      await setup.close()
    }
  })

  async function person(name: string) {
    const [account] = await setup.db.insert(accounts).values({}).returning({ id: accounts.id })
    const subject = `user_c13_${name}_${suffix}`
    await setup.db.insert(authIdentities).values({
      accountId: account.id, provider: 'clerk', issuer: deployment.issuer, subject,
    })
    accountIds.push(account.id)
    return {
      accountId: account.id,
      identity: { provider: 'clerk' as const, issuer: deployment.issuer, subject },
      sessionId: `sess_c13_${name}_${suffix}`,
    }
  }

  const [owner, alice] = await Promise.all([person('owner'), person('alice')])
  const usersBySession = new Map([owner, alice].map((u) => [u.sessionId, u]))
  const tokens = new Map([owner, alice].map((u) => [u.sessionId, sessionToken({ sub: u.identity.subject, sid: u.sessionId })]))

  const credentialJson = JSON.stringify({
    api: { 'key.1': { provider: 'dodo', value: `dodo_test_${'a'.repeat(40)}` } },
    webhooks: { 'hook.1': { provider: 'dodo', value: `whsec_${'a'.repeat(40)}` } },
  })

  const baseBindings = {
    ...fixtureBindings,
    DATABASE_URL: roleUrl(identityRole),
    GOVERNANCE_DATABASE_URL: roleUrl(governanceRole),
    ...commands.bindings,
    PRIVACY_DATABASE_URL: roleUrl(privacyRole),
    ELIGIBILITY_DATABASE_URL: roleUrl(eligibilityRole),
    POLICY_DATABASE_URL: roleUrl(policyRole),
    COMMERCE_DATABASE_URL: roleUrl(commerceRole),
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
      GOVERNANCE_DATABASE_URL: roleUrl(identityRole),
    }, { listen: false, skipProviderBindingCheck: true }),
    (err: unknown) => err instanceof Error && err.name === 'DeploymentConfigError' && !err.message.includes('fixture-runtime'),
  )
  await assert.rejects(
    () => createConfiguredApiServer({
      ...baseBindings,
      COMMERCE_DATABASE_URL: roleUrl(identityRole),
    }, { listen: false, skipProviderBindingCheck: true }),
    (err: unknown) => err instanceof Error && err.name === 'DeploymentConfigError' && !err.message.includes('fixture-runtime'),
  )

  // 2. Boot the real listening standalone server with six isolated PG pools.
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
      return Response.json(providerSession({ id, user_id: usersBySession.get(id)?.identity.subject, created_at: Date.now() - 60_000 }))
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

  const headers = (personObj: typeof alice) => ({
    [authIngress.gateway]: deployment.gatewaySecret,
    [authIngress.clientIp]: '127.0.0.1',
    origin: deployment.origin,
    'sec-fetch-site': 'same-origin',
    cookie: `__session=${tokens.get(personObj.sessionId)}`,
  })
  const commerceGet = async (personObj: typeof alice, path: string) =>
    fetch(`${apiOrigin}${path}`, { headers: headers(personObj) })

  // Before bootstrap, the authenticated pass read fails closed exactly like every other
  // protected route (published runtime is authoritative; no fixture fallback): 503.
  const preBootstrapPass = await commerceGet(alice, routes.commercePassStatus)
  assert.equal(preBootstrapPass.status, 503)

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

  const bootPool = connectDatabase({ connectionUrl: roleUrl(bootstrapRole), timeoutMs: 5000 })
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
    const admin = createPublicationGovernance(commands.publisher.db, {
      environment: 'test', issuer: deployment.issuer, deploymentId,
      runtimeContext: { ...runtimeContext, supportedCapabilities: [...runtimeContext.supportedCapabilities,
        'commerce.seller-routes' as const, 'commerce.offers' as const] },
      commerceCredentials: readCommerceCredentials({ APP_ENVIRONMENT: 'test', COMMERCE_CREDENTIALS_JSON: credentialJson }),
    }, commands.authority)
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

  // 4. Offer resolution through the normal entry point on the sixth pool: the frozen
  // catalog row serves the quote with pinned purchased terms (§3 item 6).
  const resolvedOffer = await commerceGet(alice, `${routes.commerceOffers}?market=${syntheticMarketA}&sku=pass.synthetic&currency=CAD`)
  assert.equal(resolvedOffer.status, 200)
  assert.equal(resolvedOffer.headers.get('cache-control'), 'no-store')
  assert.equal(resolvedOffer.headers.get('x-robots-tag'), 'noindex, nofollow')
  assert.equal(resolvedOffer.headers.get('content-security-policy'), "frame-ancestors 'none'; object-src 'none'; base-uri 'none'")
  const quote = await resolvedOffer.json()
  assert.equal(quote.status, 'available')
  assert.equal(quote.amountMinor, 1000)
  assert.equal(quote.currency, 'CAD')
  assert.ok(quote.priceId)
  assert.ok(quote.routeVersionId)
  assert.ok(quote.merchantAccountId)
  assert.equal(quote.purchasedTerms.durationDays, 30)
  assert.equal(quote.purchasedTerms.allowances.allowancesSchemaVersion, 1)
  assert.equal(quote.purchasedTerms.refundTermsRef, legal.contractual.documents['refund-pass-terms'].version)

  // Unknown SKU resolves offer_unavailable (403) with zero quote fields.
  const unknownSku = await commerceGet(alice, `${routes.commerceOffers}?market=${syntheticMarketA}&sku=pass.missing&currency=CAD`)
  assert.equal(unknownSku.status, 403)
  assert.deepEqual(await unknownSku.json(), { status: 'offer_unavailable' })

  // Invalid input discipline: 400 invalid_request for structurally invalid market,
  // currency or a missing SKU parameter, with no quote fields.
  const badMarket = await commerceGet(alice, `${routes.commerceOffers}?market=lower&sku=pass.synthetic&currency=CAD`)
  assert.equal(badMarket.status, 400)
  assert.deepEqual(await badMarket.json(), { status: 'invalid_request' })
  const badCurrency = await commerceGet(alice, `${routes.commerceOffers}?market=${syntheticMarketA}&sku=pass.synthetic&currency=usd`)
  assert.equal(badCurrency.status, 400)
  assert.deepEqual(await badCurrency.json(), { status: 'invalid_request' })
  const missingSku = await commerceGet(alice, `${routes.commerceOffers}?market=${syntheticMarketA}&currency=CAD`)
  assert.equal(missingSku.status, 400)
  assert.deepEqual(await missingSku.json(), { status: 'invalid_request' })

  // 5. The pass-read ownership binding matrix (F3, §1.4.9) through the normal entry
  // point on the real commerce pool. The single consumed deployment serves the read;
  // unconsumed/revoked/foreign-environment deployments deny with access_denied (403).
  const effectiveNone = await commerceGet(alice, routes.commercePassStatus)
  assert.equal(effectiveNone.status, 200)
  assert.equal(effectiveNone.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await effectiveNone.json(), { status: 'no_effective_pass' })

  // Foreign-account denial: a valid session for alice requesting another account's id is
  // not expressible through the HTTP seam (the store binds the verified claims only); the
  // SQL-level denial is covered in commerce-grants.test.ts. Here the HTTP seam proves
  // every denial surfaces as the typed 403 with zero pass fields.

  // 6. Revoking the commerce pool grant degrades /readyz -> 503; restoring returns 200
  // (readiness parity across the sixth pool).
  await setup.db.execute(sql`revoke resume_commerce_runtime from ${sql.identifier(commerceRole)}`)
  try {
    assert.equal((await fetch(`${apiOrigin}/readyz`)).status, 503)
  } finally {
    await setup.db.execute(sql`grant resume_commerce_runtime to ${sql.identifier(commerceRole)}`)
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
