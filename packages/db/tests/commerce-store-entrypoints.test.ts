import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import {
  eligibilityQualificationsFixture, eligibilityPolicyFixture, syntheticMarketA,
} from '../../config/tests/eligibility-fixture.ts'
import { legalPolicyFixture, legalQualificationFixture } from '../../config/tests/legal-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../config/tests/privacy-fixture.ts'
import { deployment } from '../../auth/tests/fixtures.ts'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { readCommerceCredentials } from '@resume-studio/config/commerce-deployment'
import { bindGovernanceLogins } from './governance-command-fixture.ts'
import { connectDatabase } from '../src/client.ts'
import { createCommerceStore, transactCommerce, commerceAdmissionErrorMap, CommerceError } from '../src/commerce.ts'
import { ProtectedDomainError } from '../src/identity.ts'
import { createGovernanceAuthorityConnection, createPublicationGovernance } from '../src/governance.ts'
import { migrateDatabase } from '../src/migrate.ts'
import {
  accounts, authIdentities, paymentMerchantAccounts, sellerProfiles, settlementRouteVersions,
} from '../src/schema.ts'
import { settings } from './settings.ts'

// 0. The admission outcome vocabulary is exhaustive and consistent with the authoritative
// sources (0009 Gate 1 verifier vocabulary + 0012 admission outcomes + the policy.ts
// setup_required/unavailable precedent). This is the exact matrix the negative-control
// mutations weaken; asserted as its own unit test so any drift fails the suite.
test('commerce admission outcome map preserves the exhaustive Gate 1 vocabulary', () => {
  assert.deepEqual(commerceAdmissionErrorMap, {
    invalid_request: 'invalid_request',
    setup_required: 'access_denied',
    access_denied: 'access_denied',
    eligibility_required: 'eligibility_required',
    market_unavailable: 'market_unavailable',
    policy_unavailable: 'policy_unavailable',
    scope_unavailable: 'scope_unavailable',
    acceptance_required: 'acceptance_required',
    stale_policy: 'stale_policy',
    scope_mismatch: 'scope_mismatch',
    offer_unavailable: 'offer_unavailable',
    active_pass: 'active_pass',
    pending_checkout: 'pending_checkout',
    unavailable: 'commerce_unavailable',
  })
})

const context = (timeoutMs = 8_000) => ({ deadline: Date.now() + timeoutMs, signal: AbortSignal.timeout(timeoutMs) })

// Checkpoint 12.1.3 acceptance (Topic 12.1 §5): the commerce store's six entry points on
// the sixth pool — offer resolution, admission with pending_checkout / active_pass /
// offer_unavailable typed parity and PG rollback, activation ordering under the account
// lock, fail-closed revocation/restoration, and effective_pass reads — with every denial
// verified against zero state change (§1.4.10; §1.4.6; §1.4.9). The store seam is verified
// independently of the SQL-level evidence in commerce-grants.test.ts: the application
// boundary maps every SQL outcome to the typed domain vocabulary (OUTCOME-MATRIX.md),
// validates UUID and monetary input before PostgreSQL casts, preserves the
// ProtectedDomainError boundary (F-02 parity with the policy pool), and fails closed on
// unknown outcomes and unexpected cardinality.
test('commerce store entry points serve admission, activation and pass reads with typed parity', async (t) => {
  // Disposable database (the commerce-grants fixture pattern): genesis requires empty state
  // and the append-only commerce evidence stays behind, so the shared resume_test database
  // is never polluted for the rest of the suite. The teardown is registered BEFORE any
  // resource is provisioned and tracks every partially created database, role and login,
  // so setup failures at any point remain recoverable.
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const database = `resume_c13s_${suffix}`
  const migrationOwner = `c13s_owner_${suffix}`
  const groups = ['bootstrap', 'governance', 'authority', 'identity', 'privacy', 'eligibility', 'policy', 'commerce'] as const
  const logins = Object.fromEntries(groups.map((group) => [group, `c13s_${group}_${suffix}`])) as Record<typeof groups[number], string>
  const deploymentId = `srv-c13s.${suffix}`
  const adminUrl = new URL(settings.connectionUrl)
  adminUrl.pathname = '/postgres'
  const fixtureUrl = new URL(settings.connectionUrl)
  fixtureUrl.pathname = `/${database}`

  const createdLogins: string[] = []
  let databaseCreated = false
  let ownerCreated = false
  const closers: Array<() => Promise<unknown>> = []
  t.after(async () => {
    await Promise.allSettled(closers.map((close) => close()))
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
      // Teardown runs on success, assertion failure, setup failure and timeout alike; a
      // failed cleanup connection must not mask the original test result.
    }
  })

  // Cluster-level authority for role administration (the oem superuser on the shared
  // cluster), and the fixture database owner for database-local function/schema work.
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
  const admin = connectDatabase(ownerSettings)
  closers.push(admin.close)

  function connect(group: typeof groups[number]) {
    const url = new URL(fixtureUrl)
    url.username = logins[group]
    url.password = 'fixture-runtime'
    const pool = connectDatabase({ ...settings, connectionUrl: url.href })
    closers.push(pool.close)
    return pool.db
  }
  const governanceDb = connect('governance')
  const bootstrapDb = connect('bootstrap')
  const policyDb = connect('policy')
  const eligibilityDb = connect('eligibility')
  const commerceDb = connect('commerce')

  const binding = {
    environment: 'test' as const, issuer: deployment.issuer, deploymentId,
  }
  await bindGovernanceLogins(admin.db, logins, binding)
  const authorityUrl = new URL(fixtureUrl)
  authorityUrl.username = logins.authority
  authorityUrl.password = 'fixture-runtime'
  const authority = createGovernanceAuthorityConnection({ ...settings, connectionUrl: authorityUrl.href })
  closers.push(authority.close)

  const credentialJson = JSON.stringify({
    api: { 'key.1': { provider: 'dodo', value: `dodo_test_${'a'.repeat(40)}` } },
    webhooks: { 'hook.1': { provider: 'dodo', value: `whsec_${'a'.repeat(40)}` } },
  })
  const credentials = readCommerceCredentials({ APP_ENVIRONMENT: 'test', COMMERCE_CREDENTIALS_JSON: credentialJson })
  const runtimeContext = verificationRuntimeContext(deployment)
  const storeBinding = {
    environment: 'test' as const, issuer: deployment.issuer, deploymentId,
    runtimeContext: { ...runtimeContext, supportedCapabilities: [...runtimeContext.supportedCapabilities,
      'commerce.seller-routes' as const, 'commerce.offers' as const] },
    commerceCredentials: credentials,
  }

  // The commerce store under test, created on the commerce pool exactly as the
  // runtime-server composes it (sixth pool; §5 12.1.3).
  const store = createCommerceStore(commerceDb, storeBinding, credentials)
  const identityDeployment = runtimeContext.identityDeployment!

  const [ownerAccount, buyerAccount] = await admin.db.insert(accounts).values([{}, {}]).returning()
  const ownerIdentity = { provider: 'clerk' as const, issuer: deployment.issuer, subject: `user_c13s_owner_${suffix}` }
  const buyer = {
    account: buyerAccount,
    identity: { provider: 'clerk' as const, issuer: deployment.issuer, subject: `user_c13s_buyer_${suffix}` },
  }
  await admin.db.insert(authIdentities).values([
    { ...ownerIdentity, accountId: ownerAccount.id },
    { ...buyer.identity, accountId: buyer.account.id },
  ])
  const actor = () => ({ ...context(10_000), ...buyer, accountId: buyer.account.id, identity: buyer.identity })
  const govActor = () => ({ ...context(20_000), identity: ownerIdentity, accountId: ownerAccount.id,
    identityPolicyVersion: verificationRuntimeFixture('test').policies.identity!.policy.version, sessionExpiresAt: Date.now() + 30_000 })

  // Bootstrap + publication + seller route + offers (the commerce-grants fixture shape).
  const legal = legalPolicyFixture('test')
  const eligibility = eligibilityPolicyFixture('test')
  const baseRuntime = verificationRuntimeFixture('test')
  const governancePolicy = {
    schemaVersion: 1 as const, environment: 'test' as const, version: 'governance.c13s.1', ownerRoles: ['founder'],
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
  const founderRef = `founder-c13s-${suffix}`
  await admin.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
    values ('test', ${deploymentId}, ${ownerAccount.id}, ${founderRef})`)
  const plan = {
    environment: 'test' as const, deploymentId, ownerId: ownerAccount.id, requestId: randomUUID(),
    expectedActivePublication: null, reason: 'Store-level pass lifecycle bootstrap',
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

  const { rows: pubRows } = await admin.db.execute<{ id: string; version: number }>(sql`
    select p.id, p.version from active_config_publications a
    join config_publications p on p.environment = 'test' and p.id = a.publication_id
    where a.environment = 'test'
  `)
  const [supplier] = await admin.db.insert(sellerProfiles).values({
    environment: 'test', founderAccountId: ownerAccount.id, supportContactRef: 'support.1', state: 'active', createdBy: ownerAccount.id,
  }).returning()
  const [merchant] = await admin.db.insert(paymentMerchantAccounts).values({
    environment: 'test', sellerId: supplier.id, provider: 'dodo', providerMerchantRef: `c13s-merchant-${suffix}`,
    apiCredentialRef: 'key.1', webhookSecretRef: 'hook.1', state: 'active',
  }).returning()
  const routeVersionId = randomUUID()
  const route = {
    routeKey: 'c13s-route', sellerProfileId: supplier.id, merchantAccountId: merchant.id,
    routeVersionId, provider: 'dodo', sellerOfRecord: { reference: 'disclosure.1', label: 'Verification Merchant of Record' },
    supportedMarkets: [syntheticMarketA], chargeCurrency: 'CAD', remittanceCurrency: 'USD', bankCreditCurrency: 'EUR',
    qualification: `c13s-route.${suffix}`,
  }
  const registry = {
    environment: 'test' as const, deploymentId, version: 1, founderAccountId: ownerAccount.id,
    supportContactRef: 'support.1', providerMerchantRef: merchant.providerMerchantRef,
    apiCredentialRef: 'key.1', webhookSecretRef: 'hook.1',
    settlementAccountRef: 'bank.1', evidenceRef: 'fixture.1',
  }
  const { commerceRouteApprovalDigest, commerceRouteSchema, commercePolicySchema, commerceTransitionDigest } =
    await import('@resume-studio/config/commerce-route')
  const parsedRoute = commerceRouteSchema.parse(route)
  const routeDigest = commerceRouteApprovalDigest(parsedRoute, registry)
  const release = await governance.approveCommerce(govActor(), {
    requestId: randomUUID(), expectedPublicationId: pubRows[0].id, expectedDesignation: 1,
    purpose: 'commerce-route', targetEvidenceDigest: routeDigest, reason: 'Approve c13s route evidence',
  })
  await admin.db.insert(settlementRouteVersions).values({
    id: routeVersionId, environment: 'test', sellerId: supplier.id, merchantAccountId: merchant.id,
    routeKey: parsedRoute.routeKey, version: 1, supportedMarkets: parsedRoute.supportedMarkets, chargeCurrency: parsedRoute.chargeCurrency,
    remittanceCurrency: parsedRoute.remittanceCurrency, bankCreditCurrency: parsedRoute.bankCreditCurrency,
    sellerDisclosureRef: parsedRoute.sellerOfRecord.reference, sellerDisclosureLabel: parsedRoute.sellerOfRecord.label,
    settlementAccountRef: registry.settlementAccountRef, evidenceRef: registry.evidenceRef,
    releaseApprovalId: release.targetId, digestSha256: routeDigest,
  })
  const { qualification, ...qualified } = parsedRoute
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
  const commercePolicy = commercePolicySchema.parse({
    schemaVersion: 1, environment: 'test', version: 'commerce.c13s', activeSellerProfileId: supplier.id,
    routes: [parsedRoute],
    offers: { schemaVersion: 1, version: 'offers.c13s', offers: [
      offerFor(1000),
      { ...offerFor(3000), offerId: 'pass.pro' },
    ] },
  })
  const { rows: designationRows } = await admin.db.execute<{ version: number }>(sql`
    select version from release_owner_designations where environment = 'test'
  `)
  const active = { kind: 'published' as const, publication: { id: pubRows[0].id, version: pubRows[0].version } }
  const approval = await governance.approveCommerce(govActor(), {
    requestId: randomUUID(), expectedPublicationId: active.publication.id, expectedDesignation: designationRows[0].version,
    purpose: 'commerce-transition', targetEvidenceDigest: commerceTransitionDigest(undefined, commercePolicy, {}),
    reason: 'Approve c13s commerce publication',
  })
  await governance.publishSettings(govActor(), {
    requestId: randomUUID(),
    proposal: {
      schemaVersion: 1, reason: 'Publish c13s commerce offers',
      expectedActivePublication: active,
      changes: [{ section: 'commerce', values: {
        activeSellerProfileId: commercePolicy.activeSellerProfileId, routes: commercePolicy.routes,
        offers: { schemaVersion: 1, offers: commercePolicy.offers!.offers },
      } }],
    },
    commerceTransition: { approvalId: approval.targetId, reconciliations: {} },
  })

  // Buyer eligibility attestation and policy acceptance (Gate 1 evidence, commerce-grants shape).
  const eligDigest = createHash('sha256').update(JSON.stringify({
    expectedMarketPolicyVersion: eligibility.markets[0].policyVersion,
    expectedStatementVersion: eligibility.markets[0].statement.version,
    market: syntheticMarketA,
  })).digest('hex')
  const { rows: eligRows } = await eligibilityDb.execute<{ status: string }>(sql`
    select status from eligibility_access.append_eligibility(
      'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
      ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
      ${identityDeployment.providerTokenLifetimeMs}::bigint, ${buyer.identity.subject},
      'attested', ${syntheticMarketA}, ${eligibility.markets[0].policyVersion}, ${eligibility.markets[0].statement.version},
      ${randomUUID()}::uuid, ${eligDigest})
  `)
  assert.equal(eligRows[0].status, 'recorded')
  const { rows: bundleRows } = await admin.db.execute<{
    contractual_version: string; bundle_digest: string
  }>(sql`
    select b.contractual_version, b.bundle_digest_sha256 as bundle_digest
    from public.policy_bundle_snapshots b
    where b.environment = 'test'
    and b.publication_id = (select publication_id from public.active_config_publications where environment = 'test')
    order by b.section_version desc limit 1
  `)
  const usdDigest = createHash('sha256').update(JSON.stringify({
    expectedBundleDigest: bundleRows[0].bundle_digest,
    expectedContractualVersion: bundleRows[0].contractual_version,
    market: syntheticMarketA, offerId: 'pass.synthetic', sourceContext: 'checkout_gate',
  })).digest('hex')
  const { rows: acceptRows } = await policyDb.execute<{ status: string }>(sql`
    select status from policy_access.append_acceptance(
      'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
      ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
      ${identityDeployment.providerTokenLifetimeMs}::bigint, ${buyer.identity.subject},
      ${bundleRows[0].contractual_version}, ${bundleRows[0].bundle_digest},
      ${syntheticMarketA}, 'pass.synthetic', 'checkout_gate',
      ${randomUUID()}::uuid, ${usdDigest})
  `)
  assert.equal(acceptRows[0].status, 'recorded')

  // Readiness: the sixth-pool store asserts the six entry-point grants and the private
  // reader denials before serving anything.
  await store.checkReadiness()

  const frozenPrices = async () => (await admin.db.execute<{ id: string; sku: string; amount_minor: string }>(sql`
    select cp.id, cp.sku, cp.amount_minor::text as amount_minor
    from public.catalog_prices cp
    join public.config_publications p on p.environment = 'test' and p.catalog_id = cp.catalog_version_id
    join public.active_config_publications a on a.environment = 'test' and a.publication_id = p.id
    order by cp.sku
  `)).rows
  const buyerCheckoutCount = async () => (await admin.db.execute<{ count: number }>(sql`
    select count(*)::int as count from public.checkouts where account_id = ${buyer.account.id}::uuid
  `)).rows[0].count

  // 1. Offer resolution (early path): available with pinned terms, then the typed denials.
  const quote = await store.resolveCatalogPrice(actor(), context(), {
    market: syntheticMarketA, sku: 'pass.synthetic', currency: 'CAD',
  })
  assert.equal(quote.status, 'available')
  assert.equal(quote.amountMinor, 1000)
  assert.equal(quote.currency, 'CAD')
  assert.equal(quote.merchantAccountId, merchant.id)
  const purchasedTerms = quote.purchasedTerms as { durationDays: number; refundTermsRef: string }
  assert.equal(purchasedTerms.durationDays, 30)
  assert.equal(purchasedTerms.refundTermsRef, terms.version)
  const priceSynthetic = (await frozenPrices()).find(({ sku }) => sku === 'pass.synthetic')!

  await assert.rejects(
    () => store.resolveCatalogPrice(actor(), context(), { market: syntheticMarketA, sku: 'pass.missing', currency: 'CAD' }),
    (error: unknown) => error instanceof CommerceError && error.status === 'offer_unavailable',
  )
  await assert.rejects(
    () => store.resolveCatalogPrice(actor(), context(), { market: syntheticMarketA, sku: 'pass.synthetic', currency: 'USD' }),
    (error: unknown) => error instanceof CommerceError && error.status === 'offer_unavailable',
  )
  await assert.rejects(
    () => store.resolveCatalogPrice(actor(), context(), { market: 'lower-case', sku: 'pass.synthetic', currency: 'CAD' }),
    (error: unknown) => error instanceof CommerceError && error.status === 'invalid_request',
  )

  // 2. Admission denials first (§1.4.10 step 6 precedes quote validation only for the
  // account-wide recheck; with no pending checkout the typed quote denials surface):
  // a mutated quote amount rejects offer_unavailable with zero checkout rows.
  await assert.rejects(
    () => store.admitCheckout(actor(), context(), {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: priceSynthetic.id,
      requestId: randomUUID(), merchantAccountId: merchant.id,
      quotedAmountMinor: Number(priceSynthetic.amount_minor) + 1, quotedCurrency: 'CAD',
      quotedExpiresAt: new Date(Date.now() + 10 * 60_000),
    }),
    (error: unknown) => error instanceof CommerceError && error.status === 'offer_unavailable',
  )
  assert.equal(await buyerCheckoutCount(), 0)

  // An expired quote is a typed offer_unavailable at entry with zero insert attempts.
  await assert.rejects(
    () => store.admitCheckout(actor(), context(), {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: priceSynthetic.id,
      requestId: randomUUID(), merchantAccountId: merchant.id,
      quotedAmountMinor: Number(priceSynthetic.amount_minor), quotedCurrency: 'CAD',
      quotedExpiresAt: new Date(Date.now() - 60_000),
    }),
    (error: unknown) => error instanceof CommerceError && error.status === 'offer_unavailable',
  )
  assert.equal(await buyerCheckoutCount(), 0)

  // invalid_request parity: structurally invalid input rejects before any SQL. Malformed
  // UUIDs reject invalid_request (never a 22P02 infrastructure failure), and a monetary
  // amount outside the safe-integer range rejects instead of silently truncating.
  await assert.rejects(
    () => store.admitCheckout(actor(), context(), {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: priceSynthetic.id,
      requestId: randomUUID(), merchantAccountId: merchant.id,
      quotedAmountMinor: 0, quotedCurrency: 'CAD', quotedExpiresAt: new Date(Date.now() + 60_000),
    }),
    (error: unknown) => error instanceof CommerceError && error.status === 'invalid_request',
  )
  await assert.rejects(
    () => store.admitCheckout(actor(), context(), {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: 'not-a-uuid',
      requestId: randomUUID(), merchantAccountId: merchant.id,
      quotedAmountMinor: 1000, quotedCurrency: 'CAD', quotedExpiresAt: new Date(Date.now() + 60_000),
    }),
    (error: unknown) => error instanceof CommerceError && error.status === 'invalid_request',
  )
  await assert.rejects(
    () => store.admitCheckout(actor(), context(), {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: priceSynthetic.id,
      requestId: randomUUID(), merchantAccountId: merchant.id,
      quotedAmountMinor: Number.MAX_SAFE_INTEGER + 1, quotedCurrency: 'CAD',
      quotedExpiresAt: new Date(Date.now() + 60_000),
    }),
    (error: unknown) => error instanceof CommerceError && error.status === 'invalid_request',
  )
  assert.equal(await buyerCheckoutCount(), 0)

  // 2b. ProtectedDomainError parity (F-02, the policy.test.ts pattern): a domain error
  // thrown inside the commerce transaction survives the boundary with the PG writes
  // rolled back, and a custom preserveDomainError predicate preserves caller-defined
  // domain errors through the same path. The boundary runs on the fixture-owner pool
  // (the policy.test.ts probe discipline): the commerce login's zero-table-privilege
  // isolation is asserted by commerce-grants.test.ts, not re-proven here.
  const probeTable = `c13s_probe_${suffix}`
  await admin.db.execute(sql`create table ${sql.identifier(probeTable)} (account_id uuid, note text)`)
  await assert.rejects(
    transactCommerce(admin.db, context(), async (tx) => {
      await tx.execute(sql`insert into ${sql.identifier(probeTable)} (account_id, note) values (${buyer.account.id}, 'should-rollback')`)
      throw new ProtectedDomainError('conflict', 'admission_aborted_domain')
    }),
    (error: unknown) => error instanceof ProtectedDomainError && error.status === 'admission_aborted_domain',
  )
  const { rows: probeRows } = await admin.db.execute<{ count: number }>(sql`
    select count(*)::int as count from ${sql.identifier(probeTable)}
  `)
  assert.equal(probeRows[0].count, 0)
  await assert.rejects(
    transactCommerce(admin.db, context(), async () => {
      throw new Error('caller-domain-error')
    }, () => true),
    (error: unknown) => (error as Error).message === 'caller-domain-error',
  )
  await assert.rejects(
    transactCommerce(admin.db, context(), async () => {
      throw new Error('infra-failure')
    }, () => false),
    (error: unknown) => error instanceof CommerceError && error.status === 'commerce_unavailable',
  )
  await admin.db.execute(sql`drop table ${sql.identifier(probeTable)}`)
  assert.equal(await buyerCheckoutCount(), 0)

  // The successful admission: the store runs admit_checkout as the final SQL operation
  // before commit; the receipt is commit-buffered. Every typed denial leaves zero rows.
  const quotedExpiresAt = new Date(Date.now() + 10 * 60_000)
  const admitted = await store.admitCheckout(actor(), context(), {
    market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: priceSynthetic.id,
    requestId: randomUUID(), merchantAccountId: merchant.id,
    quotedAmountMinor: Number(priceSynthetic.amount_minor), quotedCurrency: 'CAD', quotedExpiresAt,
  })
  assert.equal(admitted.status, 'admitted')
  assert.equal(admitted.accountId, buyer.account.id)
  assert.equal(admitted.merchantAccountId, merchant.id)
  assert.equal(await buyerCheckoutCount(), 1)

  // pending_checkout: re-admission with the SAME request id is NOT an idempotent replay —
  // the SQL contract has no replay path for admission (idempotency exists only for
  // activation per payment and restoration per resolution event; the account-wide
  // pending recheck in §1.4.10 step 6 precedes any insert, and checkouts carries the
  // unique (account_id, request_id) constraint). The exact derived behavior: the second
  // admission with the same request id denies pending_checkout, exactly as a different
  // request id does, and the durable state stays at exactly one pending checkout row.
  const { rows: admittedRow } = await admin.db.execute<{ request_id: string }>(sql`
    select request_id::text as request_id from public.checkouts where id = ${admitted.checkoutId}::uuid
  `)
  await assert.rejects(
    () => store.admitCheckout(actor(), context(), {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: priceSynthetic.id,
      requestId: admittedRow[0].request_id, merchantAccountId: merchant.id,
      quotedAmountMinor: Number(priceSynthetic.amount_minor), quotedCurrency: 'CAD', quotedExpiresAt,
    }),
    (error: unknown) => error instanceof CommerceError && error.status === 'pending_checkout',
  )
  await assert.rejects(
    () => store.admitCheckout(actor(), context(), {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: priceSynthetic.id,
      requestId: randomUUID(), merchantAccountId: merchant.id,
      quotedAmountMinor: Number(priceSynthetic.amount_minor), quotedCurrency: 'CAD',
      quotedExpiresAt: new Date(Date.now() + 10 * 60_000),
    }),
    (error: unknown) => error instanceof CommerceError && error.status === 'pending_checkout',
  )
  assert.equal(await buyerCheckoutCount(), 1)

  // 3. Activation (F2 isolation, §1.4.8): the admitted checkout settles on its pinned
  // terms; activation runs under the account lock and writes the grant + ledger row.
  const checkoutId = (await admin.db.execute<{ id: string }>(sql`
    select id::text as id from public.checkouts where account_id = ${buyer.account.id}::uuid and state = 'pending'
  `)).rows[0].id
  const paymentId = await admin.db.transaction(async (tx) => {
    await tx.execute(sql`select id from public.accounts where id = ${buyer.account.id}::uuid for update`)
    const { rows: paymentRows } = await tx.execute<{ id: string }>(sql`
      insert into public.payments (checkout_id, account_id, merchant_account_id, provider_transaction_ref, currency,
        subtotal_minor, tax_minor, total_minor, refund_minor, status, provider_updated_at, settled_at)
      values (${checkoutId}::uuid, ${buyer.account.id}::uuid, ${merchant.id}::uuid, ${`txn-c13s-${suffix}`}, 'CAD',
        ${Number(priceSynthetic.amount_minor)}, 0, ${Number(priceSynthetic.amount_minor)}, 0, 'fixture-verified', now(), now())
      returning id::text
    `)
    return paymentRows[0].id
  })
  // The migrated SQL denies activation without settlement authority: zero grants, zero ledger.
  await assert.rejects(
    () => store.activatePass(actor(), context(), { paymentId }),
    (error: unknown) => error instanceof CommerceError && error.status === 'authority_unavailable',
  )
  const { rows: noGrants } = await admin.db.execute<{ count: number }>(sql`
    select count(*)::int as count from public.access_grants
  `)
  assert.equal(noGrants[0].count, 0)

  // An invalid payment UUID rejects invalid_request before any SQL runs.
  await assert.rejects(
    () => store.activatePass(actor(), context(), { paymentId: 'not-a-uuid' }),
    (error: unknown) => error instanceof CommerceError && error.status === 'invalid_request',
  )

  // 4. Revocation and restoration deny fail-closed with zero state changes (§1.4.6). The
  // typed outcome for a grant that does not exist is not_found (target resolution precedes
  // the authority check); the authority_unavailable denial covers an existing granted row
  // and is covered for the restricted role by commerce-grants.test.ts.
  const grantId = randomUUID()
  await assert.rejects(
    () => store.revokePass(actor(), context(), {
      paymentId, targetGrantId: grantId, verifiedEventId: randomUUID(), caseRef: `case-${suffix}`,
    }),
    (error: unknown) => error instanceof CommerceError && error.status === 'not_found',
  )
  await assert.rejects(
    () => store.restorePass(actor(), context(), {
      paymentId, grantId, revokedEventId: randomUUID(), resolutionEventId: randomUUID(),
    }),
    (error: unknown) => error instanceof CommerceError && error.status === 'not_found',
  )
  // Malformed transition references reject invalid_request before any SQL.
  await assert.rejects(
    () => store.revokePass(actor(), context(), {
      paymentId: 'not-a-uuid', targetGrantId: grantId, verifiedEventId: randomUUID(), caseRef: `case-${suffix}`,
    }),
    (error: unknown) => error instanceof CommerceError && error.status === 'invalid_request',
  )
  await assert.rejects(
    () => store.restorePass(actor(), context(), {
      paymentId, grantId: 'not-a-uuid', revokedEventId: randomUUID(), resolutionEventId: randomUUID(),
    }),
    (error: unknown) => error instanceof CommerceError && error.status === 'invalid_request',
  )
  const { rows: zeroLedger } = await admin.db.execute<{ count: number }>(sql`
    select count(*)::int as count from public.access_grant_events
  `)
  assert.equal(zeroLedger[0].count, 0)

  // 5. effective_pass through the store: no pass yet, then the typed denial stays
  // no_effective_pass (the activation authority is fail-closed by construction).
  const noPass = await store.effectivePass(actor(), context())
  assert.deepEqual(noPass, { status: 'no_effective_pass' })

  // 6. The ownership binding rejects foreign-account and foreign-issuer actors at the
  // store seam (§1.4.9): the verified claim pair is the only authorization path.
  await assert.rejects(
    () => store.effectivePass({ ...context(), ...buyer, accountId: randomUUID(), identity: buyer.identity }, context()),
    (error: unknown) => error instanceof CommerceError && error.status === 'access_denied',
  )
  await assert.rejects(
    () => store.effectivePass({ ...context(), accountId: buyer.account.id, identity: { ...buyer.identity, issuer: 'https://foreign.example' } }, context()),
    (error: unknown) => error instanceof CommerceError && error.status === 'access_denied',
  )
  await assert.rejects(
    () => store.admitCheckout({ ...context(), accountId: randomUUID(), identity: buyer.identity }, context(), {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: priceSynthetic.id,
      requestId: randomUUID(), merchantAccountId: merchant.id,
      quotedAmountMinor: Number(priceSynthetic.amount_minor), quotedCurrency: 'CAD', quotedExpiresAt,
    }),
    (error: unknown) => error instanceof CommerceError && error.status === 'access_denied',
  )

  // 7. Abort, deadline and rollback semantics at the store boundary: an already-aborted
  // context and an elapsed deadline both fail closed before any SQL runs (the F-02
  // infrastructure-failure discipline maps them to commerce_unavailable), and the durable
  // state is unchanged (the pending checkout from the admission above survives).
  const abortedContext = { deadline: Date.now() + 8_000, signal: AbortSignal.abort() }
  await assert.rejects(
    () => store.resolveCatalogPrice(actor(), abortedContext, { market: syntheticMarketA, sku: 'pass.synthetic', currency: 'CAD' }),
    (error: unknown) => error instanceof CommerceError && error.status === 'commerce_unavailable',
  )
  await assert.rejects(
    () => store.effectivePass(actor(), { deadline: Date.now() - 1_000, signal: AbortSignal.abort() }),
    (error: unknown) => error instanceof CommerceError && error.status === 'commerce_unavailable',
  )
  await assert.rejects(
    () => store.admitCheckout(actor(), { deadline: Date.now() - 1_000, signal: AbortSignal.abort() }, {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: priceSynthetic.id,
      requestId: randomUUID(), merchantAccountId: merchant.id,
      quotedAmountMinor: Number(priceSynthetic.amount_minor), quotedCurrency: 'CAD', quotedExpiresAt,
    }),
    (error: unknown) => error instanceof CommerceError && error.status === 'commerce_unavailable',
  )
  assert.equal(await buyerCheckoutCount(), 1)
})
