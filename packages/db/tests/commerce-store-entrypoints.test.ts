import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { sql } from 'drizzle-orm'
import {
  eligibilityQualificationsFixture, eligibilityPolicyFixture, syntheticMarketA,
} from '../../config/tests/eligibility-fixture.ts'
import { legalDraftFixture, legalPolicyFixture, legalQualificationFixture } from '../../config/tests/legal-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../config/tests/privacy-fixture.ts'
import { deployment } from '../../auth/tests/fixtures.ts'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { readCommerceCredentials } from '@resume-studio/config/commerce-deployment'
import { bindGovernanceLogins } from './governance-command-fixture.ts'
import { connectDatabase } from '../src/client.ts'
import { createCommerceStore, transactCommerce, commerceAdmissionErrorMap, CommerceError } from '../src/commerce.ts'
import { ProtectedDomainError } from '../src/identity.ts'
import { createGovernanceAuthorityConnection, createPublicationGovernance } from '../src/governance.ts'
import { commitCommerceWitnessPayment, installCommerceSettlementFixture, recordCommerceSettlementWitness } from './commerce-settlement-fixture.ts'
import { bootstrapCommerceDevelopment } from './commerce-development-fixture.ts'
import { commerceDisposableFixture } from './commerce-disposable-fixture.ts'
import { provisionDodoBinding } from './provider-fixture.ts'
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
    // Topic 12.3 §1.2 (checkpoint 12.3.2): an exact-tuple replay returns the
    // frozen receipt; a mismatched request under valid scope is the typed
    // conflict with zero checkout fields and zero writes.
    conflict: 'conflict',
    unavailable: 'commerce_unavailable',
  })
  assert.equal(Object.isFrozen(commerceAdmissionErrorMap), true)
})

const hasStatus = (status: string) => (error: unknown) => error instanceof CommerceError && error.status === status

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
  const { suffix, logins, deploymentId, closers, roleUrl, createLogin, setup } = commerceDisposableFixture(t, 'c13s')
  // Checkpoint 12.3.2: the replacement admission ABI (14 arguments, server-
  // derived quote window) exists only from 0020, so the typed-parity matrix now
  // runs against the full migration chain.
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

  const binding = {
    environment: 'test' as const, issuer: deployment.issuer, deploymentId,
  }
  await bindGovernanceLogins(admin.db, logins, binding)
  const authority = createGovernanceAuthorityConnection({ ...settings, connectionUrl: roleUrl(logins.authority) })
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

  const [ownerAccount, buyerAccount, otherAccount, freshAccount] = await admin.db.insert(accounts).values([{}, {}, {}, {}]).returning()
  const ownerIdentity = { provider: 'clerk' as const, issuer: deployment.issuer, subject: `user_c13s_owner_${suffix}` }
  const buyer = {
    account: buyerAccount,
    identity: { provider: 'clerk' as const, issuer: deployment.issuer, subject: `user_c13s_buyer_${suffix}` },
  }
  const other = {
    account: otherAccount,
    identity: { ...buyer.identity, subject: `user_c13s_other_${suffix}` },
  }
  const fresh = {
    account: freshAccount, identity: { ...buyer.identity, subject: `user_c13s_fresh_${suffix}` },
  }
  await admin.db.insert(authIdentities).values([
    { ...ownerIdentity, accountId: ownerAccount.id },
    { ...buyer.identity, accountId: buyer.account.id },
    { ...other.identity, accountId: other.account.id },
    { ...fresh.identity, accountId: fresh.account.id },
  ])
  const actor = (person = buyer) => ({ ...context(10_000), accountId: person.account.id, identity: person.identity })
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
      { action: 'governance.owner.transfer' as const },
      { action: 'governance.role.grant' as const, role: 'founder' },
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
    values ('test', ${deploymentId}, ${ownerAccount.id}, ${founderRef}),
      ('test', ${deploymentId}, ${other.account.id}, ${founderRef})`)
  const plan = {
    environment: 'test' as const, deploymentId, ownerId: ownerAccount.id, requestId: randomUUID(),
    expectedActivePublication: null, reason: 'Store-level pass lifecycle bootstrap',
    runtime: { ...baseRuntime, policies: {
      ...baseRuntime.policies, governance: governancePolicy, legal, eligibility, privacy: privacyPolicyFixture('test'),
    } },
    grants: [ownerAccount, other.account].map(({ id }) => ({ accountId: id, roleId: 'founder', founderEvidence: founderRef })),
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
  // From 0017 the registry assertion requires the provisioned dodo binding for
  // a dodo route; the full-chain world provisions it like the billing fixture.
  await provisionDodoBinding(admin.db, deploymentId, merchant.id)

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
    // Topic 12.3 §3.2 (checkpoint 12.3.2): the quote policy publishes with the
    // offers so the server-derived window is available at admission.
    checkout: { quoteWindowMinutes: 60 },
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
        checkout: commercePolicy.checkout,
        offers: { schemaVersion: 1, offers: commercePolicy.offers!.offers },
      } }],
    },
    commerceTransition: { approvalId: approval.targetId, reconciliations: {} },
  })

  async function attest(person = buyer) {
    const eligDigest = createHash('sha256').update(JSON.stringify({
      expectedMarketPolicyVersion: eligibility.markets[0].policyVersion,
      expectedStatementVersion: eligibility.markets[0].statement.version,
      market: syntheticMarketA,
    })).digest('hex')
    const { rows: eligRows } = await eligibilityDb.execute<{ status: string }>(sql`
      select status from eligibility_access.append_eligibility(
        'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
        ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
        ${identityDeployment.providerTokenLifetimeMs}::bigint, ${person.identity.subject},
        'attested', ${syntheticMarketA}, ${eligibility.markets[0].policyVersion}, ${eligibility.markets[0].statement.version},
        ${randomUUID()}::uuid, ${eligDigest})
    `)
    assert.equal(eligRows[0].status, 'recorded')
  }

  async function accept(person = buyer, offerId = 'pass.synthetic') {
    const { rows: bundleRows } = await admin.db.execute<{
      contractual_version: string; bundle_digest: string
    }>(sql`
      select b.contractual_version, b.bundle_digest_sha256 as bundle_digest
      from public.policy_bundle_snapshots b
      where b.environment = 'test'
      and b.publication_id = (select publication_id from public.active_config_publications where environment = 'test')
      order by b.section_version desc limit 1
    `)
    const acceptanceDigest = createHash('sha256').update(JSON.stringify({
      expectedBundleDigest: bundleRows[0].bundle_digest,
      expectedContractualVersion: bundleRows[0].contractual_version,
      market: syntheticMarketA, offerId, sourceContext: 'checkout_gate',
    })).digest('hex')
    const { rows: acceptRows } = await policyDb.execute<{ status: string }>(sql`
      select status from policy_access.append_acceptance(
        'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
        ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
        ${identityDeployment.providerTokenLifetimeMs}::bigint, ${person.identity.subject},
        ${bundleRows[0].contractual_version}, ${bundleRows[0].bundle_digest},
        ${syntheticMarketA}, ${offerId}, 'checkout_gate',
        ${randomUUID()}::uuid, ${acceptanceDigest})
    `)
    assert.equal(acceptRows[0].status, 'recorded')
  }

  await attest()
  await accept()

  // Checkpoint 12.3.2: the world runs the full migration chain, so the
  // restricted commerce role satisfies the readiness probe outright.
  await store.checkReadiness()

  const frozenPrices = async () => (await admin.db.execute<{ id: string; sku: string; amount_minor: string }>(sql`
    select cp.id, cp.sku, cp.amount_minor::text as amount_minor
    from public.catalog_prices cp
    join public.config_publications p on p.environment = 'test' and p.catalog_id = cp.catalog_version_id
    join public.active_config_publications a on a.environment = 'test' and a.publication_id = p.id
    order by cp.sku
  `)).rows
  const buyerCheckoutCount = async (person = buyer) => (await admin.db.execute<{ count: number }>(sql`
    select count(*)::int as count from public.checkouts where account_id = ${person.account.id}::uuid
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
      requestId: randomUUID(),
      quotedAmountMinor: Number(priceSynthetic.amount_minor) + 1, quotedCurrency: 'CAD',
    }),
    (error: unknown) => error instanceof CommerceError && error.status === 'offer_unavailable',
  )
  assert.equal(await buyerCheckoutCount(), 0)

  // Topic 12.3 §1.2/§3.2 (checkpoint 12.3.2): the caller supplies no expiry - the
  // quote window is server-derived from the published commerce.checkout policy - so
  // the former caller-expired-quote denial has no input surface anymore. The
  // server-derived window and the publication pin are asserted on the receipt below.

  // invalid_request parity: structurally invalid input rejects before any SQL. Malformed
  // UUIDs reject invalid_request (never a 22P02 infrastructure failure), and a monetary
  // amount outside the safe-integer range rejects instead of silently truncating.
  await assert.rejects(
    () => store.admitCheckout(actor(), context(), {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: priceSynthetic.id,
      requestId: randomUUID(),
      quotedAmountMinor: 0, quotedCurrency: 'CAD',
    }),
    (error: unknown) => error instanceof CommerceError && error.status === 'invalid_request',
  )
  await assert.rejects(
    () => store.admitCheckout(actor(), context(), {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: 'not-a-uuid',
      requestId: randomUUID(),
      quotedAmountMinor: 1000, quotedCurrency: 'CAD',
    }),
    (error: unknown) => error instanceof CommerceError && error.status === 'invalid_request',
  )
  await assert.rejects(
    () => store.admitCheckout(actor(), context(), {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: priceSynthetic.id,
      requestId: randomUUID(),
      quotedAmountMinor: Number.MAX_SAFE_INTEGER + 1, quotedCurrency: 'CAD',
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
  await t.test('abort, deadline and PostgreSQL errors take precedence over a protected domain error', async () => {
    const controller = new AbortController()
    const abort = { deadline: Date.now() + 8_000, signal: controller.signal }
    await assert.rejects(transactCommerce(admin.db, abort, async (tx) => {
      await tx.execute(sql`insert into ${sql.identifier(probeTable)} values (${buyer.account.id}, 'abort')`)
      controller.abort()
      throw new ProtectedDomainError('conflict', 'concurrent_abort')
    }), hasStatus('commerce_unavailable'), 'abort overrides ProtectedDomainError')

    const deadline = { deadline: Date.now() + 8_000, signal: new AbortController().signal }
    await assert.rejects(transactCommerce(admin.db, deadline, async (tx) => {
      await tx.execute(sql`insert into ${sql.identifier(probeTable)} values (${buyer.account.id}, 'deadline')`)
      deadline.deadline = Date.now() + 25
      await delay(40)
      throw new ProtectedDomainError('conflict', 'concurrent_deadline')
    }), hasStatus('commerce_unavailable'), 'elapsed deadline overrides ProtectedDomainError without an abort')

    await assert.rejects(transactCommerce(admin.db, context(), async (tx) => {
      await tx.execute(sql`insert into ${sql.identifier(probeTable)} values (${buyer.account.id}, 'database')`)
      const failure = await tx.execute(sql`select 1 / 0`).then(
        () => assert.fail('expected PostgreSQL division-by-zero'), (error: unknown) => error,
      )
      const domain = new ProtectedDomainError('conflict', 'concurrent_database_error')
      throw Object.assign(domain, { cause: failure })
    }, () => true), hasStatus('commerce_unavailable'), 'real PostgreSQL failure overrides ProtectedDomainError and custom predicate')
    assert.deepEqual((await admin.db.execute(sql`select * from ${sql.identifier(probeTable)}`)).rows, [])
  })
  await admin.db.execute(sql`drop table ${sql.identifier(probeTable)}`)
  assert.equal(await buyerCheckoutCount(), 0)

  const quoteRequest = { market: syntheticMarketA, sku: 'pass.synthetic', currency: 'CAD' }
  const checkout = () => ({
    market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: priceSynthetic.id,
    requestId: randomUUID(), merchantAccountId: merchant.id, quotedAmountMinor: 1000, quotedCurrency: 'CAD',
    quotedExpiresAt: new Date(Date.now() + 60_000),
  })
  const admit = (person = buyer, request = checkout()) => store.admitCheckout(actor(person), context(), request)
  const resolve = (person = buyer) => store.resolveCatalogPrice(actor(person), context(), quoteRequest)

  await t.test('Gate 1 denials occur through the store before any checkout write', async () => {
    await assert.rejects(admit(other), hasStatus('eligibility_required'))
    await attest(other)
    await assert.rejects(admit(other), hasStatus('acceptance_required'))
    await accept(other)
    await assert.rejects(admit(other, { ...checkout(), market: 'ZZ' }), hasStatus('market_unavailable'))
    await assert.rejects(admit(other, { ...checkout(), offerId: 'pass.pro' }), hasStatus('scope_mismatch'))

    assert.equal(await buyerCheckoutCount(other), 0)
    assert.equal(await buyerCheckoutCount(fresh), 0)
  })

  await t.test('lifecycle receipts require a store-owned transaction on the pool', async () => {
    await commerceDb.transaction(async (tx) => {
      const nested = createCommerceStore(tx, storeBinding, credentials)
      await assert.rejects(nested.admitCheckout(actor(), context(), checkout()), hasStatus('commerce_unavailable'),
        'a released savepoint cannot produce a checkout receipt before the owning transaction commits')
    })
    assert.equal(await buyerCheckoutCount(), 0)
  })

  await t.test('step (9) rolls back an attempted checkout without returning a receipt', async () => {
    // As in the #206 final-probe fixture, change only the probe that can see the inserted row.
    await admin.db.execute(sql`
      create sequence public.fixture_checkout_attempts;
      alter function commerce_access.active_offer_matches(public.governance_environment, uuid)
        rename to fixture_original_offer_matches;
      create function commerce_access.active_offer_matches(
        bound_environment public.governance_environment, bound_price_id uuid
      ) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $probe$
      begin
        if exists (select from public.checkouts where catalog_price_id = bound_price_id) then
          perform nextval('public.fixture_checkout_attempts');
          return false;
        end if;
        return commerce_access.fixture_original_offer_matches(bound_environment, bound_price_id);
      end
      $probe$;
      revoke all on function commerce_access.active_offer_matches(public.governance_environment, uuid) from public;
    `)
    try {
      assert.equal(await buyerCheckoutCount(), 0)
      await assert.rejects(admit(), hasStatus('commerce_unavailable'), 'final offer probe must reject admission after INSERT')
      const { rows } = await admin.db.execute<{ is_called: boolean; last_value: string }>(
        sql`select is_called, last_value from public.fixture_checkout_attempts`)
      assert.deepEqual(rows, [{ is_called: true, last_value: '1' }], 'one final probe saw the uncommitted checkout')
      assert.equal(await buyerCheckoutCount(), 0, 'step (9) rejection leaves no durable checkout')
    } finally {
      await admin.db.execute(sql`
        drop function commerce_access.active_offer_matches(public.governance_environment, uuid);
        alter function commerce_access.fixture_original_offer_matches(public.governance_environment, uuid)
          rename to active_offer_matches;
        drop sequence public.fixture_checkout_attempts;
      `)
    }
  })

  await t.test('a deferred commit failure cannot release the successful SQL receipt', async () => {
    await admin.db.execute(sql`
      create sequence public.fixture_commit_attempts;
      create function public.fixture_deny_checkout_commit() returns trigger
      language plpgsql security definer set search_path = pg_catalog, pg_temp as $probe$
      begin
        perform nextval('public.fixture_commit_attempts');
        raise exception 'Fixture rejected checkout commit';
      end
      $probe$;
      revoke all on function public.fixture_deny_checkout_commit() from public;
      create constraint trigger fixture_deny_checkout_commit
        after insert on public.checkouts deferrable initially deferred
        for each row execute function public.fixture_deny_checkout_commit();
    `)
    try {
      await assert.rejects(admit(), hasStatus('commerce_unavailable'), 'receipt must wait for commit')
      const { rows } = await admin.db.execute<{ is_called: boolean }>(
        sql`select is_called from public.fixture_commit_attempts`)
      assert.deepEqual(rows, [{ is_called: true }], 'admission reached COMMIT with an inserted checkout')
      assert.equal(await buyerCheckoutCount(), 0)
    } finally {
      await admin.db.execute(sql`
        drop trigger fixture_deny_checkout_commit on public.checkouts;
        drop function public.fixture_deny_checkout_commit();
        drop sequence public.fixture_commit_attempts;
      `)
    }
  })

  // The successful admission: the store runs admit_checkout as the final SQL operation
  // before commit; the receipt is commit-buffered. Every typed denial leaves zero rows.
  // Topic 12.3 §1.2/§3.3 (checkpoint 12.3.2): the receipt carries the server-derived
  // window - the published 60-minute fixture policy - and the SQL resolves the merchant
  // from the immutable price; the caller supplies neither expiry nor merchant.
  const admitted = await store.admitCheckout(actor(), context(), {
    market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: priceSynthetic.id,
    requestId: randomUUID(),
    quotedAmountMinor: Number(priceSynthetic.amount_minor), quotedCurrency: 'CAD',
  })
  assert.equal(admitted.status, 'admitted')
  assert.equal(admitted.accountId, buyer.account.id)
  assert.equal(admitted.merchantAccountId, merchant.id)
  assert.ok(Date.parse(admitted.expiresAt) > Date.now() + 55 * 60_000,
    'the quote window is server-derived from the published checkout policy')
  assert.ok(Date.parse(admitted.expiresAt) <= Date.now() + 61 * 60_000,
    'the server-derived window equals the published policy')
  assert.equal(await buyerCheckoutCount(), 1)
  const { rows: pinnedRow } = await admin.db.execute<{ quote_publication_id: string | null }>(sql`
    select quote_publication_id::text as quote_publication_id from public.checkouts where id = ${admitted.checkoutId}::uuid
  `)
  assert.match(pinnedRow[0].quote_publication_id ?? '', /^[0-9a-f-]{36}$/,
    'the admission pins the publication the window was derived from')

  // Topic 12.3 §1.2 (checkpoint 12.3.2): receipt recovery. An EXACT replay of the same
  // request id - the closed tuple without a quote re-resolution - returns the frozen
  // receipt unchanged while the checkout is pending: recovery never renews expiry,
  // performs resolution or takes the new-admission path, so the account-wide pending
  // recheck cannot block it. The receipt is byte-identical (same checkout, same expiry).
  const { rows: admittedRow } = await admin.db.execute<{ request_id: string }>(sql`
    select request_id::text as request_id from public.checkouts where id = ${admitted.checkoutId}::uuid
  `)
  const replayed = await store.admitCheckout(actor(), context(), {
    market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: priceSynthetic.id,
    requestId: admittedRow[0].request_id,
    quotedAmountMinor: Number(priceSynthetic.amount_minor), quotedCurrency: 'CAD',
  })
  assert.equal(replayed.status, 'admitted')
  assert.equal(replayed.checkoutId, admitted.checkoutId)
  assert.equal(replayed.expiresAt, admitted.expiresAt)
  assert.equal(replayed.merchantAccountId, admitted.merchantAccountId)
  assert.equal(await buyerCheckoutCount(), 1)

  // An authorized tuple mismatch under the same request id is the typed conflict with
  // zero checkout fields and zero writes (§1.2).
  await assert.rejects(
    () => store.admitCheckout(actor(), context(), {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: priceSynthetic.id,
      requestId: admittedRow[0].request_id,
      quotedAmountMinor: Number(priceSynthetic.amount_minor) + 1, quotedCurrency: 'CAD',
    }),
    (error: unknown) => error instanceof CommerceError && error.status === 'conflict',
  )
  assert.equal(await buyerCheckoutCount(), 1)

  // A DIFFERENT request id while pending still denies pending_checkout through the
  // new-admission path (the account-wide recheck), and the durable state stays at
  // exactly one pending checkout row.
  await assert.rejects(
    () => store.admitCheckout(actor(), context(), {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: priceSynthetic.id,
      requestId: randomUUID(),
      quotedAmountMinor: Number(priceSynthetic.amount_minor), quotedCurrency: 'CAD',
    }),
    (error: unknown) => error instanceof CommerceError && error.status === 'pending_checkout',
  )
  assert.equal(await buyerCheckoutCount(), 1)

  await assert.rejects(resolve(), hasStatus('pending_checkout'), 'pending checkout blocks price resolution')

  const checkoutId = admitted.checkoutId
  const paymentId = await admin.db.transaction(async (tx) => {
    await tx.execute(sql`select id from public.accounts where id = ${buyer.account.id} for update`)
    // The seedLegacyPayment discipline: the full-chain payment guards drop
    // inside this owner transaction and are restored exactly as shipped.
    await tx.execute(sql`alter table public.payments drop constraint payments_status_state`)
    await tx.execute(sql`alter table public.payments disable trigger billing_payment_state_guard`)
    await tx.execute(sql`alter table public.payments disable trigger billing_payment_evidence`)
    try {
      const { rows } = await tx.execute<{ id: string }>(sql`
        insert into public.payments (checkout_id, account_id, merchant_account_id, provider_transaction_ref, currency,
          subtotal_minor, tax_minor, total_minor, refund_minor, status, provider_updated_at, settled_at)
        values (${checkoutId}, ${buyer.account.id}, ${merchant.id}, ${`txn-c13s-${suffix}`}, 'CAD',
          1000, 0, 1000, 0, 'fixture-verified', now(), now())
        returning id
      `)
      return rows[0].id
    } finally {
      await tx.execute(sql`alter table public.payments enable trigger billing_payment_state_guard`)
      await tx.execute(sql`alter table public.payments enable trigger billing_payment_evidence`)
      await tx.execute(sql`alter table public.payments add constraint payments_status_state
        check (status in ('settled','requires_resolution','disputed','refunded')) not valid`)
    }
  })
  await assert.rejects(store.activatePass(actor(), context(), { paymentId }), hasStatus('authority_unavailable'))
  assert.deepEqual((await admin.db.execute(sql`select id from public.access_grants`)).rows, [])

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
      requestId: randomUUID(),
      quotedAmountMinor: Number(priceSynthetic.amount_minor), quotedCurrency: 'CAD',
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
      requestId: randomUUID(),
      quotedAmountMinor: Number(priceSynthetic.amount_minor), quotedCurrency: 'CAD',
    }),
    (error: unknown) => error instanceof CommerceError && error.status === 'commerce_unavailable',
  )
  assert.equal(await buyerCheckoutCount(), 1)

  let effective: Extract<Awaited<ReturnType<typeof store.effectivePass>>, { status: 'effective' }>
  let winningPayment: string
  await t.test('witnessed payments compete under the exclusive account lock', async () => {
    await installCommerceSettlementFixture(admin.db, [buyer.account, other.account])
    await recordCommerceSettlementWitness(admin.db, paymentId, `txn-c13s-${suffix}`)

    // Resolve the first checkout before admitting the second. Each payment has its
    // own pins. The seedLegacyPayment discipline: the 0014 resolution guard drops
    // inside this owner transaction and is restored exactly as shipped.
    await admin.db.transaction(async (tx) => {
      await tx.execute(sql`alter table public.checkouts disable trigger billing_checkout_resolution`)
      try {
        await tx.execute(sql`update public.checkouts set state = 'succeeded' where id = ${checkoutId}`)
      } finally {
        await tx.execute(sql`alter table public.checkouts enable trigger billing_checkout_resolution`)
      }
    })
    const second = await admit()
    assert.notEqual(second.checkoutId, checkoutId)
    const competingPayment = await commitCommerceWitnessPayment(
      admin.db, merchant.id, second.checkoutId, buyer.account, 1000, `txn-competing-${suffix}`,
    )

    const activate = (id: string) => store.activatePass(actor(), context(), { paymentId: id })
    const attempt = (id: string) => activate(id).then(
      receipt => ({ id, receipt, error: undefined }),
      (error: unknown) => ({ id, receipt: undefined, error }),
    )
    let attempts: ReturnType<typeof attempt>[] = []
    try {
      await admin.db.transaction(async (tx) => {
        // SHARE permits readers. Waiting on it proves activation requests an exclusive row lock.
        await tx.execute(sql`select id from public.accounts where id = ${buyer.account.id} for share`)
        const { rows: [{ pid }] } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
        attempts = [attempt(paymentId), attempt(competingPayment)]
        let blocked = 0
        const deadline = Date.now() + 4_000
        do {
          const { rows } = await admin.db.execute<{ count: number }>(sql`
            with recursive waiters(waiter, blocker) as (
              select a.pid, unnest(pg_blocking_pids(a.pid)) from pg_stat_activity a
              where a.usename = ${logins.commerce} and a.query like '%commerce_access.activate_pass%'
              union
              select w.waiter, unnest(pg_blocking_pids(w.blocker)) from waiters w
            )
            select count(distinct waiter)::int as count from waiters where blocker = ${pid}
          `)
          blocked = rows[0].count
          if (blocked === 2) break
          await delay(10)
        } while (Date.now() < deadline)
        assert.equal(blocked, 2, 'both store activations must wait for the exclusive account lock')
        // No payment lock may precede #2. NOWAIT makes an inversion immediately visible.
        const { rows } = await tx.execute(sql`
          select id from public.payments where id in (${paymentId}, ${competingPayment}) order by id for update nowait
        `)
        assert.equal(rows.length, 2)
        assert.deepEqual((await tx.execute(sql`select id from public.access_grants`)).rows, [])
      })
    } finally {
      await Promise.all(attempts)
    }
    const results = await Promise.all(attempts)
    const winners = results.filter(({ receipt }) => receipt?.status === 'granted')
    assert.equal(winners.length, 1, 'two witnessed store activations produce exactly one grant receipt')
    const [{ id, receipt }] = winners
    assert.ok(receipt)
    winningPayment = id
    const loser = results.find(result => result.id !== id)!
    assert.equal(loser.receipt, undefined)
    assert.ok(hasStatus('active_pass')(loser.error), 'the competing payment must fail as active_pass')

    const pass = await store.effectivePass(actor(), context())
    assert.equal(pass.status, 'effective')
    effective = pass
    assert.deepEqual(effective, {
      status: 'effective', accountId: buyer.account.id, grantId: receipt.grantId,
      startsAt: receipt.startsAt, endsAt: receipt.endsAt, purchasedTerms: quote.purchasedTerms,
    }, 'effective pass returns the purchased terms pinned before publication')
    assert.equal(Date.parse(receipt.endsAt) - Date.parse(receipt.startsAt), 720 * 3_600_000)
    assert.deepEqual(await activate(id), receipt, 'exact payment replay returns the original receipt and window')
    await admin.db.execute(sql`update commerce_fixture.settlement_witnesses
      set valid_until = clock_timestamp() where payment_id = ${id}`)
    await assert.rejects(activate(id), hasStatus('authority_unavailable'), 'replay rechecks live settlement evidence')
    const { rows: ledger } = await admin.db.execute(sql`
      select grant_id, payment_id, event_type from public.access_grant_events where account_id = ${buyer.account.id}
    `)
    assert.deepEqual(ledger, [{ grant_id: receipt.grantId, payment_id: id, event_type: 'granted' }])
    await accept()
    await assert.rejects(resolve(), hasStatus('active_pass'), 'effective pass blocks price resolution')
    await assert.rejects(admit(), hasStatus('active_pass'), 'effective pass blocks admission after current acceptance')
    assert.equal(await buyerCheckoutCount(), 2)
  })

  await t.test('F2 blocks newly invalid offers and settles a pending checkout on its frozen terms', async () => {
    const pending = await admit(other)
    await attest(fresh)
    await accept(fresh)
    const pinned = (await admin.db.execute(sql`
      select catalog_price_id, route_version_id, merchant_account_id, quoted_amount_minor, accepted_bundle_digest
      from public.checkouts where id = ${pending.checkoutId}
    `)).rows
    const legalChange = {
      qualification: `legal-c13s-invalidation.${suffix}`, refundVersion: 'synthetic-refund.2',
      refundText: 'SYNTHETIC TEST PASS RULES TWO', contractualKind: 'material' as const,
      acceptanceScope: { marketScope: { kind: 'all-qualified' as const },
        offerScope: { kind: 'explicit' as const, offerIds: ['pass.synthetic'] } },
    }
    const newEvidence = legalQualificationFixture('test', legalPolicyFixture('test', legalChange), { source: 'local-publication' })
    await admin.db.execute(sql`insert into public.identity_qualifications (environment, deployment_id, id, evidence)
      values ('test', ${deploymentId}, ${legalChange.qualification}, ${JSON.stringify(newEvidence)}::jsonb)`)
    const { rows: [publication] } = await admin.db.execute<{ id: string; version: number }>(sql`
      select p.id, p.version from public.config_publications p join public.active_config_publications a
        on p.environment = a.environment and p.id = a.publication_id where a.environment = 'test'
    `)
    await governance.publishSettings(govActor(), {
      requestId: randomUUID(),
      proposal: { schemaVersion: 1, reason: 'Invalidate frozen pass offers with qualified legal policy',
        expectedActivePublication: { kind: 'published', publication },
        changes: [{ section: 'legal', values: legalDraftFixture(legalChange) }] },
    })
    await assert.rejects(admit(fresh), hasStatus('stale_policy'), 'material publication requires new acceptance')
    await assert.rejects(admit(fresh, { ...checkout(), offerId: 'pass.pro' }), hasStatus('scope_unavailable'))
    await accept(fresh)
    await assert.rejects(resolve(fresh), hasStatus('offer_unavailable'), 'current invalid offers block resolution after fresh acceptance')
    await assert.rejects(admit(fresh), hasStatus('offer_unavailable'), 'current invalid offers block admission after fresh acceptance')
    assert.equal(await buyerCheckoutCount(fresh), 0)

    const settlement = await commitCommerceWitnessPayment(
      admin.db, merchant.id, pending.checkoutId, other.account, 1000, `txn-pinned-${suffix}`,
    )
    const receipt = await store.activatePass(actor(other), context(), { paymentId: settlement })
    assert.equal(receipt.status, 'granted', 'offer invalidation cannot block a witnessed pinned settlement')
    const view = await store.effectivePass(actor(other), context())
    assert.deepEqual(view, {
      status: 'effective', accountId: other.account.id, grantId: receipt.grantId,
      startsAt: receipt.startsAt, endsAt: receipt.endsAt, purchasedTerms: quote.purchasedTerms,
    })
    assert.deepEqual((await admin.db.execute(sql`
      select catalog_price_id, route_version_id, merchant_account_id, quoted_amount_minor, accepted_bundle_digest
      from public.checkouts where id = ${pending.checkoutId}
    `)).rows, pinned)
  })
  await t.test('§1.4.9 isolates verified identity, account and deployment through the store', async () => {
    const view = () => store.effectivePass(actor(), context())
    const denied = hasStatus('access_denied')
    assert.deepEqual(await view(), effective, 'consumed deployment serves the effective pass')
    await assert.rejects(store.effectivePass({ ...actor(), identity: {
      ...buyer.identity, subject: `user_unresolved_${suffix}`,
    } }, context()), denied)
    await assert.rejects(store.effectivePass({ ...actor(), accountId: other.account.id }, context()), denied)
    await assert.rejects(store.effectivePass({ ...actor(), identity: {
      ...buyer.identity, issuer: 'https://foreign.example',
    } }, context()), denied)
    await assert.rejects(store.effectivePass({ ...actor(), accountId: 'not-a-uuid' }, context()), denied)
    await assert.rejects(store.resolveCatalogPrice({ ...actor(), accountId: 'not-a-uuid' }, context(), quoteRequest), denied)

    const unconsumed = deploymentId + '-unconsumed'
    await admin.db.execute(sql`insert into public.config_bootstrap_approvals
      (environment, deployment_id, request_id, reference, approver_id, executor, expires_at, plan)
      values ('test', ${unconsumed}, ${randomUUID()}, ${unconsumed}, ${ownerAccount.id}, 'fixture',
        clock_timestamp() + interval '10 minutes', '{}'::jsonb)`)
    const unconsumedStore = createCommerceStore(commerceDb, { ...storeBinding, deploymentId: unconsumed }, credentials)
    await assert.rejects(unconsumedStore.effectivePass(actor(), context()), denied, 'unconsumed approval must deny')

    await admin.db.execute(sql`update public.config_bootstrap_approvals set revoked_at = clock_timestamp()
      where environment = 'test' and deployment_id = ${deploymentId}`)
    try {
      await assert.rejects(view(), denied, 'explicitly revoked deployment must deny')
    } finally {
      await admin.db.execute(sql`update public.config_bootstrap_approvals set revoked_at = null
        where environment = 'test' and deployment_id = ${deploymentId}`)
    }

    const updateIdentity = (revoked: boolean) => admin.db.execute(sql`update public.auth_identities
      set revoked_at = case when ${revoked} then clock_timestamp() else null end
      where issuer = ${buyer.identity.issuer} and subject = ${buyer.identity.subject}`)
    await updateIdentity(true)
    try {
      assert.deepEqual((await admin.db.execute(sql`select state from public.accounts where id = ${buyer.account.id}`)).rows,
        [{ state: 'active' }])
      await assert.rejects(view(), denied, 'revoked identity on an active account must deny')
    } finally {
      await updateIdentity(false)
    }

    const developmentId = `srv-c13s-dev.${suffix}`
    const devLogin = `c13s_dev_bootstrap_${suffix}`
    await createLogin(devLogin, 'resume_governance_bootstrap')
    const devBootstrap = connectDatabase({ ...settings, connectionUrl: roleUrl(devLogin) })
    closers.push(devBootstrap.close)
    const { binding: devBinding } = await bootstrapCommerceDevelopment(admin.db, devBootstrap.db, devLogin, {
      deploymentId: developmentId, ownerId: ownerAccount.id, suffix, credentialJson, context: context(),
    })
    const developmentStore = createCommerceStore(commerceDb, devBinding, devBinding.commerceCredentials)
    // The claims resolve and the deployment is genuinely consumed in development.
    // The covering buyer grant belongs to test, while the grant-free founder resolves normally.
    assert.equal(devBinding.issuer, buyer.identity.issuer)
    assert.deepEqual(await developmentStore.effectivePass({ ...context(), accountId: ownerAccount.id,
      identity: ownerIdentity }, context()), { status: 'no_effective_pass' })
    await assert.rejects(developmentStore.effectivePass(actor(), context()), denied,
      'authorized development deployment must deny the test-environment pass')
    const crossDeployment = createCommerceStore(commerceDb, { ...storeBinding, deploymentId: developmentId }, credentials)
    await assert.rejects(crossDeployment.effectivePass(actor(), context()), denied, 'deployment must belong to bound environment')

    const result = await governance.transfer(govActor(), {
      requestId: randomUUID(), expectedDesignation: 1, expectedPolicy: governancePolicy.version,
      accountId: other.account.id, reason: 'Verify authorized owner transfer preserves consumed deployment',
    })
    assert.equal('targetId' in result && result.targetId, other.account.id)
    assert.deepEqual((await admin.db.execute(sql`select account_id, version from public.release_owner_designations
      where environment = 'test'`)).rows, [{ account_id: other.account.id, version: 2 }])
    assert.deepEqual(await view(), effective, 'authorized owner transfer preserves deployment continuity')
  })

  await t.test('malformed PostgreSQL pass results fail closed before releasing fields', async () => {
    const signature = 'commerce_access.effective_pass(public.governance_environment, text, text, text, uuid)'
    const { rows: [{ definition }] } = await admin.db.execute<{ definition: string }>(sql`
      select pg_get_functiondef(${signature}::regprocedure) as definition
    `)
    const header = definition.slice(0, definition.indexOf('AS $function$'))
    assert.ok(header.startsWith('CREATE OR REPLACE FUNCTION') && header.includes('SECURITY DEFINER'))
    const empty = 'null::uuid, null::uuid, null::timestamptz, null::timestamptz, null::jsonb'
    const cases = [
      ['denial with pass fields', sql`select 'access_denied'::text, requested_account_id,
        null::uuid, null::timestamptz, null::timestamptz, null::jsonb`],
      ['empty view carrying pass fields', sql`select 'no_effective_pass'::text, requested_account_id,
        null::uuid, null::timestamptz, null::timestamptz, null::jsonb`],
      ['effective result for another account', sql`select 'effective'::text, gen_random_uuid(),
        gen_random_uuid(), now(), now() + interval '720 hours', '{}'::jsonb`],
      ['unknown outcome', sql`select 'constructor'::text, ${sql.raw(empty)}`],
      ['no outcome row', sql`select 'no_effective_pass'::text, ${sql.raw(empty)} where false`],
      ['multiple outcome rows', sql`select 'no_effective_pass'::text, ${sql.raw(empty)} from generate_series(1, 2)`],
    ] as const
    try {
      for (const [name, body] of cases) {
        // SQL function definitions cannot bind protocol parameters. These fragments are
        // constants from this test. The function remains owner-controlled with its original grants.
        await admin.db.execute(sql`${sql.raw(header.replace('LANGUAGE plpgsql', 'LANGUAGE sql'))}
          as $fixture$ ${body} $fixture$`)
        await assert.rejects(store.effectivePass(actor(), context()), hasStatus('commerce_unavailable'), name)
      }
    } finally {
      await admin.db.execute(sql.raw(definition))
    }
    assert.deepEqual(await store.effectivePass(actor(), context()), effective)
  })

  await t.test('existing-grant revoke and restore remain fail-closed', async () => {
    const verifiedEventId = randomUUID()
    const targetGrantId = effective.grantId
    const revoke = { paymentId: winningPayment, targetGrantId, verifiedEventId, caseRef: `case-${suffix}` }
    const events = () => admin.db.execute(sql`select id, event_type from public.access_grant_events
      where grant_id = ${targetGrantId} order by occurred_at, id`).then(({ rows }) => rows)
    const granted = await events()
    await assert.rejects(store.revokePass(actor(), context(), revoke), hasStatus('authority_unavailable'))
    assert.deepEqual(await events(), granted)
    assert.deepEqual(await store.effectivePass(actor(), context()), effective)

    // #206 evidence-first structural fixture as owner. The commerce login still cannot revoke or restore.
    await admin.db.transaction(async (tx) => {
      await tx.execute(sql`select id from public.accounts where id = ${buyer.account.id} for update`)
      await tx.execute(sql`select set_config('resume_studio.commerce_ledger_insert', ${targetGrantId}, true)`)
      await tx.execute(sql`insert into public.access_grant_events
        (id, grant_id, account_id, payment_id, event_type, authority, case_ref, event_ref, reason, evidence_digest)
        values (${verifiedEventId}, ${targetGrantId}, ${buyer.account.id}, ${winningPayment},
          'revoked', 'dispute', ${revoke.caseRef}, ${`fixture-${verifiedEventId}`}, 'Test-only revocation evidence',
          decode(repeat('ab', 32), 'hex'))`)
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'update:' + targetGrantId}, true)`)
      await tx.execute(sql`update public.access_grants set state = 'revoked', revoked_at = clock_timestamp(),
        revoke_reason = 'fixture' where id = ${targetGrantId}`)
    })
    const revoked = await events()
    assert.deepEqual(revoked.map(({ event_type }) => event_type), ['granted', 'revoked'])
    await assert.rejects(store.restorePass(actor(), context(), {
      grantId: targetGrantId, paymentId: winningPayment, revokedEventId: verifiedEventId, resolutionEventId: randomUUID(),
    }), hasStatus('authority_unavailable'))
    assert.deepEqual(await events(), revoked)
    assert.deepEqual(await store.effectivePass(actor(), context()), { status: 'no_effective_pass' })
  })

  await t.test('revoked Gate 1 evidence denies as policy_unavailable or commerce_unavailable', async () => {
    // Run last: the historical ledger deliberately disallows restoring revoked qualification rows.
    const revokeQualification = (predicate: ReturnType<typeof sql>) => admin.db.execute(sql`
      update public.identity_qualifications set evidence = jsonb_set(evidence, '{status}', '"revoked"'::jsonb)
      where environment = 'test' and deployment_id = ${deploymentId} and ${predicate}
    `)
    await revokeQualification(sql`evidence->>'kind' = 'legal-policy-acceptance'`)
    await assert.rejects(admit(fresh), hasStatus('policy_unavailable'))

    await revokeQualification(sql`evidence->>'kind' = 'market-adult-eligibility'`)
    await assert.rejects(store.admitCheckout({ ...context(), accountId: ownerAccount.id, identity: ownerIdentity },
      context(), checkout()), hasStatus('commerce_unavailable'), 'Gate 1 unavailable maps to commerce_unavailable')
    assert.equal(await buyerCheckoutCount(fresh), 0)
  })
})
