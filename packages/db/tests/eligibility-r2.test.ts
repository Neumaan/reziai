import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { authIngress } from '../../api-contract/src/auth.ts'
import { createClerkVerifier } from '../../auth/src/clerk.ts'
import { routes } from '@resume-studio/config/routes'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import {
  eligibilityQualificationRecordFixture, syntheticMarketA, syntheticStatementTextA,
} from '../../config/tests/eligibility-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../config/tests/privacy-fixture.ts'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../auth/tests/fixtures.ts'
import { createApi } from '../../../apps/api/src/app.ts'
import { eligibilityGuard } from '../../../apps/api/src/eligibility.ts'
import { connectDatabase } from '../src/client.ts'
import { createEligibilityStore, EligibilityError, ProtectedDomainError } from '../src/eligibility.ts'
import { createPublicationGovernance } from '../src/governance.ts'
import { createIdentityStore } from '../src/identity.ts'
import { provisionGovernanceCommands } from './governance-command-fixture.ts'
import { migrateDatabase } from '../src/migrate.ts'
import { createPublicationStore } from '../src/publication.ts'
import { accounts, authIdentities } from '../src/schema.ts'
import { settings } from './settings.ts'

const context = (timeoutMs = 5_000) => ({ deadline: Date.now() + timeoutMs, signal: AbortSignal.timeout(timeoutMs) })

class CustomBusinessError extends Error {
  readonly code: string
  readonly httpStatus: 409 | 422

  constructor(code: string, httpStatus: 409 | 422 = 409) {
    super(code)
    this.name = 'CustomBusinessError'
    this.code = code
    this.httpStatus = httpStatus
  }
}

test('R-2 preserves typed domain errors with PG rollback while failing closed to 503 on infra and deferred commit failures', async (t) => {
  await migrateDatabase(settings)
  const setup = connectDatabase(settings)
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const deploymentId = `local-elig-r2.${suffix}`
  const runtimeRole = `tr2_runtime_${suffix}`
  const bootstrapRole = `tr2_bootstrap_${suffix}`
  const eligibilityRole = `tr2_elig_${suffix}`
  const probeTable = `r2_probe_${suffix}`
  const deferredRefTable = `r2_deferred_ref_${suffix}`
  const deferredChildTable = `r2_deferred_child_${suffix}`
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
  await setup.db.execute(sql`create table ${sql.identifier(probeTable)} (
    id uuid primary key default gen_random_uuid(),
    account_id uuid not null,
    note text not null
  )`)
  await setup.db.execute(sql`create table ${sql.identifier(deferredRefTable)} (id int primary key)`)
  await setup.db.execute(sql`create table ${sql.identifier(deferredChildTable)} (
    id uuid primary key default gen_random_uuid(),
    account_id uuid not null,
    ref_id int not null references ${sql.identifier(deferredRefTable)}(id) deferrable initially deferred
  )`)
  await setup.db.execute(sql`grant select, insert on ${sql.identifier(probeTable)}, ${sql.identifier(deferredChildTable)} to resume_eligibility_runtime`)

  const runtime = connection(runtimeRole)
  const bootstrap = connection(bootstrapRole)
  const eligDb = connection(eligibilityRole)
  connections.push(runtime, bootstrap, eligDb)

  t.after(async () => {
    await Promise.all(connections.map((item) => item.close()))
    try {
      await setup.db.execute(sql`drop table if exists ${sql.identifier(deferredChildTable)}`)
      await setup.db.execute(sql`drop table if exists ${sql.identifier(deferredRefTable)}`)
      await setup.db.execute(sql`drop table if exists ${sql.identifier(probeTable)}`)
      if (accountIds.length) {
        const ids = sql.join(accountIds.map((id) => sql`${id}::uuid`), sql`, `)
        await setup.db.execute(sql`delete from config_bootstrap_approvals where deployment_id = ${deploymentId}`)
        await setup.db.transaction(async (tx) => {
          await tx.execute(sql`alter table public.eligibility_events disable trigger eligibility_events_no_update_delete`)
          try {
            await tx.execute(sql`delete from public.eligibility_events where account_id in (${ids})`)
          } finally {
            await tx.execute(sql`alter table public.eligibility_events enable trigger eligibility_events_no_update_delete`)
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
      await setup.db.execute(sql`drop role if exists ${sql.identifier(eligibilityRole)}`)
      await setup.db.execute(sql`drop role if exists ${sql.identifier(runtimeRole)}, ${sql.identifier(bootstrapRole)}`)
    } finally {
      await setup.close()
    }
  })

  async function person(name: string) {
    const [account] = await setup.db.insert(accounts).values({}).returning({ id: accounts.id })
    const subject = `user_r2_${name}_${suffix}`
    await setup.db.insert(authIdentities).values({
      accountId: account.id, provider: 'clerk', issuer: deployment.issuer, subject,
    })
    accountIds.push(account.id)
    return {
      accountId: account.id,
      identity: { provider: 'clerk' as const, issuer: deployment.issuer, subject },
      sessionId: `sess_r2_${name}_${suffix}`,
    }
  }

  const [owner, alice] = await Promise.all([person('owner'), person('alice')])
  const usersBySession = new Map([owner, alice].map((u) => [u.sessionId, u]))
  const tokens = new Map([owner, alice].map((u) => [u.sessionId, sessionToken({ sub: u.identity.subject, sid: u.sessionId })]))

  const baseSnapshot = verificationRuntimeFixture('test')
  const runtimeContext = verificationRuntimeContext(deployment)
  const sections = ['identity', 'presentation', 'privacy', 'eligibility'] as const
  const governancePolicy = {
    schemaVersion: 1 as const,
    version: 'governance.r2.1',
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

  const qualAlphaId = 'qual-alpha.r2'
  const qualAlpha = eligibilityQualificationRecordFixture({
    id: qualAlphaId,
    source: 'local-publication',
    markets: [{ code: syntheticMarketA, minimumAgeYears: 18, statementVersion: 'synthetic-stmt-a.1', statementText: syntheticStatementTextA }],
  })
  await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence) values
    ('test', ${deploymentId}, ${baseSnapshot.policies.identity.qualification},
      ${JSON.stringify({ ...runtimeContext.qualifications![0], source: 'local-publication' })}::jsonb),
    ('test', ${deploymentId}, 'privacy-controls.1', ${JSON.stringify({ ...privacyQualificationFixture('test'), source: 'local-publication' })}::jsonb),
    ('test', ${deploymentId}, ${qualAlphaId}, ${JSON.stringify(qualAlpha)}::jsonb)`)

  const founderRef = `founder-r2-${suffix}`
  await setup.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
    values ('test', ${deploymentId}, ${owner.accountId}, ${founderRef})`)

  const bootstrapPlan = {
    environment: 'test' as const,
    deploymentId,
    expectedActivePublication: null,
    requestId: randomUUID(),
    reason: 'R-2 guard and domain error verification bootstrap',
    ownerId: owner.accountId,
    runtime: {
      ...baseSnapshot,
      policies: { ...baseSnapshot.policies, governance: governancePolicy, privacy: privacyPolicyFixture('test') },
    },
    grants: [{ accountId: owner.accountId, roleId: 'founder', founderEvidence: founderRef }],
  }
  await setup.db.execute(sql`insert into config_bootstrap_approvals
    (environment, deployment_id, request_id, reference, approver_id, executor, expires_at, plan)
    values ('test', ${deploymentId}, ${bootstrapPlan.requestId}, ${bootstrapPlan.requestId}, ${owner.accountId},
      'local-deploy.1', now() + interval '10 minutes', ${JSON.stringify(bootstrapPlan)}::jsonb)`)

  const identityStore = createIdentityStore(runtime.db)
  const config = { environment: 'test' as const, issuer: deployment.issuer, deploymentId, runtimeContext }
  const admin = createPublicationGovernance(bootstrap.db, config)
  const service = createPublicationGovernance(commands.publisher.db, config, commands.authority)
  const pubStore = createPublicationStore(setup.db, config)
  const eligibilityStore = createEligibilityStore(eligDb.db, config)
  await admin.bootstrap(context(), bootstrapPlan)

  const reports: Array<{ outcome: string; trace: string }> = []
  const clerk = createClerkVerifier(deployment, async (url: RequestInfo | URL) => {
    const id = new URL(String(url)).pathname.split('/').at(-1)!
    return Response.json(providerSession({ id, user_id: usersBySession.get(id)?.identity.subject, created_at: Date.now() - 60_000 }))
  })
  const auth = {
    deployment,
    clerk,
    store: identityStore,
    limiter: { reserve: async () => () => {} },
    runtimeContext,
    currentRuntime: () => baseSnapshot,
    report: (event: { outcome: string; trace: string }) => reports.push(event),
  }

  const { app } = createApi(
    fixtureBindings,
    async () => { await eligibilityStore.checkReadiness() },
    auth,
    service,
    undefined,
    eligibilityStore,
  )

  const guard = eligibilityGuard(auth, eligibilityStore, pubStore.read, authIngress.protected)
  let customMapperCalled = 0
  const customGuard = eligibilityGuard(auth, eligibilityStore, pubStore.read, {
    action: authIngress.protected,
    isDomainError: (error) => error instanceof CustomBusinessError,
    mapError: (reply, _request, error) => {
      customMapperCalled++
      if (error instanceof CustomBusinessError) {
        return reply.code(error.httpStatus).send({ status: error.code, detail: 'custom' })
      }
      return undefined
    },
  })
  const unmappedCustomGuard = eligibilityGuard(auth, eligibilityStore, pubStore.read, {
    isDomainError: (error) => error instanceof CustomBusinessError,
  })
  let permissiveMapperCalled = 0
  const permissiveGuard = eligibilityGuard(auth, eligibilityStore, pubStore.read, {
    isDomainError: () => true,
    mapError: (reply) => {
      permissiveMapperCalled++
      return reply.code(409).send({ status: 'should_not_run' })
    },
  })

  app.post('/api/r2/domain-conflict', guard(async (_req, reply, { actor, tx }) => {
    await tx.execute(sql`insert into ${sql.identifier(probeTable)} (account_id, note) values (${actor.accountId}::uuid, 'rolled-back-conflict')`)
    reply.code(201).header('x-r2-staged', 'leaked').send({ ok: true })
    throw new ProtectedDomainError('conflict', 'resume_locked')
  }))

  app.post('/api/r2/domain-422', guard(async (_req, reply, { actor, tx }) => {
    await tx.execute(sql`insert into ${sql.identifier(probeTable)} (account_id, note) values (${actor.accountId}::uuid, 'rolled-back-422')`)
    reply.code(200).header('x-r2-staged', 'leaked').send({ ok: true })
    throw new ProtectedDomainError('validation', 'invalid_resume_payload', 422)
  }))

  app.post('/api/r2/custom-mapped', customGuard(async (_req, reply, { actor, tx }) => {
    await tx.execute(sql`insert into ${sql.identifier(probeTable)} (account_id, note) values (${actor.accountId}::uuid, 'rolled-back-custom')`)
    reply.code(201).header('x-r2-staged', 'leaked').send({ ok: true })
    throw new CustomBusinessError('stale_draft_version', 409)
  }))

  app.post('/api/r2/custom-unmapped', unmappedCustomGuard(async (_req, reply, { actor, tx }) => {
    await tx.execute(sql`insert into ${sql.identifier(probeTable)} (account_id, note) values (${actor.accountId}::uuid, 'rolled-back-unmapped')`)
    reply.code(201).header('x-r2-staged', 'leaked').send({ ok: true })
    throw new CustomBusinessError('stale_draft_version', 409)
  }))

  app.post('/api/r2/permissive-pg-error', permissiveGuard(async (_req, reply, { actor, tx }) => {
    await tx.execute(sql`insert into ${sql.identifier(probeTable)} (account_id, note) values (${actor.accountId}::uuid, 'rolled-back-pg')`)
    reply.code(201).header('x-r2-staged', 'leaked').send({ ok: true })
    await tx.execute(sql`select * from ${sql.identifier(`missing_table_${suffix}`)}`)
    return reply.send({ unreachable: true })
  }))

  app.post('/api/r2/deferred-commit', guard(async (_req, reply, { actor, tx }) => {
    await tx.execute(sql`insert into ${sql.identifier(probeTable)} (account_id, note) values (${actor.accountId}::uuid, 'rolled-back-deferred')`)
    await tx.execute(sql`insert into ${sql.identifier(deferredChildTable)} (account_id, ref_id) values (${actor.accountId}::uuid, 999999)`)
    return reply.code(201).header('x-r2-staged', 'deferred-leak').send({ committed: true })
  }))

  app.post('/api/r2/unexpected-driver', guard(async (_req, reply, { actor, tx }) => {
    await tx.execute(sql`insert into ${sql.identifier(probeTable)} (account_id, note) values (${actor.accountId}::uuid, 'rolled-back-driver')`)
    reply.code(201).header('x-r2-staged', 'leaked').send({ ok: true })
    throw new Error('postgres://dbuser:top_secret_pw@127.0.0.1:5432/prod')
  }))

  app.post('/api/r2/commit-ok', guard(async (_req, reply, { actor, tx }) => {
    await tx.execute(sql`insert into ${sql.identifier(probeTable)} (account_id, note) values (${actor.accountId}::uuid, 'committed_ok')`)
    return reply.code(201).header('x-r2-staged', 'committed').send({ ok: true })
  }))

  await app.ready()
  t.after(() => app.close())

  const callAs = (personObj: typeof alice, url: string, body?: unknown, action: string = authIngress.protected) => app.inject({
    method: body !== undefined || url.startsWith('/api/r2/') || url === routes.eligibilityAttestation ? 'POST' : 'GET',
    url,
    headers: {
      [authIngress.gateway]: deployment.gatewaySecret,
      [authIngress.clientIp]: '127.0.0.1',
      origin: deployment.origin,
      'sec-fetch-site': 'same-origin',
      cookie: `__session=${tokens.get(personObj.sessionId)}`,
      [authIngress.action]: action,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    payload: body !== undefined ? JSON.stringify(body) : undefined,
  })

  // Publish active eligibility policy and attest Alice
  const { rows: pubRows } = await setup.db.execute<{ id: string; version: number }>(sql`
    select p.id, p.version from active_config_publications a
    join config_publications p on p.environment = 'test' and p.id = a.publication_id
    where a.environment = 'test'
  `)
  const pubRes = await callAs(owner, '/api/ops/settings/publish', {
    requestId: randomUUID(),
    proposal: {
      schemaVersion: 1,
      expectedActivePublication: { kind: 'published' as const, publication: pubRows[0]! },
      reason: 'Publish eligibility policy for R-2 tests',
      changes: [{
        section: 'eligibility',
        values: {
          evidenceClass: 'self-attestation',
          defaultDecision: 'denied',
          markets: [{
            code: syntheticMarketA,
            minimumAgeYears: 18,
            statement: { version: 'synthetic-stmt-a.1', text: syntheticStatementTextA },
            qualification: qualAlphaId,
          }],
        },
      }],
    },
  }, authIngress.governance)
  assert.equal(pubRes.statusCode, 200, pubRes.body)

  const published = await pubStore.read()
  const marketA = published.eligibility!.markets[0]!
  const attestRes = await callAs(alice, routes.eligibilityAttestation, {
    requestId: randomUUID(),
    action: 'attest',
    market: syntheticMarketA,
    expectedMarketPolicyVersion: marketA.policyVersion,
    expectedStatementVersion: marketA.statement.version,
    confirm: true,
  }, authIngress.eligibility)
  assert.equal(attestRes.statusCode, 200, attestRes.body)

  async function probeRowCount() {
    const res = await setup.db.execute<{ count: number }>(sql`select count(*)::int as count from ${sql.identifier(probeTable)}`)
    return res.rows[0]!.count
  }

  // 1. Built-in ProtectedDomainError (409 & 422) preserves code/body and rolls back PG writes without leaking staged headers
  const conflictRes = await callAs(alice, '/api/r2/domain-conflict', {})
  assert.equal(conflictRes.statusCode, 409)
  assert.deepEqual(conflictRes.json(), { status: 'resume_locked' })
  assert.equal(conflictRes.headers['x-r2-staged'], undefined)
  assert.equal(await probeRowCount(), 0)

  const validationRes = await callAs(alice, '/api/r2/domain-422', {})
  assert.equal(validationRes.statusCode, 422)
  assert.deepEqual(validationRes.json(), { status: 'invalid_resume_payload' })
  assert.equal(validationRes.headers['x-r2-staged'], undefined)
  assert.equal(await probeRowCount(), 0)

  // 2. Custom domain predicate + mapper preserves HTTP error & rolls back; without mapper defaults to redacted 503
  const customMappedRes = await callAs(alice, '/api/r2/custom-mapped', {})
  assert.equal(customMappedRes.statusCode, 409)
  assert.deepEqual(customMappedRes.json(), { status: 'stale_draft_version', detail: 'custom' })
  assert.equal(customMapperCalled, 1)
  assert.equal(customMappedRes.headers['x-r2-staged'], undefined)
  assert.equal(await probeRowCount(), 0)

  const customUnmappedRes = await callAs(alice, '/api/r2/custom-unmapped', {})
  assert.equal(customUnmappedRes.statusCode, 503)
  assert.equal(customUnmappedRes.json().status, 'eligibility_unavailable')
  assert.equal(customUnmappedRes.headers['x-r2-staged'], undefined)
  assert.equal(await probeRowCount(), 0)

  // 3. Infrastructure PG error (42P01) NEVER triggers mapError even when isDomainError returns true
  const permissiveRes = await callAs(alice, '/api/r2/permissive-pg-error', {})
  assert.equal(permissiveRes.statusCode, 503)
  assert.equal(permissiveRes.json().status, 'eligibility_unavailable')
  assert.equal(permissiveMapperCalled, 0)
  assert.equal(permissiveRes.headers['x-r2-staged'], undefined)
  assert.equal(await probeRowCount(), 0)

  // 4. Deferred FK failure at COMMIT after GuardReply.send + assertEligible() rolls back & NEVER emits staged 201
  const deferredRes = await callAs(alice, '/api/r2/deferred-commit', {})
  assert.equal(deferredRes.statusCode, 503)
  assert.equal(deferredRes.json().status, 'eligibility_unavailable')
  assert.match(deferredRes.json().trace, /^[a-f\d-]{36}$/)
  assert.equal(deferredRes.headers['x-r2-staged'], undefined)
  assert.equal(await probeRowCount(), 0)

  // 5. Unexpected runtime Error redacts driver/credential details to 503 and rolls back
  const driverRes = await callAs(alice, '/api/r2/unexpected-driver', {})
  assert.equal(driverRes.statusCode, 503)
  assert.equal(driverRes.json().status, 'eligibility_unavailable')
  // The credential/port leak scan must exclude the random `trace` UUID: a randomUUID whose
  // hex digits happen to contain the substring '5432' (~1 in 10,000 draws) must never fail
  // the port check (#217). The trace keeps its own UUID-format assertion, and the leak
  // regex runs against the remaining response fields only.
  assert.match(driverRes.json().trace, /^[a-f\d-]{36}$/)
  const { trace: _redactedTrace, ...driverFields } = driverRes.json()
  assert.doesNotMatch(JSON.stringify(driverFields), /top_secret_pw|dbuser|5432/)
  assert.equal(driverRes.headers['x-r2-staged'], undefined)
  assert.equal(await probeRowCount(), 0)

  // 6. Direct store checks: ProtectedDomainError, custom isDomainError, non-object throw, aborted/expired context
  const actor = { ...context(), accountId: alice.accountId, identity: alice.identity, identityPolicyVersion: baseSnapshot.policies.identity.policy.version }
  await assert.rejects(
    () => eligibilityStore.withEligibleAccount(actor, context(), async (tx) => {
      await tx.execute(sql`insert into ${sql.identifier(probeTable)} (account_id, note) values (${alice.accountId}::uuid, 'direct-not-found')`)
      throw new ProtectedDomainError('not_found', 'resume_not_found')
    }),
    (err: unknown) => err instanceof ProtectedDomainError && err.httpStatus === 404 && err.status === 'resume_not_found',
  )
  assert.equal(await probeRowCount(), 0)

  await assert.rejects(
    () => eligibilityStore.withEligibleAccount(actor, context(), async (tx) => {
      await tx.execute(sql`insert into ${sql.identifier(probeTable)} (account_id, note) values (${alice.accountId}::uuid, 'direct-non-object')`)
      throw 'string-failure'
    }, { isDomainError: () => true }),
    (err: unknown) => err instanceof EligibilityError && err.status === 'unavailable',
  )
  assert.equal(await probeRowCount(), 0)

  const controller = new AbortController()
  await assert.rejects(
    () => eligibilityStore.withEligibleAccount(actor, { deadline: Date.now() + 5_000, signal: controller.signal }, async (tx) => {
      await tx.execute(sql`insert into ${sql.identifier(probeTable)} (account_id, note) values (${alice.accountId}::uuid, 'direct-abort')`)
      controller.abort()
      throw new ProtectedDomainError('conflict', 'aborted_conflict')
    }),
    (err: unknown) => err instanceof EligibilityError && err.status === 'unavailable',
  )
  assert.equal(await probeRowCount(), 0)

  // 7. Legitimate protected write commits cleanly and emits staged 201 + header
  const okRes = await callAs(alice, '/api/r2/commit-ok', {})
  assert.equal(okRes.statusCode, 201)
  assert.equal(okRes.headers['x-r2-staged'], 'committed')
  assert.deepEqual(okRes.json(), { ok: true })
  assert.equal(await probeRowCount(), 1)
  assert.ok(reports.every((entry) => !JSON.stringify(entry).includes('top_secret_pw')))
})
