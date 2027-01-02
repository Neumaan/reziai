import { provisionDodoBinding } from './provider-fixture.ts'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import type { TestContext } from 'node:test'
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
import { gatewayRouteList } from '../../api-contract/src/gateway.ts'
import { routes } from '@resume-studio/config/routes'
import { bindGovernanceLogins } from './governance-command-fixture.ts'
import { connectDatabase } from '../src/client.ts'
import { createCommerceStore, CommerceError } from '../src/commerce.ts'
import { billingApplicationErrorMap, billingDispatchErrorMap, billingReceiptErrorMap, billingSettlementErrorMap } from '../src/commerce.ts'
import type { ClaimedBillingEvent, ClaimedBillingWork, CommerceStore } from '../src/commerce.ts'
import { createBillingWorker } from '../src/billing-worker.ts'
import { createGovernanceAuthorityConnection, createPublicationGovernance } from '../src/governance.ts'
import { commerceDisposableFixture } from './commerce-disposable-fixture.ts'
import {
  accounts, authIdentities, paymentMerchantAccounts, sellerProfiles, settlementRouteVersions,
} from '../src/schema.ts'
import { settings } from './settings.ts'
import { seedUncertainDispatch } from './commerce-billing-fixture.ts'

// Checkpoint 6.6.2 acceptance (Topic 6.6 §5 + approved §3.1 amendment): the sixth-pool
// billing store, typed contracts, billing lease worker, readiness and F-02 parity —
// PG-backed typed recorded/duplicate/conflict outcomes, scoped denies, financial
// quarantine, fail-closed ingress, atomic write rollback without acknowledgment,
// claimed vs. committed processing separation, live/expired lease fencing, retry
// termination, terminal quarantine retention, the cumulative-refund and won-dispute
// deferral contracts, and no new public HTTP route. Recovery, application and denials
// run through the actual store on a size-one commerce pool (§3.1).

const hasStatus = (status: string) => (error: unknown) =>
  error instanceof CommerceError && error.status === status

const context = (timeoutMs = 15_000) => ({ deadline: Date.now() + timeoutMs, signal: AbortSignal.timeout(timeoutMs) })

// 0. The billing vocabulary maps are exhaustive and frozen (the store-only mutation
// controls target exactly these mappings).
test('billing outcome maps preserve the exact approved vocabulary', () => {
  assert.deepEqual(billingReceiptErrorMap, { invalid_request: 'invalid_request', access_denied: 'access_denied' })
  assert.deepEqual(billingApplicationErrorMap, {
    invalid_request: 'invalid_request', not_found: 'not_found', access_denied: 'access_denied', lost: 'lost',
  })
  assert.deepEqual(billingSettlementErrorMap, {
    invalid_request: 'invalid_request', not_found: 'not_found', access_denied: 'access_denied', lost: 'lost',
    conflict: 'conflict', active_pass: 'active_pass', authority_unavailable: 'authority_unavailable',
    checkout_unresolved: 'checkout_unresolved',
  })
  assert.deepEqual(billingDispatchErrorMap, { invalid_request: 'invalid_request', access_denied: 'access_denied' })
  for (const map of [billingReceiptErrorMap, billingApplicationErrorMap, billingSettlementErrorMap, billingDispatchErrorMap]) {
    assert.equal(Object.isFrozen(map), true)
  }
  // §5 6.6.2: no new public HTTP route — the gateway registry and route table carry no
  // billing surface (internal store seams only).
  assert.equal(gatewayRouteList.every((route) => !route.path.toLowerCase().includes('billing')), true)
  assert.equal(Object.values(routes).every((route) => !route.toLowerCase().includes('billing')), true)
})

test('the billing store serves typed ingress, fenced processing and the lease worker on the sixth pool', async (t) => {
  const { suffix, logins, deploymentId, closers, roleUrl, createLogin, setup } =
    commerceDisposableFixture(t, 'c66s')
  const admin = await setup()
  const connect = (group: keyof typeof logins, poolMax?: number) => {
    const pool = connectDatabase({ ...settings, poolMax, connectionUrl: roleUrl(logins[group]) })
    closers.push(pool.close)
    return pool.db
  }
  const governanceDb = connect('governance')
  const bootstrapDb = connect('bootstrap')
  const policyDb = connect('policy')
  const eligibilityDb = connect('eligibility')
  const commerceDb = connect('commerce')
  // §3.1: the worker store runs on a size-one commerce pool.
  const commerceDb1 = connect('commerce', 1)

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
  const storeBinding = {
    environment: 'test' as const, issuer: deployment.issuer, deploymentId,
    runtimeContext: { ...runtimeContext, supportedCapabilities: [...runtimeContext.supportedCapabilities,
      'commerce.seller-routes' as const, 'commerce.offers' as const] },
    commerceCredentials: credentials,
  }

  // The owner-bound store exercises the owner-only ingress seam; the commerce store is
  // the sixth-pool worker/readiness seam (record_verified_event must fail closed there).
  const ownerStore = createCommerceStore(admin.db, storeBinding, credentials)
  const store = createCommerceStore(commerceDb, storeBinding, credentials)
  const workerStore = createCommerceStore(commerceDb1, storeBinding, credentials)
  const identityDeployment = runtimeContext.identityDeployment!

  // The activation-controls fixture (the disposable harness discipline): replaces only
  // commerce_access.activation_controls_allow — the 0014 activation_settlement authority
  // stays the real provenance-based body. Topic 6.6 owns no pause writer.
  await admin.db.execute(sql`
    create schema commerce_fixture;
    revoke all on schema commerce_fixture from public;
    create table commerce_fixture.activation_controls (
      environment public.governance_environment not null,
      account_id uuid not null,
      key text not null,
      state text not null,
      valid_until timestamptz not null,
      primary key (environment, account_id, key)
    );
    create table commerce_fixture.environment_controls (
      environment public.governance_environment not null,
      key text not null,
      state text not null,
      valid_until timestamptz not null,
      primary key (environment, key)
    );
    insert into commerce_fixture.environment_controls
      values ('test', 'pass_activation', 'running', clock_timestamp() + interval '1 day');
    create or replace function commerce_access.activation_controls_allow(
      bound_environment public.governance_environment, account_id uuid
    ) returns table (allowed boolean)
    language plpgsql security definer set search_path = pg_catalog, pg_temp as $fixture$
    begin
      if bound_environment is distinct from 'test' or account_id is null then
        return query select false::boolean;
        return;
      end if;
      if not exists (select 1 from commerce_fixture.environment_controls ec
        where ec.environment = bound_environment and ec.key = 'pass_activation'
          and ec.state = 'running' and ec.valid_until > clock_timestamp() for share) then
        return query select false::boolean;
        return;
      end if;
      return query select count(*) = 2 from commerce_fixture.activation_controls ec
        where ec.environment = bound_environment and ec.account_id = activation_controls_allow.account_id
          and ec.key in ('account_security', 'account_privacy') and ec.state = 'clear'
          and ec.valid_until > clock_timestamp();
    end
    $fixture$
  `)

  // Bootstrap + publication + seller route + offers (the commerce-store-entrypoints shape).
  const [ownerAccount] = await admin.db.insert(accounts).values({}).returning()
  const ownerIdentity = { provider: 'clerk' as const, issuer: deployment.issuer, subject: `user_c66s_owner_${suffix}` }
  await admin.db.insert(authIdentities).values({ ...ownerIdentity, accountId: ownerAccount.id })
  const legal = legalPolicyFixture('test')
  const eligibility = eligibilityPolicyFixture('test')
  const baseRuntime = verificationRuntimeFixture('test')
  const governancePolicy = {
    schemaVersion: 1 as const, environment: 'test' as const, version: 'governance.c66s.1', ownerRoles: ['founder'],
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
  const founderRef = `founder-c66s-${suffix}`
  await admin.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
    values ('test', ${deploymentId}, ${ownerAccount.id}, ${founderRef})`)
  const plan = {
    environment: 'test' as const, deploymentId, ownerId: ownerAccount.id, requestId: randomUUID(),
    expectedActivePublication: null, reason: 'Billing store worker bootstrap',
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
    environment: 'test', sellerId: supplier.id, provider: 'dodo', providerMerchantRef: `c66s-merchant-${suffix}`,
    apiCredentialRef: 'key.1', webhookSecretRef: 'hook.1', state: 'active',
  }).returning()
  await provisionDodoBinding(admin.db, deploymentId, merchant.id)
  const routeVersionId = randomUUID()
  const { commerceRouteApprovalDigest, commerceRouteSchema, commercePolicySchema, commerceTransitionDigest } =
    await import('@resume-studio/config/commerce-route')
  const parsedRoute = commerceRouteSchema.parse({
    routeKey: 'c66s-route', sellerProfileId: supplier.id, merchantAccountId: merchant.id,
    routeVersionId, provider: 'dodo', sellerOfRecord: { reference: 'disclosure.1', label: 'Verification Merchant of Record' },
    supportedMarkets: [syntheticMarketA], chargeCurrency: 'CAD', remittanceCurrency: 'USD', bankCreditCurrency: 'EUR',
    qualification: `c66s-route.${suffix}`,
  })
  const registry = {
    environment: 'test' as const, deploymentId, version: 1, founderAccountId: ownerAccount.id,
    supportContactRef: 'support.1', providerMerchantRef: merchant.providerMerchantRef,
    apiCredentialRef: 'key.1', webhookSecretRef: 'hook.1',
    settlementAccountRef: 'bank.1', evidenceRef: 'fixture.1',
  }
  const routeDigest = commerceRouteApprovalDigest(parsedRoute, registry)
  const release = await governance.approveCommerce({ ...context(), identity: ownerIdentity, accountId: ownerAccount.id,
    identityPolicyVersion: verificationRuntimeFixture('test').policies.identity!.policy.version,
    sessionExpiresAt: Date.now() + 30_000 }, {
    requestId: randomUUID(), expectedPublicationId: pubRows[0].id, expectedDesignation: 1,
    purpose: 'commerce-route', targetEvidenceDigest: routeDigest, reason: 'Approve c66s route evidence',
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
  const offer = {
    offerId: 'pass.synthetic', market: syntheticMarketA, currency: 'CAD', amountMinor: 1000, durationDays: 30,
    expiryTermsRef: terms.version, refundTermsRef: terms.version, providerPriceRef: 'fixture_price_1',
    routeVersionId,
    allowances: { allowancesSchemaVersion: 1, units: [
      { unit: 'ai.completions.budget', definitionVersion: 1, included: 4 },
      { unit: 'assessments.runs', definitionVersion: 1, included: 3 },
      { unit: 'exports.document.credits', definitionVersion: 1, included: 2 },
    ] },
  }
  const commercePolicy = commercePolicySchema.parse({
    schemaVersion: 1, environment: 'test', version: 'commerce.c66s', activeSellerProfileId: supplier.id,
    routes: [parsedRoute], offers: { schemaVersion: 1, version: 'offers.c66s', offers: [offer] },
    checkout: { quoteWindowMinutes: 60 },
  })
  const { rows: designationRows } = await admin.db.execute<{ version: number }>(sql`
    select version from release_owner_designations where environment = 'test'
  `)
  const approval = await governance.approveCommerce({ ...context(), identity: ownerIdentity, accountId: ownerAccount.id,
    identityPolicyVersion: verificationRuntimeFixture('test').policies.identity!.policy.version,
    sessionExpiresAt: Date.now() + 30_000 }, {
    requestId: randomUUID(), expectedPublicationId: pubRows[0].id, expectedDesignation: designationRows[0].version,
    purpose: 'commerce-transition', targetEvidenceDigest: commerceTransitionDigest(undefined, commercePolicy, {}),
    reason: 'Approve c66s commerce publication',
  })
  await governance.publishSettings({ ...context(), identity: ownerIdentity, accountId: ownerAccount.id,
    identityPolicyVersion: verificationRuntimeFixture('test').policies.identity!.policy.version,
    sessionExpiresAt: Date.now() + 30_000 }, {
    requestId: randomUUID(),
    proposal: {
      schemaVersion: 1, reason: 'Publish c66s commerce offers',
      expectedActivePublication: { kind: 'published' as const, publication: { id: pubRows[0].id, version: pubRows[0].version } },
      changes: [{ section: 'commerce', values: {
        activeSellerProfileId: commercePolicy.activeSellerProfileId, routes: commercePolicy.routes,
        checkout: { quoteWindowMinutes: 60 },
        offers: { schemaVersion: 1, offers: commercePolicy.offers!.offers },
      } }],
    },
    commerceTransition: { approvalId: approval.targetId, reconciliations: {} },
  })

  // Shared helpers ---------------------------------------------------------------

  async function attest(person: { identity: typeof buyer.identity }) {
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

  async function accept(person: { identity: typeof buyer.identity }) {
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
    const { rows: acceptRows } = await policyDb.execute<{ status: string }>(sql`
      select status from policy_access.append_acceptance(
        'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
        ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
        ${identityDeployment.providerTokenLifetimeMs}::bigint, ${person.identity.subject},
        ${bundleRows[0].contractual_version}, ${bundleRows[0].bundle_digest},
        ${syntheticMarketA}, 'pass.synthetic', 'checkout_gate',
        ${randomUUID()}::uuid, ${acceptanceDigest})
    `)
    assert.equal(acceptRows[0].status, 'recorded')
  }

  const [buyerSeed] = await admin.db.insert(accounts).values({}).returning()
  const buyer = {
    account: buyerSeed,
    identity: { provider: 'clerk' as const, issuer: deployment.issuer, subject: `user_c66s_buyer_${suffix}` },
  }
  await admin.db.insert(authIdentities).values({ ...buyer.identity, accountId: buyer.account.id })
  const actor = (person = buyer) => ({ ...context(), accountId: person.account.id, identity: person.identity })

  async function newBuyer(name: string) {
    const [account] = await admin.db.insert(accounts).values({}).returning()
    const identity = { ...buyer.identity, subject: `user_c66s_${name}_${suffix}` }
    await admin.db.insert(authIdentities).values({ ...identity, accountId: account.id })
    const person = { account, identity }
    await attest(person)
    await accept(person)
    await admin.db.execute(sql`insert into commerce_fixture.activation_controls
      (environment, account_id, key, state, valid_until) values
      ('test', ${account.id}, 'account_security', 'clear', clock_timestamp() + interval '1 day'),
      ('test', ${account.id}, 'account_privacy', 'clear', clock_timestamp() + interval '1 day')`)
    return person
  }

  const { rows: [price] } = await admin.db.execute<{ id: string; amount_minor: string }>(sql`
    select cp.id, cp.amount_minor::text as amount_minor from public.catalog_prices cp
    join public.config_publications p on p.environment = 'test' and p.catalog_id = cp.catalog_version_id
    join public.active_config_publications a on a.environment = 'test' and a.publication_id = p.id
    order by cp.sku limit 1
  `)

  async function admit(person: { account: { id: string }; identity: typeof buyer.identity }) {
    const checkout = await store.admitCheckout({ ...context(), accountId: person.account.id, identity: person.identity }, context(), {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: price.id,
      requestId: randomUUID(), quotedAmountMinor: Number(price.amount_minor),
      quotedCurrency: 'CAD',
    })
    return checkout.checkoutId
  }

  // Topic 12.3 §3.3 (checkpoint 12.3.2): expires_at is frozen at admission, so a
  // controlled expiry window is an owner insert with the buyer's acceptance pins
  // (the billing_seed_dispatch trigger seeds the dispatch row).
  async function insertExpiredCheckout(person: { account: { id: string }; identity: typeof buyer.identity },
    expiresAt: Date) {
    const { rows: [pins] } = await admin.db.execute<{
      acceptance_id: string, publication_id: string, catalog_id: string, contractual_version: string,
      material_version: string, bundle_digest: string, document_versions: unknown, notice_version: string | null
    }>(sql`
      select e.id as acceptance_id, e.publication_id, e.catalog_id, e.contractual_version,
        e.material_version, e.bundle_digest_sha256 as bundle_digest, e.document_versions,
        e.notice_document_version as notice_version
      from public.policy_acceptance_events e
      where e.account_id = ${person.account.id} and e.publication_id is not null
      order by e.occurred_at desc limit 1`)
    const id = randomUUID()
    await admin.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('resume_studio.commerce_checkout_insert', 'on', true)`)
      await tx.execute(sql`insert into public.checkouts (id, account_id, catalog_price_id, route_version_id,
          request_id, merchant_account_id, provider_checkout_ref, state, quoted_amount_minor, quoted_currency,
          created_at, expires_at, updated_at, acceptance_id, policy_publication_id, accepted_contractual_version,
          accepted_material_version, accepted_bundle_digest, accepted_document_versions, accepted_notice_version,
          catalog_id)
        values (${id}, ${person.account.id}, ${price.id}, ${routeVersionId}, ${randomUUID()},
          ${merchant.id}, null, 'pending', ${price.amount_minor}, 'CAD',
          clock_timestamp(), ${expiresAt}, clock_timestamp(), ${pins.acceptance_id},
          ${pins.publication_id}, ${pins.contractual_version}, ${pins.material_version}, ${pins.bundle_digest},
          ${JSON.stringify(pins.document_versions)}::jsonb, ${pins.notice_version}, ${pins.catalog_id})`)
    })
    return id
  }

  const dispatchRef = (checkoutId: string) => `c66s-${checkoutId}`
  async function dispatch(checkoutId: string) {
    await seedUncertainDispatch(admin.db, 'test', deploymentId, checkoutId)
    const done = await store.recordDispatchTransition(context(), {
      checkoutId, targetState: 'dispatched', providerCheckoutRef: dispatchRef(checkoutId),
    })
    assert.equal(done.status, 'recorded')
    assert.equal(done.dispatchState, 'dispatched')
  }

  const digestHex = (eventId: string) => createHash('sha256').update(eventId).digest('hex')
  const recordedEventId = (receipt: { status: string; eventId: string | null }): string => {
    if (receipt.status !== 'recorded' || !receipt.eventId) throw new Error('Expected a recorded receipt')
    return receipt.eventId
  }
  const atMinute = (minutes: number) =>
    new Date(Date.UTC(2026, 2, 1, 0, minutes, 0)).toISOString().replace(/\.\d{3}Z$/, '.000000Z')

  async function ingressCapture(eventId: string, checkoutId: string, occurredMinute = 0, override: Record<string, string> = {}) {
    return ownerStore.recordVerifiedEvent(context(), {
      merchantAccountId: merchant.id, providerEventId: eventId,
      eventFields: {
        eventType: 'payment.captured', providerCheckoutRef: dispatchRef(checkoutId),
        subtotalMinor: String(price.amount_minor), taxMinor: '0', totalMinor: String(price.amount_minor),
        currency: 'CAD', providerUpdatedAt: atMinute(occurredMinute), taxTreatment: 'zero_tax', ...override,
      },
      providerTransactionRef: `txn-${checkoutId}`, occurredAt: new Date(Date.UTC(2026, 2, 1)),
      payloadDigestHex: digestHex(eventId),
    })
  }

  async function ingressKind(eventId: string, checkoutId: string, kind: 'refund' | 'opened' | 'won' | 'lost',
    minutes: number, refundAmountMinor?: string, currency = 'CAD') {
    return ownerStore.recordVerifiedEvent(context(), {
      merchantAccountId: merchant.id, providerEventId: eventId,
      eventFields: kind === 'refund'
        ? { eventType: 'payment.refunded', refundAmountMinor: refundAmountMinor ?? price.amount_minor,
            currency, caseRef: `case-${eventId}`, providerUpdatedAt: atMinute(minutes) }
        : { eventType: `dispute.${kind}` as 'dispute.opened', caseRef: `case-${eventId}`, providerUpdatedAt: atMinute(minutes) },
      providerTransactionRef: `txn-${checkoutId}`, occurredAt: new Date(Date.UTC(2026, 2, 1)),
      payloadDigestHex: digestHex(eventId),
    })
  }

  const lookup = (store2: CommerceStore, work: ClaimedBillingWork): Promise<ClaimedBillingEvent> =>
    store2.readClaimedBillingEvent(context(), work.webhookEventId, work.attempt)

  async function queueRow(webhookEventId: string) {
    const { rows } = await admin.db.execute<{
      state: string; attempts: number; lease_until: Date | null; claim_txid: string | null
      failure_code: string | null; available_at: Date
    }>(sql`select state, attempts, lease_until, claim_txid, failure_code, available_at
      from public.billing_outbox_events where webhook_event_id = ${webhookEventId}`)
    return rows[0]
  }

  async function receiptRow(webhookEventId: string) {
    const { rows } = await admin.db.execute<{
      processing_state: string; attempts: number; payment_id: string | null; last_error_code: string | null
    }>(sql`select processing_state, attempts, payment_id, last_error_code
      from public.webhook_events where id = ${webhookEventId}`)
    return rows[0]
  }

  async function storedCounts(checkoutId: string, accountId: string) {
    const { rows } = await admin.db.execute<{ state: string; payments: number; grants: number; ledger: number }>(sql`
      select c.state,
        (select count(*)::int from public.payments p where p.checkout_id = c.id) as payments,
        (select count(*)::int from public.access_grants g where g.account_id = c.account_id) as grants,
        (select count(*)::int from public.access_grant_events e where e.account_id = c.account_id) as ledger
      from public.checkouts c where c.id = ${checkoutId}`)
    return rows[0]
  }

  async function paymentRow(checkoutId: string) {
    const { rows } = await admin.db.execute<{
      id: string; status: string; refund_minor: string; total_minor: string; currency: string
    }>(sql`select id, status, refund_minor::text as refund_minor, total_minor::text as total_minor, currency
      from public.payments where checkout_id = ${checkoutId}`)
    return rows[0]
  }

  // Owner-side lease/backoff simulation (the 6.6.1 fixture discipline: guarded by
  // disabling the queue guard inside an owner transaction).
  const withQueueGuard = async (run: (tx: Parameters<Parameters<typeof admin.db.transaction>[0]>[0]) => Promise<unknown>) =>
    admin.db.transaction(async (tx) => {
      await tx.execute(sql`alter table public.billing_outbox_events disable trigger billing_outbox_guard`)
      try {
        await run(tx)
      } finally {
        await tx.execute(sql`alter table public.billing_outbox_events enable trigger billing_outbox_guard`)
      }
    })
  const expireLease = (id: string) => withQueueGuard((tx) =>
    tx.execute(sql`update public.billing_outbox_events set lease_until = clock_timestamp() - interval '1 second'
      where webhook_event_id = ${id}`))
  const makeAvailable = (id: string) => withQueueGuard((tx) =>
    tx.execute(sql`update public.billing_outbox_events set available_at = clock_timestamp() - interval '1 second'
      where webhook_event_id = ${id}`))
  const setQueueAttempts = (id: string, attempts: number) => withQueueGuard((tx) =>
    tx.execute(sql`update public.billing_outbox_events set attempts = ${attempts},
      available_at = clock_timestamp() - interval '1 second' where webhook_event_id = ${id}`))

  const worker = createBillingWorker(workerStore, { batchLimit: 10 })
  const claim = () => workerStore.claimBillingOutbox(context(), 10)

  // 1. Readiness: exact grants, denied ingress/private helpers, and fail-closed removal.
  await t.test('readiness asserts the exact billing grant set and fails closed on removal', async () => {
    await store.checkReadiness()
    await workerStore.checkReadiness()
    const lookup = sql`commerce_access.read_claimed_billing_event(public.governance_environment, uuid, integer)`
    await admin.db.execute(sql`revoke execute on function ${lookup} from resume_commerce_runtime`)
    try {
      await assert.rejects(() => workerStore.checkReadiness(), /Commerce database role unavailable or overprivileged/)
    } finally {
      await admin.db.execute(sql`grant execute on function ${lookup} to resume_commerce_runtime`)
    }
    await admin.db.execute(sql`alter function ${lookup} rename to fixture_missing_claimed_lookup`)
    try {
      await assert.rejects(() => workerStore.checkReadiness(), /Commerce database role unavailable or overprivileged/,
        'billing readiness rejects an absent lookup signature')
    } finally {
      await admin.db.execute(sql`alter function commerce_access.fixture_missing_claimed_lookup(
        public.governance_environment, uuid, integer) rename to read_claimed_billing_event`)
    }
    await store.checkReadiness()
  })

  // 2. Typed ingress outcomes with scoped denies and fail-closed sixth-pool ingress.
  const ingressBuyer = await newBuyer('ingress')
  const ingressCheckout = await admit(ingressBuyer)
  await dispatch(ingressCheckout)
  let recordedReceiptId = ''
  await t.test('typed ingress: recorded, duplicate, conflict, invalid_request and access_denied', async () => {
    const first = await ingressCapture(`cap-${ingressCheckout}`, ingressCheckout, 5)
    assert.equal(first.status, 'recorded')
    assert.ok(first.eventId)
    assert.equal(first.conflictId, null)
    recordedReceiptId = first.eventId
    const queue = await queueRow(first.eventId)
    assert.equal(queue.state, 'pending')
    assert.equal(queue.attempts, 0)
    assert.equal(queue.claim_txid, null)

    // Exact replay is an idempotent success on the original identity.
    const replay = await ingressCapture(`cap-${ingressCheckout}`, ingressCheckout, 5)
    assert.equal(replay.status, 'duplicate')
    assert.equal(replay.eventId, first.eventId)
    assert.equal((await admin.db.execute<{ count: number }>(sql`select count(*)::int as count
      from public.billing_outbox_events where webhook_event_id = ${first.eventId}`)).rows[0].count, 1)

    // Same event id with a different payload digest quarantines a durable variant.
    const conflict = await ownerStore.recordVerifiedEvent(context(), {
      merchantAccountId: merchant.id, providerEventId: `cap-${ingressCheckout}`,
      eventFields: {
        eventType: 'payment.captured', providerCheckoutRef: dispatchRef(ingressCheckout),
        subtotalMinor: '999', taxMinor: '0', totalMinor: '999', currency: 'CAD',
        providerUpdatedAt: atMinute(5), taxTreatment: 'zero_tax',
      },
      providerTransactionRef: `txn-${ingressCheckout}`, occurredAt: new Date(Date.UTC(2026, 2, 1)),
      payloadDigestHex: digestHex(`other-${ingressCheckout}`),
    })
    assert.equal(conflict.status, 'conflict')
    assert.ok(conflict.conflictId)
    assert.equal(conflict.eventId, null)
    const original = await receiptRow(first.eventId)
    assert.equal(original.processing_state, 'received')
    const { rows: [variant] } = await admin.db.execute<{ id: string }>(sql`
      select id from public.billing_event_conflicts where id = ${conflict.conflictId}`)
    assert.equal(variant.id, conflict.conflictId)

    // Malformed normalized facts reject invalid_request with no receipt.
    await assert.rejects(() => ownerStore.recordVerifiedEvent(context(), {
      merchantAccountId: merchant.id, providerEventId: `bad-${ingressCheckout}`,
      eventFields: {
        eventType: 'payment.captured', providerCheckoutRef: dispatchRef(ingressCheckout),
        subtotalMinor: '1000', taxMinor: '0', totalMinor: '1000', currency: 'cad',
        providerUpdatedAt: atMinute(5), taxTreatment: 'zero_tax',
      },
      providerTransactionRef: `txn-${ingressCheckout}`, occurredAt: new Date(Date.UTC(2026, 2, 1)),
      payloadDigestHex: digestHex(`bad-${ingressCheckout}`),
    }), hasStatus('invalid_request'))
    // Non-canonical money rejects invalid_request before any SQL or jsonb conversion.
    await assert.rejects(() => ownerStore.recordVerifiedEvent(context(), {
      merchantAccountId: merchant.id, providerEventId: `bad-money-${ingressCheckout}`,
      eventFields: {
        eventType: 'payment.captured', providerCheckoutRef: dispatchRef(ingressCheckout),
        subtotalMinor: '1000.5', taxMinor: '0', totalMinor: '1000', currency: 'CAD',
        providerUpdatedAt: atMinute(5), taxTreatment: 'zero_tax',
      },
      providerTransactionRef: `txn-${ingressCheckout}`, occurredAt: new Date(Date.UTC(2026, 2, 1)),
      payloadDigestHex: digestHex(`bad-money-${ingressCheckout}`),
    }), hasStatus('invalid_request'), 'capture ingress must reject non-canonical money')

    // A foreign merchant denies access_denied (missing and foreign are typed, not leaked).
    await assert.rejects(() => ownerStore.recordVerifiedEvent(context(), {
      merchantAccountId: randomUUID(), providerEventId: `foreign-${ingressCheckout}`,
      eventFields: {
        eventType: 'payment.captured', providerCheckoutRef: dispatchRef(ingressCheckout),
        subtotalMinor: '1000', taxMinor: '0', totalMinor: '1000', currency: 'CAD',
        providerUpdatedAt: atMinute(5), taxTreatment: 'zero_tax',
      },
      providerTransactionRef: null, occurredAt: new Date(Date.UTC(2026, 2, 1)),
      payloadDigestHex: digestHex(`foreign-${ingressCheckout}`),
    }), hasStatus('access_denied'))

    // The sixth pool holds no ingress authority: the same call fails closed there and
    // writes nothing (permission denied is an infrastructure failure at this seam).
    await assert.rejects(() => store.recordVerifiedEvent(context(), {
      merchantAccountId: merchant.id, providerEventId: `denied-${ingressCheckout}`,
      eventFields: {
        eventType: 'payment.captured', providerCheckoutRef: dispatchRef(ingressCheckout),
        subtotalMinor: '1000', taxMinor: '0', totalMinor: '1000', currency: 'CAD',
        providerUpdatedAt: atMinute(5), taxTreatment: 'zero_tax',
      },
      providerTransactionRef: `txn-${ingressCheckout}`, occurredAt: new Date(Date.UTC(2026, 2, 1)),
      payloadDigestHex: digestHex(`denied-${ingressCheckout}`),
    }), hasStatus('commerce_unavailable'))
    assert.equal((await admin.db.execute<{ count: number }>(sql`select count(*)::int as count
      from public.webhook_events where provider_event_id = ${`denied-${ingressCheckout}`}`)).rows[0].count, 0)

    // Process the recorded capture through the worker so later batches start clean.
    const processed = await worker.processBatch()
    assert.equal(processed.claimed, 1)
    assert.equal(processed.completed, 1)
    assert.equal(processed.results[0].reason, 'settled')
    assert.deepEqual(await storedCounts(ingressCheckout, ingressBuyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
  })

  // 3. Atomic write rollback: a failing queue or variant write rolls the whole ingress
  //    back with no durable receipt, facts, variant or acknowledgment.
  await t.test('atomic rollback without acknowledgment when receipt, queue or variant writes fail', async () => {
    await admin.db.execute(sql`create function commerce_fixture.reject_billing_write() returns trigger
      language plpgsql as $$begin raise exception 'Fixture write rejection' using errcode = 'P6602'; end$$`)
    try {
      await admin.db.execute(sql`create constraint trigger reject_queue_write after insert on public.billing_outbox_events
        deferrable initially deferred for each row execute function commerce_fixture.reject_billing_write()`)
      await assert.rejects(() => ownerStore.recordVerifiedEvent(context(), {
        merchantAccountId: merchant.id, providerEventId: `rollback-queue-${suffix}`,
        eventFields: {
          eventType: 'payment.captured', providerCheckoutRef: dispatchRef(ingressCheckout),
          subtotalMinor: '1000', taxMinor: '0', totalMinor: '1000', currency: 'CAD',
          providerUpdatedAt: atMinute(6), taxTreatment: 'zero_tax',
        },
        providerTransactionRef: `txn-rollback-${suffix}`, occurredAt: new Date(Date.UTC(2026, 2, 1)),
        payloadDigestHex: digestHex(`rollback-queue-${suffix}`),
      }), hasStatus('commerce_unavailable'))
      assert.equal((await admin.db.execute<{ count: number }>(sql`select count(*)::int as count
        from public.webhook_events where provider_event_id = ${`rollback-queue-${suffix}`}`)).rows[0].count, 0)
      await admin.db.execute(sql`drop trigger reject_queue_write on public.billing_outbox_events`)
    } finally {
      await admin.db.execute(sql`drop function commerce_fixture.reject_billing_write()`)
    }

    // Failing the variant insertion leaves no durable conflict acknowledgment.
    await admin.db.execute(sql`create function commerce_fixture.reject_variant_write() returns trigger
      language plpgsql as $$begin raise exception 'Fixture variant rejection' using errcode = 'P6602'; end$$`)
    try {
      await admin.db.execute(sql`create constraint trigger reject_variant_write after insert on public.billing_event_conflicts
        deferrable initially deferred for each row execute function commerce_fixture.reject_variant_write()`)
      await assert.rejects(() => ownerStore.recordVerifiedEvent(context(), {
        merchantAccountId: merchant.id, providerEventId: `cap-${ingressCheckout}`,
        eventFields: {
          eventType: 'payment.captured', providerCheckoutRef: dispatchRef(ingressCheckout),
          subtotalMinor: '888', taxMinor: '0', totalMinor: '888', currency: 'CAD',
          providerUpdatedAt: atMinute(5), taxTreatment: 'zero_tax',
        },
        providerTransactionRef: `txn-${ingressCheckout}`, occurredAt: new Date(Date.UTC(2026, 2, 1)),
        payloadDigestHex: digestHex(`variant-fail-${suffix}`),
      }), hasStatus('commerce_unavailable'))
      assert.equal((await admin.db.execute<{ count: number }>(sql`select count(*)::int as count
        from public.billing_event_conflicts
        where payload_digest = decode(${digestHex(`variant-fail-${suffix}`)}, 'hex')`)).rows[0].count, 0)
      // The settled original from the ingress subtest stays processed with its binding.
      const settledOriginal = await receiptRow(recordedReceiptId)
      assert.equal(settledOriginal.processing_state, 'processed')
      assert.ok(settledOriginal.payment_id)
    } finally {
      await admin.db.execute(sql`drop trigger reject_variant_write on public.billing_event_conflicts;
        drop function commerce_fixture.reject_variant_write()`)
    }
  })

  // 4. The full worker lifecycle on a size-one pool: claim → lookup → settle → complete.
  const settleBuyer = await newBuyer('settle')
  const settleCheckout = await admit(settleBuyer)
  await dispatch(settleCheckout)
  await t.test('worker settles a dispatched zero-tax capture through the full lifecycle', async () => {
    const receipt = await ingressCapture(`cap-${settleCheckout}`, settleCheckout, 10)
    assert.equal(receipt.status, 'recorded')
    const receiptId = recordedEventId(receipt)
    // Distinct claimed vs. committed processing: the claim commits its own fence first.
    const [claimed] = await claim()
    assert.equal(claimed.webhookEventId, receiptId)
    assert.equal(claimed.attempt, 1)
    const beforeApply = await lookup(workerStore, claimed)
    assert.equal(beforeApply.outcome, 'ready')
    if (beforeApply.outcome !== 'ready') throw new Error('unreachable')
    assert.deepEqual(beforeApply.command, {
      type: 'payment.captured', merchantAccountId: merchant.id, providerEventId: `cap-${settleCheckout}`,
    })
    // Return the claim untouched (the lease stays live) and let the worker reprocess.
    const batch = await worker.processBatch()
    // The earlier claim is still leased; the worker claims nothing until expiry.
    assert.equal(batch.claimed, 0)
    await expireLease(claimed.webhookEventId)
    const processed = await worker.processBatch()
    assert.equal(processed.claimed, 1)
    assert.equal(processed.completed, 1, 'the settled application must complete delivery')
    assert.equal(processed.results[0].reason, 'settled')

    const payment = await paymentRow(settleCheckout)
    assert.equal(payment.status, 'settled')
    assert.equal(payment.total_minor, price.amount_minor)
    const counts = await storedCounts(settleCheckout, settleBuyer.account.id)
    assert.deepEqual(counts, { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
    const finalReceipt = await receiptRow(receiptId)
    assert.equal(finalReceipt.processing_state, 'processed')
    assert.equal(finalReceipt.payment_id, payment.id)
    const queue = await queueRow(receiptId)
    assert.equal(queue.state, 'delivered')
    assert.equal(queue.claim_txid, null)

    // The settled grant is visible through the store's pass read.
    const pass = await store.readPassStatus(actor(settleBuyer), context())
    assert.equal(pass.status, 'effective')
    assert.equal(pass.pendingCheckout, false)

    // A repeated batch claims nothing: terminal retention with no re-drive.
    assert.equal((await worker.processBatch()).claimed, 0)

    // A second capture event for the same provider transaction is an inert duplicate
    // delivery (B2/B4): existing payment, no second grant, ignored disposition.
    const second = await ingressCapture(`cap2-${settleCheckout}`, settleCheckout, 12)
    assert.equal(second.status, 'recorded')
    const secondBatch = await worker.processBatch()
    assert.equal(secondBatch.completed, 1)
    assert.equal(secondBatch.results[0].reason, 'ignored')
    assert.deepEqual(await storedCounts(settleCheckout, settleBuyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
  })

  // 5. Crash between committed application and completion: terminal recovery with zero
  //    repeated financial effects.
  const crashBuyer = await newBuyer('crash')
  const crashCheckout = await admit(crashBuyer)
  await dispatch(crashCheckout)
  await t.test('crash after committed application self-heals through the terminal lookup', async () => {
    const receipt = await ingressCapture(`cap-${crashCheckout}`, crashCheckout, 15)
    const receiptId = recordedEventId(receipt)
    const [claimed] = await claim()
    // The worker "crashes" after the application commits: apply manually, never complete.
    const applied = await workerStore.settleVerifiedEvent(context(), {
      merchantAccountId: merchant.id, providerEventId: `cap-${crashCheckout}`,
      expectedPaymentId: null, deliveryAttempt: claimed.attempt,
    })
    assert.equal(applied.status, 'settled')
    await expireLease(claimed.webhookEventId)
    const batch = await worker.processBatch()
    assert.equal(batch.claimed, 1)
    assert.equal(batch.completed, 1, 'the committed terminal application must complete delivery')
    assert.equal(batch.results[0].reason, 'processed')
    const counts = await storedCounts(crashCheckout, crashBuyer.account.id)
    assert.deepEqual(counts, { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
    const queue = await queueRow(receiptId)
    assert.equal(queue.state, 'delivered')
  })

  // 6. Application success followed by completion failure: the lost fence recovers.
  const lostBuyer = await newBuyer('lostfence')
  const lostCheckout = await admit(lostBuyer)
  await dispatch(lostCheckout)
  await t.test('application success followed by completion failure recovers through the terminal path', async () => {
    const receipt = await ingressCapture(`cap-${lostCheckout}`, lostCheckout, 20)
    const [claimed] = await claim()
    const applied = await workerStore.settleVerifiedEvent(context(), {
      merchantAccountId: merchant.id, providerEventId: `cap-${lostCheckout}`,
      expectedPaymentId: null, deliveryAttempt: claimed.attempt,
    })
    assert.equal(applied.status, 'settled')
    await expireLease(claimed.webhookEventId)
    // The stale attempt loses: completion before the new claim cannot succeed.
    const completion = await workerStore.completeBillingOutbox(context(), claimed.webhookEventId, claimed.attempt)
    assert.equal(completion.status, 'lost')
    const failure = await workerStore.failBillingOutbox(context(), claimed.webhookEventId, claimed.attempt)
    assert.equal(failure.status, 'lost')
    // The reclaimed fence completes through the worker with zero repeated effects.
    const batch = await worker.processBatch()
    assert.equal(batch.completed, 1)
    assert.deepEqual(await storedCounts(lostCheckout, lostBuyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
  })

  // 7. Lease fencing: expired leases lose, wrong attempts lose, not_ready holds.
  const fenceBuyer = await newBuyer('fence')
  const fenceCheckout = await admit(fenceBuyer)
  await dispatch(fenceCheckout)
  await t.test('expired and stale lease fences lose; a live fence sees not_ready before application', async () => {
    const receipt = await ingressCapture(`cap-${fenceCheckout}`, fenceCheckout, 25)
    const receiptId = recordedEventId(receipt)
    const [first] = await claim()
    await expireLease(first.webhookEventId)
    const [second] = await claim()
    assert.equal(second.webhookEventId, receiptId)
    assert.equal(second.attempt, 2)
    // The stale fence loses on every completion and failure call.
    assert.equal((await workerStore.completeBillingOutbox(context(), receiptId, 1)).status, 'lost')
    assert.equal((await workerStore.failBillingOutbox(context(), receiptId, 1)).status, 'lost')
    // A live fence with no committed application completes as not_ready.
    assert.equal((await workerStore.completeBillingOutbox(context(), receiptId, 2)).status, 'not_ready')
    // A fenced failure schedules the bounded backoff.
    const failed = await workerStore.failBillingOutbox(context(), receiptId, 2)
    assert.equal(failed.status, 'retrying')
    const queue = await queueRow(receiptId)
    assert.equal(queue.state, 'pending')
    assert.equal(queue.attempts, 2)
    assert.equal(queue.failure_code, 'delivery_failed')
    const { rows: [delayed] } = await admin.db.execute<{ delayed: boolean }>(sql`
      select available_at > clock_timestamp() as delayed from public.billing_outbox_events
      where webhook_event_id = ${receiptId}`)
    assert.equal(delayed.delayed, true)
    const r = await receiptRow(receiptId)
    assert.equal(r.processing_state, 'received')
    assert.equal(r.attempts, 0)
    // Invalid fences and bounds reject invalid_request before SQL.
    await assert.rejects(() => workerStore.claimBillingOutbox(context(), 0), hasStatus('invalid_request'))
    await assert.rejects(() => workerStore.readClaimedBillingEvent(context(), receiptId, 11), hasStatus('invalid_request'))
    await assert.rejects(() => workerStore.readBillingObligations(context(), 101), hasStatus('invalid_request'))
  })

  // 8. Bounded retry termination: checkout-unresolved refund deferrals dead-letter onto
  //    the obligation surface (out-of-order refund before capture).
  const retryBuyer = await newBuyer('retry')
  const retryCheckout = await admit(retryBuyer)
  await dispatch(retryCheckout)
  await t.test('a refund before capture retries bounded then dead-letters as an obligation', async () => {
    const receipt = await ingressKind(`ref-${retryCheckout}`, retryCheckout, 'refund', 30, '400')
    const receiptId = recordedEventId(receipt)
    for (let iteration = 1; iteration <= 10; iteration++) {
      const batch = await worker.processBatch()
      assert.equal(batch.claimed, 1)
      assert.equal(batch.results[0].status, iteration === 10 ? 'dead' : 'retrying')
      if (iteration < 10) {
        const queue = await queueRow(receiptId)
        assert.equal(queue.state, 'pending')
        assert.equal(queue.attempts, iteration)
        await makeAvailable(receiptId)
      }
    }
    const queue = await queueRow(receiptId)
    assert.equal(queue.state, 'dead')
    assert.equal(queue.attempts, 10)
    assert.equal(queue.failure_code, 'delivery_failed')
    const r = await receiptRow(receiptId)
    assert.equal(r.processing_state, 'received')
    assert.equal(r.last_error_code, 'checkout_unresolved')
    assert.equal((await worker.processBatch()).claimed, 0)

    // Out-of-order recovery: the capture settles, then the dead refund surfaces only
    // through the obligation read (monitored disposition — no automatic re-drive).
    const capture = await ingressCapture(`cap-${retryCheckout}`, retryCheckout, 32)
    const settled = await worker.processBatch()
    assert.equal(settled.completed, 1)
    assert.deepEqual(await storedCounts(retryCheckout, retryBuyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
    const obligations = await store.readBillingObligations(context(), 100)
    const deadDelivery = obligations.find((item) => item.kind === 'delivery' && item.recordId === receiptId)
    assert.ok(deadDelivery)
    assert.equal(deadDelivery.reason, 'delivery_failed')
    const openReceipt = obligations.find((item) => item.kind === 'receipt' && item.recordId === receiptId)
    assert.ok(openReceipt)
    assert.equal(openReceipt.reason, 'checkout_unresolved')
    // The settled capture's receipt is terminal and not an obligation.
    assert.equal(obligations.some((item) => item.kind === 'receipt' && item.recordId === capture.eventId), false)
  })

  // 9. Paused activation commits requires_resolution; the monitored re-drive settles it.
  const pausedBuyer = await newBuyer('paused')
  const pausedCheckout = await admit(pausedBuyer)
  await dispatch(pausedCheckout)
  await t.test('paused activation commits a requires_resolution obligation and the re-drive settles it', async () => {
    await admin.db.execute(sql`update commerce_fixture.environment_controls
      set state = 'paused' where environment = 'test' and key = 'pass_activation'`)
    const receipt = await ingressCapture(`cap-${pausedCheckout}`, pausedCheckout, 40)
    const receiptId = recordedEventId(receipt)
    const batch = await worker.processBatch()
    assert.equal(batch.completed, 1)
    assert.equal(batch.results[0].reason, 'requires_resolution')
    const payment = await paymentRow(pausedCheckout)
    assert.equal(payment.status, 'requires_resolution')
    const counts = await storedCounts(pausedCheckout, pausedBuyer.account.id)
    assert.deepEqual(counts, { state: 'pending', payments: 1, grants: 0, ledger: 0 })
    const r = await receiptRow(receiptId)
    assert.equal(r.processing_state, 'processed')
    assert.equal(r.payment_id, payment.id)
    assert.equal((await queueRow(receiptId)).state, 'delivered')
    const obligations = await store.readBillingObligations(context(), 100)
    const obligation = obligations.find((item) => item.kind === 'payment' && item.recordId === payment.id)
    assert.ok(obligation)
    assert.equal(obligation.reason, 'requires_resolution')

    // The monitored re-drive: resume the controls and re-settle the bound payment.
    await admin.db.execute(sql`update commerce_fixture.environment_controls
      set state = 'running' where environment = 'test' and key = 'pass_activation'`)
    const redrive = await workerStore.settleVerifiedEvent(context(), {
      merchantAccountId: merchant.id, providerEventId: `cap-${pausedCheckout}`,
      expectedPaymentId: payment.id, deliveryAttempt: null,
    })
    assert.equal(redrive.status, 'settled')
    assert.equal(redrive.paymentId, payment.id)
    assert.ok(redrive.grantId)
    assert.equal(redrive.checkoutState, 'resolved')
    assert.deepEqual(await storedCounts(pausedCheckout, pausedBuyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
    // The re-drive cannot authorize a foreign payment hint.
    await assert.rejects(() => workerStore.settleVerifiedEvent(context(), {
      merchantAccountId: merchant.id, providerEventId: `cap-${pausedCheckout}`,
      expectedPaymentId: randomUUID(), deliveryAttempt: null,
    }), hasStatus('conflict'))
    // The obligation cleared.
    const after = await store.readBillingObligations(context(), 100)
    assert.equal(after.some((item) => item.kind === 'payment' && item.recordId === payment.id), false)
  })

  // 10. Cumulative refunds: partial, equal no-op, full, over-refund and currency mismatch.
  const refundBuyer = await newBuyer('refund')
  const refundCheckout = await admit(refundBuyer)
  await dispatch(refundCheckout)
  await t.test('cumulative refunds apply monotonic totals with fail-closed quarantine', async () => {
    await ingressCapture(`cap-${refundCheckout}`, refundCheckout, 50)
    assert.equal((await worker.processBatch()).completed, 1)
    let payment = await paymentRow(refundCheckout)
    assert.equal(payment.status, 'settled')
    assert.equal(payment.refund_minor, '0')

    // Partial: the cumulative total moves the refund state, status unchanged.
    await ingressKind(`ref-p-${refundCheckout}`, refundCheckout, 'refund', 52, '400')
    let batch = await worker.processBatch()
    assert.equal(batch.completed, 1)
    assert.equal(batch.results[0].reason, 'processed')
    payment = await paymentRow(refundCheckout)
    assert.equal(payment.refund_minor, '400')
    assert.equal(payment.status, 'settled')

    // A newer equal total is a no-op (ignored, monotonic guard).
    await ingressKind(`ref-e-${refundCheckout}`, refundCheckout, 'refund', 53, '400')
    batch = await worker.processBatch()
    assert.equal(batch.results[0].reason, 'ignored')
    payment = await paymentRow(refundCheckout)
    assert.equal(payment.refund_minor, '400')

    // A stale (older-timestamped) larger total never reverses the record (B4).
    await ingressKind(`ref-s-${refundCheckout}`, refundCheckout, 'refund', 45, '900')
    batch = await worker.processBatch()
    assert.equal(batch.results[0].reason, 'ignored')
    assert.equal((await paymentRow(refundCheckout)).refund_minor, '400')

    // An over-refund total quarantines with zero payment mutation.
    await ingressKind(`ref-o-${refundCheckout}`, refundCheckout, 'refund', 55, '1001')
    batch = await worker.processBatch()
    assert.equal(batch.results[0].reason, 'financial_conflict')
    payment = await paymentRow(refundCheckout)
    assert.equal(payment.refund_minor, '400')
    assert.equal(payment.status, 'settled')
    const quarantined = await receiptRow((await admin.db.execute<{ id: string }>(sql`
      select id from public.webhook_events where provider_event_id = ${`ref-o-${refundCheckout}`}`)).rows[0].id)
    assert.equal(quarantined.processing_state, 'quarantined')

    // A currency-mismatched refund fact quarantines at application (fail-closed),
    // while the payment is still in a non-terminal mutable state.
    await ingressKind(`ref-c-${refundCheckout}`, refundCheckout, 'refund', 56, '400', 'USD')
    batch = await worker.processBatch()
    assert.equal(batch.results[0].reason, 'financial_conflict')
    assert.equal((await paymentRow(refundCheckout)).status, 'settled')

    // A full cumulative refund is terminal: status refunded and the checkout resolved.
    await ingressKind(`ref-f-${refundCheckout}`, refundCheckout, 'refund', 57, String(price.amount_minor))
    batch = await worker.processBatch()
    assert.equal(batch.results[0].reason, 'processed')
    payment = await paymentRow(refundCheckout)
    assert.equal(payment.refund_minor, String(price.amount_minor))
    assert.equal(payment.status, 'refunded')
    assert.equal((await storedCounts(refundCheckout, refundBuyer.account.id)).state, 'resolved')

    // Applying with wrapper arguments that disagree with the immutable stored facts
    // rejects invalid_request with no state change.
    const storedRefund = (await admin.db.execute<{ id: string }>(sql`
      select id from public.webhook_events where provider_event_id = ${`ref-p-${refundCheckout}`}`)).rows[0].id
    await assert.rejects(() => workerStore.applyVerifiedRefundState(context(), {
      merchantAccountId: merchant.id, providerEventId: `ref-p-${refundCheckout}`,
      refundAmountMinor: '400', currency: 'CAD', providerUpdatedAt: atMinute(52),
      caseRef: `wrong-case-${suffix}`, deliveryAttempt: 1,
    }), hasStatus('invalid_request'))
    assert.equal((await receiptRow(storedRefund)).processing_state, 'processed')
    await assert.rejects(() => workerStore.applyVerifiedRefundState(context(), {
      merchantAccountId: merchant.id, providerEventId: `ref-p-${refundCheckout}`,
      refundAmountMinor: '9223372036854775808', currency: 'CAD', providerUpdatedAt: atMinute(52),
      caseRef: `case-ref-p-${refundCheckout}`, deliveryAttempt: 1,
    }), hasStatus('invalid_request'), 'billing store rejects bigint overflow before SQL')
  })

  // 11. Lossless money and timestamp bindings, including above the safe-integer range.
  const losslessBuyer = await newBuyer('lossless')
  const losslessCheckout = await admit(losslessBuyer)
  await dispatch(losslessCheckout)
  await t.test('the lookup binds money and timestamps losslessly through canonical text', async () => {
    await ingressCapture(`cap-${losslessCheckout}`, losslessCheckout, 60)
    assert.equal((await worker.processBatch()).completed, 1)
    // A stored cumulative total above the safe-integer range is carried as exact text —
    // never converted through a JavaScript Number (a Number round trip would round it).
    const aboveSafeRange = '9007199254740993'
    await ingressKind(`ref-big-${losslessCheckout}`, losslessCheckout, 'refund', 62, aboveSafeRange)
    const [claimed] = await claim()
    const looked = await lookup(workerStore, claimed)
    assert.equal(looked.outcome, 'ready')
    if (looked.outcome !== 'ready') throw new Error('unreachable')
    assert.equal(looked.command.type, 'payment.refunded')
    if (looked.command.type !== 'payment.refunded') throw new Error('unreachable')
    assert.equal(looked.command.refundAmountMinor, aboveSafeRange, 'the stored cumulative total must bind losslessly')
    assert.equal(looked.command.providerUpdatedAt, atMinute(62))
    assert.equal(looked.command.refundCurrency, 'CAD')
    assert.equal(looked.command.caseRef, `case-ref-big-${losslessCheckout}`)
    // Release the manual claim so the worker processes the stored total: the SQL
    // quarantines the impossible amount with zero payment mutation (verified above the
    // safe range end-to-end).
    await expireLease(claimed.webhookEventId)
    const batch = await worker.processBatch()
    assert.equal(batch.claimed, 1)
    assert.equal(batch.results[0].reason, 'financial_conflict')
    assert.equal((await paymentRow(losslessCheckout)).refund_minor, '0')
  })

  // 12. Dispute projection: opened, lost and the durable won-dispute deferral.
  const disputeBuyer = await newBuyer('dispute')
  const disputeCheckout = await admit(disputeBuyer)
  await dispatch(disputeCheckout)
  await t.test('disputes record opened and lost; won defers durably without consuming attempts', async () => {
    await ingressCapture(`cap-${disputeCheckout}`, disputeCheckout, 70)
    assert.equal((await worker.processBatch()).completed, 1)

    await ingressKind(`dis-o-${disputeCheckout}`, disputeCheckout, 'opened', 72)
    let batch = await worker.processBatch()
    assert.equal(batch.results[0].reason, 'processed')
    let payment = await paymentRow(disputeCheckout)
    assert.equal(payment.status, 'disputed')

    // dispute.won: the 13.1 restoration authority is unavailable — the committed
    // authority_unavailable deferral preserves the receipt, obligation and lease budget.
    await ingressKind(`dis-w-${disputeCheckout}`, disputeCheckout, 'won', 74)
    batch = await worker.processBatch()
    assert.equal(batch.claimed, 1)
    assert.equal(batch.deferred, 1, 'the won dispute must defer without acknowledgment')
    assert.equal(batch.completed, 0, 'a deferred won dispute must not complete delivery')
    assert.equal(batch.retrying, 0, 'a deferred won dispute must not schedule a retry')
    assert.equal(batch.dead, 0, 'a deferred won dispute must not dead-letter')
    const wonReceiptId = (await admin.db.execute<{ id: string }>(sql`
      select id from public.webhook_events where provider_event_id = ${`dis-w-${disputeCheckout}`}`)).rows[0].id
    const wonReceipt = await receiptRow(wonReceiptId)
    assert.equal(wonReceipt.processing_state, 'received')
    assert.equal(wonReceipt.last_error_code, 'authority_unavailable')
    const wonQueue = await queueRow(wonReceiptId)
    assert.equal(wonQueue.state, 'pending')
    assert.equal(wonQueue.lease_until, null)
    assert.equal(wonQueue.claim_txid, null)
    assert.equal(wonQueue.failure_code, null)
    assert.equal(wonQueue.attempts, 1)
    // The payment, grant and ledger are untouched; the obligation carries the reason.
    payment = await paymentRow(disputeCheckout)
    assert.equal(payment.status, 'disputed')
    assert.deepEqual(await storedCounts(disputeCheckout, disputeBuyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
    const obligations = await store.readBillingObligations(context(), 100)
    const deferred = obligations.find((item) => item.kind === 'receipt' && item.recordId === wonReceiptId)
    assert.ok(deferred)
    assert.equal(deferred.reason, 'authority_unavailable')
    // Repeated claims never pick the deferred row up — not even at the attempt bound.
    assert.equal((await worker.processBatch()).claimed, 0)
    await setQueueAttempts(wonReceiptId, 10)
    assert.equal((await claim()).length, 0)
    const stillPending = await queueRow(wonReceiptId)
    assert.equal(stillPending.state, 'pending')
    assert.equal(stillPending.attempts, 10)

    // dispute.lost on a separate settled payment is the terminal loss projection.
    const lostBuyer = await newBuyer('lost')
    const lostCheckout = await admit(lostBuyer)
    await dispatch(lostCheckout)
    await ingressCapture(`cap-${lostCheckout}`, lostCheckout, 80)
    assert.equal((await worker.processBatch()).completed, 1)
    await ingressKind(`dis-l-${lostCheckout}`, lostCheckout, 'lost', 82)
    batch = await worker.processBatch()
    assert.equal(batch.results[0].reason, 'processed')
    const lostPayment = await paymentRow(lostCheckout)
    assert.equal(lostPayment.status, 'refunded')
    assert.equal(lostPayment.refund_minor, String(price.amount_minor))

    // A win before its capture (no payment yet) defers under the same rule.
    const earlyBuyer = await newBuyer('early')
    const earlyCheckout = await admit(earlyBuyer)
    await dispatch(earlyCheckout)
    await ingressKind(`dis-early-${earlyCheckout}`, earlyCheckout, 'won', 84)
    batch = await worker.processBatch()
    assert.equal(batch.deferred, 1)
    assert.equal((await storedCounts(earlyCheckout, earlyBuyer.account.id)).payments, 0)
  })

  await t.test('a live failure call cannot move a deferred won dispute at attempts 1 or 10', async () => {
    for (const attempt of [1, 10]) {
      const receipt = await ingressKind(`deferred-fail-${attempt}-${suffix}`, disputeCheckout, 'won', 85)
      assert.ok(receipt.eventId)
      const eventId = receipt.eventId
      if (attempt > 1) await setQueueAttempts(eventId, attempt - 1)
      assert.deepEqual((await claim()).map((work) => [work.webhookEventId, work.attempt]), [[eventId, attempt]])

      // Normal application releases the lease. Keep the actual committed claim
      // and seed only the deferral reason in the owner fixture to exercise the
      // independent guard rather than receiving 'lost' from an expired lease.
      await admin.db.execute(sql`update public.webhook_events set attempts = ${attempt},
        last_error_code = 'authority_unavailable' where id = ${eventId}`)
      assert.deepEqual((await admin.db.execute(sql`select commerce_access.billing_live_lease(q, ${attempt}) as live
        from public.billing_outbox_events q where q.webhook_event_id = ${eventId}`)).rows, [{ live: true }])
      const evidence = () => admin.db.execute(sql`select to_jsonb(e) as receipt, to_jsonb(q) as delivery
        from public.webhook_events e join public.billing_outbox_events q on q.webhook_event_id = e.id
        where e.id = ${eventId}`)
      const before = (await evidence()).rows
      const { rows } = await commerceDb1.execute(sql`select commerce_access.fail_billing_outbox(
        'test'::public.governance_environment, ${eventId}::uuid, ${attempt}::integer) as outcome`)
      assert.deepEqual(rows, [{ outcome: 'lost' }], 'live failure cannot reschedule a deferred won dispute')
      assert.deepEqual((await evidence()).rows, before)
      assert.ok((await store.readBillingObligations(context(), 100)).some((item) =>
        item.kind === 'receipt' && item.recordId === eventId && item.reason === 'authority_unavailable'))
    }
  })

  // 13. Malformed stored facts: the lookup fails closed through the worker.
  await t.test('malformed stored facts fail closed without a guessed command', async () => {
    const eventId = randomUUID()
    await admin.db.execute(sql`insert into public.webhook_events (id, merchant_account_id, provider_event_id,
        event_type, provider_transaction_ref, occurred_at, received_at, processing_state, attempts, payload_digest)
      values (${eventId}, ${merchant.id}, ${`malformed-${suffix}`}, 'payment.refunded', ${`txn-malformed-${suffix}`},
        '2026-03-01T00:00:00Z'::timestamptz, clock_timestamp(), 'received', 0, decode(${digestHex(`malformed-${suffix}`)}, 'hex'))`)
    await admin.db.execute(sql`insert into public.billing_event_facts values (${eventId},
      ${JSON.stringify({ refund_amount_minor: '400', currency: 'CAD', case_ref: 'case-x',
        provider_updated_at: atMinute(90) })}::jsonb)`)
    await admin.db.execute(sql`insert into public.billing_outbox_events
      (webhook_event_id, state, attempts, available_at, created_at)
      values (${eventId}, 'pending', 0, clock_timestamp() - interval '1 second', clock_timestamp())`)
    const batch = await worker.processBatch()
    assert.equal(batch.claimed, 1)
    assert.equal(batch.retrying, 1)
    assert.equal(batch.results[0].reason, 'authority_unavailable')
    const receipt = await receiptRow(eventId)
    assert.equal(receipt.processing_state, 'received')
    assert.equal(receipt.attempts, 0)
    // Cleanup: the exhaustion sweep dead-letters the attempts=10 row during the next
    // claim (§3.1: the sweep expires exhausted pending rows instead of claiming them).
    await setQueueAttempts(eventId, 10)
    const final = await worker.processBatch()
    assert.equal(final.claimed, 0)
    const deadQueue = await queueRow(eventId)
    assert.equal(deadQueue.state, 'dead')
    assert.equal(deadQueue.attempts, 10)
    assert.equal(deadQueue.failure_code, 'delivery_failed')
    const deadObligation = (await store.readBillingObligations(context(), 100))
      .find((item) => item.kind === 'delivery' && item.recordId === eventId)
    assert.ok(deadObligation)
    assert.equal(deadObligation.reason, 'delivery_failed')
  })

  // 13b. Malformed lookup rows fail closed before releasing any protected field (the
  // entrypoints effective_pass discipline applied to the claimed-receipt lookup).
  await t.test('malformed billing lookup results fail closed before releasing fields', async () => {
    const signature = 'commerce_access.read_claimed_billing_event(public.governance_environment, uuid, integer)'
    const { rows: [{ definition }] } = await admin.db.execute<{ definition: string }>(sql`
      select pg_get_functiondef(${signature}::regprocedure) as definition
    `)
    const header = definition.slice(0, definition.indexOf('AS $function$'))
    assert.ok(header.startsWith('CREATE OR REPLACE FUNCTION') && header.includes('SECURITY DEFINER'))
    // SQL function definitions cannot bind protocol parameters: the merchant reference
    // is an inlined constant from this test (a random UUID), never caller input.
    const merchantRef = randomUUID()
    const cases = [
      ['lost outcome carrying command fields', sql`select 'lost'::text, null::text,
        ${sql.raw(`'${merchantRef}'::uuid, 'event-ref'`)}, 'payment.captured', null::bigint, null::char(3), null::text, null::text`],
      ['terminal outcome carrying a command', sql`select 'terminal'::text, 'processed'::text,
        ${sql.raw(`'${merchantRef}'::uuid, 'event-ref'`)}, 'payment.captured', null::bigint, null::char(3), null::text, null::text`],
      ['ready capture carrying refund money', sql`select 'ready'::text, null::text,
        ${sql.raw(`'${merchantRef}'::uuid, 'event-ref'`)}, 'payment.captured', 400::bigint, 'CAD'::char(3), 'case-ref',
        '2026-03-01T00:00:00.000000Z'::text`],
      ['ready refund without money', sql`select 'ready'::text, null::text,
        ${sql.raw(`'${merchantRef}'::uuid, 'event-ref'`)}, 'payment.refunded', null::bigint, 'CAD'::char(3), 'case-ref',
        '2026-03-01T00:00:00.000000Z'::text`],
      ['ready refund with a non-currency code', sql`select 'ready'::text, null::text,
        ${sql.raw(`'${merchantRef}'::uuid, 'event-ref'`)}, 'payment.refunded', 400::bigint, 'cad'::char(3), 'case-ref',
        '2026-03-01T00:00:00.000000Z'::text`],
      ['ready refund carrying a terminal disposition', sql`select 'ready'::text, 'processed'::text,
        ${sql.raw(`'${merchantRef}'::uuid, 'event-ref'`)}, 'payment.refunded', 400::bigint, 'CAD'::char(3), 'case-ref',
        '2026-03-01T00:00:00.000000Z'::text`],
      ['ready dispute carrying a terminal disposition', sql`select 'ready'::text, 'ignored'::text,
        ${sql.raw(`'${merchantRef}'::uuid, 'event-ref'`)}, 'dispute.won', null::bigint, null::char(3), 'case-ref',
        '2026-03-01T00:00:00.000000Z'::text`],
      ['ready dispute carrying refund money', sql`select 'ready'::text, null::text,
        ${sql.raw(`'${merchantRef}'::uuid, 'event-ref'`)}, 'dispute.won', 400::bigint, 'CAD'::char(3), 'case-ref',
        '2026-03-01T00:00:00.000000Z'::text`],
      ['ready with an unknown event class', sql`select 'ready'::text, null::text,
        ${sql.raw(`'${merchantRef}'::uuid, 'event-ref'`)}, 'payment.reversed', null::bigint, null::char(3), null::text, null::text`],
      ['ready with a microsecond-truncated instant', sql`select 'ready'::text, null::text,
        ${sql.raw(`'${merchantRef}'::uuid, 'event-ref'`)}, 'dispute.won', null::bigint, null::char(3), 'case-ref',
        '2026-03-01T00:00:00Z'::text`],
      ['unknown outcome', sql`select 'constructor'::text, null::text, null::uuid, null::text,
        null::text, null::bigint, null::char(3), null::text, null::text`],
      ['no outcome row', sql`select 'lost'::text, null::text, null::uuid, null::text,
        null::text, null::bigint, null::char(3), null::text, null::text where false`],
      ['multiple outcome rows', sql`select 'lost'::text, null::text, null::uuid, null::text,
        null::text, null::bigint, null::char(3), null::text, null::text from generate_series(1, 2)`],
    ] as const
    try {
      for (const [name, body] of cases) {
        await admin.db.execute(sql`${sql.raw(header.replace('LANGUAGE plpgsql', 'LANGUAGE sql'))}
          as $fixture$ ${body} $fixture$`)
        await assert.rejects(
          workerStore.readClaimedBillingEvent(context(), randomUUID(), 1),
          hasStatus('commerce_unavailable'), name)
      }
    } finally {
      await admin.db.execute(sql.raw(definition))
    }
    // The restored lookup still serves the live typed not_found answer.
    assert.equal((await workerStore.readClaimedBillingEvent(context(), randomUUID(), 1)).outcome, 'not_found')
  })

  // 14. Dispatch evidence: write-ahead ordering, duplicate idempotence and the fail-closed
  //     reset (Topic 12.3's entry point; the 6.6 resolution states stay enforced).
  await t.test('dispatch evidence transitions enforce the approved state machine', async () => {
    const dispatchBuyer = await newBuyer('dispatch2')
    const dispatchCheckout = await admit(dispatchBuyer)
    // not_dispatched → dispatch_started_uncertain → dispatched (write-ahead order).
    await dispatch(dispatchCheckout)
    // A repeated dispatched transition with the same reference is idempotent.
    const duplicate = await store.recordDispatchTransition(context(), {
      checkoutId: dispatchCheckout, targetState: 'dispatched', providerCheckoutRef: dispatchRef(dispatchCheckout),
    })
    assert.equal(duplicate.status, 'duplicate')
    assert.equal(duplicate.dispatchState, 'dispatched')
    // No verified non-creation evidence writer exists (7.8): the reset fails closed.
    const reset = await store.recordDispatchTransition(context(), {
      checkoutId: dispatchCheckout, targetState: 'not_dispatched', providerCheckoutRef: null,
    })
    assert.equal(reset.status, 'provider_unavailable')
    assert.equal(reset.dispatchState, 'dispatched')
    // A dispatched reference mismatch rejects checkout_unresolved.
    const mismatch = await store.recordDispatchTransition(context(), {
      checkoutId: dispatchCheckout, targetState: 'dispatched', providerCheckoutRef: 'other-reference',
    })
    assert.equal(mismatch.status, 'checkout_unresolved')

    // The committed not_dispatched evidence permits unfulfilled only after expiry.
    // Topic 12.3 §3.3 (checkpoint 12.3.2): the quote window is frozen at
    // admission, so the premature denial runs against a live row and the
    // expired resolution against an owner-inserted row with a passed window.
    const expireBuyer = await newBuyer('expire')
    const liveCheckout = await admit(expireBuyer)
    const premature = await store.recordDispatchTransition(context(), {
      checkoutId: liveCheckout, targetState: 'not_dispatched', providerCheckoutRef: null,
    })
    assert.equal(premature.status, 'checkout_unresolved')
    const expireCheckout = await insertExpiredCheckout(expireBuyer, new Date(Date.now() - 1_000))
    const unfulfilled = await store.recordDispatchTransition(context(), {
      checkoutId: expireCheckout, targetState: 'not_dispatched', providerCheckoutRef: null,
    })
    assert.equal(unfulfilled.status, 'unfulfilled')
    assert.equal(unfulfilled.dispatchState, 'not_dispatched')
    const counts = await storedCounts(expireCheckout, expireBuyer.account.id)
    assert.equal(counts.state, 'unfulfilled')
  })

  // 15. The reconciliation reads stay internal and scoped.
  await t.test('the ledger comparison read serves the internal reconciliation surface', async () => {
    const { rows: [bounds] } = await admin.db.execute<{
      first_received_at: string | null
      last_received_at: string | null
    }>(sql`
      select min(received_at)::text as first_received_at, max(received_at)::text as last_received_at
      from (
        select e.received_at
        from public.webhook_events e
        join public.payment_merchant_accounts m on m.id = e.merchant_account_id
        where m.environment = 'test'
        union all
        select o.received_at
        from commerce_access.provider_ingress_observations o
        where o.environment = 'test'
      ) fixture_evidence
    `)
    assert.equal(typeof bounds?.first_received_at, 'string')
    assert.equal(typeof bounds?.last_received_at, 'string')
    const firstReceivedAt = new Date(bounds.first_received_at!)
    const lastReceivedAt = new Date(bounds.last_received_at!)
    assert.equal(Number.isFinite(firstReceivedAt.getTime()), true)
    assert.equal(Number.isFinite(lastReceivedAt.getTime()), true)

    const comparison = await store.readLedgerComparison(context(), firstReceivedAt)
    assert.ok(Array.isArray(comparison))
    const captureRow = comparison.find((row) => row.providerEventId === `cap-${settleCheckout}`)
    assert.ok(captureRow)
    assert.equal(captureRow.eventType, 'payment.captured')
    assert.equal(captureRow.disposition, 'settled')
    assert.equal(captureRow.merchantAccountId, merchant.id)
    assert.ok(captureRow.paymentId)
    const refundRow = comparison.find((row) => row.providerEventId === `ref-f-${refundCheckout}`)
    assert.ok(refundRow)
    assert.equal(refundRow.eventType, 'payment.refunded')
    assert.equal(refundRow.disposition, 'refunded')

    // The persisted capture timestamp exercises the inclusive SQL boundary at full PG precision.
    const equality = await admin.db.execute(sql`
      select exact_boundary.event_id
      from commerce_access.read_ledger_comparison(
        'test',
        (select received_at from public.webhook_events
          where merchant_account_id = ${merchant.id}
            and provider_event_id = ${`cap-${settleCheckout}`})
      ) exact_boundary
      where exact_boundary.provider_event_id = ${`cap-${settleCheckout}`}
    `)
    assert.equal(equality.rows.length, 1, 'since equal to received_at includes the persisted event')

    // A bound one millisecond past the latest persisted timestamp excludes every fixture row.
    const none = await store.readLedgerComparison(context(), new Date(lastReceivedAt.getTime() + 1))
    assert.equal(none.length, 0)
    await assert.rejects(() => store.readLedgerComparison(context(), new Date('invalid')),
      hasStatus('invalid_request'))
  })

  // 16. Scoped settlement denials and the deadline discipline.
  await t.test('scoped denies: foreign merchants, foreign receipts and aborted deadlines fail closed', async () => {
    await assert.rejects(() => workerStore.settleVerifiedEvent(context(), {
      merchantAccountId: randomUUID(), providerEventId: `cap-${settleCheckout}`,
      expectedPaymentId: null, deliveryAttempt: null,
    }), hasStatus('not_found'))
    await assert.rejects(() => workerStore.settleVerifiedEvent(context(), {
      merchantAccountId: merchant.id, providerEventId: `missing-${suffix}`,
      expectedPaymentId: null, deliveryAttempt: null,
    }), hasStatus('not_found'))
    // A conflict variant id is not a receipt: a malformed uuid rejects invalid_request
    // before SQL, and a well-formed foreign uuid returns not_found.
    await assert.rejects(() => workerStore.readClaimedBillingEvent(context(), 'not-a-uuid', 1),
      hasStatus('invalid_request'))
    const lookupNotFound = await workerStore.readClaimedBillingEvent(context(), randomUUID(), 1)
    assert.equal(lookupNotFound.outcome, 'not_found')
    // An aborted deadline maps to the typed commerce_unavailable outcome (F-02 parity).
    const aborted = { deadline: Date.now() - 1, signal: AbortSignal.abort() }
    await assert.rejects(() => workerStore.claimBillingOutbox(aborted, 10), hasStatus('commerce_unavailable'))
  })
})
