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
import { commerceAdmissionErrorMap, CommerceError, createCommerceStore } from '../src/commerce.ts'
import { createGovernanceAuthorityConnection, createPublicationGovernance, GovernanceError } from '../src/governance.ts'
import { commitCommerceWitnessPayment, installCommerceSettlementFixture } from './commerce-settlement-fixture.ts'
import { commerceDisposableFixture } from './commerce-disposable-fixture.ts'
import { migrateThrough0013 } from './commerce-baseline-migrations.ts'
import {
  accounts, authIdentities, paymentMerchantAccounts, sellerProfiles, settlementRouteVersions,
} from '../src/schema.ts'
import { settings } from './settings.ts'
import { Client as PgClient } from 'pg'
import { COMMERCE_TEST_CLOCK_GUC, installCommerceClockSeam } from './commerce-clock-seam.ts'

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
      // Topic 12.3 §3.2 (checkpoint 12.3.2): the candidate carries the same checkout quote
      // policy the publish below writes, so the commerce transition approval digest and the
      // published section stay identical.
      checkout: { quoteWindowMinutes: 60 },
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
          checkout: { quoteWindowMinutes: 60 },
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
    // This journey stays on the 0013 baseline, so admissions drive the prior
    // 16-argument contract (caller-supplied merchant and expiry) through the
    // restricted commerce login — the same typed-denial surfacing the historical
    // store performed before checkpoint 12.3.2 replaced the ABI. The replacement
    // server-derived admission is exercised on the fully migrated world by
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
    return { status: 'admitted' as const, checkoutId: row.checkout_id, accountId: row.account_id, expiresAt: new Date(row.expires_at) }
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

  // 12.1.5 audit-remediation harness: dedicated commerce-login backends, pg_blocking_pids
  // observation and bounded row holds (#212 latch discipline) for the exact-boundary and
  // restore-authority races below.
  async function connectCommerceClient() {
    const bound = new URL(roleUrl(logins.commerce))
    const client = new PgClient({ host: bound.hostname, port: Number(bound.port || 5432),
      user: logins.commerce, password: 'fixture-runtime', database: bound.pathname.slice(1) })
    await client.connect()
    return client
  }
  // The dedicated backend's pid (pg maintains it at runtime; the typings omit it).
  const backendPid = (client: PgClient) => (client as unknown as { processID: number }).processID
  // Resolve the session whose wait chain — direct or through the row-lock queue — is caused
  // by `blocker` (pg_blocking_pids), and whose current statement matches `pattern`; bounded
  // by `limitMs`, resolving undefined on timeout so callers assert the named outcome
  // themselves. Later waiters on the same tuple block on the first waiter's tuple lock, so
  // the proof walks pg_blocking_pids transitively with a bounded, cycle-safe traversal.
  async function sessionQueuedBehind(blocker: number, pattern: RegExp, limitMs = 5_000) {
    const deadline = Date.now() + limitMs
    for (;;) {
      const { rows } = await admin.db.execute<{ pid: number; blockers: number[]; query: string }>(sql`
        select pid, pg_blocking_pids(pid) as blockers, query from pg_stat_activity
        where cardinality(pg_blocking_pids(pid)) > 0 and pid <> pg_backend_pid()`)
      const behind = (waiter: { blockers: number[] }) => {
        const seen = new Set<number>()
        const frontier = [...waiter.blockers]
        while (frontier.length) {
          const current = frontier.pop()!
          if (seen.has(current)) continue
          seen.add(current)
          if (current === blocker) return true
          const next = rows.find(({ pid }) => pid === current)
          if (next) frontier.push(...next.blockers)
        }
        return false
      }
      const hit = rows.find(({ blockers, query }) => pattern.test(query) && behind({ blockers }))
      if (hit) return hit
      if (Date.now() > deadline) return undefined
      await new Promise((done) => setTimeout(done, 25))
    }
  }
  type AdminTx = Parameters<Parameters<typeof admin.db.transaction>[0]>[0]
  function rowHold(execute: (tx: AdminTx) => Promise<unknown>, acquireDeadlineMs = 10_000) {
    const locked = latch<number>(acquireDeadlineMs)
    const release = latch<void>()
    const held = admin.db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
      await execute(tx)
      locked.resolve(rows[0].pid)
      await release.promise
    })
    held.then(() => {}, (error) => {
      locked.fail(error instanceof Error ? error : new Error('fixture holder transaction failed', { cause: error }))
    })
    return { locked, release, held }
  }
  // A pinned call runs inside one explicit transaction on a dedicated commerce backend:
  // the disposable clock-seam GUC pins the boundary instant for that transaction only.
  async function pinnedQuery<Row extends Record<string, unknown>>(client: PgClient, instant: string, text: string, params: unknown[]) {
    await client.query('begin')
    await client.query('select set_config($1, $2, true)', [COMMERCE_TEST_CLOCK_GUC, instant])
    const result = await client.query<Row>(text, params)
    await client.query('commit')
    return result.rows
  }
  async function installRacerControls(accountId: string) {
    for (const key of ['account_security', 'account_privacy']) {
      await admin.db.execute(sql`insert into commerce_fixture.activation_controls
        (environment, account_id, key, state, valid_until)
        values ('test', ${accountId}, ${key}, 'clear', clock_timestamp() + interval '2 hours')`)
    }
  }

  await installCommerceSettlementFixture(admin.db,
    [buyer, second, third, boundary, racerA, revoker, racerB, racerC, racerD, racerE].map(({ account }) => account))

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

  await t.test('the exact boundary instant now_ts = ends_at decides deterministically through the restricted entry points', async () => {
    // 12.1.5 audit remediation (§4 F4): the half-open boundary must be verified at the exact
    // equality instant, not from two separate wall-clock observations. A fresh account is
    // staged with two real witnessed checkout chains — the old pass's provenance and the
    // pre-witnessed activation payment — and a fixture grant whose window is exactly the
    // past interval [T - 720 hours, T). The disposable clock seam then pins now_ts to T and
    // T - 1 microsecond through the actual restricted SQL entry points on the actual
    // commerce login; the seam bodies are runtime-derived from the shipped definitions, so
    // an inclusive end-boundary regression in migration 0012 fails these assertions.
    const [exactAccount] = await admin.db.insert(accounts).values({}).returning()
    const exact = person(exactAccount, 'exact')
    await admin.db.insert(authIdentities).values({ ...exact.identity, accountId: exact.account.id })
    await installRacerControls(exact.account.id)
    await attest(exact)
    await accept(exact)
    const oldQuote = await resolve(exact)
    assert.equal(oldQuote.status, 'available')
    const oldAdmitted = await admit(exact, oldQuote)
    assert.equal(oldAdmitted.status, 'admitted')
    const oldPayment = await settle(exact, oldAdmitted.checkoutId, 1000, `txn-c15e-exact-old-${suffix}`)
    await succeedCheckout(oldAdmitted.checkoutId)
    const newQuote = await resolve(exact)
    assert.equal(newQuote.status, 'available')
    const newAdmitted = await admit(exact, newQuote)
    assert.equal(newAdmitted.status, 'admitted')
    const newPayment = await settle(exact, newAdmitted.checkoutId, 1000, `txn-c15e-exact-new-${suffix}`)
    await succeedCheckout(newAdmitted.checkoutId)
    assert.equal(await checkoutCount(exact), 2)

    // One captured database instant is BOTH the old window's ends_at and the pinned clock
    // value, so equality is exact by construction (past instant: the real-clock staging
    // above never saw a covering pass).
    const { rows: instantRows } = await admin.db.execute<{ boundary: string; before: string; quote_expiry: string }>(sql`
      select t.ends_at::text as boundary, (t.ends_at - interval '1 microsecond')::text as before,
        (t.ends_at + interval '10 minutes')::text as quote_expiry
      from (select clock_timestamp() - interval '1 hour' as ends_at) t
    `)
    const boundary = instantRows[0].boundary
    const beforeBoundary = instantRows[0].before
    const quoteExpiry = instantRows[0].quote_expiry
    const oldGrantId = randomUUID()
    await admin.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'insert:' + oldGrantId}, true)`)
      await tx.execute(sql`
        insert into public.access_grants (id, account_id, payment_id, starts_at, ends_at, state)
        values (${oldGrantId}, ${exact.account.id}, ${oldPayment},
          ${boundary}::timestamptz - interval '720 hours', ${boundary}::timestamptz, 'granted')
      `)
      await tx.execute(sql`select set_config('resume_studio.commerce_ledger_insert', ${oldGrantId}, true)`)
      await tx.execute(sql`
        insert into public.access_grant_events
          (id, grant_id, account_id, payment_id, event_type, authority, case_ref, event_ref, reason, evidence_digest)
        values (${randomUUID()}, ${oldGrantId}, ${exact.account.id}, ${oldPayment},
          'granted', 'settlement', ${`case-c15e-exact-old-${suffix}`}, ${`txn-c15e-exact-old-${suffix}`},
          'Test-only boundary grant fixture evidence', decode(repeat('ab', 32), 'hex'))
      `)
    })
    const oldWindow = await grantWindow(oldGrantId)
    assert.equal(oldWindow.state, 'granted')

    const readSql = 'select outcome, grant_id from commerce_access.effective_pass($1::public.governance_environment, $2, $3, $4, $5::uuid)'
    const statusSql = 'select outcome, pending_checkout from commerce_access.read_pass_status($1::public.governance_environment, $2, $3, $4, $5::uuid)'
    const admitSql = `select outcome, checkout_id from commerce_access.admit_checkout(
      $1::public.governance_environment, $2, $3, $4::bigint, $5, $6::bigint, $7, $8, $9,
      $10::uuid, $11::uuid, $12::uuid, $13::uuid, $14::bigint, 'CAD', $15)`
    const activateSql = 'select outcome, grant_id, starts_at, ends_at from commerce_access.activate_pass($1::public.governance_environment, $2::uuid)'
    const readArgs = ['test', deploymentId, deployment.issuer, exact.identity.subject, exact.account.id]
    const admitArgs = (requestId: string) => ['test', deploymentId, deployment.issuer,
      identityDeployment.providerMaxSessionAgeMs, identityDeployment.providerActivityQualified,
      identityDeployment.providerTokenLifetimeMs, exact.identity.subject, syntheticMarketA,
      'pass.synthetic', exact.account.id, oldQuote.priceId, requestId, oldQuote.merchantAccountId,
      oldQuote.amountMinor, quoteExpiry]

    const restoreSeam = await installCommerceClockSeam(admin.db)
    let client: PgClient | undefined
    try {
      client = await connectCommerceClient()
      // (1) The microsecond before the boundary is still covered, and both writer rechecks
      // deny active_pass on it.
      const covering = await pinnedQuery<{ outcome: string; grant_id: string }>(client, beforeBoundary, readSql, readArgs)
      assert.equal(covering[0].outcome, 'effective', 'the microsecond before ends_at is still covered')
      assert.equal(covering[0].grant_id, oldGrantId)
      const coveringStatus = await pinnedQuery<{ outcome: string; pending_checkout: boolean }>(client, beforeBoundary, statusSql, readArgs)
      assert.equal(coveringStatus[0].outcome, 'effective')
      assert.equal(coveringStatus[0].pending_checkout, false)
      const deniedBefore = await pinnedQuery<{ outcome: string }>(client, beforeBoundary, admitSql, admitArgs(randomUUID()))
      assert.equal(deniedBefore[0].outcome, 'active_pass', 'admission at the microsecond before expiry rejects active_pass')
      const deniedActivationBefore = await pinnedQuery<{ outcome: string }>(client, beforeBoundary, activateSql, ['test', newPayment])
      assert.equal(deniedActivationBefore[0].outcome, 'active_pass', 'activation at the microsecond before expiry rejects active_pass')
      assert.equal(await checkoutCount(exact), 2, 'the active_pass denials leave zero new checkout rows')

      // (2) The exact equality instant: the read paths no longer cover, the admission
      // proceeds, and the activation may start a new grant at exactly the old ends_at.
      const atBoundary = await pinnedQuery<{ outcome: string }>(client, boundary, readSql, readArgs)
      assert.equal(atBoundary[0].outcome, 'no_effective_pass', 'the exact equality instant ends_at is not covered')
      const statusAtBoundary = await pinnedQuery<{ outcome: string; pending_checkout: boolean }>(client, boundary, statusSql, readArgs)
      assert.equal(statusAtBoundary[0].outcome, 'no_effective_pass')
      assert.equal(statusAtBoundary[0].pending_checkout, false)
      const admittedAtBoundary = await pinnedQuery<{ outcome: string; checkout_id: string }>(client, boundary, admitSql, admitArgs(randomUUID()))
      assert.equal(admittedAtBoundary[0].outcome, 'admitted', 'admission at the exact expiry instant is not blocked by the expired pass')
      const activatedAtBoundary = await pinnedQuery<{ outcome: string; grant_id: string }>(client, boundary, activateSql, ['test', newPayment])
      assert.equal(activatedAtBoundary[0].outcome, 'granted', 'activation at the exact expiry instant may start a new grant')

      // The new window starts at exactly the pinned equality instant, spans exactly 30 days
      // (I2), never overlaps the old window (I1 — the exclusion constraint accepted it), and
      // the old window is never rewritten.
      const { rows: boundaryGrantRows } = await admin.db.execute<{ exact_start: boolean; exact_end: boolean }>(sql`
        select starts_at = ${boundary}::timestamptz as exact_start,
          ends_at = ${boundary}::timestamptz + interval '720 hours' as exact_end
        from public.access_grants where id = ${activatedAtBoundary[0].grant_id}::uuid
      `)
      assert.equal(boundaryGrantRows[0].exact_start, true, 'the new grant starts at exactly the old ends_at instant')
      assert.equal(boundaryGrantRows[0].exact_end, true)
      const { rows: overlapRows } = await admin.db.execute<{ overlapping: boolean }>(sql`
        select exists (
          select 1 from public.access_grants a
          join public.access_grants b on b.id <> a.id and b.account_id = a.account_id
          where a.account_id = ${exact.account.id}::uuid
            and tstzrange(a.starts_at, a.ends_at, '[)') && tstzrange(b.starts_at, b.ends_at, '[)')
        ) as overlapping
      `)
      assert.equal(overlapRows[0].overlapping, false, 'the old and new granted windows never overlap')
      assert.deepEqual(await grantWindow(oldGrantId), oldWindow, 'the old grant window is never rewritten')
      const exactLedger = (await admin.db.execute<{ payment_id: string; event_type: string }>(sql`
        select payment_id::text, event_type from public.access_grant_events
        where account_id = ${exact.account.id}::uuid
      `)).rows
      assert.equal(exactLedger.length, 2, 'I8: exactly one ledger row per executed transition')
      assert.ok(exactLedger.every(({ event_type }) => event_type === 'granted'))
      assert.deepEqual(new Set(exactLedger.map(({ payment_id }) => payment_id)), new Set([oldPayment, newPayment]))
      assert.equal(await checkoutCount(exact), 3)
    } finally {
      await client?.end().catch(() => {})
      await restoreSeam()
    }
  })

  await t.test('a structurally valid revoked grant races admission and revocation under the held #2 lock and still denies restoration fail-closed', async () => {
    // 12.1.5 audit remediation (§4 race matrix, §1.4.6): the restore side must reach the
    // authority_unavailable branch against a grant that carries the full revocation
    // evidence — state 'revoked' with revoked_at/revoke_reason, its 'granted' and 'revoked'
    // ledger rows and the real payment/checkout/catalog chain — while the applicable
    // admission and revocation operations contend under the named #2 account-lock holder.
    const [revokedAccount] = await admin.db.insert(accounts).values({}).returning()
    const revokedRacer = person(revokedAccount, 'revokedracer')
    await admin.db.insert(authIdentities).values({ ...revokedRacer.identity, accountId: revokedRacer.account.id })
    await installRacerControls(revokedRacer.account.id)
    await attest(revokedRacer)
    await accept(revokedRacer)
    const revokedQuote = await resolve(revokedRacer)
    assert.equal(revokedQuote.status, 'available')
    const revokedAdmitted = await admit(revokedRacer, revokedQuote)
    assert.equal(revokedAdmitted.status, 'admitted')
    const revokedPayment = await settle(revokedRacer, revokedAdmitted.checkoutId, 1000, `txn-c15e-revrace-${suffix}`)
    await succeedCheckout(revokedAdmitted.checkoutId)
    const revokedCaseRef = `case-c15e-revrace-${suffix}`

    const { rows: revokedWindowRows } = await admin.db.execute<{ starts_at: string; ends_at: string }>(sql`
      select t.starts_at::text as starts_at, (t.starts_at + interval '720 hours')::text as ends_at
      from (select clock_timestamp() - interval '719 hours' as starts_at) t
    `)
    // The revoked-grant fixture through the migration's seams, exactly as a durable
    // revocation would have left it: born granted, its granted and revoked ledger rows, then
    // the guarded transition to 'revoked' with revoked_at and revoke_reason set.
    const revokedGrantId = randomUUID()
    const revokedEventId = randomUUID()
    await admin.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'insert:' + revokedGrantId}, true)`)
      await tx.execute(sql`
        insert into public.access_grants (id, account_id, payment_id, starts_at, ends_at, state)
        values (${revokedGrantId}, ${revokedRacer.account.id}, ${revokedPayment},
          ${revokedWindowRows[0].starts_at}::timestamptz, ${revokedWindowRows[0].ends_at}::timestamptz, 'granted')
      `)
      await tx.execute(sql`select set_config('resume_studio.commerce_ledger_insert', ${revokedGrantId}, true)`)
      await tx.execute(sql`
        insert into public.access_grant_events
          (id, grant_id, account_id, payment_id, event_type, authority, case_ref, event_ref, reason, evidence_digest)
        values (${randomUUID()}, ${revokedGrantId}, ${revokedRacer.account.id}, ${revokedPayment},
          'granted', 'settlement', ${revokedCaseRef}, ${`txn-c15e-revrace-${suffix}`},
          'Test-only revoked-grant fixture evidence', decode(repeat('ab', 32), 'hex'))
      `)
      await tx.execute(sql`
        insert into public.access_grant_events
          (id, grant_id, account_id, payment_id, event_type, authority, case_ref, event_ref, reason, evidence_digest)
        values (${revokedEventId}, ${revokedGrantId}, ${revokedRacer.account.id}, ${revokedPayment},
          'revoked', 'dispute', ${revokedCaseRef}, ${`event-c15e-revocation-${suffix}`},
          'Test-only revoked-grant fixture evidence', decode(repeat('ab', 32), 'hex'))
      `)
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'update:' + revokedGrantId}, true)`)
      await tx.execute(sql`
        update public.access_grants set state = 'revoked',
          revoked_at = ${revokedWindowRows[0].ends_at}::timestamptz - interval '1 hour',
          revoke_reason = 'Test-only dispute revocation fixture'
        where id = ${revokedGrantId}::uuid
      `)
    })
    const originalRevokedWindow = (await admin.db.execute<{
      state: string; starts_at: string; ends_at: string; revoked_at: string; revoke_reason: string
    }>(sql`select state, starts_at::text, ends_at::text, revoked_at::text, revoke_reason
      from public.access_grants where id = ${revokedGrantId}::uuid`)).rows[0]
    assert.equal(originalRevokedWindow.state, 'revoked')

    // Hold the exclusive #2 account lock with a named backend; every participating
    // operation — restore, revoke and admission — must queue behind that exact holder.
    const holder = rowHold((tx) => tx.execute(sql`select id from public.accounts
      where id = ${revokedRacer.account.id} for update`))
    const holderPid = await holder.locked.promise
    const restoreSql = 'select outcome, grant_id from commerce_access.restore_pass($1::public.governance_environment, $2, $3::uuid, $4::uuid, $5::uuid, $6::uuid)'
    const revokeSql = 'select outcome, grant_id from commerce_access.revoke_pass($1::public.governance_environment, $2, $3::uuid, $4::uuid, $5::uuid, $6)'
    const admitSql = `select outcome, checkout_id from commerce_access.admit_checkout(
      $1::public.governance_environment, $2, $3, $4::bigint, $5, $6::bigint, $7, $8, $9,
      $10::uuid, $11::uuid, $12::uuid, $13::uuid, $14::bigint, 'CAD', $15)`
    const { rows: quoteExpiryRows } = await admin.db.execute<{ at: string }>(sql`
      select (clock_timestamp() + interval '10 minutes')::text as at
    `)
    const admitArgs = ['test', deploymentId, deployment.issuer, identityDeployment.providerMaxSessionAgeMs,
      identityDeployment.providerActivityQualified, identityDeployment.providerTokenLifetimeMs,
      revokedRacer.identity.subject, syntheticMarketA, 'pass.synthetic', revokedRacer.account.id,
      revokedQuote.priceId, randomUUID(), revokedQuote.merchantAccountId, revokedQuote.amountMinor,
      quoteExpiryRows[0].at]

    const restoreClient = await connectCommerceClient()
    const revokeClient = await connectCommerceClient()
    const admitClient = await connectCommerceClient()
    try {
      const restorePromise = restoreClient.query<{ outcome: string }>(restoreSql,
        ['test', deploymentId, revokedPayment, revokedGrantId, revokedEventId, randomUUID()])
      const revokePromise = revokeClient.query<{ outcome: string }>(revokeSql,
        ['test', deploymentId, revokedPayment, revokedGrantId, randomUUID(), revokedCaseRef])
      const admissionPromise = admitClient.query<{ outcome: string; checkout_id: string }>(admitSql, admitArgs)
      try {
        const restoreQueued = await sessionQueuedBehind(holderPid, /restore_pass/)
        assert.ok(restoreQueued, 'the restoration backend must be blocked by the named #2 account-lock holder')
        assert.equal(restoreQueued.pid, backendPid(restoreClient), 'the restoration participant backend is the dispatched client')
        const revokeQueued = await sessionQueuedBehind(holderPid, /revoke_pass/)
        assert.ok(revokeQueued, 'the revocation backend must be blocked by the named #2 account-lock holder')
        assert.equal(revokeQueued.pid, backendPid(revokeClient), 'the revocation participant backend is the dispatched client')
        const admissionQueued = await sessionQueuedBehind(holderPid, /admit_checkout/)
        assert.ok(admissionQueued, 'the admission backend must be blocked by the named #2 account-lock holder')
        assert.equal(admissionQueued.pid, backendPid(admitClient), 'the admission participant backend is the dispatched client')
      } finally {
        holder.release.resolve()
      }
      await holder.held
      const [restoreResult, revokeResult, admissionResult] =
        await Promise.all([restorePromise, revokePromise, admissionPromise])
      const restoreRows = restoreResult.rows
      const revokeRows = revokeResult.rows
      const admittedRows = admissionResult.rows
      // All three outcomes are order-independent: the absent 12.5/13.1 authority denies the
      // restoration fail-closed, the already-revoked target denies revocation conflict, and
      // the revoked pass never blocks the new purchase (§4 "Restoration vs. concurrent new
      // purchase after revocation").
      assert.equal(restoreRows[0].outcome, 'authority_unavailable',
        'restoration of a structurally valid revoked grant denies fail-closed on the absent downstream authority')
      assert.equal(revokeRows[0].outcome, 'conflict', 'revocation of the already-revoked grant denies conflict after the lock')
      assert.equal(admittedRows[0].outcome, 'admitted', 'the concurrent new purchase on the revoked-pass account admits')
      const unchanged = (await admin.db.execute<{
        state: string; starts_at: string; ends_at: string; revoked_at: string; revoke_reason: string
      }>(sql`select state, starts_at::text, ends_at::text, revoked_at::text, revoke_reason
        from public.access_grants where id = ${revokedGrantId}::uuid`)).rows[0]
      assert.deepEqual(unchanged, originalRevokedWindow, 'the revoked grant keeps its original state, window and revocation evidence')
      const revocationLedger = (await admin.db.execute<{ event_type: string }>(sql`
        select event_type from public.access_grant_events
        where account_id = ${revokedRacer.account.id}::uuid order by event_type
      `)).rows
      assert.deepEqual(revocationLedger, [{ event_type: 'granted' }, { event_type: 'revoked' }],
        'zero restored ledger rows are introduced by the race')
      const { rows: revokedGrantCount } = await admin.db.execute<{ count: number }>(sql`
        select count(*)::int as count from public.access_grants where account_id = ${revokedRacer.account.id}::uuid
      `)
      assert.equal(revokedGrantCount[0].count, 1, 'no new grant state is created')
      const { rows: admittedCheckout } = await admin.db.execute<{ state: string }>(sql`
        select state from public.checkouts where id = ${admittedRows[0].checkout_id}::uuid
      `)
      assert.equal(admittedCheckout[0].state, 'pending')
    } finally {
      await restoreClient.end().catch(() => {})
      await revokeClient.end().catch(() => {})
      await admitClient.end().catch(() => {})
    }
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
