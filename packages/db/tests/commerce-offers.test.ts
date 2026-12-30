import { provisionDodoBinding } from './provider-fixture.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { commercePolicySchema, commerceRouteApprovalDigest, commerceRouteSchema, commerceTransitionDigest } from '@resume-studio/config/commerce-route'
import type { CommercePolicy, CommerceRoute } from '@resume-studio/config/commerce-route'
import { readCommerceCredentials } from '@resume-studio/config/commerce-deployment'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { settingsHistory } from '../../api-contract/src/governance.ts'
import { deployment } from '../../auth/tests/fixtures.ts'
import { eligibilityPolicyFixture, eligibilityQualificationsFixture, syntheticMarketA } from '../../config/tests/eligibility-fixture.ts'
import { legalDraftFixture, legalPolicyFixture, legalQualificationFixture } from '../../config/tests/legal-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../config/tests/privacy-fixture.ts'
import { connectDatabase } from '../src/client.ts'
import { createGovernanceAuthorityConnection, createPublicationGovernance, GovernanceError } from '../src/governance.ts'
import { bindGovernanceLogins } from './governance-command-fixture.ts'
import { migrateDatabase } from '../src/migrate.ts'
import { createPrivacyStore } from '../src/privacy.ts'
import { createPublicationPresentationRefresh } from '../src/refresh.ts'
import { createPublicationStore } from '../src/publication.ts'
import {
  accounts, authIdentities, paymentMerchantAccounts, sellerProfiles, settlementReconciliations, settlementRouteVersions,
} from '../src/schema.ts'
import { settings } from './settings.ts'

const context = () => ({ deadline: Date.now() + 10_000, signal: AbortSignal.timeout(10_000) })
const assertGovernance = (promise: Promise<unknown>, status: string) =>
  assert.rejects(promise, (error: unknown) => error instanceof GovernanceError && error.status === status)

// A bounded latch (#212): readiness waits carry a deadline, so a holder that never signals
// can never hang the suite, and holder failures propagate through `fail` to every waiter.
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

test('offers stay isolated from unrelated reads, registry-qualified and rollback-guarded', async (t) => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const database = `resume_offers_${suffix}`
  const adminUrl = new URL(settings.connectionUrl)
  adminUrl.pathname = '/postgres'
  const cluster = connectDatabase({ ...settings, connectionUrl: adminUrl.href })
  const fixtureUrl = new URL(settings.connectionUrl)
  fixtureUrl.pathname = `/${database}`
  const fixtureSettings = { ...settings, connectionUrl: fixtureUrl.href }
  const groups = ['bootstrap', 'governance', 'authority', 'identity', 'privacy', 'commerce'] as const
  const logins = Object.fromEntries(groups.map((group) => [group, `o_${group}_${suffix}`])) as Record<typeof groups[number], string>
  const closers: (() => Promise<unknown>)[] = []
  t.after(async () => {
    await Promise.allSettled(closers.map((close) => close()))
    try {
      await cluster.db.execute(sql`drop database if exists ${sql.identifier(database)} with (force)`)
      for (const login of Object.values(logins)) await cluster.db.execute(sql`drop role if exists ${sql.identifier(login)}`)
    } finally {
      await cluster.close()
    }
  })

  await cluster.db.execute(sql`create database ${sql.identifier(database)}`)
  await migrateDatabase(fixtureSettings)
  const admin = connectDatabase(fixtureSettings)
  closers.push(admin.close)
  for (const group of groups) {
    const role = group === 'bootstrap' ? 'resume_governance_bootstrap'
      : group === 'authority' ? 'resume_governance_authority' : `resume_${group}_runtime`
    await admin.db.execute(sql`create role ${sql.identifier(logins[group])} login password 'fixture-runtime' in role ${sql.identifier(role)}`)
    if (group === 'governance') {
      await admin.db.execute(sql`grant resume_governance_publish to ${sql.identifier(logins[group])}`)
    }
  }
  function connect(group: typeof groups[number]) {
    const url = new URL(fixtureUrl)
    url.username = logins[group]
    url.password = 'fixture-runtime'
    const pool = connectDatabase({ ...settings, connectionUrl: url.href })
    closers.push(pool.close)
    return pool.db
  }
  const bootstrapDb = connect('bootstrap')
  const governanceDb = connect('governance')
  const privacyDb = connect('privacy')
  const deploymentId = `offers-${suffix}`
  const credentialJson = JSON.stringify({
    api: { 'key.1': { provider: 'dodo', value: `dodo_test_${'a'.repeat(40)}` } },
    webhooks: { 'hook.1': { provider: 'dodo', value: `whsec_${'a'.repeat(40)}` } },
  })
  const credentials = readCommerceCredentials({ APP_ENVIRONMENT: 'test', COMMERCE_CREDENTIALS_JSON: credentialJson })
  const runtimeContext = verificationRuntimeContext(deployment)
  const binding = {
    environment: 'test' as const, issuer: deployment.issuer, deploymentId, commerceCredentials: credentials,
    runtimeContext: { ...runtimeContext, supportedCapabilities: [...runtimeContext.supportedCapabilities,
      'commerce.seller-routes' as const, 'commerce.offers' as const] },
  }
  const bootstrap = createPublicationGovernance(bootstrapDb, binding)
  await bindGovernanceLogins(admin.db, logins, binding)
  const authorityUrl = new URL(fixtureUrl)
  authorityUrl.username = logins.authority
  authorityUrl.password = 'fixture-runtime'
  const authority = createGovernanceAuthorityConnection({ ...settings, connectionUrl: authorityUrl.href })
  closers.push(authority.close)
  const governance = createPublicationGovernance(governanceDb, binding, authority)
  const [owner, candidate] = await admin.db.insert(accounts).values([{}, {}]).returning()
  const identity = { provider: 'clerk' as const, issuer: deployment.issuer, subject: `user_founder${suffix}` }
  const candidateIdentity = { ...identity, subject: `user_candidate${suffix}` }
  await admin.db.insert(authIdentities).values([
    { ...identity, accountId: owner.id }, { ...candidateIdentity, accountId: candidate.id },
  ])
  const actor = () => ({ ...context(), identity, accountId: owner.id,
    identityPolicyVersion: verificationRuntimeFixture('test').policies.identity!.policy.version, sessionExpiresAt: Date.now() + 5000 })
  const legal = legalPolicyFixture('test')
  const eligibility = eligibilityPolicyFixture('test')
  const privacy = privacyPolicyFixture('test')
  const baseRuntime = verificationRuntimeFixture('test')
  const governancePolicy = {
    schemaVersion: 1, environment: 'test', version: 'governance.1', ownerRoles: ['founder'],
    roles: [{ id: 'founder', kind: 'founder', permissions: [
      { action: 'governance.policy.change' }, { action: 'governance.history.read' },
      { action: 'commerce.seller.transition', section: 'commerce' },
      ...['commerce', 'presentation', 'legal'].flatMap((section) => ['settings.validate', 'settings.publish', 'settings.rollback',
        'settings.history.read'].map((action) => ({ action, section }))),
    ] }],
  }
  const evidence = [
    { ...runtimeContext.qualifications![0], source: 'local-publication' },
    ...eligibilityQualificationsFixture('test', 'local-publication'),
    legalQualificationFixture('test', legal, { source: 'local-publication' }),
    privacyQualificationFixture('test', 'local-publication'),
  ]
  for (const row of evidence) {
    await admin.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
      values ('test', ${deploymentId}, ${row.id}, ${JSON.stringify(row)}::jsonb)`)
  }
  const founderRef = `founder-${suffix}`
  await admin.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
    values ('test', ${deploymentId}, ${owner.id}, ${founderRef})`)
  const plan = {
    environment: 'test', deploymentId, ownerId: owner.id, requestId: randomUUID(), expectedActivePublication: null,
    reason: 'Offers isolation bootstrap',
    runtime: { ...baseRuntime, policies: {
      ...baseRuntime.policies, governance: governancePolicy, legal, eligibility, privacy,
    } },
    grants: [{ accountId: owner.id, roleId: 'founder', founderEvidence: founderRef }],
  }
  await admin.db.execute(sql`insert into config_bootstrap_approvals
    (environment, deployment_id, request_id, reference, approver_id, executor, expires_at, plan)
    values ('test', ${deploymentId}, ${plan.requestId}, ${plan.requestId}, ${owner.id}, 'fixture', now() + interval '10 minutes',
      ${JSON.stringify(plan)}::jsonb)`)
  await bootstrap.bootstrap(context(), plan)

  async function activeReference() {
    const { rows } = await admin.db.execute<{ id: string; version: number }>(sql`
      select p.id, p.version from config_publications p
      join active_config_publications a on a.environment = p.environment and a.publication_id = p.id
      where a.environment = 'test'
    `)
    return { kind: 'published' as const, publication: { id: rows[0].id, version: rows[0].version } }
  }
  async function publicationBy(version: number) {
    const { rows } = await admin.db.execute<{ id: string }>(sql`
      select id from config_publications where environment = 'test' and version = ${version}
    `)
    return { kind: 'published' as const, publication: { id: rows[0].id, version } }
  }
  async function registerRoute(version: number, disclosureLabel = 'Verification Merchant of Record', expiresAtMs?: number) {
    const [supplier] = await admin.db.insert(sellerProfiles).values({
      environment: 'test', founderAccountId: owner.id, supportContactRef: 'support.1', state: 'active', createdBy: owner.id,
    }).returning()
    const [merchant] = await admin.db.insert(paymentMerchantAccounts).values({
      environment: 'test', sellerId: supplier.id, provider: 'dodo', providerMerchantRef: `fixture-merchant-${version}`,
      apiCredentialRef: 'key.1', webhookSecretRef: 'hook.1', state: 'active',
    }).returning()
    await provisionDodoBinding(admin.db, deploymentId, merchant.id)
    const id = randomUUID()
    const route = commerceRouteSchema.parse({
      routeKey: 'fixture-route', sellerProfileId: supplier.id, merchantAccountId: merchant.id,
      routeVersionId: id, provider: 'dodo', sellerOfRecord: { reference: 'disclosure.1', label: disclosureLabel },
      supportedMarkets: [syntheticMarketA], chargeCurrency: 'CAD', remittanceCurrency: 'USD', bankCreditCurrency: 'EUR',
      qualification: `route-evidence.${version}`,
    })
    const registry = {
      environment: 'test' as const, deploymentId, version, founderAccountId: supplier.founderAccountId,
      supportContactRef: supplier.supportContactRef, providerMerchantRef: merchant.providerMerchantRef,
      apiCredentialRef: merchant.apiCredentialRef, webhookSecretRef: merchant.webhookSecretRef,
      settlementAccountRef: 'bank.1', evidenceRef: 'fixture.1',
    }
    const digest = commerceRouteApprovalDigest(route, registry)
    const release = await governance.approveCommerce(actor(), {
      requestId: randomUUID(), expectedPublicationId: (await activeReference()).publication.id, expectedDesignation: 1,
      purpose: 'commerce-route', targetEvidenceDigest: digest, reason: 'Approve synthetic route evidence',
    })
    await admin.db.insert(settlementRouteVersions).values({
      id, environment: 'test', sellerId: supplier.id, merchantAccountId: merchant.id, routeKey: route.routeKey, version,
      supportedMarkets: route.supportedMarkets, chargeCurrency: route.chargeCurrency, remittanceCurrency: route.remittanceCurrency,
      bankCreditCurrency: route.bankCreditCurrency, sellerDisclosureRef: route.sellerOfRecord.reference,
      sellerDisclosureLabel: route.sellerOfRecord.label, settlementAccountRef: registry.settlementAccountRef,
      evidenceRef: registry.evidenceRef, releaseApprovalId: release.targetId, digestSha256: digest,
    })
    const { qualification, ...qualified } = route
    const routeEvidence = { ...qualified, id: qualification, environment: 'test', kind: 'commerce-seller-route',
      source: 'local-publication', status: 'current', releaseOwnerApprovalDigest: digest,
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}) }
    await admin.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
      values ('test', ${deploymentId}, ${qualification}, ${JSON.stringify(routeEvidence)}::jsonb)`)
    return { route, merchant }
  }
  const { route, merchant } = await registerRoute(1)
  const terms = legal.contractual.documents['refund-pass-terms']
  const offerFor = (amountMinor: number, routeVersionId: string = route.routeVersionId) => ({
    offerId: 'pass.synthetic', market: syntheticMarketA, currency: 'CAD', amountMinor, durationDays: 30,
    expiryTermsRef: terms.version, refundTermsRef: terms.version, providerPriceRef: 'fixture_price_1',
    routeVersionId,
    allowances: { allowancesSchemaVersion: 1, units: [
      { unit: 'ai.completions.budget', definitionVersion: 1, included: 4 },
      { unit: 'assessments.runs', definitionVersion: 1, included: 3 },
      { unit: 'exports.document.credits', definitionVersion: 1, included: 2 },
    ] },
  })
  const commercePolicyFor = (offers?: { schemaVersion: 1; offers: unknown[] }, routeOf: CommerceRoute = route): CommercePolicy =>
    commercePolicySchema.parse({
      schemaVersion: 1, environment: 'test', version: 'commerce.fixture', activeSellerProfileId: routeOf.sellerProfileId,
      routes: [routeOf], ...(offers ? { offers: { ...offers, version: 'offers.fixture' } } : {}),
    })

  let replayRoutePublish: (() => ReturnType<typeof governance.publishSettings>) | undefined
  let replayRouteRollback: (() => ReturnType<typeof governance.rollbackSettings>) | undefined

  async function publishCommerce(values: { activeSellerProfileId: string; routes: CommerceRoute[]; offers?: { schemaVersion: 1; offers: unknown[] } },
    previous?: CommercePolicy) {
    const active = await activeReference()
    const release = await governance.approveCommerce(actor(), {
      requestId: randomUUID(), expectedPublicationId: active.publication.id, expectedDesignation: 1,
      purpose: 'commerce-transition', targetEvidenceDigest: commerceTransitionDigest(previous,
        commercePolicyFor(values.offers, values.routes[0]), {}),
      reason: 'Approve synthetic commerce publication',
    })
    const request = {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1, reason: 'Publish synthetic commerce policy', expectedActivePublication: active,
        changes: [{ section: 'commerce', values }],
      },
      commerceTransition: { approvalId: release.targetId, reconciliations: {} },
    }
    replayRoutePublish ??= () => governance.publishSettings(actor(), request)
    return governance.publishSettings(actor(), request)
  }
  const publishOffers = (offers: { schemaVersion: 1; offers: unknown[] }, previous?: CommercePolicy) =>
    publishCommerce({ activeSellerProfileId: route.sellerProfileId, routes: [route], offers }, previous)
  const publishRoutesOnly = () =>
    publishCommerce({ activeSellerProfileId: route.sellerProfileId, routes: [route] })

  const store = createPublicationStore(governanceDb, binding)
  const refresh = createPublicationPresentationRefresh(governanceDb, {
    environment: 'test', deploymentId, runtimeContext: binding.runtimeContext,
  })
  const privacyStore = createPrivacyStore(privacyDb, binding)
  const publicOffersProjection = () => store.readPublicOffers()
  const readPrivacy = () => privacyStore.read({ ...context(), identity: candidateIdentity, accountId: candidate.id }, context())
  async function setActiveOffersAmount(amountMinor: number) {
    await admin.db.execute(sql`
      update settings_versions s set settings = jsonb_set(settings, '{commerce,offers,offers,0,amountMinor}',
        to_jsonb(${amountMinor}::int))
      from config_publications p
      where p.environment = 'test' and p.settings_id = s.id
        and p.id = (select publication_id from active_config_publications where environment = 'test')
    `)
  }
  async function activeOffersVersion() {
    const current = await store.current(governanceDb, true)
    return current.policies.commerce?.offers?.version
  }
  const expectedProjection = (amountMinor: number, disclosureLabel: string, version: string) => ({
    version,
    offers: [{
      offerId: 'pass.synthetic', market: syntheticMarketA, currency: 'CAD', amountMinor, durationDays: 30,
      refundTermsRef: terms.version, expiryTermsSummary: terms.summary, sellerDisclosureLabel: disclosureLabel,
    }],
  })
  // Bounded shared-runtime read: the authentication-facing read must stay available while the
  // dedicated commerce paths contend on registry locks.
  async function boundedSharedRead(limitMs = 5_000) {
    return Promise.race([
      store.read(),
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error('shared runtime read blocked on commerce contention')), limitMs)
        timer.unref?.()
      }),
    ])
  }
  // Prove the blocker with pg_blocking_pids: find the session whose wait is caused by `blocker`
  // and whose current statement matches `pattern`.
  async function sessionBlockedBy(blocker: number, pattern: RegExp, limitMs = 5_000) {
    const deadline = Date.now() + limitMs
    for (;;) {
      const { rows } = await admin.db.execute<{ pid: number; blockers: number[]; query: string }>(sql`
        select pid, pg_blocking_pids(pid) as blockers, query from pg_stat_activity
        where cardinality(pg_blocking_pids(pid)) > 0 and pid <> pg_backend_pid()`)
      const hit = rows.find(({ blockers, query }) => blockers.includes(blocker) && pattern.test(query))
      if (hit) return hit
      if (Date.now() > deadline) throw new Error(`no session blocked by ${blocker} on /${pattern}/`)
      await new Promise((done) => setTimeout(done, 25))
    }
  }
  async function blockingPidsOf(pid: number) {
    const { rows } = await admin.db.execute<{ blockers: number[] }>(sql`select pg_blocking_pids(${pid}) as blockers`)
    return rows[0]?.blockers ?? []
  }
  type AdminTx = Parameters<Parameters<typeof admin.db.transaction>[0]>[0]
  // Hold an uncommitted row lock in a dedicated session; `locked` resolves with the holder's
  // backend pid once the lock is acquired, and `release` frees it. Readiness is bounded by the
  // latch deadline, and a holder-query rejection before signalling readiness propagates to
  // every waiter, so acquisition failure can never hang a test (#212); the fixture
  // transaction rolls back on failure, and `held` keeps the failure observable afterwards.
  function rowHold(execute: (tx: AdminTx) => Promise<unknown>, acquireDeadlineMs = 10_000) {
    const locked = latch<number>(acquireDeadlineMs)
    const release = latch<void>()
    const held = admin.db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
      await execute(tx)
      locked.resolve(rows[0]!.pid)
      await release.promise
    })
    held.then(() => {}, (error) => {
      locked.fail(error instanceof Error ? error : new Error('fixture holder transaction failed', { cause: error }))
    })
    return { locked, release, held }
  }

  // Variant of rowHold whose holder transaction rolls back on release (#211): an aborted
  // blocker leaves the merchant row version unchanged, so the projector's parked row-lock
  // wait completes without re-evaluating the registry assertion against a post-wait clock —
  // the projector's own post-wait clock read stays the only freshness gate for the route
  // evidence that was already judged current before the wait.
  function rowHoldRollback(execute: (tx: AdminTx) => Promise<unknown>, acquireDeadlineMs = 10_000) {
    const locked = latch<number>(acquireDeadlineMs)
    const release = latch<void>()
    const held = admin.db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
      await execute(tx)
      locked.resolve(rows[0]!.pid)
      await release.promise
      throw new Error('row hold rolled back')
    })
    held.then(() => {}, (error) => {
      locked.fail(error instanceof Error ? error : new Error('fixture holder transaction failed', { cause: error }))
    })
    return { locked, release, held }
  }

  await publishRoutesOnly()
  const [reconciliation] = await admin.db.insert(settlementReconciliations).values({
    id: 'a589c335-0dad-42f2-8ab3-296d3f69c411', environment: 'test', merchantAccountId: merchant.id, routeVersionId: route.routeVersionId,
    coverageRef: 'fixture-coverage.1', balances: [], openObligationsDisposition: 'originating-merchant',
    state: 'verified', verifierAccountId: owner.id, evidenceRef: 'fixture-reconciliation.1',
  }).returning()

  await t.test('route-only rollback to before commerce is allowed when neither publication carries offers', async () => {
    const active = await activeReference()
    const retirement = await governance.approveCommerce(actor(), {
      requestId: randomUUID(), expectedPublicationId: active.publication.id, expectedDesignation: 1,
      purpose: 'commerce-transition', targetEvidenceDigest: commerceTransitionDigest(commercePolicyFor(), undefined,
        { [route.routeVersionId]: reconciliation.id }),
      reason: 'Approve synthetic route retirement',
    })
    const request = {
      requestId: randomUUID(), reason: 'Retire the seller route before offers were configured',
      expectedActivePublication: active, target: await publicationBy(1),
      commerceTransition: { approvalId: retirement.targetId, reconciliations: { [route.routeVersionId]: reconciliation.id } },
    }
    await assertGovernance(governance.rollbackSettings(actor(), { ...request, commerceTransition: undefined }), 'access_denied')
    await assertGovernance(governance.rollbackSettings(actor(), {
      ...request, commerceTransition: { approvalId: retirement.targetId, reconciliations: {} },
    }), 'access_denied')
    const rollback = await governance.rollbackSettings(actor(), request)
    replayRouteRollback = () => governance.rollbackSettings(actor(), request)
    assert.ok(rollback)
    assert.equal((await store.current(governanceDb, true)).policies.commerce, undefined)
    // The route retirement is recorded in redacted settings history (commerce version pair, no offer content).
    const entries = await governance.publicationHistory(actor(), { sections: ['commerce'] })
    settingsHistory.parse(entries)
    const retirementEntry = entries.find(({ id }) => id === rollback.targetId)
    assert.ok(retirementEntry && retirementEntry.changes.sections.includes('commerce') &&
      retirementEntry.changes.versions.some(({ section, before, after }) =>
        section === 'commerce' && before !== null && after === null))
    assert.equal(retirementEntry?.changes.offers, undefined)
    // Reintroducing commerce is a fresh publication, not a rollback of the retirement.
    await publishRoutesOnly()
  })

  const firstOffers = { schemaVersion: 1 as const, offers: [offerFor(1000)] }
  const firstReceipt = await publishOffers(firstOffers, commercePolicyFor())

  await t.test('malformed offers never break privacy consent reads, legal refresh or public projections', async () => {
    const version = await activeOffersVersion()
    // The authoritative projection runs exclusively through the restricted DB store.
    const projection = await publicOffersProjection()
    assert.ok(projection)
    assert.deepEqual(projection, expectedProjection(1000, route.sellerOfRecord.label, version!))
    assert.equal((await readPrivacy()).status, 'available')

    // Corrupt only the stored offers; every unrelated read path stays available.
    await setActiveOffersAmount(0)
    const view = await readPrivacy()
    assert.equal(view.status, 'available')
    assert.ok(view.status === 'available' && view.policy.version === privacy.version)
    const admission = await refresh.refresh({ environment: 'test', eventKind: 'configuration.published', aggregateId: firstReceipt.targetId })
    assert.equal(admission.status, 'admitted')
    assert.ok(await refresh.hydrate())
    assert.equal((await refresh.readLiveLegalSnapshot()).projection.status, 'available')
    assert.equal(await publicOffersProjection(), undefined)
    // The shared authentication-facing read omits commerce entirely: it neither loads commerce
    // evidence nor takes any registry lock, so malformed offers cannot hide qualified identity.
    const runtimeRead = await store.read()
    assert.ok(runtimeRead.identity)
    assert.equal(runtimeRead.commerce, undefined)

    // Governance writes still fail closed on the corrupted publication.
    await assertGovernance(governance.validateSettings(actor(), JSON.stringify({
      schemaVersion: 1, expectedActivePublication: await activeReference(), reason: 'Corrupted base',
      changes: [{ section: 'presentation', values: { ...baseRuntime.policies.presentation.brand, '--rs-brand-highlight': '#F8CC70' } }],
    })), 'unavailable')

    await setActiveOffersAmount(1000)
    assert.ok(await publicOffersProjection())
  })

  await t.test('settings history records redacted offer version transitions and stays readable despite malformed offers', async () => {
    const repriceReceipt = await publishOffers(
      { schemaVersion: 1, offers: [offerFor(1250)] }, commercePolicyFor(firstOffers))
    const { rows: versions } = await admin.db.execute<{ version: number; offers_version: string }>(sql`
      select p.version, s.settings->'commerce'->'offers'->>'version' as offers_version
      from config_publications p
      join settings_versions s on s.environment = p.environment and s.id = p.settings_id
      where p.environment = 'test'
        and (p.id = ${firstReceipt.targetId} or p.id = ${repriceReceipt.targetId}) order by p.version
    `)
    const entries = await governance.publicationHistory(actor(), { sections: ['commerce'] })
    settingsHistory.parse(entries)
    const latest = entries.find(({ id }) => id === repriceReceipt.targetId)
    assert.ok(latest)
    // Only the redacted offer version pair is reported, never offer content.
    assert.deepEqual(latest.changes.offers, { before: versions[0].offers_version, after: versions[1].offers_version })
    assert.notEqual(latest.changes.offers.before, latest.changes.offers.after)
    assert.ok((await governance.governanceHistory(actor())).length > 0)

    // A malformed stored offers section hides unrelated settings history neither from authorized
    // operators nor from the redaction contract (Topic 12.1 §2.3), while governance mutations and
    // operator authorization keep failing closed.
    await setActiveOffersAmount(0)
    const duringCorruption = await governance.publicationHistory(actor(), { sections: ['commerce'] })
    settingsHistory.parse(duringCorruption)
    assert.ok(duringCorruption.some(({ id }) => id === repriceReceipt.targetId))
    assert.ok(duringCorruption.some(({ id }) => id === firstReceipt.targetId))
    await assertGovernance(governance.publicationHistory(
      { ...context(), identity: candidateIdentity, accountId: candidate.id }, { sections: ['commerce'] }), 'access_denied')
    await assertGovernance(governance.validateSettings(actor(), JSON.stringify({
      schemaVersion: 1, expectedActivePublication: await activeReference(), reason: 'Corrupted base',
      changes: [{ section: 'presentation', values: { ...baseRuntime.policies.presentation.brand, '--rs-brand-highlight': '#F8CC70' } }],
    })), 'unavailable')
    await setActiveOffersAmount(1250)
    assert.ok(await publicOffersProjection())
  })

  await t.test('a same-catalog rollback never changes offers and keeps route-only rollback available', async () => {
    const active = await activeReference()
    const offers1250 = commercePolicyFor({ schemaVersion: 1, offers: [offerFor(1250)] })
    // Restoration (re-pricing) through rollback is denied while the route is unchanged, so no
    // reconciliation requirement could be the denial cause (Topic 12.1 §1.4.5).
    const restoreApproval = await governance.approveCommerce(actor(), {
      requestId: randomUUID(), expectedPublicationId: active.publication.id, expectedDesignation: 1,
      purpose: 'commerce-transition', targetEvidenceDigest: commerceTransitionDigest(offers1250, commercePolicyFor(firstOffers), {}),
      reason: 'Approve synthetic offers restoration',
    })
    await assertGovernance(governance.rollbackSettings(actor(), {
      requestId: randomUUID(), reason: 'Restore a prior offer set', expectedActivePublication: active,
      target: await publicationBy(5), commerceTransition: { approvalId: restoreApproval.targetId, reconciliations: {} },
    }), 'access_denied')
    // Removal down to a routes-only publication is denied by the offer guard itself.
    const removalApproval = await governance.approveCommerce(actor(), {
      requestId: randomUUID(), expectedPublicationId: active.publication.id, expectedDesignation: 1,
      purpose: 'commerce-transition', targetEvidenceDigest: commerceTransitionDigest(offers1250, commercePolicyFor(), {}),
      reason: 'Approve synthetic offers removal',
    })
    await assertGovernance(governance.rollbackSettings(actor(), {
      requestId: randomUUID(), reason: 'Remove offers through rollback', expectedActivePublication: active,
      target: await publicationBy(2), commerceTransition: { approvalId: removalApproval.targetId, reconciliations: {} },
    }), 'access_denied')
    // Removal down to before commerce was configured is denied even though the outgoing
    // reconciliation is otherwise valid, proving the offer guard itself causes the denial.
    const retirementApproval = await governance.approveCommerce(actor(), {
      requestId: randomUUID(), expectedPublicationId: active.publication.id, expectedDesignation: 1,
      purpose: 'commerce-transition', targetEvidenceDigest: commerceTransitionDigest(offers1250, undefined,
        { [route.routeVersionId]: reconciliation.id }),
      reason: 'Approve synthetic route retirement',
    })
    await assertGovernance(governance.rollbackSettings(actor(), {
      requestId: randomUUID(), reason: 'Remove commerce through rollback', expectedActivePublication: active,
      target: await publicationBy(1), commerceTransition: { approvalId: retirementApproval.targetId,
        reconciliations: { [route.routeVersionId]: reconciliation.id } },
    }), 'access_denied')
    assert.equal((await store.current(governanceDb, true)).policies.commerce?.offers?.offers[0].amountMinor, 1250)

    // Same-catalog rollback of an unrelated settings section keeps the active offers untouched (§1.4.5 path A).
    const offersVersionBefore = (await store.current(governanceDb, true)).policies.commerce?.offers?.version
    const presentation = await governance.publishSettings(actor(), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1, reason: 'Publish synthetic presentation change', expectedActivePublication: await activeReference(),
        changes: [{ section: 'presentation', values: { ...baseRuntime.policies.presentation.brand, '--rs-brand-highlight': '#F8CC70' } }],
      },
    })
    assert.ok(presentation)
    await governance.rollbackSettings(actor(), {
      requestId: randomUUID(), reason: 'Restore the prior presentation', expectedActivePublication: await activeReference(),
      target: await publicationBy(6),
    })
    const restored = await store.current(governanceDb, true)
    assert.equal(restored.policies.presentation.version, baseRuntime.policies.presentation.version)
    assert.equal(restored.policies.commerce?.offers?.version, offersVersionBefore)
    assert.equal(restored.policies.commerce?.offers?.offers[0].amountMinor, 1250)
    assert.ok(await publicOffersProjection())
  })

  await t.test('an uncommitted merchant update makes the projector wait, then fail closed after commit', async () => {
    // The authoritative registry is enforced inside the projector's own transaction: an inactive
    // merchant invalidates the still-'current' evidence (Topic 12.1 §2.2). The race starts from
    // an active merchant, a valid draft and a successful offer read.
    const draft = JSON.stringify({
      schemaVersion: 1, expectedActivePublication: await activeReference(), reason: 'Reprice the synthetic offer',
      changes: [{ section: 'commerce', values: {
        activeSellerProfileId: route.sellerProfileId, routes: [route],
        offers: { schemaVersion: 1, offers: [offerFor(1500)] },
      } }],
    })
    assert.equal((await governance.validateSettings(actor(), draft)).status, 'valid')
    const version = await activeOffersVersion()
    assert.deepEqual(await publicOffersProjection(), expectedProjection(1250, route.sellerOfRecord.label, version!))
    const hold = rowHold((tx) => tx.execute(
      sql`update payment_merchant_accounts set state = 'drain_only' where id = ${merchant.id}`))
    const merchantPid = await hold.locked.promise
    try {
      const projection = publicOffersProjection()
      // The projector waits on the uncommitted exclusive merchant row lock.
      const waiter = await sessionBlockedBy(merchantPid, /assert_registry_route/)
      assert.ok(waiter.blockers.includes(merchantPid))
      // While the projector waits, the shared authentication read returns qualified identity with
      // commerce absent, and privacy consent reads and legal refresh stay available.
      const shared = await boundedSharedRead()
      assert.ok(shared.identity)
      assert.equal(shared.commerce, undefined)
      assert.equal((await readPrivacy()).status, 'available')
      assert.equal((await refresh.readLiveLegalSnapshot()).projection.status, 'available')
      // Committing the drain makes the projector fail closed on the withdrawn registry row.
      hold.release.resolve()
      assert.equal(await projection, undefined)
    } finally {
      hold.release.resolve()
    }
    await hold.held
    // After the registry withdrawal, draft validation reports the withdrawn route while the
    // shared read keeps serving authentication-adjacent traffic without any commerce lock.
    const denied = await governance.validateSettings(actor(), draft)
    assert.equal(denied.status, 'invalid')
    if (denied.status === 'invalid') {
      assert.ok(denied.findings.some(({ code, capability }) =>
        code === 'qualification_missing' && capability === 'commerce.seller-routes'), JSON.stringify(denied.findings))
    }
    assert.equal(await publicOffersProjection(), undefined)
    const after = await store.read()
    assert.ok(after.identity)
    assert.equal(after.commerce, undefined)
    assert.equal((await readPrivacy()).status, 'available')
    assert.equal((await refresh.readLiveLegalSnapshot()).projection.status, 'available')
  })

  // Routes for the cutover and revocation races. Registry withdrawals are permanent, so each race
  // that ends a route's eligibility stages a fresh eligible route first.
  const second = await registerRoute(2, 'Second Route Merchant of Record')
  const third = await registerRoute(3, 'Third Route Merchant of Record')
  const fourth = await registerRoute(4, 'Fourth Route Merchant of Record')
  const [reconciliationB] = await admin.db.insert(settlementReconciliations).values({
    environment: 'test', merchantAccountId: second.merchant.id, routeVersionId: second.route.routeVersionId,
    coverageRef: 'fixture-coverage.2', balances: [], openObligationsDisposition: 'originating-merchant',
    state: 'verified', verifierAccountId: owner.id, evidenceRef: 'fixture-reconciliation.2',
  }).returning()
  const [reconciliationC] = await admin.db.insert(settlementReconciliations).values({
    environment: 'test', merchantAccountId: third.merchant.id, routeVersionId: third.route.routeVersionId,
    coverageRef: 'fixture-coverage.3', balances: [], openObligationsDisposition: 'originating-merchant',
    state: 'verified', verifierAccountId: owner.id, evidenceRef: 'fixture-reconciliation.3',
  }).returning()
  // Approved publishSettings cutover with a valid outgoing reconciliation.
  async function cutover(targetRoute: CommerceRoute,
    targetOffers: { schemaVersion: 1; offers: unknown[] }, previous: CommercePolicy,
    reconciliations: Record<string, string>) {
    const active = await activeReference()
    const release = await governance.approveCommerce(actor(), {
      requestId: randomUUID(), expectedPublicationId: active.publication.id, expectedDesignation: 1,
      purpose: 'commerce-transition',
      targetEvidenceDigest: commerceTransitionDigest(previous, commercePolicyFor(targetOffers, targetRoute), reconciliations),
      reason: 'Approve synthetic commerce cutover',
    })
    return () => governance.publishSettings(actor(), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1, reason: 'Publish synthetic commerce cutover', expectedActivePublication: active,
        changes: [{ section: 'commerce', values: {
          activeSellerProfileId: targetRoute.sellerProfileId, routes: [targetRoute], offers: targetOffers,
        } }],
      },
      commerceTransition: { approvalId: release.targetId, reconciliations },
    })
  }

  await t.test('reader-first cutover: the projector completes A while the writer queues, then publishes B', async () => {
    // Stage eligible A: a fresh route (the first route's registry row was drained above).
    const offersA = { schemaVersion: 1 as const, offers: [offerFor(1250)] }
    const offersB = { schemaVersion: 1 as const, offers: [offerFor(1500, second.route.routeVersionId)] }
    await (await cutover(second.route, offersB, commercePolicyFor(offersA),
      { [route.routeVersionId.toUpperCase()]: reconciliation.id.toUpperCase() }))()
    const versionA = await activeOffersVersion()
    assert.deepEqual(await publicOffersProjection(), expectedProjection(1500, second.route.sellerOfRecord.label, versionA!))
    // Eligible B: the third route, with distinct price, disclosure and offer version.
    const offersC = { schemaVersion: 1 as const, offers: [offerFor(1750, third.route.routeVersionId)] }
    const publish = await cutover(third.route, offersC, commercePolicyFor(offersB, second.route),
      { [second.route.routeVersionId]: reconciliationB.id })
    // Hold A's merchant row so the projector pauses holding the shared advisory lock.
    const hold = rowHold((tx) => tx.execute(
      sql`update payment_merchant_accounts set state = 'active' where id = ${second.merchant.id}`))
    const merchantPid = await hold.locked.promise
    try {
      const projection = publicOffersProjection()
      const projector = await sessionBlockedBy(merchantPid, /assert_registry_route/)
      // The approved writer queues behind the projector's shared advisory lock.
      const writer = publish()
      const queued = await sessionBlockedBy(projector.pid, /write_settings_publication/)
      assert.ok(queued.blockers.includes(projector.pid))
      // The shared authentication read is isolated from the qualification contention.
      const shared = await boundedSharedRead()
      assert.ok(shared.identity)
      assert.equal(shared.commerce, undefined)
      // Release A's merchant row: the projector completes A, then the writer commits B.
      hold.release.resolve()
      assert.deepEqual(await projection, expectedProjection(1500, second.route.sellerOfRecord.label, versionA!))
      await writer
      const versionB = await activeOffersVersion()
      assert.notEqual(versionB, versionA)
      assert.deepEqual(await publicOffersProjection(),
        expectedProjection(1750, third.route.sellerOfRecord.label, versionB!))
    } finally {
      hold.release.resolve()
    }
    await hold.held
  })

  await t.test('writer-first cutover: the writer holds the advisory lock while the projector queues', async () => {
    // Active publication is the third route; the cutover target is the eligible second route
    // again, with a valid outgoing reconciliation for the third route.
    const offersB = { schemaVersion: 1 as const, offers: [offerFor(1500, second.route.routeVersionId)] }
    const offersC = { schemaVersion: 1 as const, offers: [offerFor(1750, third.route.routeVersionId)] }
    const versionC = await activeOffersVersion()
    assert.deepEqual(await publicOffersProjection(),
      expectedProjection(1750, third.route.sellerOfRecord.label, versionC!))
    const publish = await cutover(second.route, offersB, commercePolicyFor(offersC, third.route),
      { [third.route.routeVersionId]: reconciliationC.id })
    // Hold B's (the target's) evidence row so the writer pauses after taking the exclusive
    // advisory lock, inside its qualification-evidence read.
    const hold = rowHold((tx) => tx.execute(sql`update identity_qualifications set evidence = evidence
      where environment = 'test' and deployment_id = ${deploymentId} and id = ${second.route.qualification}`))
    const evidencePid = await hold.locked.promise
    try {
      const writer = publish()
      const pausedWriter = await sessionBlockedBy(evidencePid, /write_settings_publication/)
      // The projector queues on the writer's exclusive advisory lock.
      const projection = publicOffersProjection()
      const queued = await sessionBlockedBy(pausedWriter.pid, /pg_advisory_xact_lock_shared/)
      assert.ok(queued.blockers.includes(pausedWriter.pid))
      const shared = await boundedSharedRead()
      assert.ok(shared.identity)
      assert.equal(shared.commerce, undefined)
      // Release the evidence row: the writer commits the cutover, and the projector's first
      // return reflects the newly published route set.
      hold.release.resolve()
      await writer
      assert.deepEqual(await projection,
        expectedProjection(1500, second.route.sellerOfRecord.label, (await activeOffersVersion())!))
    } finally {
      hold.release.resolve()
    }
    await hold.held
  })

  await t.test('an uncommitted qualification revocation makes the projector wait, then fail closed after commit', async () => {
    // Active merchant and a successful offer read open the race.
    assert.ok(await publicOffersProjection())
    const hold = rowHold((tx) => tx.execute(sql`update identity_qualifications
      set evidence = jsonb_set(evidence, '{status}', '"revoked"')
      where environment = 'test' and deployment_id = ${deploymentId} and id = ${second.route.qualification}`))
    const revokerPid = await hold.locked.promise
    try {
      const projection = publicOffersProjection()
      // The projector waits on the evidence row the revocation holds.
      const waiter = await sessionBlockedBy(revokerPid, /lock_identity_qualification/)
      assert.ok(waiter.blockers.includes(revokerPid))
      const shared = await boundedSharedRead()
      assert.ok(shared.identity)
      assert.equal(shared.commerce, undefined)
      hold.release.resolve()
      assert.equal(await projection, undefined)
    } finally {
      hold.release.resolve()
    }
    await hold.held
  })

  await t.test('reader-first revocation queues behind the projector and denies only the next read', async () => {
    // Stage an eligible route: the second route's qualification was revoked above, so cutover
    // to a fourth route with a distinct price, disclosure and offer version.
    const offersD = { schemaVersion: 1 as const, offers: [offerFor(2000, fourth.route.routeVersionId)] }
    const offersB = { schemaVersion: 1 as const, offers: [offerFor(1500, second.route.routeVersionId)] }
    await (await cutover(fourth.route, offersD, commercePolicyFor(offersB, second.route),
      { [second.route.routeVersionId]: reconciliationB.id }))()
    const versionD = await activeOffersVersion()
    assert.deepEqual(await publicOffersProjection(),
      expectedProjection(2000, fourth.route.sellerOfRecord.label, versionD!))
    // Pause the projector on the active merchant row after it locks the evidence.
    const hold = rowHold((tx) => tx.execute(
      sql`update payment_merchant_accounts set state = 'active' where id = ${fourth.merchant.id}`))
    const merchantPid = await hold.locked.promise
    try {
      const projection = publicOffersProjection()
      const projector = await sessionBlockedBy(merchantPid, /assert_registry_route/)
      // The revocation queues behind the projector's evidence lock.
      const revocation = admin.db.transaction(async (tx) => {
        await tx.execute(sql`update identity_qualifications
          set evidence = jsonb_set(evidence, '{status}', '"revoked"')
          where environment = 'test' and deployment_id = ${deploymentId} and id = ${fourth.route.qualification}`)
      })
      const queued = await sessionBlockedBy(projector.pid, /identity_qualifications/)
      assert.ok(queued.blockers.includes(projector.pid))
      assert.ok((await blockingPidsOf(queued.pid)).includes(projector.pid))
      const shared = await boundedSharedRead()
      assert.ok(shared.identity)
      assert.equal(shared.commerce, undefined)
      // Release the merchant row: the first projection still succeeds on the locked evidence...
      hold.release.resolve()
      assert.deepEqual(await projection, expectedProjection(2000, fourth.route.sellerOfRecord.label, versionD!))
      // ...and only the next read, after the queued revocation commits, is denied.
      await revocation
      assert.equal(await publicOffersProjection(), undefined)
    } finally {
      hold.release.resolve()
    }
    await hold.held
    const finalShared = await store.read()
    assert.ok(finalShared.identity)
    assert.equal(finalShared.commerce, undefined)
  })

  await t.test('holder-query failure propagates to readiness waiters and cleans up the fixture (#212)', async () => {
    // The holder fails after taking the merchant row lock but before signalling readiness: the
    // waiter must observe the rejection instead of hanging, the fixture transaction must roll
    // back so the row lock is released, and the failure must stay observable through `held`.
    // The drizzle pool surfaces the failing statement verbatim, so the deterministic holder
    // rejection is matched on its query text.
    const hold = rowHold(async (tx) => {
      await tx.execute(sql`update payment_merchant_accounts set state = 'active' where id = ${fourth.merchant.id}`)
      await tx.execute(sql`select 1 / 0 as boom`) // 22012: deterministic holder-query rejection
    })
    await assert.rejects(hold.locked.promise, /boom/,
      'the readiness latch must reject with the holder failure')
    await assert.rejects(hold.held, /boom/)
    hold.release.resolve()
    // Cleanup proof: the failed fixture holds no row lock, so the same row can be held again.
    const retry = rowHold((tx) => tx.execute(
      sql`update payment_merchant_accounts set state = 'active' where id = ${fourth.merchant.id}`))
    const pid = await retry.locked.promise
    retry.release.resolve()
    await retry.held
    assert.ok(Number.isInteger(pid))
  })

  await t.test('a legal acceptance expiring during the projector lock wait cannot produce an offer projection (#211)', async () => {
    // The fourth route's qualification was revoked by the previous subtest, so stage a
    // fresh route (registered with no finite expiry) and cut the active route set over
    // to it, carrying the outgoing fourth route's verified reconciliation (the
    // established pattern for registry withdrawals).
    const fifth = await registerRoute(5, 'Fifth Route Merchant of Record')
    const [reconciliationD] = await admin.db.insert(settlementReconciliations).values({
      environment: 'test', merchantAccountId: fourth.merchant.id, routeVersionId: fourth.route.routeVersionId,
      coverageRef: 'fixture-coverage.4', balances: [], openObligationsDisposition: 'originating-merchant',
      state: 'verified', verifierAccountId: owner.id, evidenceRef: 'fixture-reconciliation.4',
    }).returning()
    const offersD = { schemaVersion: 1 as const, offers: [offerFor(2000, fourth.route.routeVersionId)] }
    const offersFifth = { schemaVersion: 1 as const, offers: [offerFor(2500, fifth.route.routeVersionId)] }
    await (await cutover(fifth.route, offersFifth, commercePolicyFor(offersD, fourth.route),
      { [fourth.route.routeVersionId]: reconciliationD.id }))()
    const version = await activeOffersVersion()
    // Sanity: the fifth route is current, so the projection serves its offers.
    assert.deepEqual(await publicOffersProjection(),
      expectedProjection(2500, fifth.route.sellerOfRecord.label, version!))

    // The expiring dependency is a dedicated legal acceptance qualification whose
    // expiry only the TypeScript projector judges. The active route registry carries
    // no expiry, so the SQL registry assertion inside assert_registry_route — which
    // re-reads its own post-wait clock — stays satisfied on both the original
    // projector and one whose TypeScript clock read was hoisted above the lock waits:
    // the projector's own post-wait clock read is then the only freshness gate (#211).
    const expiryMs = Date.now() + 3_000
    const expiringQualification = 'legal-policy-acceptance.2'
    await admin.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
      values ('test', ${deploymentId}, ${expiringQualification}, ${JSON.stringify(legalQualificationFixture('test',
        legalPolicyFixture('test', { qualification: expiringQualification }),
        { source: 'local-publication', expiresAtMs: expiryMs }))}::jsonb)`)
    await governance.publishSettings(actor(), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1, reason: 'Publish an expiring legal acceptance',
        expectedActivePublication: await activeReference(),
        changes: [{ section: 'legal', values: legalDraftFixture({ qualification: expiringQualification }) }],
      },
    })
    // The expiring legal acceptance is still unexpired, so the projection still serves.
    assert.deepEqual(await publicOffersProjection(),
      expectedProjection(2500, fifth.route.sellerOfRecord.label, version!))

    // The projector parks on the expiring legal acceptance's qualification row; while
    // it waits, the shared server clock passes the expiry instant. The evidence stays
    // 'current' and locked the whole time — only the clock moves past expiresAtMs. The
    // holder rolls back (not commits) so the parked wait completes on the unchanged row.
    const hold = rowHoldRollback((tx) => tx.execute(sql`
      update identity_qualifications set evidence = evidence
      where environment = 'test' and deployment_id = ${deploymentId} and id = ${expiringQualification}`))
    const qualifierPid = await hold.locked.promise
    try {
      const projection = publicOffersProjection()
      const projector = await sessionBlockedBy(qualifierPid, /lock_identity_qualification/)
      assert.ok(projector.blockers.includes(qualifierPid))
      assert.ok(Date.now() < expiryMs, 'the projector must park before the legal acceptance expires')
      const deadline = Date.now() + 20_000
      for (;;) {
        const { rows } = await admin.db.execute<{ now_ms: string }>(sql`
          select (floor(extract(epoch from clock_timestamp()) * 1000))::bigint::text as now_ms
        `)
        if (Number(rows[0]!.now_ms) > expiryMs) break
        if (Date.now() > deadline) throw new Error('server clock did not reach the legal acceptance expiry in time')
        await new Promise((done) => setTimeout(done, 50))
      }
      hold.release.resolve()
      await assert.rejects(hold.held, /row hold rolled back/)
      // The post-wait clock read must judge the legal acceptance expired: no offer projection.
      assert.equal(await projection, undefined, 'a legal acceptance expiring during the projector lock wait must not project')
    } finally {
      hold.release.resolve()
    }
    // The expiry was fixture-only: a successor restoring the standing legal acceptance
    // serves the active offers again.
    await governance.publishSettings(actor(), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1, reason: 'Restore the standing legal acceptance',
        expectedActivePublication: await activeReference(),
        changes: [{ section: 'legal', values: legalDraftFixture() }],
      },
    })
    const restored = await activeOffersVersion()
    assert.deepEqual(await publicOffersProjection(),
      expectedProjection(2500, fifth.route.sellerOfRecord.label, restored!))
    // The shared authentication read stays qualified-identity-only throughout the race.
    const shared = await store.read()
    assert.ok(shared.identity)
    assert.equal(shared.commerce, undefined)
  })

  await t.test('route-only publish and rollback replays retain their original seller-transition scope', async () => {
    assert.ok(replayRoutePublish && replayRouteRollback)
    assert.ok(await replayRoutePublish())
    assert.ok(await replayRouteRollback())
    const { version: _version, environment: _environment, ...policy } = governancePolicy
    await governance.publishGovernance(actor(), {
      requestId: randomUUID(), reason: 'Withdraw only seller-transition authority', expectedActivePublication: await activeReference(),
      policy: { ...policy, roles: policy.roles.map((role) => ({
        ...role, permissions: role.permissions.filter(({ action }) => action !== 'commerce.seller.transition'),
      })) },
    })
    const before = await activeReference()
    await assertGovernance(replayRoutePublish(), 'access_denied')
    await assertGovernance(replayRouteRollback(), 'access_denied')
    assert.deepEqual(await activeReference(), before)
  })

})
