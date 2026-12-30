import { provisionDodoBinding } from './provider-fixture.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { sql } from 'drizzle-orm'
import { commercePolicySchema, commerceRouteApprovalDigest, commerceRouteSchema, commerceTransitionDigest } from '@resume-studio/config/commerce-route'
import { readCommerceCredentials } from '@resume-studio/config/commerce-deployment'
import { routes } from '@resume-studio/config/routes'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { authIngress } from '../../api-contract/src/auth.ts'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../auth/tests/fixtures.ts'
import { eligibilityPolicyFixture, eligibilityQualificationsFixture, syntheticMarketA } from '../../config/tests/eligibility-fixture.ts'
import { legalPolicyFixture, legalQualificationFixture } from '../../config/tests/legal-fixture.ts'
import { createConfiguredApiServer } from '../../../apps/api/src/runtime-server.ts'
import { connectDatabase } from '../src/client.ts'
import { createCommerceStore } from '../src/commerce.ts'
import { createGovernanceAuthorityConnection, createPublicationGovernance, GovernanceError } from '../src/governance.ts'
import { bindGovernanceLogins } from './governance-command-fixture.ts'
import { migrateDatabase } from '../src/migrate.ts'
import {
  accounts, authIdentities, activeConfigPublications, paymentMerchantAccounts, sellerProfiles,
  settlementReconciliations, settlementRouteVersions, sellerTransitions,
} from '../src/schema.ts'
import { settings } from './settings.ts'

const context = () => ({ deadline: Date.now() + 5_000, signal: AbortSignal.timeout(5_000) })

function latch<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

test('publishes and replaces a qualified Merchant of Record route through restricted commerce and governance roles', async (t) => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const database = `resume_commerce_${suffix}`
  const adminUrl = new URL(settings.connectionUrl)
  adminUrl.pathname = '/postgres'
  const cluster = connectDatabase({ ...settings, connectionUrl: adminUrl.href })
  const fixtureUrl = new URL(settings.connectionUrl)
  fixtureUrl.pathname = `/${database}`
  const fixtureSettings = { ...settings, connectionUrl: fixtureUrl.href }
  const groups = ['bootstrap', 'governance', 'authority', 'identity', 'privacy', 'eligibility', 'policy', 'commerce'] as const
  const logins = Object.fromEntries(groups.map((group) => [group, `c_${group}_${suffix}`])) as Record<typeof groups[number], string>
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
  function connectionUrl(group: typeof groups[number]) {
    const url = new URL(fixtureUrl)
    url.username = logins[group]
    url.password = 'fixture-runtime'
    return url.href
  }
  function connect(group: typeof groups[number]) {
    const pool = connectDatabase({ ...settings, connectionUrl: connectionUrl(group) })
    closers.push(pool.close)
    return pool.db
  }
  const bootstrapDb = connect('bootstrap')
  const governanceDb = connect('governance')
  const commerceDb = connect('commerce')
  const deploymentId = `commerce-${suffix}`
  const credentialJson = JSON.stringify({
    api: { 'key.1': { provider: 'dodo', value: `dodo_test_${'a'.repeat(40)}` } },
    webhooks: { 'hook.1': { provider: 'dodo', value: `whsec_${'a'.repeat(40)}` } },
  })
  const credentialBindings = { APP_ENVIRONMENT: 'test', COMMERCE_CREDENTIALS_JSON: credentialJson }
  const credentials = readCommerceCredentials(credentialBindings)
  const runtime = verificationRuntimeContext(deployment)
  const binding = {
    environment: 'test' as const, issuer: deployment.issuer, deploymentId, commerceCredentials: credentials,
    runtimeContext: { ...runtime, supportedCapabilities: [...runtime.supportedCapabilities, 'commerce.seller-routes' as const] },
  }
  const bootstrap = createPublicationGovernance(bootstrapDb, binding)
  await bindGovernanceLogins(admin.db, logins, binding)
  const authorityUrl = new URL(fixtureUrl)
  authorityUrl.username = logins.authority
  authorityUrl.password = 'fixture-runtime'
  const authority = createGovernanceAuthorityConnection({ ...settings, connectionUrl: authorityUrl.href })
  closers.push(authority.close)
  const governance = createPublicationGovernance(governanceDb, binding, authority)
  const commerce = createCommerceStore(commerceDb, binding, credentials)
  const [owner, successor] = await admin.db.insert(accounts).values([{}, {}]).returning()
  const identity = { provider: 'clerk' as const, issuer: deployment.issuer, subject: `user_founder${suffix}` }
  const successorIdentity = { ...identity, subject: `user_successor${suffix}` }
  await admin.db.insert(authIdentities).values([
    { ...identity, accountId: owner.id }, { ...successorIdentity, accountId: successor.id },
  ])
  const actor = () => ({ ...context(), identity, accountId: owner.id,
    identityPolicyVersion: verificationRuntimeFixture('test').policies.identity!.policy.version, sessionExpiresAt: Date.now() + 5000 })
  const baseRuntime = verificationRuntimeFixture('test')
  const legal = legalPolicyFixture('test')
  const eligibility = eligibilityPolicyFixture('test')
  const evidence = [
    { ...runtime.qualifications![0], source: 'local-publication' },
    ...eligibilityQualificationsFixture('test', 'local-publication'),
    legalQualificationFixture('test', legal, { source: 'local-publication' }),
  ]
  for (const row of evidence) {
    await admin.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
      values ('test', ${deploymentId}, ${row.id}, ${JSON.stringify(row)}::jsonb)`)
  }
  const founderRef = `founder-${suffix}`
  const successorRef = `successor-${suffix}`
  await admin.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
    values ('test', ${deploymentId}, ${owner.id}, ${founderRef}), ('test', ${deploymentId}, ${successor.id}, ${successorRef})`)
  const plan = {
    environment: 'test', deploymentId, ownerId: owner.id, requestId: randomUUID(), expectedActivePublication: null,
    reason: 'Commerce verification bootstrap',
    runtime: { ...baseRuntime, policies: { ...baseRuntime.policies, legal, eligibility, governance: {
      schemaVersion: 1, environment: 'test', version: 'governance.1', ownerRoles: ['founder'],
      roles: [{ id: 'founder', kind: 'founder', permissions: [
        { action: 'governance.policy.change' }, { action: 'commerce.seller.transition', section: 'commerce' },
        ...['settings.publish', 'settings.rollback', 'settings.validate'].map((action) => ({ action, section: 'commerce' })),
      ] }],
    } } },
    grants: [
      { accountId: owner.id, roleId: 'founder', founderEvidence: founderRef },
      { accountId: successor.id, roleId: 'founder', founderEvidence: successorRef },
    ],
  }
  await admin.db.execute(sql`insert into config_bootstrap_approvals
    (environment, deployment_id, request_id, reference, approver_id, executor, expires_at, plan)
    values ('test', ${deploymentId}, ${plan.requestId}, ${plan.requestId}, ${owner.id}, 'fixture', now() + interval '10 minutes',
      ${JSON.stringify(plan)}::jsonb)`)
  await bootstrap.bootstrap(context(), plan)
  const serverBindings = {
    ...fixtureBindings,
    DATABASE_URL: connectionUrl('identity'), GOVERNANCE_DATABASE_URL: connectionUrl('governance'),
    GOVERNANCE_AUTHORITY_DATABASE_URL: connectionUrl('authority'),
    DATABASE_POOL_MAX: '1',
    GOVERNANCE_AUTHORITY_CONNECTION_BUDGET: JSON.stringify({ peakProcesses: 1, otherConnections: 5, reservedConnections: 3, connectionLimit: 100 }),
    PRIVACY_DATABASE_URL: connectionUrl('privacy'), ELIGIBILITY_DATABASE_URL: connectionUrl('eligibility'),
    POLICY_DATABASE_URL: connectionUrl('policy'), COMMERCE_DATABASE_URL: connectionUrl('commerce'), DEPLOYMENT_ID: deploymentId,
  }
  const serverOptions = {
    listen: false, skipProviderBindingCheck: true,
    limiter: { reserve: async () => () => {} },
    transport: async () => Response.json(providerSession({ user_id: identity.subject })),
  }
  const server = await createConfiguredApiServer(serverBindings, { ...serverOptions, listen: true, host: '127.0.0.1', port: 0 })
  const origin = `http://127.0.0.1:${(server.app.server.address() as AddressInfo).port}`
  closers.push(server.close)
  assert.equal((await server.app.inject('/readyz')).statusCode, 200)
  assert.deepEqual((await server.app.inject(routes.apiPublicCommerce)).json(), { status: 'unavailable' })
  const [supplier] = await admin.db.insert(sellerProfiles).values({
    environment: 'test', founderAccountId: owner.id, supportContactRef: 'support.1', state: 'active', createdBy: owner.id,
  }).returning()
  const [nextSupplier] = await admin.db.insert(sellerProfiles).values({
    environment: 'test', founderAccountId: successor.id, supportContactRef: 'support.2', state: 'active', createdBy: owner.id,
  }).returning()

  async function currentPublication() {
    const [active] = await admin.db.select().from(activeConfigPublications)
    return active.publicationId
  }
  async function registerRoute(version: number, settlementAccountRef = 'bank.1', seller = supplier) {
    const [merchant] = await admin.db.insert(paymentMerchantAccounts).values({
      environment: 'test', sellerId: seller.id, provider: 'dodo', providerMerchantRef: `fixture-merchant-${version}`,
      apiCredentialRef: 'key.1', webhookSecretRef: 'hook.1', state: 'active',
    }).returning()
    await provisionDodoBinding(admin.db, deploymentId, merchant.id)
    const id = randomUUID()
    const route = commerceRouteSchema.parse({
      routeKey: 'fixture-route', sellerProfileId: seller.id, merchantAccountId: merchant.id,
      routeVersionId: id, provider: 'dodo', sellerOfRecord: { reference: 'disclosure.1', label: 'Verification Merchant of Record' },
      supportedMarkets: [syntheticMarketA], chargeCurrency: 'CAD', remittanceCurrency: 'USD', bankCreditCurrency: 'EUR',
      qualification: `route-evidence.${version}`,
    })
    const registry = {
      environment: 'test' as const, deploymentId, version, founderAccountId: seller.founderAccountId,
      supportContactRef: seller.supportContactRef, providerMerchantRef: merchant.providerMerchantRef,
      apiCredentialRef: merchant.apiCredentialRef, webhookSecretRef: merchant.webhookSecretRef,
      settlementAccountRef: 'bank.1', evidenceRef: 'fixture.1',
    }
    const digest = commerceRouteApprovalDigest(route, registry)
    const approval = {
      requestId: randomUUID(), expectedPublicationId: await currentPublication(), expectedDesignation: 1,
      purpose: 'commerce-route', targetEvidenceDigest: digest, reason: 'Approve synthetic route evidence',
    }
    const headers = {
      [authIngress.gateway]: deployment.gatewaySecret, [authIngress.clientIp]: '127.0.0.1',
      [authIngress.action]: authIngress.governance, origin: deployment.origin,
      'content-type': 'application/json', 'sec-fetch-site': 'same-origin',
    }
    if (version === 1) {
      const endpoint = `${origin}${routes.apiApproveCommerce}`
      const body = JSON.stringify(approval)
      assert.equal((await fetch(endpoint, { method: 'POST', headers, body })).status, 401)
      await assert.rejects(governance.approveCommerce({ ...actor(), identity: successorIdentity, accountId: successor.id }, approval),
        (error) => error instanceof GovernanceError && error.status === 'access_denied')
      const response = await fetch(endpoint, { method: 'POST',
        headers: { ...headers, cookie: `__session=${sessionToken({ sub: identity.subject })}` }, body })
      const receipt = await response.json()
      assert.equal(response.status, 200, JSON.stringify(receipt))
      assert.deepEqual(receipt, await governance.approveCommerce(actor(), approval))
    }
    const release = await governance.approveCommerce(actor(), approval)
    await admin.db.insert(settlementRouteVersions).values({
      id, environment: 'test', sellerId: seller.id, merchantAccountId: merchant.id, routeKey: route.routeKey, version,
      supportedMarkets: route.supportedMarkets, chargeCurrency: route.chargeCurrency, remittanceCurrency: route.remittanceCurrency,
      bankCreditCurrency: route.bankCreditCurrency, sellerDisclosureRef: route.sellerOfRecord.reference,
      sellerDisclosureLabel: route.sellerOfRecord.label, settlementAccountRef, evidenceRef: registry.evidenceRef,
      releaseApprovalId: release.targetId, digestSha256: digest,
    })
    const { qualification, ...qualified } = route
    const evidence = { ...qualified, id: qualification, environment: 'test', kind: 'commerce-seller-route',
      source: 'local-publication', status: 'current', releaseOwnerApprovalDigest: digest }
    await admin.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
      values ('test', ${deploymentId}, ${qualification}, ${JSON.stringify(evidence)}::jsonb)`)
    return { route, merchant }
  }

  function routePolicy(route: Awaited<ReturnType<typeof registerRoute>>['route']) {
    return commercePolicySchema.parse({ schemaVersion: 1, version: 'commerce.1', environment: 'test',
      activeSellerProfileId: route.sellerProfileId, routes: [route] })
  }
  const first = await registerRoute(1)
  const current = routePolicy(first.route)
  const present = await currentPublication()
  async function requestFor(next: typeof current, reconciliations: Record<string, string>, previous?: typeof current) {
    const release = await governance.approveCommerce(actor(), {
      requestId: randomUUID(), expectedPublicationId: await currentPublication(), expectedDesignation: 1,
      purpose: 'commerce-transition', targetEvidenceDigest: commerceTransitionDigest(previous, next, reconciliations),
      reason: 'Approve synthetic cutover',
    })
    const publicationId = await currentPublication()
    const { rows } = await admin.db.execute<{ version: number }>(sql`select version from config_publications where id = ${publicationId}`)
    return {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1, reason: 'Publish synthetic commerce route',
        expectedActivePublication: { kind: 'published', publication: { id: publicationId, version: rows[0].version } },
        changes: [{ section: 'commerce', values: { activeSellerProfileId: next.activeSellerProfileId, routes: next.routes } }],
      },
      commerceTransition: { approvalId: release.targetId, reconciliations },
    }
  }
  const firstRequest = await requestFor(current, {})
  assert.equal(await currentPublication(), present)
  await assert.rejects(governance.publishSettings(actor(), { ...firstRequest, commerceTransition: undefined }),
    (error) => error instanceof GovernanceError && error.status === 'access_denied')
  const firstReceipt = await governance.publishSettings(actor(), firstRequest)
  assert.deepEqual(await governance.publishSettings(actor(), firstRequest), firstReceipt)
  const projection = await server.app.inject(routes.apiPublicCommerce)
  assert.deepEqual(projection.json(), { status: 'available', publicationVersion: 2, routes: [{
    sellerOfRecord: first.route.sellerOfRecord, supportedMarkets: [syntheticMarketA], chargeCurrency: 'CAD',
  }] })
  assert.deepEqual((await commerce.resolveActiveRoute(syntheticMarketA, 'CAD'))?.route, first.route)
  assert.equal(await commerce.resolveActiveRoute(syntheticMarketA, 'USD'), undefined)
  await assert.rejects(commerceDb.execute(sql`select id from public.payment_merchant_accounts`))
  await assert.rejects(admin.db.execute(sql`update public.settlement_route_versions set evidence_ref = 'altered' where id = ${first.route.routeVersionId}`))
  assert.equal((await commerce.resolveOriginatingMerchant(first.merchant.id))?.state, 'active')

  async function waitForLock(pid: number | { login: string }) {
    const deadline = Date.now() + 4_000
    do {
      const session = typeof pid === 'number' ? sql`pid = ${pid}` : sql`usename = ${pid.login}`
      const { rows } = await admin.db.execute<{ blocked: boolean }>(sql`
        select exists (select from pg_stat_activity where ${session} and wait_event_type = 'Lock') as blocked
      `)
      if (rows[0].blocked) return
      await delay(10)
    } while (Date.now() < deadline)
    assert.fail('PostgreSQL session did not wait for the expected lock')
  }
  const revoke = (qualification: string) => sql`
    update public.identity_qualifications set evidence = jsonb_set(evidence, '{status}', '"revoked"')
    where environment = 'test' and deployment_id = ${deploymentId} and id = ${qualification}
  `
  const pendingRevocation = latch<number>()
  const firstReader = latch<void>()
  const readingFirst = commerceDb.transaction(async (tx) => {
    assert.ok(await createCommerceStore(tx, binding, credentials).resolveActiveRoute(syntheticMarketA, 'CAD'))
    firstReader.resolve()
    await waitForLock(await pendingRevocation.promise)
    assert.ok(await createCommerceStore(tx, binding, credentials).resolveActiveRoute(syntheticMarketA, 'CAD'))
  })
  const revokingFirst = admin.db.transaction(async (tx) => {
    await firstReader.promise
    const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
    pendingRevocation.resolve(rows[0].pid)
    await tx.execute(revoke(first.route.qualification))
  })
  await Promise.all([readingFirst, revokingFirst])
  assert.equal(await commerce.resolveActiveRoute(syntheticMarketA, 'CAD'), undefined)

  const second = await registerRoute(2, 'bank.1', nextSupplier)
  const next = routePolicy(second.route)
  const missing = await requestFor(next, {}, current)
  await assert.rejects(governance.publishSettings(actor(), missing),
    (error) => error instanceof GovernanceError && error.status === 'access_denied')
  const [reconciliation] = await admin.db.insert(settlementReconciliations).values({
    environment: 'test', merchantAccountId: first.merchant.id, routeVersionId: first.route.routeVersionId,
    coverageRef: 'fixture-coverage.1', balances: [], openObligationsDisposition: 'originating-merchant',
    state: 'verified', verifierAccountId: owner.id, evidenceRef: 'fixture-reconciliation.1',
  }).returning()
  const cutover = await requestFor(next, { [first.route.routeVersionId]: reconciliation.id }, current)
  const blockingSigner = latch<void>()
  const unblockSigner = latch<void>()
  const signerChange = admin.db.transaction(async (tx) => {
    await tx.execute(sql`update public.accounts set state = 'blocked' where id = ${owner.id}`)
    blockingSigner.resolve()
    await unblockSigner.promise
  })
  await blockingSigner.promise
  const staleSigner = assert.rejects(governance.publishSettings({
    ...actor(), identity: successorIdentity, accountId: successor.id,
  }, cutover), (error) => error instanceof GovernanceError && error.status === 'access_denied')
  try { await waitForLock({ login: logins.governance }) }
  finally { unblockSigner.resolve() }
  await Promise.all([signerChange, staleSigner])
  assert.equal(await currentPublication(), cutover.proposal.expectedActivePublication.publication.id)
  assert.equal((await admin.db.select().from(sellerTransitions)).length, 1)
  await admin.db.execute(sql`update public.accounts set state = 'active' where id = ${owner.id}`)

  const publicationRead = latch<void>()
  const readingBeforeCutover = commerceDb.transaction(async (tx) => {
    const store = createCommerceStore(tx, binding, credentials)
    assert.equal(await store.resolveActiveRoute(syntheticMarketA, 'CAD'), undefined)
    publicationRead.resolve()
    await waitForLock({ login: logins.governance })
    assert.equal(await store.resolveActiveRoute(syntheticMarketA, 'CAD'), undefined)
  })
  await publicationRead.promise
  await Promise.all([readingBeforeCutover, governance.publishSettings(actor(), cutover)])
  assert.equal((await commerce.resolveActiveRoute(syntheticMarketA, 'CAD'))?.route.routeVersionId, second.route.routeVersionId)
  assert.equal((await admin.db.select().from(sellerTransitions)).length, 2)
  await admin.db.execute(sql`update public.payment_merchant_accounts set state = 'drain_only' where id = ${first.merchant.id}`)
  assert.equal((await commerce.resolveOriginatingMerchant(first.merchant.id))?.state, 'drain_only')
  assert.equal((await server.app.inject('/readyz')).statusCode, 200)
  await admin.db.execute(sql`revoke resume_commerce_runtime from ${sql.identifier(logins.commerce)}`)
  assert.equal((await server.app.inject('/readyz')).statusCode, 503)
  await admin.db.execute(sql`grant resume_commerce_runtime to ${sql.identifier(logins.commerce)}`)
  assert.equal((await server.app.inject('/readyz')).statusCode, 200)
  await admin.db.execute(sql`grant resume_commerce_runtime to ${sql.identifier(logins.policy)}`)
  assert.equal((await server.app.inject('/readyz')).statusCode, 503)
  await admin.db.execute(sql`revoke resume_commerce_runtime from ${sql.identifier(logins.policy)}`)
  assert.equal((await server.app.inject('/readyz')).statusCode, 200)
  await assert.rejects(createConfiguredApiServer({
    ...serverBindings, COMMERCE_CREDENTIALS_JSON: credentialJson,
  }, serverOptions), /COMMERCE_CREDENTIALS_JSON/)
  await admin.db.execute(sql`update commerce_access.provider_merchant_bindings set revoked_at = now()
    where deployment_id = ${deploymentId} and merchant_account_id = ${first.merchant.id}`)
  await assert.rejects(createConfiguredApiServer(serverBindings, serverOptions),
    /API startup failed while initializing the database or identity service/)
  await admin.db.execute(sql`update commerce_access.provider_merchant_bindings set revoked_at = null,
    generation = generation + 1 where deployment_id = ${deploymentId} and merchant_account_id = ${first.merchant.id}`)

  const samples = []
  for (let index = 0; index < 25; index++) {
    const started = performance.now()
    assert.equal((await server.app.inject(routes.apiPublicCommerce)).json().status, 'available')
    samples.push(performance.now() - started)
  }
  samples.sort((a, b) => a - b)
  t.diagnostic(JSON.stringify({ operation: 'Commerce public routes', samples: samples.length, unit: 'ms',
    p50: samples[12], p95: samples[23], max: samples.at(-1) }))

  const queuedReader = latch<number>()
  const secondRevoked = latch<void>()
  const revokingSecond = admin.db.transaction(async (tx) => {
    await tx.execute(revoke(second.route.qualification))
    secondRevoked.resolve()
    await waitForLock(await queuedReader.promise)
  })
  const readingSecond = commerceDb.transaction(async (tx) => {
    await secondRevoked.promise
    const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
    queuedReader.resolve(rows[0].pid)
    assert.equal(await createCommerceStore(tx, binding, credentials).resolveActiveRoute(syntheticMarketA, 'CAD'), undefined)
  })
  await Promise.all([revokingSecond, readingSecond])
  assert.equal((await server.app.inject(routes.apiPublicCommerce)).json().status, 'unavailable')

  const [outgoing] = await admin.db.insert(settlementReconciliations).values({
    environment: 'test', merchantAccountId: second.merchant.id, routeVersionId: second.route.routeVersionId,
    coverageRef: 'fixture-coverage.2', balances: [], openObligationsDisposition: 'originating-merchant',
    state: 'verified', verifierAccountId: owner.id, evidenceRef: 'fixture-reconciliation.2',
  }).returning()
  const reconciliationProof = { [second.route.routeVersionId]: outgoing.id }
  const staleRouteRequest = await requestFor(current, reconciliationProof, next)
  const rollback = {
    requestId: randomUUID(), reason: 'Restore a previous synthetic publication',
    expectedActivePublication: staleRouteRequest.proposal.expectedActivePublication,
    target: { kind: 'published' as const, publication: { id: firstReceipt.targetId, version: 2 } },
  }
  await assert.rejects(governance.rollbackSettings(actor(), rollback),
    (error) => error instanceof GovernanceError && error.status === 'access_denied')
  await assert.rejects(governance.rollbackSettings(actor(), { ...rollback, commerceTransition: staleRouteRequest.commerceTransition }),
    (error) => error instanceof GovernanceError && error.status === 'unavailable')
  const unapproved = await registerRoute(3, 'other-bank.1')
  const unapprovedRequest = await requestFor(routePolicy(unapproved.route), reconciliationProof, next)
  await assert.rejects(governance.publishSettings(actor(), unapprovedRequest),
    (error) => error instanceof GovernanceError && error.status === 'unavailable')
  assert.equal(await currentPublication(), rollback.expectedActivePublication.publication.id)

  const third = await registerRoute(4)
  const nextCutover = await requestFor(routePolicy(third.route), reconciliationProof, next)
  const qualificationHeld = latch<void>()
  const lookupWaiting = latch<number>()
  const holdingQualification = admin.db.transaction(async (tx) => {
    await tx.execute(sql`select id from public.identity_qualifications where environment = 'test'
      and deployment_id = ${deploymentId} and id = ${third.route.qualification} for update`)
    qualificationHeld.resolve()
    await waitForLock(await lookupWaiting.promise)
  })
  await qualificationHeld.promise
  const publishing = governance.publishSettings(actor(), nextCutover)
  await waitForLock({ login: logins.governance })
  const readingAfterCutover = commerceDb.transaction(async (tx) => {
    const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
    lookupWaiting.resolve(rows[0].pid)
    const route = await createCommerceStore(tx, binding, credentials).resolveActiveRoute(syntheticMarketA, 'CAD')
    assert.equal(route?.route.routeVersionId, third.route.routeVersionId)
  })
  await Promise.all([holdingQualification, publishing, readingAfterCutover])
  const { rows: [expiry] } = await admin.db.execute<{ at: string }>(sql`
    update public.identity_qualifications set evidence = jsonb_set(evidence, '{expiresAtMs}',
      to_jsonb(floor(extract(epoch from clock_timestamp()) * 1000)::bigint + 750))
    where environment = 'test' and deployment_id = ${deploymentId} and id = ${third.route.qualification}
    returning evidence->>'expiresAtMs' as at
  `)
  const queuedExpiryReader = latch<number>()
  const merchantLocked = latch<void>()
  const lockingMerchant = admin.db.transaction(async (tx) => {
    await tx.execute(sql`select id from public.payment_merchant_accounts where id = ${third.merchant.id} for update`)
    merchantLocked.resolve()
    await waitForLock(await queuedExpiryReader.promise)
    await delay(Math.max(0, Number(expiry.at) - Date.now()) + 20)
  })
  const readingExpiring = commerceDb.transaction(async (tx) => {
    await merchantLocked.promise
    const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
    assert.ok(Date.now() < Number(expiry.at), 'route qualification is current when lookup begins')
    queuedExpiryReader.resolve(rows[0].pid)
    assert.equal(await createCommerceStore(tx, binding, credentials).resolveActiveRoute(syntheticMarketA, 'CAD'), undefined)
  })
  await Promise.all([lockingMerchant, readingExpiring])
})
