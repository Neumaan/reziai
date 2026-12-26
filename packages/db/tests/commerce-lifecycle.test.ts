import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import {
  eligibilityPolicyFixture, eligibilityQualificationsFixture, syntheticMarketA,
} from '../../config/tests/eligibility-fixture.ts'
import { legalDraftFixture, legalPolicyFixture, legalQualificationFixture } from '../../config/tests/legal-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../config/tests/privacy-fixture.ts'
import { deployment } from '../../auth/tests/fixtures.ts'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { readCommerceCredentials } from '@resume-studio/config/commerce-deployment'
import {
  commercePolicySchema, commerceRouteApprovalDigest, commerceRouteSchema, commerceTransitionDigest,
} from '@resume-studio/config/commerce-route'
import type { CommercePolicy } from '@resume-studio/config/commerce-route'
import { bindGovernanceLogins } from './governance-command-fixture.ts'
import { connectDatabase } from '../src/client.ts'
import { createCommerceStore, CommerceError } from '../src/commerce.ts'
import { createGovernanceAuthorityConnection, createPublicationGovernance, GovernanceError } from '../src/governance.ts'
import { commitCommerceWitnessPayment, installCommerceSettlementFixture } from './commerce-settlement-fixture.ts'
import { commerceDisposableFixture } from './commerce-disposable-fixture.ts'
import {
  accounts, authIdentities, paymentMerchantAccounts, sellerProfiles, settlementRouteVersions,
} from '../src/schema.ts'
import { settings } from './settings.ts'

const hasStatus = (status: string) => (error: unknown) => error instanceof CommerceError && error.status === status
const context = (timeoutMs = 10_000) => ({ deadline: Date.now() + timeoutMs, signal: AbortSignal.timeout(timeoutMs) })
const assertGovernance = (promise: Promise<unknown>, status: string) =>
  assert.rejects(promise, (error: unknown) => error instanceof GovernanceError && error.status === status)

// Bounded latch (#212 discipline): readiness waits carry a deadline and holder failures
// propagate, so a fixture that never signals can never hang the suite.
function latch<T>(deadlineMs = 10_000) {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const timer = setTimeout(() => reject(new Error('fixture latch deadline exceeded')), deadlineMs)
  timer.unref?.()
  const promise = new Promise<T>((done, fail) => {
    resolve = (value) => { clearTimeout(timer); done(value) }
    reject = (error) => { clearTimeout(timer); fail(error) }
  })
  return { promise, resolve, fail: reject }
}

// Checkpoint 12.1.5 (Topic 12.1 §4–§5): the sequential pass lifecycle end-to-end through the
// commerce store on the sixth pool, chaining the already-verified seams (12.1.2 SQL, 12.1.3
// store, 12.1.4 API) into one journey — purchase → activation → blocked second purchase →
// exact half-open expiry boundary → repeat purchase on the current catalog with a fresh
// Gate 1 admission after a material legal change — plus version pinning across publication,
// same-catalog settings rollback and offer restoration through fresh publication with live
// obligations (§1.4.5 paths A–B), concurrent fail-closed revoke/restore against a new
// purchase while the downstream authority source is absent (§1.4.6), deadlock-freedom of
// the ordered exclusive-#2 contract under concurrent admissions, activations and reads
// (§1.4.10), and exactly one append-only ledger row per executed transition (I8). The
// settlement authority is exclusively the disposable #206 fixture: no fabricated
// revocation or restoration authority exists in this topic.
test('the pass lifecycle runs end-to-end through the store with pinned terms and exact ledger evidence', async (t) => {
  const { suffix, logins, deploymentId, closers, roleUrl, setup } = commerceDisposableFixture(t, 'c15e')
  const admin = await setup()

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

  const [ownerAccount, buyerAccount, secondAccount, thirdAccount, boundaryAccount, racerAccount, revokerAccount, racerBAccount, racerCAccount, racerDAccount, racerEAccount] =
    await admin.db.insert(accounts).values(Array.from({ length: 11 }, () => ({}))).returning()
  const person = (account: typeof buyerAccount, name: string) => ({
    account, identity: { provider: 'clerk' as const, issuer: deployment.issuer, subject: `user_c15e_${name}_${suffix}` },
  })
  const owner = { account: ownerAccount, identity: { provider: 'clerk' as const, issuer: deployment.issuer, subject: `user_c15e_owner_${suffix}` } }
  const buyer = person(buyerAccount, 'buyer')
  const second = person(secondAccount, 'second')
  const third = person(thirdAccount, 'third')
  const boundary = person(boundaryAccount, 'boundary')
  const racerA = person(racerAccount, 'racera')
  const revoker = person(revokerAccount, 'revoker')
  const racerB = person(racerBAccount, 'racerb')
  const racerC = person(racerCAccount, 'racerc')
  const racerD = person(racerDAccount, 'racerd')
  const racerE = person(racerEAccount, 'racere')
  await admin.db.insert(authIdentities).values([
    { ...owner.identity, accountId: owner.account.id },
    ...[buyer, second, third, boundary, racerA, revoker, racerB, racerC, racerD, racerE].map(({ account, identity }) => ({ ...identity, accountId: account.id })),
  ])
  const actor = (who: typeof buyer) => ({ ...context(), accountId: who.account.id, identity: who.identity })
  const govActor = () => ({ ...context(20_000), identity: owner.identity, accountId: owner.account.id,
    identityPolicyVersion: verificationRuntimeFixture('test').policies.identity!.policy.version, sessionExpiresAt: Date.now() + 30_000 })

  const legal = legalPolicyFixture('test')
  const eligibility = eligibilityPolicyFixture('test')
  const baseRuntime = verificationRuntimeFixture('test')
  const governancePolicy = {
    schemaVersion: 1 as const, environment: 'test' as const, version: 'governance.c15e.1', ownerRoles: ['founder'],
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
  const founderRef = `founder-c15e-${suffix}`
  await admin.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
    values ('test', ${deploymentId}, ${ownerAccount.id}, ${founderRef})`)
  const plan = {
    environment: 'test' as const, deploymentId, ownerId: ownerAccount.id, requestId: randomUUID(),
    expectedActivePublication: null, reason: 'Pass lifecycle E2E bootstrap',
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
    environment: 'test', sellerId: supplier.id, provider: 'dodo', providerMerchantRef: `c15e-merchant-${suffix}`,
    apiCredentialRef: 'key.1', webhookSecretRef: 'hook.1', state: 'active',
  }).returning()
  const routeVersionId = randomUUID()
  const parsedRoute = commerceRouteSchema.parse({
    routeKey: 'c15e-route', sellerProfileId: supplier.id, merchantAccountId: merchant.id,
    routeVersionId, provider: 'dodo', sellerOfRecord: { reference: 'disclosure.1', label: 'Verification Merchant of Record' },
    supportedMarkets: [syntheticMarketA], chargeCurrency: 'CAD', remittanceCurrency: 'USD', bankCreditCurrency: 'EUR',
    qualification: `c15e-route.${suffix}`,
  })
  const registry = {
    environment: 'test' as const, deploymentId, version: 1, founderAccountId: ownerAccount.id,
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
    purpose: 'commerce-route', targetEvidenceDigest: routeDigest, reason: 'Approve c15e route evidence',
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
  const materialTermsVersion = 'synthetic-refund.2'
  const offerFor = (amountMinor: number, termsVersion: string = terms.version) => ({
    offerId: 'pass.synthetic', market: syntheticMarketA, currency: 'CAD', amountMinor, durationDays: 30,
    expiryTermsRef: termsVersion, refundTermsRef: termsVersion, providerPriceRef: 'fixture_price_1',
    routeVersionId,
    allowances: { allowancesSchemaVersion: 1, units: [
      { unit: 'ai.completions.budget', definitionVersion: 1, included: 4 },
      { unit: 'assessments.runs', definitionVersion: 1, included: 3 },
      { unit: 'exports.document.credits', definitionVersion: 1, included: 2 },
    ] },
  })
  const commercePolicyFor = (amountMinor: number, termsVersion: string = terms.version): CommercePolicy =>
    commercePolicySchema.parse({
      schemaVersion: 1, environment: 'test', version: 'commerce.c15e', activeSellerProfileId: supplier.id,
      routes: [parsedRoute],
      offers: { schemaVersion: 1, version: 'offers.c15e', offers: [offerFor(amountMinor, termsVersion)] },
    })
  // The material legal change publishes refund terms v2, so every commerce publication
  // after it must freeze offers that reference the new terms version (F2 coherence).

  async function currentPublication() {
    const { rows } = await admin.db.execute<{ id: string; version: number }>(sql`
      select p.id, p.version from active_config_publications a
      join config_publications p on p.environment = a.environment and p.id = a.publication_id
      where a.environment = 'test'
    `)
    return { id: rows[0].id, version: rows[0].version }
  }
  async function publishCommercePolicy(next: CommercePolicy, previous: CommercePolicy | undefined) {
    const active = await currentPublication()
    const approval = await governance.approveCommerce(govActor(), {
      requestId: randomUUID(), expectedPublicationId: active.id, expectedDesignation: 1,
      purpose: 'commerce-transition', targetEvidenceDigest: commerceTransitionDigest(previous, next, {}),
      reason: 'Approve synthetic commerce publication',
    })
    return governance.publishSettings(govActor(), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1, reason: 'Publish synthetic commerce policy',
        expectedActivePublication: { kind: 'published', publication: { id: active.id, version: active.version } },
        changes: [{ section: 'commerce', values: {
          activeSellerProfileId: next.activeSellerProfileId, routes: next.routes,
          ...(next.offers ? { offers: { schemaVersion: 1, offers: next.offers.offers } } : {}),
        } }],
      },
      commerceTransition: { approvalId: approval.targetId, reconciliations: {} },
    })
  }
  async function publishMaterialLegal() {
    const nextLegal = legalPolicyFixture('test', {
      qualification: `legal-policy-acceptance-two.${suffix}`,
      refundVersion: 'synthetic-refund.2', contractualKind: 'material',
      refundText: 'SYNTHETIC TEST PASS RULES TWO - not production legal copy.',
    })
    await admin.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
      values ('test', ${deploymentId}, ${`legal-policy-acceptance-two.${suffix}`}, ${JSON.stringify(
        legalQualificationFixture('test', nextLegal, { source: 'local-publication' }))}::jsonb)`)
    const active = await currentPublication()
    return governance.publishSettings(govActor(), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1, reason: 'Change the qualified pass legal document',
        expectedActivePublication: { kind: 'published', publication: { id: active.id, version: active.version } },
        changes: [{ section: 'legal', values: legalDraftFixture({
          qualification: `legal-policy-acceptance-two.${suffix}`,
          refundVersion: 'synthetic-refund.2', contractualKind: 'material',
          refundText: 'SYNTHETIC TEST PASS RULES TWO - not production legal copy.',
        }) }],
      },
    })
  }
  async function publishPresentationChange() {
    const active = await currentPublication()
    return governance.publishSettings(govActor(), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1, reason: 'Publish synthetic presentation change',
        expectedActivePublication: { kind: 'published', publication: { id: active.id, version: active.version } },
        changes: [{ section: 'presentation', values: { ...baseRuntime.policies.presentation.brand, '--rs-brand-highlight': '#FFDF94' } }],
      },
    })
  }

  async function attest(who: typeof buyer) {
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
  // Fresh Gate 1 acceptance against the CURRENT active publication (the 12.1.3 accept
  // pattern): a material legal change demands a new acceptance event before any admission.
  async function accept(who: typeof buyer) {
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

  // Catalog A: the historical offer set.
  const catalogA = commercePolicyFor(1000)
  await publishCommercePolicy(catalogA, undefined)
  for (const who of [buyer, second, third, boundary, racerA, revoker, racerB, racerC, racerD, racerE]) {
    await attest(who)
    await accept(who)
  }

  async function resolve(who: typeof buyer) {
    return store.resolveCatalogPrice(actor(who), context(), { market: syntheticMarketA, sku: 'pass.synthetic', currency: 'CAD' })
  }
  async function admit(who: typeof buyer, quote: { priceId: string; merchantAccountId: string; amountMinor: number; currency: string }) {
    return store.admitCheckout(actor(who), context(), {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: quote.priceId,
      requestId: randomUUID(), merchantAccountId: quote.merchantAccountId,
      quotedAmountMinor: quote.amountMinor, quotedCurrency: quote.currency,
      quotedExpiresAt: new Date(Date.now() + 10 * 60_000),
    })
  }
  const settle = (who: typeof buyer, checkoutId: string, amountMinor: number, reference: string) =>
    commitCommerceWitnessPayment(admin.db, merchant.id, checkoutId, who.account, amountMinor, reference)
  async function succeedCheckout(checkoutId: string) {
    await admin.db.execute(sql`update public.checkouts set state = 'succeeded' where id = ${checkoutId}`)
  }
  async function waitForDatabaseTime(at: Date) {
    await admin.db.execute(sql`select pg_sleep(greatest(0, extract(epoch from (${at}::timestamptz - clock_timestamp()))))`)
  }
  const ledgerFor = async (accountId: string) => (await admin.db.execute<{
    payment_id: string; event_type: string
  }>(sql`select payment_id::text, event_type from public.access_grant_events
    where account_id = ${accountId}::uuid order by occurred_at, payment_id`)).rows
  const grantWindow = async (grantId: string) => (await admin.db.execute<{
    starts_at: string; ends_at: string; state: string
  }>(sql`select starts_at::text, ends_at::text, state from public.access_grants where id = ${grantId}::uuid`)).rows[0]
  const checkoutCount = async (who: typeof buyer) => (await admin.db.execute<{ count: number }>(sql`
    select count(*)::int as count from public.checkouts where account_id = ${who.account.id}::uuid
  `)).rows[0].count

  await installCommerceSettlementFixture(admin.db,
    [buyer, second, third, boundary, racerA, revoker, racerB, racerC, racerD, racerE].map(({ account }) => account))
  await store.checkReadiness()

  let buyerGrantId = ''
  let buyerPaymentId = ''
  let buyerWindow: { starts_at: string; ends_at: string; state: string } | undefined

  await t.test('purchase → activation → blocked second purchase with one ledger row and the exact 30-day window', async () => {
    const quote = await resolve(buyer)
    assert.equal(quote.status, 'available')
    assert.equal(quote.amountMinor, 1000)
    assert.equal(quote.currency, 'CAD')
    assert.equal(quote.merchantAccountId, merchant.id)

    const admitted = await admit(buyer, quote)
    assert.equal(admitted.status, 'admitted')
    assert.equal(admitted.accountId, buyer.account.id)

    // A second purchase attempt is blocked account-wide while the checkout is pending (I7).
    await assert.rejects(admit(buyer, quote), hasStatus('pending_checkout'))
    await assert.rejects(store.resolveCatalogPrice(actor(buyer), context(), {
      market: syntheticMarketA, sku: 'pass.synthetic', currency: 'CAD',
    }), hasStatus('pending_checkout'), 'the account-wide block rejects offer resolution too')
    assert.equal(await checkoutCount(buyer), 1)

    // Activation through the fixture settlement authority (§1.4.8): exactly one grant,
    // exactly one 'granted' ledger row, commit-boundary rechecks on fresh database time.
    buyerPaymentId = await settle(buyer, admitted.checkoutId, 1000, `txn-c15e-journey-${suffix}`)
    const grant = await store.activatePass(actor(buyer), context(), { paymentId: buyerPaymentId })
    assert.equal(grant.status, 'granted')
    assert.equal(grant.accountId, buyer.account.id)
    assert.equal(Date.parse(grant.endsAt) - Date.parse(grant.startsAt), 30 * 86_400_000)
    buyerGrantId = grant.grantId
    buyerWindow = await grantWindow(buyerGrantId)
    assert.equal(buyerWindow.state, 'granted')
    // Idempotent replay returns the original receipt and window (I3).
    assert.deepEqual(await store.activatePass(actor(buyer), context(), { paymentId: buyerPaymentId }), grant)
    await succeedCheckout(admitted.checkoutId)

    // While the pass is effective, new purchases are blocked account-wide (I5/I7).
    await assert.rejects(resolve(buyer), hasStatus('active_pass'))
    await assert.rejects(admit(buyer, quote), hasStatus('active_pass'))
    assert.equal(await checkoutCount(buyer), 1)

    const view = await store.readPassStatus(actor(buyer), context())
    assert.equal(view.status, 'effective')
    assert.equal(view.grantId, buyerGrantId)
    assert.equal(view.startsAt, grant.startsAt)
    assert.equal(view.endsAt, grant.endsAt)
    assert.equal(view.pendingCheckout, false, 'settlement resolves the checkout without losing coverage')
    assert.deepEqual(view.purchasedTerms, quote.purchasedTerms)

    assert.deepEqual(await ledgerFor(buyer.account.id), [
      { payment_id: buyerPaymentId, event_type: 'granted' },
    ], 'I8: the activation lands exactly one matching ledger row')
  })

  await t.test('the exact expiry boundary flips coverage; repeat purchase demands fresh Gate 1 admission', async () => {
    // A real store purchase for the boundary account: resolve → admit → witnessed payment.
    const quote = await resolve(boundary)
    assert.equal(quote.amountMinor, 1000)
    const admitted = await admit(boundary, quote)
    assert.equal(admitted.status, 'admitted')
    const boundaryPayment = await settle(boundary, admitted.checkoutId, 1000, `txn-c15e-boundary-${suffix}`)

    // The evidence-atomic fixture discipline (I8, the 12.1.4 pattern): one 30-day grant
    // whose window ends shortly after now commits with its 'granted' ledger row through the
    // migration's fixture seams, so the half-open boundary is observable in seconds.
    const boundaryGrantId = randomUUID()
    await admin.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'insert:' + boundaryGrantId}, true)`)
      await tx.execute(sql`
        insert into public.access_grants (id, account_id, payment_id, starts_at, ends_at, state)
        select ${boundaryGrantId}, ${boundary.account.id}, ${boundaryPayment},
          t.ends_at - interval '720 hours', t.ends_at, 'granted'
        from (select clock_timestamp() + interval '3 seconds' as ends_at) t
      `)
      await tx.execute(sql`select set_config('resume_studio.commerce_ledger_insert', ${boundaryGrantId}, true)`)
      await tx.execute(sql`
        insert into public.access_grant_events
          (id, grant_id, account_id, payment_id, event_type, authority, case_ref, event_ref, reason, evidence_digest)
        values (${randomUUID()}, ${boundaryGrantId}, ${boundary.account.id}, ${boundaryPayment},
          'granted', 'settlement', ${`case-c15e-boundary-${suffix}`}, ${`txn-c15e-boundary-${suffix}`},
          'Test-only boundary fixture evidence', decode(repeat('ab', 32), 'hex'))
      `)
    })
    const boundaryWindow = await grantWindow(boundaryGrantId)
    await succeedCheckout(admitted.checkoutId)

    // Coverage through the store while now() < ends_at, then the exact boundary instant:
    // the half-open window [starts_at, ends_at) no longer covers now() = ends_at (§4).
    const covering = await store.readPassStatus(actor(boundary), context())
    assert.equal(covering.status, 'effective')
    assert.equal(covering.grantId, boundaryGrantId)
    assert.equal(covering.pendingCheckout, false)
    await waitForDatabaseTime(new Date(boundaryWindow.ends_at))
    const atBoundary = await store.readPassStatus(actor(boundary), context())
    assert.equal(atBoundary.status, 'no_effective_pass', 'now() = ends_at is not covered')

    // A material legal change invalidates the current offers first: the published refund
    // terms moved to v2, so the v1-referencing offers close new checkout (F2, §2.3).
    await publishMaterialLegal()
    await assert.rejects(resolve(boundary), hasStatus('offer_unavailable'),
      'material refund-terms change closes the v1-referencing offers')

    // Republish the catalog with a new price frozen against the new terms version; the
    // repeat purchase resolves the CURRENT publication, and the historical acceptance is
    // stale for it (I5): a fresh Gate 1 admission is required.
    const catalogB = commercePolicyFor(1250, materialTermsVersion)
    await publishCommercePolicy(catalogB, catalogA)
    const quoteB = await resolve(boundary)
    assert.equal(quoteB.status, 'available')
    assert.equal(quoteB.amountMinor, 1250)
    await assert.rejects(admit(boundary, quoteB), hasStatus('stale_policy'),
      'a material legal change requires a fresh Gate 1 acceptance')
    await accept(boundary)
    const admitted2 = await admit(boundary, quoteB)
    assert.equal(admitted2.status, 'admitted')
    const repeatPayment = await settle(boundary, admitted2.checkoutId, 1250, `txn-c15e-repeat-${suffix}`)
    const repeatGrant = await store.activatePass(actor(boundary), context(), { paymentId: repeatPayment })
    assert.equal(repeatGrant.status, 'granted')
    assert.ok(Date.parse(repeatGrant.startsAt) >= Date.parse(boundaryWindow.ends_at),
      'the repeat grant starts at or after the old window closed')
    await succeedCheckout(admitted2.checkoutId)

    // I8: the fixture boundary grant and the repeat activation, exactly two matching rows,
    // and the boundary grant's original window is never rewritten.
    assert.deepEqual(await ledgerFor(boundary.account.id), [
      { payment_id: boundaryPayment, event_type: 'granted' },
      { payment_id: repeatPayment, event_type: 'granted' },
    ])
    assert.deepEqual(await grantWindow(boundaryGrantId), boundaryWindow, 'the first grant window is never rewritten')
  })

  await t.test('pinning survives publication, same-catalog rollback and catalog-changing rollback denial (§1.4.5 path A)', async () => {
    // A pending checkout on the current catalog B and an effective pass on catalog B.
    await accept(second)
    const quoteB = await resolve(second)
    assert.equal(quoteB.amountMinor, 1250)
    const admitted = await admit(second, quoteB)
    assert.equal(admitted.status, 'admitted')

    const before = await currentPublication()
    const buyerTermsBefore = await grantTerms(buyerGrantId)

    // Same-catalog rollback of an unrelated settings section with live obligations present.
    await publishPresentationChange()
    const afterPresentation = await currentPublication()
    const rollback = await governance.rollbackSettings(govActor(), {
      requestId: randomUUID(), reason: 'Roll back the unrelated presentation change',
      expectedActivePublication: { kind: 'published', publication: { id: afterPresentation.id, version: afterPresentation.version } },
      target: { kind: 'published', publication: { id: before.id, version: before.version } },
    })
    assert.ok(rollback)

    // The pending checkout settles on its pinned catalog-B row after the rollback (path A).
    const payment = await settle(second, admitted.checkoutId, 1250, `txn-c15e-pinned-${suffix}`)
    const grant = await store.activatePass(actor(second), context(), { paymentId: payment })
    assert.equal(grant.status, 'granted')
    assert.deepEqual(await grantTerms(grant.grantId), quoteB.purchasedTerms,
      'settlement completes on the original pinned catalog row')
    await succeedCheckout(admitted.checkoutId)
    assert.deepEqual(await grantTerms(buyerGrantId), buyerTermsBefore, 'the effective pass keeps its pinned terms')

    // A catalog-changing rollback is denied outright while obligations are live.
    const active = await currentPublication()
    const { rows: catalogAPublication } = await admin.db.execute<{ id: string; version: number }>(sql`
      select p.id, p.version from config_publications p
      join catalog_versions c on c.environment = p.environment and c.id = p.catalog_id
      where p.environment = 'test' order by p.version asc limit 1
    `)
    await assertGovernance(governance.rollbackSettings(govActor(), {
      requestId: randomUUID(), reason: 'Roll back to the original catalog while obligations are live',
      expectedActivePublication: { kind: 'published', publication: { id: active.id, version: active.version } },
      target: { kind: 'published', publication: { id: catalogAPublication[0].id, version: catalogAPublication[0].version } },
    }), 'access_denied')
  })

  await t.test('offer restoration through fresh publication settles new purchases on the restored catalog (§1.4.5 path B)', async () => {
    // Restore the original offer set (catalog A content, still under the material terms
    // version) through a fresh authorized publication: existing pins stay intact, new
    // checkouts resolve the restored catalog.
    const restoredCatalog = commercePolicyFor(1000, materialTermsVersion)
    await publishCommercePolicy(restoredCatalog, commercePolicyFor(1250, materialTermsVersion))

    const quote = await resolve(third)
    assert.equal(quote.status, 'available')
    assert.equal(quote.amountMinor, 1000, 'the restored offer set serves the original price')
    await accept(third)
    const admitted = await admit(third, quote)
    assert.equal(admitted.status, 'admitted')
    const payment = await settle(third, admitted.checkoutId, 1000, `txn-c15e-restored-${suffix}`)
    const grant = await store.activatePass(actor(third), context(), { paymentId: payment })
    assert.equal(grant.status, 'granted')
    assert.deepEqual(await grantTerms(grant.grantId), quote.purchasedTerms,
      'the restored catalog freezes its own pinned rows for the new purchase')
    await succeedCheckout(admitted.checkoutId)
    assert.deepEqual(await ledgerFor(third.account.id), [{ payment_id: payment, event_type: 'granted' }])
  })

  await t.test('concurrent revoke/restore against a new purchase deny fail-closed without blocking admission', async () => {
    // No durable verified authority record exists in this topic (§1.4.6): every revoke and
    // restore attempt denies with a typed outcome, zero grant changes and zero 'revoked' or
    // 'restored' ledger rows — even while racing a new purchase under the account lock.
    await accept(racerA)
    const racerQuote = await resolve(racerA)
    assert.equal(racerQuote.status, 'available')
    const racerAdmission = await admit(racerA, racerQuote)
    const racerPayment = await settle(racerA, racerAdmission.checkoutId, 1000, `txn-c15e-racera-${suffix}`)
    // A real but already-expired grant through the fixture seams (I8 pair): revoke_pass and
    // restore_pass resolve their target before taking the account lock, so a real grant row
    // is what makes the transition side queue on #2 alongside the new purchase — while the
    // expired window leaves the account admissible.
    const racerGrantId = randomUUID()
    await admin.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'insert:' + racerGrantId}, true)`)
      await tx.execute(sql`
        insert into public.access_grants (id, account_id, payment_id, starts_at, ends_at, state)
        select ${racerGrantId}, ${racerA.account.id}, ${racerPayment},
          t.starts_at, t.starts_at + interval '720 hours', 'granted'
        from (select clock_timestamp() - interval '720 hours 3 seconds' as starts_at) t
      `)
      await tx.execute(sql`select set_config('resume_studio.commerce_ledger_insert', ${racerGrantId}, true)`)
      await tx.execute(sql`
        insert into public.access_grant_events
          (id, grant_id, account_id, payment_id, event_type, authority, case_ref, event_ref, reason, evidence_digest)
        values (${randomUUID()}, ${racerGrantId}, ${racerA.account.id}, ${racerPayment},
          'granted', 'settlement', ${`case-c15e-racera-${suffix}`}, ${`txn-c15e-racera-${suffix}`},
          'Test-only expired-grant fixture evidence', decode(repeat('ab', 32), 'hex'))
      `)
    })
    await succeedCheckout(racerAdmission.checkoutId)
    const racedQuote = await resolve(racerA)
    assert.equal(racedQuote.status, 'available', 'the expired window leaves the account admissible')

    // Hold the exclusive #2 account lock, then dispatch revoke, restore and admission
    // together: all three queue on the same lock (no shared-to-exclusive upgrade), and the
    // release lets the purchase proceed while both transitions deny fail-closed.
    const holderReady = latch<void>()
    const holderRelease = latch<void>()
    const holder = admin.db.transaction(async (tx) => {
      await tx.execute(sql`select id from public.accounts where id = ${racerA.account.id} for update`)
      holderReady.resolve()
      await holderRelease.promise
    })
    await holderReady.promise

    const attempt = async <T>(promise: Promise<T>): Promise<{ value?: T; error?: unknown }> =>
      promise.then((value) => ({ value }), (error: unknown) => ({ error }))
    const revocation = attempt(store.revokePass(actor(racerA), context(), {
      paymentId: racerPayment, targetGrantId: racerGrantId, verifiedEventId: randomUUID(),
      caseRef: `case-c15e-${suffix}`,
    }))
    const restoration = attempt(store.restorePass(actor(racerA), context(), {
      paymentId: racerPayment, grantId: racerGrantId, revokedEventId: randomUUID(), resolutionEventId: randomUUID(),
    }))
    const admission = attempt(admit(racerA, racedQuote))
    // Bounded observation that both transitions and the admission queue behind #2.
    const deadline = Date.now() + 4_000
    for (;;) {
      const { rows } = await admin.db.execute<{ count: number }>(sql`
        select count(distinct pid)::int as count from pg_stat_activity
        where usename = ${logins.commerce} and wait_event_type = 'Lock'
          and (query ilike '%revoke_pass%' or query ilike '%restore_pass%' or query ilike '%admit_checkout%')
      `)
      if (rows[0].count >= 3) break
      if (Date.now() > deadline) throw new Error('revoke, restore and admission did not queue on the account lock')
      await new Promise((done) => setTimeout(done, 10))
    }
    holderRelease.resolve()
    await holder

    const [revokeResult, restoreResult, admissionResult] = await Promise.all([revocation, restoration, admission])
    assert.ok(revokeResult.error instanceof CommerceError && revokeResult.error.status === 'authority_unavailable',
      'the fabricated revocation authority denies typed')
    assert.ok(restoreResult.error instanceof CommerceError && restoreResult.error.status === 'conflict',
      'restoration of a never-revoked grant denies typed (state checked before authority)')
    assert.equal(admissionResult.value?.status, 'admitted',
      'the absent downstream authority never blocks a new purchase')
    assert.equal(await checkoutCount(racerA), 2)
    const { rows: racerGrants } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.access_grants where account_id = ${racerA.account.id}::uuid
    `)
    assert.equal(racerGrants[0].count, 1, 'no new grant state changed')
    assert.deepEqual(await ledgerFor(racerA.account.id),
      [{ payment_id: racerPayment, event_type: 'granted' }],
      'zero revoked/restored ledger rows')

    // With an effective pass, a real-target revocation still denies fail-closed on the
    // fabricated authority while a concurrent new purchase denies active_pass.
    await accept(revoker)
    const revokerQuote = await resolve(revoker)
    const revokerAdmission = await admit(revoker, revokerQuote)
    const revokerPayment = await settle(revoker, revokerAdmission.checkoutId, 1000, `txn-c15e-revoker-${suffix}`)
    const revokerGrant = await store.activatePass(actor(revoker), context(), { paymentId: revokerPayment })
    await succeedCheckout(revokerAdmission.checkoutId)
    const concurrentRevoke = attempt(store.revokePass(actor(revoker), context(), {
      paymentId: revokerPayment, targetGrantId: revokerGrant.grantId, verifiedEventId: randomUUID(),
      caseRef: `case-c15e-real-${suffix}`,
    }))
    const concurrentPurchase = attempt(admit(revoker, revokerQuote))
    const [revokeOutcome, purchaseOutcome] = await Promise.all([concurrentRevoke, concurrentPurchase])
    assert.ok(revokeOutcome.error instanceof CommerceError && revokeOutcome.error.status === 'authority_unavailable',
      'revocation against a real grant still denies fail-closed without durable authority')
    assert.ok(purchaseOutcome.error instanceof CommerceError && purchaseOutcome.error.status === 'active_pass',
      'the concurrent purchase denies active_pass while the pass is effective')
    assert.deepEqual(await ledgerFor(revoker.account.id), [{ payment_id: revokerPayment, event_type: 'granted' }])
    assert.equal((await grantWindow(revokerGrant.grantId)).state, 'granted', 'the grant and window are unchanged')
  })

  await t.test('concurrent admissions, activations and reads across accounts stay deadlock-free with exact outcomes', async () => {
    // Stage pre-witnessed checkouts for two accounts and fresh quotes for three more.
    await accept(racerB)
    const racerBQuote = await resolve(racerB)
    const racerBAdmission = await admit(racerB, racerBQuote)
    const racerBPayment = await settle(racerB, racerBAdmission.checkoutId, 1000, `txn-c15e-racerb-${suffix}`)
    await accept(racerC)
    const racerCQuote = await resolve(racerC)
    const racerCAdmission = await admit(racerC, racerCQuote)
    const racerCPayment = await settle(racerC, racerCAdmission.checkoutId, 1000, `txn-c15e-racerc-${suffix}`)
    await accept(racerD)
    await accept(racerE)
    const racerDQuote = await resolve(racerD)
    const racerEQuote = await resolve(racerE)

    const attempt = async <T>(promise: Promise<T>): Promise<{ value?: T; error?: unknown }> =>
      promise.then((value) => ({ value }), (error: unknown) => ({ error }))
    // Mixed concurrent load: two activations and three admissions (two of them competing
    // for the same account) plus a settled-state read, all on the sixth pool together.
    const results = await Promise.all([
      attempt(store.activatePass(actor(racerB), context(), { paymentId: racerBPayment })),
      attempt(store.activatePass(actor(racerC), context(), { paymentId: racerCPayment })),
      attempt(admit(racerD, racerDQuote)),
      attempt(admit(racerE, racerEQuote)),
      attempt(admit(racerE, racerEQuote)),
      store.readPassStatus(actor(buyer), context()),
    ])
    assert.equal(results[0].value?.status, 'granted', 'concurrent activation one grants')
    assert.equal(results[1].value?.status, 'granted', 'concurrent activation two grants')
    assert.equal(results[2].value?.status, 'admitted', 'the distinct-account admission commits')
    // Exactly one of the two competing same-account admissions commits; the other denies
    // account-wide pending_checkout (I7) — an aggregate-deterministic outcome.
    const competing: Array<{ value?: { status?: string }; error?: unknown }> = [results[3], results[4]]
    assert.equal(competing.filter(({ value }) => value?.status === 'admitted').length, 1)
    assert.ok(competing.every(({ value, error }) =>
      value?.status === 'admitted' || (error instanceof CommerceError && error.status === 'pending_checkout')))
    assert.equal(await checkoutCount(racerE), 1, 'the competing account holds exactly one checkout row')
    assert.equal(results[5].status, 'effective', 'the settled read stays available during the load')

    // I8 across the concurrent batch: every executed transition has exactly one ledger row.
    assert.deepEqual(await ledgerFor(racerB.account.id), [{ payment_id: racerBPayment, event_type: 'granted' }])
    assert.deepEqual(await ledgerFor(racerC.account.id), [{ payment_id: racerCPayment, event_type: 'granted' }])
    assert.deepEqual(await ledgerFor(racerE.account.id), [])
    const { rows: allGrants } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.access_grants
    `)
    // buyer, second, third, boundary (fixture + repeat), racerA (expired fixture), revoker,
    // racerB, racerC — every executed transition with exactly one matching ledger row.
    assert.equal(allGrants[0].count, 9)
    const { rows: allLedger } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.access_grant_events
    `)
    assert.equal(allLedger[0].count, 9, 'I8: every grant has exactly one matching ledger row')
  })

  async function grantTerms(grantId: string) {
    const { rows } = await admin.db.execute<{ purchased_terms: unknown }>(sql`
      select cp.purchased_terms from public.access_grants g
      join public.payments p on p.id = g.payment_id and p.account_id = g.account_id
      join public.checkouts c on c.id = p.checkout_id and c.account_id = g.account_id
      join public.catalog_prices cp on cp.id = c.catalog_price_id
      where g.id = ${grantId}::uuid
    `)
    return rows[0].purchased_terms
  }
})
