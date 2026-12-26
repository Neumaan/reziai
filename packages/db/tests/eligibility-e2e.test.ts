import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { authIngress } from '../../api-contract/src/auth.ts'
import { createClerkVerifier } from '../../auth/src/clerk.ts'
import { foundationPresentation } from '@resume-studio/config/presentation'
import { safePresentationProjection, seedPresentationProjection } from '@resume-studio/config/projection'
import { routes } from '@resume-studio/config/routes'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import {
  eligibilityQualificationRecordFixture, syntheticMarketA, syntheticMarketB, syntheticMarketC, syntheticStatementTextA,
  syntheticStatementTextB, syntheticStatementTextC,
} from '../../config/tests/eligibility-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../config/tests/privacy-fixture.ts'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../auth/tests/fixtures.ts'
import { createApi } from '../../../apps/api/src/app.ts'
import { eligibilityGuard } from '../../../apps/api/src/eligibility.ts'
import { forwardAuth } from '../../../apps/marketing/src/auth-gateway.ts'
import { connectDatabase } from '../src/client.ts'
import { createEligibilityStore } from '../src/eligibility.ts'
import { createPublicationGovernance } from '../src/governance.ts'
import { createIdentityStore } from '../src/identity.ts'
import { provisionGovernanceCommands } from './governance-command-fixture.ts'
import { migrateDatabase } from '../src/migrate.ts'
import { createOutboxDelivery, OutboxHandlerError } from '../src/outbox.ts'
import { createPrivacyStore } from '../src/privacy.ts'
import { createPublicationStore } from '../src/publication.ts'
import { createPublicationPresentationRefresh } from '../src/refresh.ts'
import { accounts, authIdentities } from '../src/schema.ts'
import { settings } from './settings.ts'

const context = (timeoutMs = 5_000) => ({ deadline: Date.now() + timeoutMs, signal: AbortSignal.timeout(timeoutMs) })

type Person = {
  identity: { provider: 'clerk'; issuer: string; subject: string }
  accountId: string
  sessionId: string
}

test('executes all seven RS-002 Topic 8.1 lifecycle/recovery scenarios, race commit orders, outbox and benchmarks', async (t) => {
  await migrateDatabase(settings)
  const setup = connectDatabase(settings)
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const deploymentId = `local-elig-e2e.${suffix}`
  const runtimeRole = `te2e_runtime_${suffix}`
  const bootstrapRole = `te2e_bootstrap_${suffix}`
  const eligibilityRole = `te2e_elig_${suffix}`
  const privacyRole = `te2e_priv_${suffix}`
  const probeTable = `e2e_protected_${suffix}`
  const accountIds: string[] = []
  const connections: ReturnType<typeof connectDatabase>[] = []

  function connection(login: string) {
    const url = new URL(settings.connectionUrl)
    url.username = login
    url.password = 'fixture-runtime'
    return connectDatabase({ ...settings, connectionUrl: url.href })
  }

  await setup.db.execute(sql`create role ${sql.identifier(runtimeRole)} login password 'fixture-runtime' in role resume_governance_runtime, resume_identity_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(bootstrapRole)} login password 'fixture-runtime' in role resume_governance_bootstrap`)
  const commands = await provisionGovernanceCommands(t, setup.db, settings.connectionUrl, bootstrapRole, {
    environment: 'test', deploymentId, issuer: deployment.issuer,
  })
  await setup.db.execute(sql`create role ${sql.identifier(eligibilityRole)} login password 'fixture-runtime' in role resume_eligibility_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(privacyRole)} login password 'fixture-runtime' in role resume_privacy_runtime`)
  await setup.db.execute(sql`create table ${sql.identifier(probeTable)} (
    id uuid primary key default gen_random_uuid(),
    account_id uuid not null,
    market text not null,
    note text not null
  )`)
  await setup.db.execute(sql`grant select, insert, update on ${sql.identifier(probeTable)} to resume_eligibility_runtime`)

  const runtime = connection(runtimeRole)
  const bootstrap = connection(bootstrapRole)
  const eligDb = connection(eligibilityRole)
  const privDb = connection(privacyRole)
  connections.push(runtime, bootstrap, eligDb, privDb)

  t.after(async () => {
    await Promise.all(connections.map((item) => item.close()))
    try {
      await setup.db.execute(sql`drop table if exists ${sql.identifier(probeTable)}`)
      if (accountIds.length) {
        const ids = sql.join(accountIds.map((id) => sql`${id}::uuid`), sql`, `)
        await setup.db.execute(sql`delete from config_bootstrap_approvals where deployment_id = ${deploymentId}`)
        await setup.db.transaction(async (tx) => {
          await tx.execute(sql`alter table public.eligibility_events disable trigger eligibility_events_no_update_delete`)
          await tx.execute(sql`alter table public.consent_events disable trigger privacy_consent_no_update_delete`)
          try {
            await tx.execute(sql`delete from public.eligibility_events where account_id in (${ids})`)
            await tx.execute(sql`delete from public.consent_events where account_id in (${ids})`)
          } finally {
            await tx.execute(sql`alter table public.eligibility_events enable trigger eligibility_events_no_update_delete`)
            await tx.execute(sql`alter table public.consent_events enable trigger privacy_consent_no_update_delete`)
          }
          const publicationIds = sql`select p.id from config_publications p join operator_actions a
            on a.id = p.audit_id where a.actor_id in (${ids})`
          await tx.execute(sql`delete from outbox_events where aggregate_id in (${publicationIds})`)
          await tx.execute(sql`delete from active_config_publications where publication_id in (${publicationIds})`)
          await tx.execute(sql`delete from config_publications where id in (${publicationIds})`)
          await tx.execute(sql`delete from catalog_versions where created_by in (${ids})`)
          await tx.execute(sql`delete from settings_versions where created_by in (${ids})`)
          await tx.execute(sql`delete from operator_actions where actor_id in (${ids})`)
          await tx.execute(sql`delete from release_owner_designations where account_id in (${ids})`)
          await tx.execute(sql`delete from privileged_role_assignments where account_id in (${ids})`)
        })
        await setup.db.execute(sql`delete from identity_qualifications where deployment_id = ${deploymentId}`)
        await setup.db.execute(sql`delete from governance_founder_eligibility where deployment_id = ${deploymentId}`)
        await setup.db.execute(sql`delete from auth_identities where account_id in (${ids})`)
        await setup.db.execute(sql`delete from accounts where id in (${ids})`)
      }
      await setup.db.execute(sql`drop role if exists ${sql.identifier(privacyRole)}`)
      await setup.db.execute(sql`drop role if exists ${sql.identifier(eligibilityRole)}`)
      await setup.db.execute(sql`drop role if exists ${sql.identifier(runtimeRole)}, ${sql.identifier(bootstrapRole)}`)
    } finally {
      await setup.close()
    }
  })

  async function person(name: string): Promise<Person> {
    const [account] = await setup.db.insert(accounts).values({}).returning({ id: accounts.id })
    const subject = `user_e2e_${name}_${suffix}`
    await setup.db.insert(authIdentities).values({
      accountId: account.id, provider: 'clerk', issuer: deployment.issuer, subject,
    })
    accountIds.push(account.id)
    return {
      accountId: account.id,
      identity: { provider: 'clerk', issuer: deployment.issuer, subject },
      sessionId: `sess_${name}_${suffix}`,
    }
  }

  const [owner, alice, bob, carol] = await Promise.all([person('owner'), person('alice'), person('bob'), person('carol')])
  const usersBySession = new Map([owner, alice, bob, carol].map((u) => [u.sessionId, u]))
  const tokens = new Map([owner, alice, bob, carol].map((u) => [
    u.sessionId, sessionToken({ sub: u.identity.subject, sid: u.sessionId }),
  ]))

  const baseSnapshot = verificationRuntimeFixture('test')
  const runtimeContext = verificationRuntimeContext(deployment)
  const sections = ['identity', 'presentation', 'privacy', 'eligibility'] as const
  const governancePolicy = {
    schemaVersion: 1 as const,
    version: 'governance.e2e.1',
    environment: 'test' as const,
    ownerRoles: ['founder'],
    roles: [
      {
        id: 'founder',
        kind: 'founder' as const,
        permissions: [
          { action: 'governance.policy.change' as const },
          { action: 'governance.history.read' as const },
          ...sections.flatMap((section) => ([
            { action: 'settings.validate' as const, section },
            { action: 'settings.publish' as const, section },
            { action: 'settings.rollback' as const, section },
            { action: 'settings.history.read' as const, section },
          ])),
        ],
      },
    ],
  }
  const privacyPolicy = privacyPolicyFixture('test')
  const bootstrapRuntime = {
    ...baseSnapshot,
    policies: { ...baseSnapshot.policies, governance: governancePolicy, privacy: privacyPolicy },
  }

  const qualAlpha1Id = 'qual-alpha.1'
  const qualAlpha2Id = 'qual-alpha.2'
  const qualBeta1Id = 'qual-beta.1'
  const qualBeta2Id = 'qual-beta.2'
  const qualGamma1Id = 'qual-gamma.1'

  const qualAlpha1 = eligibilityQualificationRecordFixture({
    id: qualAlpha1Id,
    source: 'local-publication',
    markets: [{ code: syntheticMarketA, minimumAgeYears: 18, statementVersion: 'synthetic-stmt-a.1', statementText: syntheticStatementTextA }],
  })
  const qualAlpha2 = eligibilityQualificationRecordFixture({
    id: qualAlpha2Id,
    source: 'local-publication',
    markets: [{ code: syntheticMarketA, minimumAgeYears: 20, statementVersion: 'synthetic-stmt-a.2', statementText: syntheticStatementTextA }],
  })
  const qualBeta1 = eligibilityQualificationRecordFixture({
    id: qualBeta1Id,
    source: 'local-publication',
    markets: [{ code: syntheticMarketB, minimumAgeYears: 21, statementVersion: 'synthetic-stmt-b.1', statementText: syntheticStatementTextB }],
  })
  const qualBeta2 = eligibilityQualificationRecordFixture({
    id: qualBeta2Id,
    source: 'local-publication',
    markets: [{ code: syntheticMarketB, minimumAgeYears: 21, statementVersion: 'synthetic-stmt-b.2', statementText: syntheticStatementTextB }],
  })
  const qualGamma1 = eligibilityQualificationRecordFixture({
    id: qualGamma1Id,
    source: 'local-publication',
    markets: [{ code: syntheticMarketC, minimumAgeYears: 18, statementVersion: 'synthetic-stmt-c.1', statementText: syntheticStatementTextC }],
  })

  await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence) values
    ('test', ${deploymentId}, ${baseSnapshot.policies.identity.qualification},
      ${JSON.stringify({ ...runtimeContext.qualifications![0], source: 'local-publication' })}::jsonb),
    ('test', ${deploymentId}, 'privacy-controls.1', ${JSON.stringify({ ...privacyQualificationFixture('test'), source: 'local-publication' })}::jsonb),
    ('test', ${deploymentId}, ${qualAlpha1Id}, ${JSON.stringify(qualAlpha1)}::jsonb),
    ('test', ${deploymentId}, ${qualAlpha2Id}, ${JSON.stringify(qualAlpha2)}::jsonb),
    ('test', ${deploymentId}, ${qualBeta1Id}, ${JSON.stringify(qualBeta1)}::jsonb),
    ('test', ${deploymentId}, ${qualBeta2Id}, ${JSON.stringify(qualBeta2)}::jsonb),
    ('test', ${deploymentId}, ${qualGamma1Id}, ${JSON.stringify(qualGamma1)}::jsonb)`)
  const founderRef = `founder-e2e-${suffix}`
  await setup.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
    values ('test', ${deploymentId}, ${owner.accountId}, ${founderRef})`)

  const bootstrapPlan = {
    environment: 'test' as const,
    deploymentId,
    expectedActivePublication: null,
    requestId: randomUUID(),
    reason: 'Initial E2E eligibility test bootstrap',
    ownerId: owner.accountId,
    runtime: bootstrapRuntime,
    grants: [{ accountId: owner.accountId, roleId: 'founder', founderEvidence: founderRef }],
  }
  await setup.db.execute(sql`insert into config_bootstrap_approvals
    (environment, deployment_id, request_id, reference, approver_id, executor, expires_at, plan)
    values ('test', ${deploymentId}, ${bootstrapPlan.requestId}, ${bootstrapPlan.requestId}, ${owner.accountId},
      'local-deploy.1', now() + interval '10 minutes', ${JSON.stringify(bootstrapPlan)}::jsonb)`)

  const identityStore = createIdentityStore(runtime.db)
  await identityStore.checkReadiness()
  const config = { environment: 'test' as const, issuer: deployment.issuer, deploymentId, runtimeContext }
  const admin = createPublicationGovernance(bootstrap.db, config)
  const service = createPublicationGovernance(commands.publisher.db, config, commands.authority)
  const pubStore = createPublicationStore(setup.db, config)
  const privacyStore = createPrivacyStore(privDb.db, config)
  const eligibilityStore = createEligibilityStore(eligDb.db, config)
  await eligibilityStore.checkReadiness()
  await admin.bootstrap(context(), bootstrapPlan)

  const reports: Array<{ outcome: string; policyVersion?: string; marketPolicyVersion?: string; trace: string }> = []
  const clerk = createClerkVerifier(deployment, async (url: RequestInfo | URL) => {
    const id = new URL(String(url)).pathname.split('/').at(-1)!
    return Response.json(providerSession({ id, user_id: usersBySession.get(id)?.identity.subject, created_at: Date.now() - 60_000 }))
  })
  const authDeps = {
    deployment,
    clerk,
    store: identityStore,
    limiter: { reserve: async () => () => undefined },
    runtimeContext,
    currentRuntime: () => { throw new Error('Published runtime must replace fixture') },
    report: (event: (typeof reports)[number]) => reports.push(event),
  }
  const { app } = createApi(fixtureBindings, identityStore.checkReadiness, authDeps, service, privacyStore, eligibilityStore)

  // Real Fastify + PostgreSQL protected-operation probe exercising transactional eligibilityGuard + lock wait boundary recheck
  const probeGuard = eligibilityGuard(authDeps, eligibilityStore, service.readPublishedRuntime)
  let probeHandlerEntered = false
  app.post('/api/test-e2e/effect', probeGuard(async (request, reply, { tx, grant }) => {
    const body = (request.body ?? {}) as { note?: string; waitLockKey?: number }
    probeHandlerEntered = true
    await tx.execute(sql`insert into ${sql.identifier(probeTable)} (account_id, market, note)
      values (${grant.accountId}, ${grant.market}, ${body.note ?? 'ok'})`)
    if (body.waitLockKey !== undefined) {
      await tx.execute(sql`select pg_advisory_xact_lock(${body.waitLockKey})`)
    }
    return reply.send({ ok: true, market: grant.market, marketPolicyVersion: grant.marketPolicyVersion })
  }))
  t.after(() => app.close())
  await app.ready()

  const gatewayOrigin = deployment.origin
  const gatewayBindings = {
    APP_ENVIRONMENT: 'test',
    PUBLIC_ORIGIN: gatewayOrigin,
    AUTH_MODE: 'verification',
    AUTH_API_ORIGIN: 'http://localhost:10000',
    AUTH_GATEWAY_SECRET: deployment.gatewaySecret,
  }
  const gatewayFetch = (personObj: Person, path: string, init: { method?: string; action?: string; body?: unknown } = {}) => {
    const reqHeaders: Record<string, string> = {
      origin: gatewayOrigin,
      'sec-fetch-site': 'same-origin',
      cookie: `__session=${tokens.get(personObj.sessionId)}`,
    }
    if (init.action) {
      reqHeaders['content-type'] = 'application/json'
      reqHeaders[authIngress.action] = init.action
    }
    const req = new Request(gatewayOrigin + path, {
      method: init.method ?? 'GET',
      headers: reqHeaders,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    })
    return forwardAuth(req, gatewayBindings, async (target, forwardInit) => {
      const targetUrl = new URL(String(target))
      const res = await app.inject({
        method: (forwardInit?.method ?? 'GET') as 'GET' | 'POST',
        url: targetUrl.pathname,
        headers: Object.fromEntries(new Headers(forwardInit?.headers).entries()),
        payload: forwardInit?.body as string | undefined,
      })
      return new Response(res.body, {
        status: res.statusCode,
        headers: new Headers(Object.entries(res.headers).map(([k, v]): [string, string] => [k, String(v)])),
      })
    })
  }
  const directApi = (personObj: Person, path: string, init: { method?: string; action?: string; body?: unknown } = {}) => {
    const reqHeaders: Record<string, string> = {
      [authIngress.gateway]: deployment.gatewaySecret,
      [authIngress.clientIp]: '127.0.0.1',
      origin: gatewayOrigin,
      'sec-fetch-site': 'same-origin',
      cookie: `__session=${tokens.get(personObj.sessionId)}`,
    }
    if (init.action) {
      reqHeaders['content-type'] = 'application/json'
      reqHeaders[authIngress.action] = init.action
    }
    return app.inject({
      method: (init.method ?? 'GET') as 'GET' | 'POST',
      url: path,
      headers: reqHeaders,
      payload: init.body ? JSON.stringify(init.body) : undefined,
    })
  }
  const ops = async (path: string, payload: unknown) => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/ops/${path}`,
      headers: {
        [authIngress.gateway]: deployment.gatewaySecret,
        [authIngress.clientIp]: '127.0.0.1',
        origin: gatewayOrigin,
        'sec-fetch-site': 'same-origin',
        cookie: `__session=${tokens.get(owner.sessionId)}`,
        [authIngress.action]: authIngress.governance,
        'content-type': 'application/json',
      },
      payload: JSON.stringify(payload),
    })
    return { status: res.statusCode, json: res.json() }
  }
  const currentPub = async () => {
    const { rows } = await setup.db.execute<{ id: string; version: number }>(sql`
      select p.id, p.version from active_config_publications a
      join config_publications p on p.environment = 'test' and p.id = a.publication_id
      where a.environment = 'test'
    `)
    return { kind: 'published' as const, publication: rows[0] }
  }

  // Publish v1 multi-market Alpha + Beta
  const publishElig = async (reason: string, markets: Array<{
    code: string; minimumAgeYears: number; statement: { version: string; text: string }; qualification: string
  }>) => {
    const res = await ops('settings/publish', {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1,
        expectedActivePublication: await currentPub(),
        reason,
        changes: [{
          section: 'eligibility',
          values: { evidenceClass: 'self-attestation', defaultDecision: 'denied', markets },
        }],
      },
    })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    return currentPub()
  }

  const pubAlphaBetaV1 = await publishElig('Scenario 1 baseline Alpha+Beta', [
    { code: syntheticMarketA, minimumAgeYears: 18, statement: { version: 'synthetic-stmt-a.1', text: syntheticStatementTextA }, qualification: qualAlpha1Id },
    { code: syntheticMarketB, minimumAgeYears: 21, statement: { version: 'synthetic-stmt-b.1', text: syntheticStatementTextB }, qualification: qualBeta1Id },
  ])
  const snap1 = await pubStore.read()
  const alpha1 = snap1.eligibility!.markets.find(({ code }) => code === syntheticMarketA)!
  const beta1 = snap1.eligibility!.markets.find(({ code }) => code === syntheticMarketB)!

  // Attest Alice (Alpha) and Bob (Beta) through Gateway -> Fastify -> Postgres
  assert.equal((await gatewayFetch(alice, routes.eligibilityAttestation, {
    method: 'POST', action: authIngress.eligibility,
    body: {
      requestId: randomUUID(), action: 'attest', market: syntheticMarketA,
      expectedMarketPolicyVersion: alpha1.policyVersion, expectedStatementVersion: alpha1.statement.version, confirm: true,
    },
  })).status, 200)
  assert.equal((await gatewayFetch(bob, routes.eligibilityAttestation, {
    method: 'POST', action: authIngress.eligibility,
    body: {
      requestId: randomUUID(), action: 'attest', market: syntheticMarketB,
      expectedMarketPolicyVersion: beta1.policyVersion, expectedStatementVersion: beta1.statement.version, confirm: true,
    },
  })).status, 200)

  // Scenario 1: Market A changes while Market B stays eligible
  await publishElig('Scenario 1 change Alpha only', [
    { code: syntheticMarketA, minimumAgeYears: 20, statement: { version: 'synthetic-stmt-a.2', text: syntheticStatementTextA }, qualification: qualAlpha2Id },
    { code: syntheticMarketB, minimumAgeYears: 21, statement: { version: 'synthetic-stmt-b.1', text: syntheticStatementTextB }, qualification: qualBeta1Id },
  ])
  assert.equal((await (await gatewayFetch(alice, routes.eligibility)).json()).status, 'attestation_required')
  assert.equal((await directApi(alice, '/api/test-e2e/effect', { method: 'POST', action: authIngress.protected, body: { note: 's1' } })).statusCode, 403)
  assert.equal((await gatewayFetch(alice, routes.eligibilityAttestation, {
    method: 'POST', action: authIngress.eligibility,
    body: {
      requestId: randomUUID(), action: 'attest', market: syntheticMarketA,
      expectedMarketPolicyVersion: alpha1.policyVersion, expectedStatementVersion: alpha1.statement.version, confirm: true,
    },
  })).status, 409)
  assert.equal((await (await gatewayFetch(bob, routes.eligibility)).json()).status, 'eligible')
  assert.equal((await directApi(bob, '/api/test-e2e/effect', { method: 'POST', action: authIngress.protected, body: { note: 's1-bob' } })).statusCode, 200)
  // Reject cross-surface CSRF action header on protected domain endpoint
  assert.equal((await directApi(bob, '/api/test-e2e/effect', { method: 'POST', action: authIngress.eligibility, body: { note: 'wrong-csrf' } })).statusCode, 403)

  // Scenario 2: Adding Market C preserves A and B symmetrically
  const snap2 = await pubStore.read()
  const alpha2 = snap2.eligibility!.markets.find(({ code }) => code === syntheticMarketA)!
  assert.equal((await gatewayFetch(alice, routes.eligibilityAttestation, {
    method: 'POST', action: authIngress.eligibility,
    body: {
      requestId: randomUUID(), action: 'attest', market: syntheticMarketA,
      expectedMarketPolicyVersion: alpha2.policyVersion, expectedStatementVersion: alpha2.statement.version, confirm: true,
    },
  })).status, 200)
  await publishElig('Scenario 2 add Gamma', [
    { code: syntheticMarketA, minimumAgeYears: 20, statement: { version: 'synthetic-stmt-a.2', text: syntheticStatementTextA }, qualification: qualAlpha2Id },
    { code: syntheticMarketB, minimumAgeYears: 21, statement: { version: 'synthetic-stmt-b.1', text: syntheticStatementTextB }, qualification: qualBeta1Id },
    { code: syntheticMarketC, minimumAgeYears: 18, statement: { version: 'synthetic-stmt-c.1', text: syntheticStatementTextC }, qualification: qualGamma1Id },
  ])
  const snap3 = await pubStore.read()
  const gamma3 = snap3.eligibility!.markets.find(({ code }) => code === syntheticMarketC)!
  assert.equal(snap3.eligibility!.markets.find(({ code }) => code === syntheticMarketA)!.policyVersion, alpha2.policyVersion)
  assert.equal(snap3.eligibility!.markets.find(({ code }) => code === syntheticMarketB)!.policyVersion, beta1.policyVersion)
  assert.equal((await directApi(alice, '/api/test-e2e/effect', { method: 'POST', action: authIngress.protected, body: { note: 's2-alice' } })).statusCode, 200)
  assert.equal((await directApi(bob, '/api/test-e2e/effect', { method: 'POST', action: authIngress.protected, body: { note: 's2-bob' } })).statusCode, 200)
  assert.equal((await directApi(carol, '/api/test-e2e/effect', { method: 'POST', action: authIngress.protected, body: { note: 's2-carol' } })).statusCode, 403)

  // Scenario 3: Unrelated presentation publication preserves A/B eligibility and records newer provenance for Carol
  const pubBeforeUnrelated = await currentPub()
  const presRes = await ops('settings/publish', {
    requestId: randomUUID(),
    proposal: {
      schemaVersion: 1,
      expectedActivePublication: pubBeforeUnrelated,
      reason: 'Scenario 3 unrelated presentation highlight change',
      changes: [{ section: 'presentation', values: { ...foundationPresentation.brand, '--rs-brand-highlight': '#F8CC70' } }],
    },
  })
  assert.equal(presRes.status, 200)
  const pubUnrelated = await currentPub()
  assert.notEqual(pubUnrelated.publication.id, pubBeforeUnrelated.publication.id)
  assert.equal((await directApi(alice, '/api/test-e2e/effect', { method: 'POST', action: authIngress.protected, body: { note: 's3-alice' } })).statusCode, 200)
  assert.equal((await gatewayFetch(carol, routes.eligibilityAttestation, {
    method: 'POST', action: authIngress.eligibility,
    body: {
      requestId: randomUUID(), action: 'attest', market: syntheticMarketC,
      expectedMarketPolicyVersion: gamma3.policyVersion, expectedStatementVersion: gamma3.statement.version, confirm: true,
    },
  })).status, 200)
  const carolEvent = await setup.db.execute<{ publication_id: string; policy_version: string }>(sql`
    select publication_id, policy_version from public.eligibility_events
    where account_id = ${carol.accountId} order by account_revision desc limit 1
  `)
  assert.equal(carolEvent.rows[0].publication_id, pubUnrelated.publication.id)
  assert.equal(carolEvent.rows[0].policy_version, gamma3.policyVersion)

  // Scenario 4 & 5: Removal/re-entry & market-scoped rollback cannot revive invalidated evidence; unaffected Beta stays valid
  await publishElig('Scenario 4 remove Alpha', [
    { code: syntheticMarketB, minimumAgeYears: 21, statement: { version: 'synthetic-stmt-b.1', text: syntheticStatementTextB }, qualification: qualBeta1Id },
    { code: syntheticMarketC, minimumAgeYears: 18, statement: { version: 'synthetic-stmt-c.1', text: syntheticStatementTextC }, qualification: qualGamma1Id },
  ])
  assert.equal((await (await gatewayFetch(alice, routes.eligibility)).json()).status, 'market_unavailable')
  assert.equal((await directApi(alice, '/api/test-e2e/effect', { method: 'POST', action: authIngress.protected, body: { note: 's4-denied' } })).statusCode, 403)
  assert.equal((await directApi(bob, '/api/test-e2e/effect', { method: 'POST', action: authIngress.protected, body: { note: 's4-bob' } })).statusCode, 200)

  const rollbackRes = await ops('settings/rollback', {
    requestId: randomUUID(),
    reason: 'Scenario 5 rollback to pubAlphaBetaV1',
    expectedActivePublication: await currentPub(),
    target: pubAlphaBetaV1,
  })
  assert.equal(rollbackRes.status, 200)
  const snapRolled = await pubStore.read()
  const alphaRolled = snapRolled.eligibility!.markets.find(({ code }) => code === syntheticMarketA)!
  assert.equal(snapRolled.eligibility!.markets.find(({ code }) => code === syntheticMarketB)!.policyVersion, beta1.policyVersion)
  assert.notEqual(alphaRolled.policyVersion, alpha1.policyVersion)
  assert.notEqual(alphaRolled.policyVersion, alpha2.policyVersion)
  assert.equal((await (await gatewayFetch(bob, routes.eligibility)).json()).status, 'eligible')
  assert.equal((await directApi(bob, '/api/test-e2e/effect', { method: 'POST', action: authIngress.protected, body: { note: 's5-bob' } })).statusCode, 200)
  assert.equal((await (await gatewayFetch(alice, routes.eligibility)).json()).status, 'attestation_required')
  assert.equal((await directApi(alice, '/api/test-e2e/effect', { method: 'POST', action: authIngress.protected, body: { note: 's5-alice' } })).statusCode, 403)

  // Re-attest Alice on alphaRolled for race and scenario 6/7 tests
  assert.equal((await gatewayFetch(alice, routes.eligibilityAttestation, {
    method: 'POST', action: authIngress.eligibility,
    body: {
      requestId: randomUUID(), action: 'attest', market: syntheticMarketA,
      expectedMarketPolicyVersion: alphaRolled.policyVersion, expectedStatementVersion: alphaRolled.statement.version, confirm: true,
    },
  })).status, 200)

  // Race commit orders: exclusive config lock holding publish vs attest (stale post-publish) AND revoke vs protected op
  let releaseConfig!: () => void
  const configUnlocked = new Promise<void>((done) => { releaseConfig = done })
  let lockAcquired!: () => void
  const waitLockAcquired = new Promise<void>((done) => { lockAcquired = done })
  const lockHolder = setup.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('resume-studio:configuration:test', 0))`)
    lockAcquired()
    await configUnlocked
  })
  await waitLockAcquired
  // Candidate revoke MUST succeed IMMEDIATELY without blocking on configuration lock!
  const revokeDuringLock = await gatewayFetch(alice, routes.eligibilityAttestation, {
    method: 'POST', action: authIngress.eligibility,
    body: { requestId: randomUUID(), action: 'revoke' },
  })
  assert.equal(revokeDuringLock.status, 200)
  // Publish Beta v2 queued behind exclusive lock while Carol attempts stale attest on old version after release
  const pubRacePromise = publishElig('Race Beta v2 update', [
    { code: syntheticMarketA, minimumAgeYears: 18, statement: { version: 'synthetic-stmt-a.1', text: syntheticStatementTextA }, qualification: qualAlpha1Id },
    { code: syntheticMarketB, minimumAgeYears: 21, statement: { version: 'synthetic-stmt-b.2', text: syntheticStatementTextB }, qualification: qualBeta2Id },
  ])
  releaseConfig()
  await lockHolder
  await pubRacePromise
  assert.equal((await gatewayFetch(bob, routes.eligibilityAttestation, {
    method: 'POST', action: authIngress.eligibility,
    body: {
      requestId: randomUUID(), action: 'attest', market: syntheticMarketB,
      expectedMarketPolicyVersion: beta1.policyVersion, expectedStatementVersion: beta1.statement.version, confirm: true,
    },
  })).status, 409)

  // Reverse race commit order: attest commits first, unrelated presentation publish commits after -> still eligible!
  const snapRace = await pubStore.read()
  const alphaRace = snapRace.eligibility!.markets.find(({ code }) => code === syntheticMarketA)!
  const betaRace = snapRace.eligibility!.markets.find(({ code }) => code === syntheticMarketB)!
  assert.equal((await gatewayFetch(alice, routes.eligibilityAttestation, {
    method: 'POST', action: authIngress.eligibility,
    body: {
      requestId: randomUUID(), action: 'attest', market: syntheticMarketA,
      expectedMarketPolicyVersion: alphaRace.policyVersion, expectedStatementVersion: alphaRace.statement.version, confirm: true,
    },
  })).status, 200)
  await ops('settings/publish', {
    requestId: randomUUID(),
    proposal: {
      schemaVersion: 1,
      expectedActivePublication: await currentPub(),
      reason: 'Race unrelated presentation change after Alice attest',
      changes: [{ section: 'presentation', values: { ...foundationPresentation.brand, '--rs-brand-highlight': '#FFF3B4' } }],
    },
  })
  assert.equal((await directApi(alice, '/api/test-e2e/effect', { method: 'POST', action: authIngress.protected, body: { note: 'race-unrelated' } })).statusCode, 200)
  assert.equal((await gatewayFetch(bob, routes.eligibilityAttestation, {
    method: 'POST', action: authIngress.eligibility,
    body: {
      requestId: randomUUID(), action: 'attest', market: syntheticMarketB,
      expectedMarketPolicyVersion: betaRace.policyVersion, expectedStatementVersion: betaRace.statement.version, confirm: true,
    },
  })).status, 200)

  // Concurrent protected probe vs candidate revoke: whichever acquires eligibility lock first commits cleanly
  const [raceProbeRes, raceRevokeRes] = await Promise.all([
    directApi(alice, '/api/test-e2e/effect', { method: 'POST', action: authIngress.protected, body: { note: 'race-probe' } }),
    gatewayFetch(alice, routes.eligibilityAttestation, {
      method: 'POST', action: authIngress.eligibility, body: { requestId: randomUUID(), action: 'revoke' },
    }),
  ])
  assert.equal(raceRevokeRes.status, 200)
  assert.ok([200, 403].includes(raceProbeRes.statusCode))
  // Post-revoke protected probe ALWAYS denies cleanly!
  assert.equal((await directApi(alice, '/api/test-e2e/effect', { method: 'POST', action: authIngress.protected, body: { note: 'post-revoke' } })).statusCode, 403)
  assert.equal((await gatewayFetch(alice, routes.eligibilityAttestation, {
    method: 'POST', action: authIngress.eligibility,
    body: {
      requestId: randomUUID(), action: 'attest', market: syntheticMarketA,
      expectedMarketPolicyVersion: alphaRace.policyVersion, expectedStatementVersion: alphaRace.statement.version, confirm: true,
    },
  })).status, 200)

  // Scenario 6: Transient outage of both quals -> 200 policy_unavailable & probe 503 eligibility_unavailable -> restore resumes both;
  // then authoritative qualification revocation -> durable 403 market_unavailable denial!
  await setup.db.execute(sql`delete from identity_qualifications where deployment_id = ${deploymentId} and id in (${qualAlpha1Id}, ${qualBeta2Id})`)
  assert.equal((await (await gatewayFetch(bob, routes.eligibility)).json()).status, 'policy_unavailable')
  assert.equal((await directApi(bob, '/api/test-e2e/effect', { method: 'POST', action: authIngress.protected, body: { note: 'outage' } })).statusCode, 503)
  await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence) values
    ('test', ${deploymentId}, ${qualAlpha1Id}, ${JSON.stringify(qualAlpha1)}::jsonb),
    ('test', ${deploymentId}, ${qualBeta2Id}, ${JSON.stringify(qualBeta2)}::jsonb)`)
  assert.equal((await (await gatewayFetch(bob, routes.eligibility)).json()).status, 'eligible')
  assert.equal((await directApi(bob, '/api/test-e2e/effect', { method: 'POST', action: authIngress.protected, body: { note: 'recovered' } })).statusCode, 200)

  // Authoritative revocation of qualBeta2Id -> Bob durably denied (403 market_unavailable) while Alice remains unaffected!
  await setup.db.execute(sql`update identity_qualifications
    set evidence = jsonb_set(evidence, '{status}', '"revoked"'::jsonb)
    where environment = 'test' and deployment_id = ${deploymentId} and id = ${qualBeta2Id}`)
  const bobDurableProbe = await directApi(bob, '/api/test-e2e/effect', { method: 'POST', action: authIngress.protected, body: { note: 'durably-invalid' } })
  assert.equal(bobDurableProbe.statusCode, 403)
  assert.equal(bobDurableProbe.json().status, 'market_unavailable')
  assert.equal((await directApi(alice, '/api/test-e2e/effect', { method: 'POST', action: authIngress.protected, body: { note: 'alice-ok' } })).statusCode, 200)

  // Scenario 7: Privacy withdrawal & auth session stay available while Bob's policy/market is unavailable or after revoke
  assert.equal((await gatewayFetch(bob, routes.authSession)).status, 200)
  assert.equal((await gatewayFetch(bob, routes.privacyConsent, {
    method: 'POST', action: authIngress.privacy,
    body: { requestId: randomUUID(), purpose: 'optional-analytics', decision: 'withdrawn' },
  })).status, 200)
  const bobRevokeReqId = randomUUID()
  assert.equal((await gatewayFetch(bob, routes.eligibilityAttestation, {
    method: 'POST', action: authIngress.eligibility, body: { requestId: bobRevokeReqId, action: 'revoke' },
  })).status, 200)
  assert.equal((await gatewayFetch(bob, routes.eligibilityAttestation, {
    method: 'POST', action: authIngress.eligibility, body: { requestId: bobRevokeReqId, action: 'revoke' },
  })).status, 200)

  // Unchanged RS-003 outbox delivery, cache refresh, retry, dead-letter & boundary preservation
  let nowMs = Date.now()
  const delivery = createOutboxDelivery(runtime.db, {
    environment: 'test', maxAttempts: 2, leaseMs: 1_000, baseBackoffMs: 50, maxBackoffMs: 200, now: () => nowMs,
  })
  const { cache, refresh } = createPublicationPresentationRefresh(runtime.db, config)
  while (true) {
    const batch = await delivery.deliver(refresh, 25)
    if (batch.claimed === 0) break
    assert.equal(batch.dead + batch.retrying + batch.lost, 0)
  }
  assert.equal(safePresentationProjection(cache.read(), 'test').presentation.brand['--rs-brand-highlight'], '#FFF3B4')
  assert.equal('eligibility' in cache.projection(), false)
  assert.equal('eligibility' in seedPresentationProjection, false)
  const failPub = await ops('settings/publish', {
    requestId: randomUUID(),
    proposal: {
      schemaVersion: 1,
      expectedActivePublication: await currentPub(),
      reason: 'Replace revoked Beta qualification and verify outbox dead letter',
      changes: [
        {
          section: 'eligibility',
          values: {
            evidenceClass: 'self-attestation',
            defaultDecision: 'denied',
            markets: [
              { code: syntheticMarketA, minimumAgeYears: 18, statement: { version: 'synthetic-stmt-a.1', text: syntheticStatementTextA }, qualification: qualAlpha1Id },
              { code: syntheticMarketB, minimumAgeYears: 21, statement: { version: 'synthetic-stmt-b.1', text: syntheticStatementTextB }, qualification: qualBeta1Id },
            ],
          },
        },
        { section: 'presentation', values: { ...foundationPresentation.brand, '--rs-brand-highlight': '#FFDF94' } },
      ],
    },
  })
  assert.equal(failPub.status, 200, JSON.stringify(failPub.json))
  nowMs = Date.now()
  assert.equal((await delivery.deliver(async () => { throw new OutboxHandlerError('publication_unavailable') }, 1)).retrying, 1)
  nowMs += 50
  assert.equal((await delivery.deliver(async () => { throw new Error('dead') }, 1)).dead, 1)

  // Reproducible PostgreSQL & Fastify loopback latency benchmarks (NO acceptance threshold defined)
  async function measure(label: string, count: number, concurrency: number, run: (index: number) => Promise<void>) {
    const durations: number[] = []
    for (let i = 0; i < count; i += concurrency) {
      await Promise.all(Array.from({ length: Math.min(concurrency, count - i) }, async (_, index) => {
        const start = performance.now()
        await run(i + index)
        durations.push(performance.now() - start)
      }))
    }
    durations.sort((a, b) => a - b)
    const percentile = (fraction: number) => Number(durations[Math.ceil(count * fraction) - 1].toFixed(2))
    t.diagnostic(JSON.stringify({
      label, count, concurrency,
      p50: percentile(0.50), p95: percentile(0.95), p99: percentile(0.99), max: percentile(1), unit: 'ms',
    }))
  }

  await measure('PostgreSQL eligibility view read (eligible)', 100, 1, async () => {
    assert.equal((await eligibilityStore.read({ ...context(), ...alice }, context())).status, 'eligible')
  })
  await measure('PostgreSQL eligibility view read (unattested/revoked)', 100, 1, async () => {
    assert.equal((await eligibilityStore.read({ ...context(), ...bob }, context())).status, 'attestation_required')
  })
  await measure('PostgreSQL protected guard evaluation (eligible)', 100, 1, async () => {
    const market = await eligibilityStore.withEligibleAccount({ ...context(), ...alice }, context(), async (_tx, grant) => grant.market)
    assert.equal(market, syntheticMarketA)
  })
  await measure('PostgreSQL eligibility attest write', 40, 1, async () => {
    const receipt = await eligibilityStore.attest({ ...context(), ...alice }, {
      requestId: randomUUID(), action: 'attest', market: syntheticMarketA,
      expectedMarketPolicyVersion: alphaRace.policyVersion, expectedStatementVersion: alphaRace.statement.version,
    }, context())
    assert.equal(receipt.decision, 'attested')
  })
  await measure('PostgreSQL eligibility revoke write', 40, 1, async () => {
    const receipt = await eligibilityStore.revoke({ ...context(), ...bob }, { requestId: randomUUID(), action: 'revoke' }, context())
    assert.equal(receipt.decision, 'revoked')
  })
  await measure('PostgreSQL mixed eligibility read/guard/write contention', 64, 16, async (index) => {
    if (index % 3 === 0) {
      await eligibilityStore.revoke({ ...context(), ...bob }, { requestId: randomUUID(), action: 'revoke' }, context())
    } else if (index % 3 === 1) {
      assert.equal((await eligibilityStore.read({ ...context(), ...alice }, context())).status, 'eligible')
    } else {
      assert.equal(await eligibilityStore.withEligibleAccount({ ...context(), ...alice }, context(), async (_tx, g) => g.market), syntheticMarketA)
    }
  })
  await measure('Fastify loopback GET /api/eligibility (eligible)', 50, 1, async () => {
    assert.equal((await directApi(alice, routes.eligibility)).statusCode, 200)
  })
  await measure('Fastify loopback POST /api/eligibility/attestation (attest)', 30, 1, async () => {
    assert.equal((await directApi(alice, routes.eligibilityAttestation, {
      method: 'POST', action: authIngress.eligibility,
      body: {
        requestId: randomUUID(), action: 'attest', market: syntheticMarketA,
        expectedMarketPolicyVersion: alphaRace.policyVersion, expectedStatementVersion: alphaRace.statement.version, confirm: true,
      },
    })).statusCode, 200)
  })
  await measure('Fastify loopback POST /api/eligibility/attestation (revoke)', 30, 1, async () => {
    assert.equal((await directApi(bob, routes.eligibilityAttestation, {
      method: 'POST', action: authIngress.eligibility, body: { requestId: randomUUID(), action: 'revoke' },
    })).statusCode, 200)
  })

  // Fastify + PostgreSQL resource-lock expiry boundary recheck: starts eligible, expires while waiting on probeTable lock -> 403 + rollback
  const qualExpId = 'qual-alpha.exp'
  const expiresAtMs = Date.now() + 700
  const qualExp = eligibilityQualificationRecordFixture({
    id: qualExpId,
    source: 'local-publication',
    expiresAtMs,
    markets: [{ code: syntheticMarketA, minimumAgeYears: 18, statementVersion: 'synthetic-stmt-a.1', statementText: syntheticStatementTextA }],
  })
  await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
    values ('test', ${deploymentId}, ${qualExpId}, ${JSON.stringify(qualExp)}::jsonb)`)
  await publishElig('Resource lock expiry check', [
    { code: syntheticMarketA, minimumAgeYears: 18, statement: { version: 'synthetic-stmt-a.1', text: syntheticStatementTextA }, qualification: qualExpId },
    { code: syntheticMarketB, minimumAgeYears: 21, statement: { version: 'synthetic-stmt-b.1', text: syntheticStatementTextB }, qualification: qualBeta1Id },
  ])
  const expMarket = (await pubStore.read()).eligibility!.markets.find(({ code }) => code === syntheticMarketA)!
  assert.equal((await gatewayFetch(alice, routes.eligibilityAttestation, {
    method: 'POST', action: authIngress.eligibility,
    body: {
      requestId: randomUUID(), action: 'attest', market: syntheticMarketA,
      expectedMarketPolicyVersion: expMarket.policyVersion, expectedStatementVersion: expMarket.statement.version, confirm: true,
    },
  })).status, 200)
  const waitLockKey = 91827364
  let releaseWaitLock!: () => void
  const waitLockReleased = new Promise<void>((done) => { releaseWaitLock = done })
  let markExpLockAcquired!: () => void
  const waitLockReady = new Promise<void>((done) => { markExpLockAcquired = done })
  const waitLockHolder = setup.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${waitLockKey})`)
    markExpLockAcquired()
    await waitLockReleased
  })
  await waitLockReady
  probeHandlerEntered = false
  const expiringProbePromise = directApi(alice, '/api/test-e2e/effect', {
    method: 'POST', action: authIngress.protected, body: { note: 'expired-while-waiting', waitLockKey },
  })
  await new Promise((done) => setTimeout(done, Math.max(40, expiresAtMs - Date.now() + 80)))
  releaseWaitLock()
  await waitLockHolder
  const expiringProbe = await expiringProbePromise
  assert.equal(probeHandlerEntered, true)
  assert.equal(expiringProbe.statusCode, 403)
  assert.deepEqual(expiringProbe.json(), { status: 'market_unavailable' })

  // Assert zero redacted secret/market/statement leakage in outcome telemetry
  const telemetry = JSON.stringify(reports)
  assert.doesNotMatch(telemetry, new RegExp(`${alice.accountId}|${bob.accountId}|${syntheticMarketA}|${syntheticMarketB}|SYNTHETIC|__session|127\\.0\\.0\\.1`))
  const expectedProbes = raceProbeRes.statusCode === 200 ? 10 : 9
  assert.equal((await setup.db.execute<{ count: number }>(sql`select count(*)::int as count from ${sql.identifier(probeTable)}`)).rows[0].count, expectedProbes)
})
