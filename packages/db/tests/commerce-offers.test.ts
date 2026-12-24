import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { commercePolicySchema, commerceRouteApprovalDigest, commerceRouteSchema, commerceTransitionDigest } from '@resume-studio/config/commerce-route'
import type { CommercePolicy } from '@resume-studio/config/commerce-route'
import { readCommerceCredentials } from '@resume-studio/config/commerce-deployment'
import { readPublicOffers, verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { settingsHistory } from '../../api-contract/src/governance.ts'
import { deployment } from '../../auth/tests/fixtures.ts'
import { eligibilityPolicyFixture, eligibilityQualificationsFixture, syntheticMarketA } from '../../config/tests/eligibility-fixture.ts'
import { legalPolicyFixture, legalQualificationFixture } from '../../config/tests/legal-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../config/tests/privacy-fixture.ts'
import { connectDatabase } from '../src/client.ts'
import { createPublicationGovernance, GovernanceError } from '../src/governance.ts'
import { migrateDatabase } from '../src/migrate.ts'
import { createPrivacyStore } from '../src/privacy.ts'
import { createPublicationPresentationRefresh } from '../src/refresh.ts'
import { createPublicationStore } from '../src/publication.ts'
import {
  accounts, authIdentities, paymentMerchantAccounts, sellerProfiles, settlementRouteVersions,
} from '../src/schema.ts'
import { settings } from './settings.ts'

const context = () => ({ deadline: Date.now() + 10_000, signal: AbortSignal.timeout(10_000) })
const assertGovernance = (promise: Promise<unknown>, status: string) =>
  assert.rejects(promise, (error: unknown) => error instanceof GovernanceError && error.status === status)

test('offers stay isolated from unrelated reads, registry-qualified and rollback-guarded', async (t) => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const database = `resume_offers_${suffix}`
  const adminUrl = new URL(settings.connectionUrl)
  adminUrl.pathname = '/postgres'
  const cluster = connectDatabase({ ...settings, connectionUrl: adminUrl.href })
  const fixtureUrl = new URL(settings.connectionUrl)
  fixtureUrl.pathname = `/${database}`
  const fixtureSettings = { ...settings, connectionUrl: fixtureUrl.href }
  const groups = ['bootstrap', 'governance', 'identity', 'privacy', 'commerce'] as const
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
    const role = group === 'bootstrap' ? 'resume_governance_bootstrap' : `resume_${group}_runtime`
    await admin.db.execute(sql`create role ${sql.identifier(logins[group])} login password 'fixture-runtime' in role ${sql.identifier(role)}`)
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
  const governance = createPublicationGovernance(governanceDb, binding)
  const [owner, candidate] = await admin.db.insert(accounts).values([{}, {}]).returning()
  const identity = { provider: 'clerk' as const, issuer: deployment.issuer, subject: `user_founder${suffix}` }
  const candidateIdentity = { ...identity, subject: `user_candidate${suffix}` }
  await admin.db.insert(authIdentities).values([
    { ...identity, accountId: owner.id }, { ...candidateIdentity, accountId: candidate.id },
  ])
  const actor = () => ({ ...context(), identity, accountId: owner.id })
  const legal = legalPolicyFixture('test')
  const eligibility = eligibilityPolicyFixture('test')
  const privacy = privacyPolicyFixture('test')
  const baseRuntime = verificationRuntimeFixture('test')
  const governancePolicy = {
    schemaVersion: 1, environment: 'test', version: 'governance.1', ownerRoles: ['founder'],
    roles: [{ id: 'founder', kind: 'founder', permissions: [
      { action: 'governance.policy.change' }, { action: 'governance.history.read' },
      ...['commerce', 'presentation'].flatMap((section) => ['settings.validate', 'settings.publish', 'settings.rollback',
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
  async function registerRoute(version: number) {
    const [supplier] = await admin.db.insert(sellerProfiles).values({
      environment: 'test', founderAccountId: owner.id, supportContactRef: 'support.1', state: 'active', createdBy: owner.id,
    }).returning()
    const [merchant] = await admin.db.insert(paymentMerchantAccounts).values({
      environment: 'test', sellerId: supplier.id, provider: 'dodo', providerMerchantRef: `fixture-merchant-${version}`,
      apiCredentialRef: 'key.1', webhookSecretRef: 'hook.1', state: 'active',
    }).returning()
    const id = randomUUID()
    const route = commerceRouteSchema.parse({
      routeKey: 'fixture-route', sellerProfileId: supplier.id, merchantAccountId: merchant.id,
      routeVersionId: id, provider: 'dodo', sellerOfRecord: { reference: 'disclosure.1', label: 'Verification Merchant of Record' },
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
      source: 'local-publication', status: 'current', releaseOwnerApprovalDigest: digest }
    await admin.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
      values ('test', ${deploymentId}, ${qualification}, ${JSON.stringify(routeEvidence)}::jsonb)`)
    return { route, merchant }
  }
  const { route, merchant } = await registerRoute(1)
  const terms = legal.contractual.documents['refund-pass-terms']
  const offerFor = (amountMinor: number) => ({
    offerId: 'pass.synthetic', market: syntheticMarketA, currency: 'CAD', amountMinor, durationDays: 30,
    expiryTermsRef: terms.version, refundTermsRef: terms.version, providerPriceRef: 'fixture_price_1',
    routeVersionId: route.routeVersionId,
    allowances: { allowancesSchemaVersion: 1, units: [
      { unit: 'ai.completions.budget', definitionVersion: 1, included: 4 },
      { unit: 'assessments.runs', definitionVersion: 1, included: 3 },
      { unit: 'exports.document.credits', definitionVersion: 1, included: 2 },
    ] },
  })
  const commercePolicyFor = (offers: { schemaVersion: 1; offers: unknown[] }): CommercePolicy => commercePolicySchema.parse({
    schemaVersion: 1, environment: 'test', version: 'commerce.fixture', activeSellerProfileId: route.sellerProfileId,
    routes: [route], offers: { ...offers, version: 'offers.fixture' },
  })

  async function publishOffers(offers: { schemaVersion: 1; offers: unknown[] }, previous?: CommercePolicy) {
    const next = commercePolicyFor(offers)
    const active = await activeReference()
    const release = await governance.approveCommerce(actor(), {
      requestId: randomUUID(), expectedPublicationId: active.publication.id, expectedDesignation: 1,
      purpose: 'commerce-transition', targetEvidenceDigest: commerceTransitionDigest(previous, next, {}),
      reason: 'Approve synthetic offers publication',
    })
    return governance.publishSettings(actor(), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1, reason: 'Publish synthetic offers', expectedActivePublication: active,
        changes: [{ section: 'commerce', values: { activeSellerProfileId: next.activeSellerProfileId, routes: next.routes, offers } }],
      },
      commerceTransition: { approvalId: release.targetId, reconciliations: {} },
    })
  }

  const firstOffers = { schemaVersion: 1 as const, offers: [offerFor(1000)] }
  const firstReceipt = await publishOffers(firstOffers)
  const store = createPublicationStore(governanceDb, binding)
  const refresh = createPublicationPresentationRefresh(governanceDb, {
    environment: 'test', deploymentId, runtimeContext: binding.runtimeContext,
  })
  const privacyStore = createPrivacyStore(privacyDb, binding)

  async function publicOffersProjection() {
    return governanceDb.transaction(async (tx) => {
      const snapshot = await store.current(tx, true)
      const runtime = await store.registryContext(tx, snapshot.policies.identity?.qualification,
        snapshot.policies.privacy ? 'privacy-controls.1' : undefined,
        snapshot.policies.legal?.qualification,
        ...(snapshot.policies.commerce?.routes.map(({ qualification }) => qualification) ?? []),
        ...(snapshot.policies.eligibility?.markets.map(({ qualification }) => qualification) ?? []))
      return readPublicOffers(snapshot, runtime)
    })
  }
  const readPrivacy = () => privacyStore.read({ ...context(), identity: candidateIdentity, accountId: candidate.id }, context())

  await t.test('malformed offers never break privacy consent reads, legal refresh or public projections', async () => {
    const projection = await publicOffersProjection()
    assert.ok(projection)
    assert.deepEqual(projection.offers.map(({ offerId, amountMinor, expiryTermsSummary, sellerDisclosureLabel }) =>
      ({ offerId, amountMinor, expiryTermsSummary, sellerDisclosureLabel })), [{
      offerId: 'pass.synthetic', amountMinor: 1000, expiryTermsSummary: terms.summary,
      sellerDisclosureLabel: route.sellerOfRecord.label,
    }])
    assert.equal((await readPrivacy()).status, 'available')

    // Corrupt only the stored offers; every unrelated read path stays available.
    await admin.db.execute(sql`
      update settings_versions s set settings = jsonb_set(settings, '{commerce,offers,offers,0,amountMinor}', '0'::jsonb)
      from config_publications p
      where p.environment = 'test' and p.settings_id = s.id
        and p.id = (select publication_id from active_config_publications where environment = 'test')
    `)
    const view = await readPrivacy()
    assert.equal(view.status, 'available')
    assert.ok(view.status === 'available' && view.policy.version === privacy.version)
    const admission = await refresh.refresh({ environment: 'test', eventKind: 'configuration.published', aggregateId: firstReceipt.targetId })
    assert.equal(admission.status, 'admitted')
    assert.ok(await refresh.hydrate())
    assert.equal((await refresh.readLiveLegalSnapshot()).projection.status, 'available')
    assert.equal(await publicOffersProjection(), undefined)
    const runtimeRead = await store.read()
    assert.ok(runtimeRead.commerce)
    assert.equal(runtimeRead.commerce.offers, undefined)

    // Governance writes still fail closed on the corrupted publication.
    await assertGovernance(governance.validateSettings(actor(), JSON.stringify({
      schemaVersion: 1, expectedActivePublication: await activeReference(), reason: 'Corrupted base',
      changes: [{ section: 'presentation', values: { ...baseRuntime.policies.presentation.brand, '--rs-brand-highlight': '#F8CC70' } }],
    })), 'unavailable')

    await admin.db.execute(sql`
      update settings_versions s set settings = jsonb_set(settings, '{commerce,offers,offers,0,amountMinor}', '1000'::jsonb)
      from config_publications p
      where p.environment = 'test' and p.settings_id = s.id
        and p.id = (select publication_id from active_config_publications where environment = 'test')
    `)
    assert.ok(await publicOffersProjection())
  })

  await t.test('settings history records redacted offer version transitions', async () => {
    const repriceReceipt = await publishOffers(
      { schemaVersion: 1, offers: [offerFor(1250)] }, commercePolicyFor(firstOffers))
    const { rows: versions } = await admin.db.execute<{ version: number; offers_version: string }>(sql`
      select p.version, s.settings->'commerce'->'offers'->>'version' as offers_version
      from config_publications p
      join settings_versions s on s.environment = p.environment and s.id = p.settings_id
      where p.environment = 'test' and p.version in (2, 3) order by p.version
    `)
    const entries = await governance.publicationHistory(actor(), { sections: ['commerce'] })
    settingsHistory.parse(entries)
    const latest = entries.find(({ id }) => id === repriceReceipt.targetId)
    assert.ok(latest)
    // Only the redacted offer version pair is reported, never offer content.
    assert.deepEqual(latest.changes.offers, { before: versions[0].offers_version, after: versions[1].offers_version })
    assert.notEqual(latest.changes.offers.before, latest.changes.offers.after)
    assert.ok((await governance.governanceHistory(actor())).length > 0)
  })

  await t.test('a same-catalog rollback can never restore an older or remove the active offer set', async () => {
    const active = await activeReference()
    const currentCommerce = commercePolicyFor({ schemaVersion: 1, offers: [offerFor(1250)] })
    const restoreApproval = await governance.approveCommerce(actor(), {
      requestId: randomUUID(), expectedPublicationId: active.publication.id, expectedDesignation: 1,
      purpose: 'commerce-transition', targetEvidenceDigest: commerceTransitionDigest(currentCommerce, commercePolicyFor(firstOffers), {}),
      reason: 'Approve synthetic offers restoration',
    })
    await assertGovernance(governance.rollbackSettings(actor(), {
      requestId: randomUUID(), reason: 'Restore a prior offer set', expectedActivePublication: active,
      target: await publicationBy(2), commerceTransition: { approvalId: restoreApproval.targetId, reconciliations: {} },
    }), 'access_denied')
    const removalApproval = await governance.approveCommerce(actor(), {
      requestId: randomUUID(), expectedPublicationId: active.publication.id, expectedDesignation: 1,
      purpose: 'commerce-transition', targetEvidenceDigest: commerceTransitionDigest(currentCommerce, undefined, {}),
      reason: 'Approve synthetic offers removal',
    })
    await assertGovernance(governance.rollbackSettings(actor(), {
      requestId: randomUUID(), reason: 'Remove offers through rollback', expectedActivePublication: active,
      target: await publicationBy(1), commerceTransition: { approvalId: removalApproval.targetId, reconciliations: {} },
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
      target: await publicationBy(3),
    })
    const restored = await store.current(governanceDb, true)
    assert.equal(restored.policies.presentation.version, baseRuntime.policies.presentation.version)
    assert.equal(restored.policies.commerce?.offers?.version, offersVersionBefore)
    assert.equal(restored.policies.commerce?.offers?.offers[0].amountMinor, 1250)
    assert.ok(await publicOffersProjection())
  })

  await t.test('draft validation and public offers projection enforce the authoritative route registry', async () => {
    const draft = JSON.stringify({
      schemaVersion: 1, expectedActivePublication: await activeReference(), reason: 'Reprice the synthetic offer',
      changes: [{ section: 'commerce', values: {
        activeSellerProfileId: route.sellerProfileId, routes: [route],
        offers: { schemaVersion: 1, offers: [offerFor(1500)] },
      } }],
    })
    assert.equal((await governance.validateSettings(actor(), draft)).status, 'valid')
    assert.ok(await publicOffersProjection())

    // A registry state change (inactive merchant) invalidates the still-'current' evidence.
    await admin.db.execute(sql`update payment_merchant_accounts set state = 'drain_only' where id = ${merchant.id}`)
    const denied = await governance.validateSettings(actor(), draft)
    assert.equal(denied.status, 'invalid')
    if (denied.status === 'invalid') {
      assert.ok(denied.findings.some(({ code, capability }) =>
        code === 'qualification_missing' && capability === 'commerce.seller-routes'), JSON.stringify(denied.findings))
    }
    assert.equal(await publicOffersProjection(), undefined)
    assert.equal((await store.read()).commerce, undefined)
    assert.equal((await readPrivacy()).status, 'available')
    assert.equal((await refresh.readLiveLegalSnapshot()).projection.status, 'available')
  })
})
