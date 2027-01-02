import { migrateDatabase } from '../src/migrate.ts'
import { migrateThrough0016 } from './commerce-baseline-migrations.ts'
import { providerOperationCeilings } from '@resume-studio/config/provider-operations'
import { provisionDodoBinding } from './provider-fixture.ts'
import { createHash, randomUUID } from 'node:crypto'
import type { TestContext } from 'node:test'
import { sql } from 'drizzle-orm'
import {
  eligibilityPolicyFixture, eligibilityQualificationsFixture, syntheticMarketA,
} from '../../config/tests/eligibility-fixture.ts'
import { legalPolicyFixture, legalQualificationFixture } from '../../config/tests/legal-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../config/tests/privacy-fixture.ts'
import { deployment } from '../../auth/tests/fixtures.ts'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { readCommerceCredentials } from '@resume-studio/config/commerce-deployment'
import {
  commercePolicySchema, commerceRouteApprovalDigest, commerceRouteSchema, commerceTransitionDigest,
  sameCommercePolicyContent,
} from '@resume-studio/config/commerce-route'
import { bindGovernanceLogins } from './governance-command-fixture.ts'
import { connectDatabase } from '../src/client.ts'
import { createCommerceStore, type ClaimedBillingEvent, type ClaimedBillingWork, type CommerceStore } from '../src/commerce.ts'
import { createBillingWorker, type BillingWorker } from '../src/billing-worker.ts'
import { createGovernanceAuthorityConnection, createPublicationGovernance } from '../src/governance.ts'
import { commerceDisposableFixture } from './commerce-disposable-fixture.ts'
import {
  accounts, authIdentities, paymentMerchantAccounts, sellerProfiles, settlementRouteVersions,
} from '../src/schema.ts'
import { settings } from './settings.ts'

type Database = ReturnType<typeof connectDatabase>['db']
export type BillingTx = Parameters<Parameters<Database['transaction']>[0]>[0]

// Checkpoint 6.6.3 (Topic 6.6 §5): the shared disposable billing world for the E2E
// verification, the §4 deterministic race matrix and the billing benchmarks. It reuses
// the exact 6.6.2 store-fixture bootstrap (migration 0014 + 0015 through the real
// migrateDatabase path, the publication/bootstrap machinery, the seller/merchant/route/
// offer chain and the activation-controls fixture harness) and the proven helper set —
// one billing world, no second billing engine (§5 6.6.3 "reuse existing infrastructure").
export type BillingPerson = {
  account: { id: string }
  identity: { provider: 'clerk'; issuer: string; subject: string }
}

export type BillingWorld = {
  suffix: string
  deploymentId: string
  logins: Record<string, string>
  /** The disposable fixture's role URL builder (fixture-runtime passwords). */
  roleUrl: (login: string) => string
  admin: { db: Database; close: () => Promise<unknown> }
  observer: Database
  /** The disposable fixture's cleanup stack: composed servers close through it (FIFO with the fixture teardown). */
  closers: Array<() => Promise<unknown>>
  store: CommerceStore
  ownerStore: CommerceStore
  workerStore: CommerceStore
  governanceStore: CommerceStore
  worker: BillingWorker
  merchantId: string
  routeVersionId: string
  connect(group: 'governance' | 'bootstrap' | 'policy' | 'eligibility' | 'commerce' | 'authority' | 'identity' | 'privacy', poolMax?: number): Database
  connectOwner(poolMax?: number): Database
  openVerifier(environment?: 'test' | 'development', deploymentId?: string, extraRole?: string): Promise<Database>
  isolatedServices(): Promise<{ verifierUrl: string; commerceUrl: string; context: Pick<Parameters<typeof createCommerceStore>[1], 'issuer' | 'runtimeContext'> }>
  verifierUrl(environment?: 'test' | 'development', deploymentId?: string, extraRole?: string): Promise<string>
  businessRef: string
  upgradeProviderIngress(): Promise<void>
  createOwnerStore(): { store: CommerceStore; db: Database }
  createCommerceStore(poolMax?: number): { store: CommerceStore; db: Database }
  governanceDb: Database
  // #255: the internally-composed restricted publication gateway (governance login
  // db + authority connection), exposed so staged-key acceptance reuses the exact
  // fixture composition instead of reconstructing a drifted one.
  governance: ReturnType<typeof createPublicationGovernance>
  governanceActor(): ReturnType<typeof context> & {
    identity: BillingPerson['identity']; accountId: string; identityPolicyVersion: string; sessionExpiresAt: number
  }
  policyDb: Database
  eligibilityDb: Database
  price: { id: string; amount_minor: string; catalog_id: string }
  newMerchant(state?: 'active' | 'drain_only'): Promise<string>
  newBuyer(name: string): Promise<BillingPerson>
  attest(person: BillingPerson): Promise<void>
  accept(person: BillingPerson): Promise<void>
  admit(person: BillingPerson): Promise<string>
  publishQuoteWindow(quoteWindowMinutes: number): Promise<unknown>
  insertCheckout(person: BillingPerson, options: { expiresAt: Date; state?: 'pending' | 'resolved' | 'unfulfilled' }): Promise<string>
  seedUncertain(checkoutId: string): Promise<void>
  dispatchRef(checkoutId: string): string
  dispatch(checkoutId: string): Promise<void>
  ingressCapture(eventId: string, checkoutId: string, occurredMinute?: number, override?: Record<string, string>, merchantId?: string, txnRef?: string): ReturnType<CommerceStore['recordVerifiedEvent']>
  ingressKind(eventId: string, checkoutId: string, kind: 'refund' | 'opened' | 'won' | 'lost', minutes: number, refundAmountMinor?: string, currency?: string, txnRef?: string, caseRef?: string): ReturnType<CommerceStore['recordVerifiedEvent']>
  claim(): ReturnType<CommerceStore['claimBillingOutbox']>
  lookup(store: CommerceStore, work: { webhookEventId: string; attempt: number }): Promise<ClaimedBillingEvent>
  queueRow(webhookEventId: string): Promise<{ state: string; attempts: number; lease_until: Date | null; claim_txid: string | null; failure_code: string | null; available_at: Date }>
  receiptRow(webhookEventId: string): Promise<{ processing_state: string; attempts: number; payment_id: string | null; last_error_code: string | null }>
  paymentRow(checkoutId: string): Promise<{ id: string; status: string; refund_minor: string; total_minor: string; currency: string } | undefined>
  storedCounts(checkoutId: string, accountId: string): Promise<{ state: string; payments: number; grants: number; ledger: number }>
  withQueueGuard(run: (tx: BillingTx) => Promise<unknown>): Promise<unknown>
  expireLease(id: string): Promise<unknown>
  makeAvailable(id: string): Promise<unknown>
  setQueueAttempts(id: string, attempts: number): Promise<unknown>
  setPause(state: 'running' | 'paused'): Promise<unknown>
  setAccountControl(person: { account: { id: string } }, key: 'account_security' | 'account_privacy', state: string): Promise<unknown>
  actor(person?: BillingPerson): { deadline: number; signal: AbortSignal; accountId: string; identity: BillingPerson['identity'] }
  resolve(person: BillingPerson): Promise<{ status: string; priceId: string; merchantAccountId: string; amountMinor: number; currency: string }>
  currentPublication(): Promise<{ id: string; version: number }>
  publishCommercePrice(amountMinor: number, providerOperations?: Record<string, number>): Promise<unknown>
  publishCommerceWithRoutes(amountMinor: number, routes: readonly unknown[]): Promise<unknown>
  publishPresentationChange(highlight?: string): Promise<unknown>
  rollbackPublication(target: { id: string; version: number }): Promise<unknown>
  atMinute(minutes: number): string
  digestHex(value: string): string
  recordedEventId(receipt: { status: string; eventId: string | null }): string
}

// Topic 12.3 §5.1/§5.4 (checkpoint 12.3.2, approved D8): the owner-side seed of a
// committed authorized-start row. The generic start branch is removed from
// record_dispatch_transition, so a fixture that needs an uncertain checkout seeds
// the complete start tuple directly - the guard accepts the complete shape on the
// not_dispatched -> dispatch_started_uncertain transition and is equality-only
// afterwards. The tuple is fixture provenance: it qualifies the row for no
// authority beyond the shipped 6.6 state machine.
export async function seedUncertainDispatch(db: { execute: (query: never) => Promise<{ rows: unknown[] }> },
  environment: 'test' | 'development', deploymentId: string, checkoutId: string) {
  const { rows: [start] } = await db.execute(sql`
    select i.id as identity_id, p.id as publication_id,
      (select s.settings->'identity'->'policy'->>'version' from public.settings_versions s
        where s.environment = p.environment and s.id = p.settings_id) as policy_version,
      (select e.id from public.policy_acceptance_events e
        join public.checkouts c on c.account_id = e.account_id
        where c.id = ${checkoutId} and e.publication_id = p.id
        order by e.occurred_at desc limit 1) as acceptance_id
    from public.active_config_publications a
    join public.config_publications p on p.environment = a.environment and p.id = a.publication_id
    join public.auth_identities i on i.account_id = (select account_id from public.checkouts where id = ${checkoutId})
      and i.provider = 'clerk' and i.revoked_at is null
    where a.environment = ${environment} limit 1
  ` as never) as { rows: {
    identity_id: string, publication_id: string, policy_version: string, acceptance_id: string
  }[] }
  if (!start?.identity_id || !start.publication_id || !start.policy_version || !start.acceptance_id) {
    throw new Error('Uncertain dispatch seed provenance unavailable')
  }
  const sessionExpiresAtMs = Date.now() + 10 * 60_000
  const { rows: [seeded] } = await db.execute(sql`
    update public.checkout_dispatch_state set dispatch_state = 'dispatch_started_uncertain',
      start_invocation_id = ${randomUUID()}::uuid, start_at = clock_timestamp(),
      plan_digest = ${createHash('sha256').update(`seed:${checkoutId}`).digest('hex')},
      actor_identity_id = ${start.identity_id}, bound_deployment = ${deploymentId},
      start_publication_id = ${start.publication_id}, identity_policy_version = ${start.policy_version},
      acceptance_evidence_id = ${start.acceptance_id},
      session_expires_at_ms = ${sessionExpiresAtMs}::bigint,
      deadline_ms = ${sessionExpiresAtMs - 60_000}::bigint,
      send_by = clock_timestamp() + interval '5 minutes', updated_at = clock_timestamp()
    where checkout_id = ${checkoutId} and dispatch_state = 'not_dispatched'
    returning checkout_id
  ` as never) as { rows: { checkout_id: string }[] }
  if (!seeded?.checkout_id) throw new Error('Uncertain dispatch seed failed')
}

export async function installBillingWorld(t: TestContext, prefix: string, options: { providerPolicy?: boolean; beforeProviderIngress?: boolean; withoutCredentials?: boolean; scopedGovernance?: boolean } = {}): Promise<BillingWorld> {
  const { suffix, logins, deploymentId, closers, roleUrl, createLogin, setup, migrationOwner, cluster } =
    commerceDisposableFixture(t, prefix, options.withoutCredentials)
  const migrationOwnerLogin = migrationOwner
  const admin = await setup(options.beforeProviderIngress ? migrateThrough0016 : undefined)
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
  const workerDb = connect('commerce', 1)
  const governanceLoginDb = connect('governance', 1)

  const binding = { environment: 'test' as const, issuer: deployment.issuer, deploymentId }
  await bindGovernanceLogins(admin.db, logins, binding)
  const authority = createGovernanceAuthorityConnection({ ...settings, connectionUrl: roleUrl(logins.authority) })
  closers.push(authority.close)

  // P2-1: a fixture-evidence dodo deployment runs its governance approval,
  // publication and rollback paths without any provider credential material.
  const credentials = options.withoutCredentials ? undefined : readCommerceCredentials({
    APP_ENVIRONMENT: 'test',
    COMMERCE_CREDENTIALS_JSON: JSON.stringify({
      api: { 'key.1': { provider: 'dodo', value: `dodo_test_${'a'.repeat(40)}` } },
      webhooks: { 'hook.1': { provider: 'dodo', value: `whsec_${'a'.repeat(40)}` } },
    }),
  })
  const runtimeContext = verificationRuntimeContext(deployment)
  const storeBinding = {
    environment: 'test' as const, issuer: deployment.issuer, deploymentId,
    runtimeContext: { ...runtimeContext, supportedCapabilities: [...runtimeContext.supportedCapabilities,
      'commerce.seller-routes' as const, 'commerce.offers' as const] },
    ...(credentials ? { commerceCredentials: credentials } : {}),
  }

  // The owner-bound store exercises the owner-only ingress seam; the commerce store is
  // the sixth-pool worker/readiness seam (record_verified_event must fail closed there).
  const ownerStore = createCommerceStore(admin.db, storeBinding, credentials)
  const store = createCommerceStore(commerceDb, storeBinding, credentials)
  const workerStore = createCommerceStore(workerDb, storeBinding, credentials)
  const governanceStore = createCommerceStore(governanceLoginDb, storeBinding, credentials)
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
  const ownerIdentity = { provider: 'clerk' as const, issuer: deployment.issuer, subject: `user_${prefix}_owner_${suffix}` }
  await admin.db.insert(authIdentities).values({ ...ownerIdentity, accountId: ownerAccount.id })
  const legal = legalPolicyFixture('test')
  const eligibility = eligibilityPolicyFixture('test')
  const baseRuntime = verificationRuntimeFixture('test')
  const governancePolicy = {
    schemaVersion: 1 as const, environment: 'test' as const, version: `governance.${prefix}.1`, ownerRoles: ['founder'],
    roles: [
      { id: 'founder', kind: 'founder' as const, permissions: [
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
      ] },
      ...(options.scopedGovernance ? [
        { id: 'presentation-operator', kind: 'operator' as const, permissions: [
          { action: 'settings.validate' as const, section: 'presentation' as const },
          { action: 'settings.publish' as const, section: 'presentation' as const },
        ] },
        { id: 'history-operator', kind: 'operator' as const,
          permissions: [{ action: 'governance.history.read' as const }] },
      ] : []),
    ],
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
  const founderRef = `founder-${prefix}-${suffix}`
  await admin.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
    values ('test', ${deploymentId}, ${ownerAccount.id}, ${founderRef})`)
  const plan = {
    environment: 'test' as const, deploymentId, ownerId: ownerAccount.id, requestId: randomUUID(),
    expectedActivePublication: null, reason: 'Billing world bootstrap',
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
  const [merchantRow] = await admin.db.insert(paymentMerchantAccounts).values({
    environment: 'test', sellerId: supplier.id, provider: 'dodo', providerMerchantRef: `${prefix}-merchant-${suffix}`,
    apiCredentialRef: 'key.1', webhookSecretRef: 'hook.1', state: 'active',
  }).returning()
  if (!options.beforeProviderIngress) await provisionDodoBinding(admin.db, deploymentId, merchantRow.id)
  const merchant = merchantRow
  const routeVersionId = randomUUID()
  const parsedRoute = commerceRouteSchema.parse({
    routeKey: `${prefix}-route`, sellerProfileId: supplier.id, merchantAccountId: merchant.id,
    routeVersionId, provider: 'dodo', sellerOfRecord: { reference: 'disclosure.1', label: 'Verification Merchant of Record' },
    supportedMarkets: [syntheticMarketA], chargeCurrency: 'CAD', remittanceCurrency: 'USD', bankCreditCurrency: 'EUR',
    qualification: `${prefix}-route.${suffix}`,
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
    purpose: 'commerce-route', targetEvidenceDigest: routeDigest, reason: `Approve ${prefix} route evidence`,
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
    schemaVersion: 1, environment: 'test', version: `commerce.${prefix}`, activeSellerProfileId: supplier.id,
    routes: [parsedRoute], offers: { schemaVersion: 1, version: `offers.${prefix}`, offers: [offer] },
    ...(options.providerPolicy ? { providerOperations: providerOperationCeilings } : {}),
    // Topic 12.3 §§3.1/3.6 (checkpoint 12.3.2): the approved fixture settings - the
    // 60-minute quote window and the 60-second/25-row expiry sweep cadence.
    checkout: { quoteWindowMinutes: 60 },
    checkoutExpirySweep: { intervalMs: 60_000, batchSize: 25 },
  })
  const { rows: designationRows } = await admin.db.execute<{ version: number }>(sql`
    select version from release_owner_designations where environment = 'test'
  `)
  const approval = await governance.approveCommerce({ ...context(), identity: ownerIdentity, accountId: ownerAccount.id,
    identityPolicyVersion: verificationRuntimeFixture('test').policies.identity!.policy.version,
    sessionExpiresAt: Date.now() + 30_000 }, {
    requestId: randomUUID(), expectedPublicationId: pubRows[0].id, expectedDesignation: designationRows[0].version,
    purpose: 'commerce-transition', targetEvidenceDigest: commerceTransitionDigest(undefined, commercePolicy, {}),
    reason: `Approve ${prefix} commerce publication`,
  })
  await governance.publishSettings({ ...context(), identity: ownerIdentity, accountId: ownerAccount.id,
    identityPolicyVersion: verificationRuntimeFixture('test').policies.identity!.policy.version,
    sessionExpiresAt: Date.now() + 30_000 }, {
    requestId: randomUUID(),
    proposal: {
      schemaVersion: 1, reason: `Publish ${prefix} commerce offers`,
      expectedActivePublication: { kind: 'published' as const, publication: { id: pubRows[0].id, version: pubRows[0].version } },
      changes: [{ section: 'commerce', values: {
        activeSellerProfileId: commercePolicy.activeSellerProfileId, routes: commercePolicy.routes,
        ...(commercePolicy.providerOperations ? { providerOperations: commercePolicy.providerOperations } : {}),
        checkout: commercePolicy.checkout,
        checkoutExpirySweep: commercePolicy.checkoutExpirySweep,
        offers: { schemaVersion: 1, offers: commercePolicy.offers!.offers },
      } }],
    },
    commerceTransition: { approvalId: approval.targetId, reconciliations: {} },
  })

  // Shared helpers ---------------------------------------------------------------

  async function attest(person: { identity: BillingPerson['identity'] }) {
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
    assertEqual(eligRows[0].status, 'recorded')
  }

  async function accept(person: { identity: BillingPerson['identity'] }) {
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
    assertEqual(acceptRows[0].status, 'recorded')
  }

  const [buyerSeed] = await admin.db.insert(accounts).values({}).returning()
  const buyer: BillingPerson = {
    account: buyerSeed,
    identity: { provider: 'clerk', issuer: deployment.issuer, subject: `user_${prefix}_buyer_${suffix}` },
  }
  await admin.db.insert(authIdentities).values({ ...buyer.identity, accountId: buyer.account.id })

  async function newBuyer(name: string) {
    const [account] = await admin.db.insert(accounts).values({}).returning()
    const identity = { ...buyer.identity, subject: `user_${prefix}_${name}_${suffix}` }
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

  async function newMerchant(state: 'active' | 'drain_only' = 'active') {
    const [row] = await admin.db.insert(paymentMerchantAccounts).values({
      environment: 'test', sellerId: supplier.id, provider: 'dodo',
      providerMerchantRef: `${prefix}-merchant-${state}-${suffix}-${randomUUID().slice(0, 8)}`,
      apiCredentialRef: 'key.1', webhookSecretRef: 'hook.1', state,
    }).returning()
    return row.id
  }

  const { rows: [price] } = await admin.db.execute<{ id: string; amount_minor: string; catalog_id: string }>(sql`
    select cp.id, cp.amount_minor::text as amount_minor, cp.catalog_version_id as catalog_id
    from public.catalog_prices cp
    join public.config_publications p on p.environment = 'test' and p.catalog_id = cp.catalog_version_id
    join public.active_config_publications a on a.environment = 'test' and a.publication_id = p.id
    order by cp.sku limit 1
  `)

  const actor = (person: BillingPerson = buyer) => ({ ...context(), accountId: person.account.id, identity: person.identity })

  async function admit(person: { account: { id: string }; identity: BillingPerson['identity'] }) {
    if (options.beforeProviderIngress) {
      // The 0016-state fixture predates checkpoint 12.3.2's replacement
      // admission ABI: the historical test drives the prior 16-argument
      // contract with the caller-supplied merchant and expiry directly.
      const { rows: [legacy] } = await commerceDb.execute<{ checkout_id: string }>(sql`
        select checkout_id from commerce_access.admit_checkout(
          'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
          ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
          ${identityDeployment.providerTokenLifetimeMs}::bigint, ${person.identity.subject},
          ${syntheticMarketA}, 'pass.synthetic', ${person.account.id}::uuid,
          ${price.id}::uuid, ${randomUUID()}::uuid, ${merchant.id}::uuid,
          ${Number(price.amount_minor)}::bigint, 'CAD', clock_timestamp() + interval '60 minutes')
      `)
      assertEqual(typeof legacy?.checkout_id === 'string' && legacy.checkout_id.length > 0, true)
      return legacy.checkout_id
    }
    const checkout = await store.admitCheckout({ ...context(), accountId: person.account.id, identity: person.identity }, context(), {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: price.id,
      requestId: randomUUID(), quotedAmountMinor: Number(price.amount_minor), quotedCurrency: 'CAD',
    })
    return checkout.checkoutId
  }

  // Topic 12.3 §3.3 (checkpoint 12.3.2): both quote pins are immutable after
  // admission, so a fixture that needs a controlled expiry window republishes the
  // commerce checkout slice instead of mutating the frozen row. The change consumes
  // the standard commerce publication approval.
  async function publishQuoteWindow(quoteWindowMinutes: number) {
    const active = await currentPublication()
    const { rows: [stored] } = await admin.db.execute<{ commerce: unknown }>(sql`
      select s.settings->'commerce' as commerce from public.config_publications p
      join public.settings_versions s on s.environment = p.environment and s.id = p.settings_id
      where p.environment = 'test' and p.id = ${active.id}
    `)
    const previous = commercePolicySchema.parse(stored.commerce)
    const next = commercePolicySchema.parse({ ...previous, checkout: { quoteWindowMinutes },
      version: `commerce.${prefix}.window.${quoteWindowMinutes}` })
    const approval = await governance.approveCommerce(govActor(), {
      requestId: randomUUID(), expectedPublicationId: active.id, expectedDesignation: 1,
      purpose: 'commerce-transition', targetEvidenceDigest: commerceTransitionDigest(previous, next, {}),
      reason: `Approve ${prefix} quote window ${quoteWindowMinutes}`,
    })
    return governance.publishSettings(govActor(), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1, reason: `Publish ${prefix} quote window ${quoteWindowMinutes}`,
        expectedActivePublication: { kind: 'published' as const, publication: { id: active.id, version: active.version } },
        changes: [{ section: 'commerce', values: {
          activeSellerProfileId: next.activeSellerProfileId, routes: next.routes,
          ...(next.providerOperations ? { providerOperations: next.providerOperations } : {}),
          ...(next.checkoutStatusPolling ? { checkoutStatusPolling: next.checkoutStatusPolling } : {}),
          checkout: next.checkout,
          ...(next.checkoutExpirySweep ? { checkoutExpirySweep: next.checkoutExpirySweep } : {}),
          offers: { schemaVersion: 1, offers: next.offers!.offers },
        } }],
      },
      commerceTransition: { approvalId: approval.targetId, reconciliations: {} },
    })
  }

  // A direct owner-side checkout insert with a controlled expiry - the fixture
  // counterpart of an admission under a different published window. The insert
  // guard's GUC discipline matches the checkout-status fixture; the quote pins are
  // set once at insert (NULL provenance keeps the legacy pre-0020 shape).
  async function insertCheckout(person: { account: { id: string }; identity: BillingPerson['identity'] },
    options: { expiresAt: Date; state?: 'pending' | 'resolved' | 'unfulfilled' }) {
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
    const id = randomUUID()
    await admin.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('resume_studio.commerce_checkout_insert', 'on', true)`)
      await tx.execute(sql`insert into public.checkouts (id, account_id, catalog_price_id, route_version_id,
          request_id, merchant_account_id, provider_checkout_ref, state, quoted_amount_minor, quoted_currency,
          created_at, expires_at, updated_at, acceptance_id, policy_publication_id, accepted_contractual_version,
          accepted_material_version, accepted_bundle_digest, accepted_document_versions, accepted_notice_version,
          catalog_id)
        values (${id}, ${person.account.id}, ${price.id}, ${routeVersionId}, ${randomUUID()},
          ${merchant.id}, null, ${options.state ?? 'pending'}, ${price.amount_minor}, 'CAD',
          clock_timestamp(), ${options.expiresAt}, clock_timestamp(), ${pins.acceptance_id},
          ${pins.publication_id}, ${pins.contractual_version}, ${pins.material_version}, ${pins.bundle_digest},
          ${JSON.stringify(pins.document_versions)}::jsonb, ${pins.notice_version}, ${pins.catalog_id})`)
    })
    return id
  }

  const dispatchRef = (checkoutId: string) => `${prefix}-${checkoutId}`
  // The D8 world: the generic start branch is gone, so the owner-side seed of an
  // uncertain/dispatched checkout carries the complete authorized-start tuple
  // directly (seedUncertainDispatch), then the shipped reference transition runs.
  async function dispatch(checkoutId: string) {
    if (options.beforeProviderIngress) {
      // The 0016-state fixture predates the pinned start tuple: the generic
      // start branch of record_dispatch_transition still exists there and is
      // the historical path this test exercises.
      const seeded = await store.recordDispatchTransition(context(), {
        checkoutId, targetState: 'dispatch_started_uncertain', providerCheckoutRef: null,
      } as never)
      assertEqual(seeded.status, 'recorded')
    } else {
      await seedUncertainDispatch(admin.db, 'test', deploymentId, checkoutId)
    }
    const done = await store.recordDispatchTransition(context(), {
      checkoutId, targetState: 'dispatched', providerCheckoutRef: dispatchRef(checkoutId),
    })
    assertEqual(done.status, 'recorded')
    assertEqual(done.dispatchState, 'dispatched')
  }
  async function seedUncertain(checkoutId: string) {
    return seedUncertainDispatch(admin.db, 'test', deploymentId, checkoutId)
  }

  const digestHex = (value: string) => createHash('sha256').update(value).digest('hex')
  const recordedEventId = (receipt: { status: string; eventId: string | null }): string => {
    if (receipt.status !== 'recorded' || !receipt.eventId) throw new Error('Expected a recorded receipt')
    return receipt.eventId
  }
  const atMinute = (minutes: number) =>
    new Date(Date.UTC(2026, 2, 1, 0, minutes, 0)).toISOString().replace(/\.\d{3}Z$/, '.000000Z')

  async function ingressCapture(eventId: string, checkoutId: string, occurredMinute = 0, override: Record<string, string> = {}, merchantId?: string, txnRef?: string) {
    return ownerStore.recordVerifiedEvent(context(), {
      merchantAccountId: merchantId ?? merchant.id, providerEventId: eventId,
      eventFields: {
        eventType: 'payment.captured', providerCheckoutRef: dispatchRef(checkoutId),
        subtotalMinor: String(price.amount_minor), taxMinor: '0', totalMinor: String(price.amount_minor),
        currency: 'CAD', providerUpdatedAt: atMinute(occurredMinute), taxTreatment: 'zero_tax', ...override,
      },
      providerTransactionRef: txnRef ?? `txn-${checkoutId}`, occurredAt: new Date(Date.UTC(2026, 2, 1)),
      payloadDigestHex: digestHex(eventId),
    })
  }

  async function ingressKind(eventId: string, checkoutId: string, kind: 'refund' | 'opened' | 'won' | 'lost',
    minutes: number, refundAmountMinor?: string, currency = 'CAD', txnRef?: string, caseRef = `case-${eventId}`) {
    return ownerStore.recordVerifiedEvent(context(), {
      merchantAccountId: merchant.id, providerEventId: eventId,
      eventFields: kind === 'refund'
        ? { eventType: 'payment.refunded', refundAmountMinor: refundAmountMinor ?? price.amount_minor,
            currency, caseRef, providerUpdatedAt: atMinute(minutes) }
        : { eventType: `dispute.${kind}` as 'dispute.opened', caseRef, providerUpdatedAt: atMinute(minutes) },
      providerTransactionRef: txnRef ?? `txn-${checkoutId}`, occurredAt: new Date(Date.UTC(2026, 2, 1)),
      payloadDigestHex: digestHex(eventId),
    })
  }

  const lookup = (store2: CommerceStore, work: { webhookEventId: string; attempt: number }) =>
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
      from public.checkouts c where c.id = ${checkoutId} and c.account_id = ${accountId}`)
    if (!rows[0]) throw new Error('Expected the checkout owned by the fixture account')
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
  const withQueueGuard = async (run: (tx: BillingTx) => Promise<unknown>) =>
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

  const setPause = (state: 'running' | 'paused') => admin.db.execute(sql`update commerce_fixture.environment_controls
    set state = ${state} where environment = 'test' and key = 'pass_activation'`)
  const setAccountControl = (person: { account: { id: string } }, key: 'account_security' | 'account_privacy', state: string) =>
    admin.db.execute(sql`update commerce_fixture.activation_controls set state = ${state}
      where environment = 'test' and account_id = ${person.account.id} and key = ${key}`)

  const worker = createBillingWorker(workerStore, { batchLimit: 10 })
  const claim = () => workerStore.claimBillingOutbox(context(), 10)

  function createCommerceStoreOnPool(poolMax?: number) {
    const pool = connectDatabase({ ...settings, poolMax, connectionUrl: roleUrl(logins.commerce) })
    closers.push(pool.close)
    return { store: createCommerceStore(pool.db, storeBinding, credentials), db: pool.db }
  }

  function connectOwner(poolMax?: number) {
    const pool = connectDatabase({ ...settings, poolMax, connectionUrl: roleUrl(migrationOwnerLogin) })
    closers.push(pool.close)
    return pool.db
  }

  function createOwnerStore() {
    const pool = connectDatabase({ ...settings, poolMax: 1, connectionUrl: roleUrl(migrationOwnerLogin) })
    closers.push(pool.close)
    return { store: createCommerceStore(pool.db, storeBinding, credentials), db: pool.db }
  }

  async function currentPublication() {
    const { rows } = await admin.db.execute<{ id: string; version: number }>(sql`
      select p.id, p.version from active_config_publications a
      join config_publications p on p.environment = a.environment and p.id = a.publication_id
      where a.environment = 'test'
    `)
    return rows[0]
  }

  const govActor = () => ({ ...context(30_000), identity: ownerIdentity, accountId: ownerAccount.id,
    identityPolicyVersion: verificationRuntimeFixture('test').policies.identity!.policy.version, sessionExpiresAt: Date.now() + 30_000 })

  async function publishCommercePrice(amountMinor: number, providerOperations?: Record<string, number>) {
    const active = await currentPublication()
    const { rows: [stored] } = await admin.db.execute<{ commerce: unknown }>(sql`
      select s.settings->'commerce' as commerce from public.config_publications p
      join public.settings_versions s on s.environment = p.environment and s.id = p.settings_id
      where p.environment = 'test' and p.id = ${active.id}
    `)
    const previous = commercePolicySchema.parse(stored.commerce)
    const next = commercePolicySchema.parse({
      ...previous,
      ...(providerOperations ? { providerOperations } : {}),
      version: `commerce.${prefix}.${amountMinor}`,
      offers: {
        ...previous.offers!,
        version: `offers.${prefix}.${amountMinor}`,
        offers: previous.offers!.offers.map((listed) => ({ ...listed, amountMinor })),
      },
    })
    const priceApproval = await governance.approveCommerce(govActor(), {
      requestId: randomUUID(), expectedPublicationId: active.id, expectedDesignation: 1,
      purpose: 'commerce-transition', targetEvidenceDigest: commerceTransitionDigest(previous, next, {}),
      reason: `Approve ${prefix} price change`,
    })
    return governance.publishSettings(govActor(), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1, reason: `Publish ${prefix} price change`,
        expectedActivePublication: { kind: 'published' as const, publication: { id: active.id, version: active.version } },
        changes: [{ section: 'commerce', values: {
          activeSellerProfileId: next.activeSellerProfileId, routes: next.routes,
          ...(next.providerOperations ? { providerOperations: next.providerOperations } : {}),
          ...(next.checkout ? { checkout: next.checkout } : {}),
          ...(next.checkoutExpirySweep ? { checkoutExpirySweep: next.checkoutExpirySweep } : {}),
          offers: { schemaVersion: 1, offers: next.offers!.offers },
        } }],
      },
      commerceTransition: { approvalId: priceApproval.targetId, reconciliations: {} },
    })
  }

  // P1-5: republish the commerce policy with an explicit route order, so the
  // canonical merchant lock order is observable independently of settings order.
  async function publishCommerceWithRoutes(amountMinor: number, routes: readonly unknown[]) {
    const active = await currentPublication()
    const { rows: [stored] } = await admin.db.execute<{ commerce: unknown }>(sql`
      select s.settings->'commerce' as commerce from public.config_publications p
      join public.settings_versions s on s.environment = p.environment and s.id = p.settings_id
      where p.environment = 'test' and p.id = ${active.id}
    `)
    const previous = commercePolicySchema.parse(stored.commerce)
    // The stored candidate normalizes the route order by route key, so the approval
    // digest must be computed on the same normalized successor policy.
    const next = commercePolicySchema.parse({
      ...previous,
      version: `commerce.${prefix}.${amountMinor}`,
      routes: routes as typeof previous.routes,
      offers: {
        ...previous.offers!,
        version: `offers.${prefix}.${amountMinor}`,
        offers: previous.offers!.offers.map((listed) => ({ ...listed, amountMinor })),
      },
    })
    const priceApproval = await governance.approveCommerce(govActor(), {
      requestId: randomUUID(), expectedPublicationId: active.id, expectedDesignation: 1,
      purpose: 'commerce-transition', targetEvidenceDigest: commerceTransitionDigest(previous, next, {}),
      reason: `Approve ${prefix} route-order change`,
    })
    return governance.publishSettings(govActor(), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1, reason: `Publish ${prefix} route order`,
        expectedActivePublication: { kind: 'published' as const, publication: { id: active.id, version: active.version } },
        changes: [{ section: 'commerce', values: {
          activeSellerProfileId: next.activeSellerProfileId, routes: next.routes,
          ...(next.providerOperations ? { providerOperations: next.providerOperations } : {}),
          ...(next.checkout ? { checkout: next.checkout } : {}),
          ...(next.checkoutExpirySweep ? { checkoutExpirySweep: next.checkoutExpirySweep } : {}),
          offers: { schemaVersion: 1, offers: next.offers!.offers },
        } }],
      },
      commerceTransition: { approvalId: priceApproval.targetId, reconciliations: {} },
    })
  }

  async function rollbackPublication(target: { id: string; version: number }) {
    const active = await currentPublication()
    // A rollback that changes commerce content needs its approved commerce
    // transition (the same discipline as a commerce publication).
    const { rows: [activeCommerce] } = await admin.db.execute<{ commerce: unknown }>(sql`
      select s.settings->'commerce' as commerce from public.config_publications p
      join public.settings_versions s on s.environment = p.environment and s.id = p.settings_id
      where p.environment = 'test' and p.id = ${active.id}
    `)
    const { rows: [targetCommerce] } = await admin.db.execute<{ commerce: unknown }>(sql`
      select s.settings->'commerce' as commerce from public.config_publications p
      join public.settings_versions s on s.environment = p.environment and s.id = p.settings_id
      where p.environment = 'test' and p.id = ${target.id}
    `)
    const previous = activeCommerce?.commerce ? commercePolicySchema.parse(activeCommerce.commerce) : undefined
    const next = targetCommerce?.commerce ? commercePolicySchema.parse(targetCommerce.commerce) : undefined
    let commerceTransition: { approvalId: string; reconciliations: Record<string, string> } | undefined
    if (!sameCommercePolicyContent(previous, next)) {
      const approval = await governance.approveCommerce(govActor(), {
        requestId: randomUUID(), expectedPublicationId: active.id, expectedDesignation: 1,
        purpose: 'commerce-transition', targetEvidenceDigest: commerceTransitionDigest(previous, next, {}),
        reason: `Approve ${prefix} rollback transition`,
      })
      commerceTransition = { approvalId: approval.targetId, reconciliations: {} }
    }
    return governance.rollbackSettings(govActor(), {
      requestId: randomUUID(), reason: `Roll back ${prefix} publication`,
      expectedActivePublication: { kind: 'published' as const, publication: { id: active.id, version: active.version } },
      target: { kind: 'published' as const, publication: target },
      ...(commerceTransition ? { commerceTransition } : {}),
    })
  }

  async function publishPresentationChange(highlight = '#FFDF94') {
    const active = await currentPublication()
    return governance.publishSettings(govActor(), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1, reason: `Publish ${prefix} presentation change`,
        expectedActivePublication: { kind: 'published' as const, publication: { id: active.id, version: active.version } },
        changes: [{ section: 'presentation', values: {
          ...baseRuntime.policies.presentation!.brand, '--rs-brand-highlight': highlight,
        } }],
      },
    })
  }

  async function resolve(person: BillingPerson) {
    return store.resolveCatalogPrice(actor(person), context(), {
      market: syntheticMarketA, sku: 'pass.synthetic', currency: 'CAD',
    })
  }

  async function provisionVerifierLogin(environment: 'test' | 'development' = 'test',
    deployment = deploymentId, extraRole?: string) {
    const login = `verifier_${randomUUID().replaceAll('-', '').slice(0, 12)}`
    await createLogin(login, 'resume_provider_verifier')
    if (extraRole) {
      // Membership changes are cluster-wide and need the provisioning cluster role.
      await cluster.db.execute(sql`grant ${sql.identifier(extraRole)} to ${sql.identifier(login)}`)
    }
    await admin.db.execute(sql`insert into commerce_access.provider_verifier_logins
      (login_name,environment,deployment_id,evidence_class,enabled)
      values (${login},${environment},${deployment},'fixture',true)`)
    return roleUrl(login)
  }
  async function openVerifier(environment: 'test' | 'development' = 'test', deployment = deploymentId,
    extraRole?: string) {
    const url = await provisionVerifierLogin(environment, deployment, extraRole)
    const pool = connectDatabase({ ...settings, poolMax: 1, connectionUrl: url })
    closers.push(pool.close)
    return pool.db
  }
  async function verifierUrl(environment: 'test' | 'development' = 'test', deployment = deploymentId,
    extraRole?: string) {
    return provisionVerifierLogin(environment, deployment, extraRole)
  }

  async function upgradeProviderIngress() {
    await migrateDatabase({ ...settings, connectionUrl: roleUrl(migrationOwnerLogin) })
  }

  return {
    async isolatedServices() {
      if (!options.withoutCredentials) throw new Error('Isolated fixture required')
      return { verifierUrl: await verifierUrl(), commerceUrl: roleUrl(logins.commerce),
        context: { issuer: storeBinding.issuer, runtimeContext: storeBinding.runtimeContext } }
    },
    suffix, deploymentId, logins, roleUrl, closers, openVerifier, verifierUrl, upgradeProviderIngress, businessRef: merchant.providerMerchantRef,
    admin: { db: admin.db, close: admin.close },
    // #245: the read-only system-view observer. The disposable cluster's own
    // superuser pool (already used for fixture role provisioning) is the only
    // role PostgreSQL unmasks for pg_stat_activity's backend_xid of a backend
    // executing inside SECURITY DEFINER functions — restricted logins see that
    // row masked. It reads system views only; no fixture data or runtime
    // authority flows through it.
    observer: cluster.db,
    store, ownerStore, workerStore, governanceStore, worker, governance,
    merchantId: merchant.id,
    routeVersionId,
    connect: (group, poolMax) => connect(group as keyof typeof logins, poolMax),
    connectOwner,
    createOwnerStore,
    createCommerceStore: createCommerceStoreOnPool,
    governanceDb, governanceActor: govActor, policyDb, eligibilityDb,
    price,
    newMerchant, newBuyer, attest, accept, admit, dispatch, dispatchRef,
    publishQuoteWindow, insertCheckout, seedUncertain,
    ingressCapture, ingressKind, claim, lookup, queueRow, receiptRow, paymentRow, storedCounts,
    withQueueGuard, expireLease, makeAvailable, setQueueAttempts, setPause, setAccountControl,
    actor, resolve, currentPublication, publishCommercePrice, publishCommerceWithRoutes, publishPresentationChange, rollbackPublication,
    atMinute, digestHex, recordedEventId,
  }
}

// The context helper mirrors the store tests' deadline discipline.
export function billingContext(timeoutMs = 15_000) {
  return { deadline: Date.now() + timeoutMs, signal: AbortSignal.timeout(timeoutMs) }
}
const context = billingContext

// A tiny local assert (avoids importing node:assert into a fixture used by benchmarks).
function assertEqual<T>(actual: T, expected: T) {
  if (actual !== expected) throw new Error(`Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`)
}
