import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { sql } from 'drizzle-orm'
import { readRuntime, verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { safePresentationProjection, seedPresentationProjection } from '@resume-studio/config/projection'
import { createApi } from '../../../apps/api/src/app.ts'
import { authIngress } from '../../../packages/api-contract/src/auth.ts'
import { createClerkVerifier } from '../../../packages/auth/src/clerk.ts'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../../packages/auth/tests/fixtures.ts'
import { connectDatabase } from '../src/client.ts'
import { createPublicationGovernance, GovernanceError } from '../src/governance.ts'
import { createIdentityStore } from '../src/identity.ts'
import { provisionGovernanceCommands } from './governance-command-fixture.ts'
import { migrateDatabase } from '../src/migrate.ts'
import { createOutboxDelivery, OutboxHandlerError } from '../src/outbox.ts'
import { createPublicationPresentationRefresh } from '../src/refresh.ts'
import { settings } from './settings.ts'

const fixture = verificationRuntimeFixture('test')
const runtimeContext = verificationRuntimeContext(deployment)
const context = () => ({ deadline: Date.now() + 5_000, signal: AbortSignal.timeout(5_000) })
const rejects = (promise: Promise<unknown>, status: string) =>
  assert.rejects(promise, (error) => error instanceof GovernanceError && error.status === status)
const qualificationId = fixture.policies.identity.qualification
const identityEvidence = { ...runtimeContext.qualifications![0], source: 'local-publication' }

function latch() {
  let resolve!: () => void
  const ready = new Promise<void>((done) => { resolve = done })
  return { ready, resolve }
}

test('authoritative PostgreSQL first activation and settings lifecycle', async (t) => {
  await migrateDatabase(settings)
  const setup = connectDatabase(settings)
  const roleSuffix = randomUUID().replaceAll('-', '')
  const deploymentId = `local-publication.${roleSuffix}`
  const runtimeRole = `t434_runtime_${roleSuffix}`
  const bootstrapRole = `t434_bootstrap_${roleSuffix}`
  await setup.db.execute(sql`create role ${sql.identifier(runtimeRole)} login password 'fixture-runtime' in role resume_governance_runtime, resume_identity_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(bootstrapRole)} login password 'fixture-runtime' in role resume_governance_bootstrap`)
  const commands = await provisionGovernanceCommands(t, setup.db, settings.connectionUrl, bootstrapRole, {
    environment: 'test', deploymentId, issuer: deployment.issuer,
  })
  function connection(login: string) {
    const url = new URL(settings.connectionUrl)
    url.username = login
    url.password = 'fixture-runtime'
    return connectDatabase({ ...settings, connectionUrl: url.href })
  }
  const runtime = connection(runtimeRole)
  const bootstrap = connection(bootstrapRole)
  const accountIds: string[] = []
  t.after(async () => {
    await Promise.all([runtime.close(), bootstrap.close()])
    try {
      await setup.db.transaction(async (tx) => {
        const ids = sql.join(accountIds.map((id) => sql`${id}::uuid`), sql`, `)
        await tx.execute(sql`delete from config_bootstrap_approvals where deployment_id = ${deploymentId}`)
        await tx.execute(sql`delete from identity_qualifications where deployment_id = ${deploymentId}`)
        await tx.execute(sql`delete from governance_founder_eligibility where deployment_id = ${deploymentId}`)
        if (accountIds.length) {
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
          await tx.execute(sql`alter table public.release_approvals disable trigger commerce_no_change`)
          try {
            await tx.execute(sql`delete from public.release_approvals where publication_id in (${publicationIds})`)
          } finally {
            await tx.execute(sql`alter table public.release_approvals enable trigger commerce_no_change`)
          }
          await tx.execute(sql`delete from config_publications where id in (${publicationIds})`)
          await tx.execute(sql`delete from catalog_versions where created_by in (${ids})`)
          await tx.execute(sql`delete from settings_versions where created_by in (${ids})`)
          await tx.execute(sql`delete from operator_actions where actor_id in (${ids})`)
          await tx.execute(sql`delete from release_owner_designations where account_id in (${ids})`)
          await tx.execute(sql`delete from privileged_role_assignments where account_id in (${ids})`)
        }
        for (const id of accountIds) {
          await tx.execute(sql`delete from auth_identities where account_id = ${id}`)
          await tx.execute(sql`delete from accounts where id = ${id}`)
        }
      })
      await setup.db.execute(sql`drop role ${sql.identifier(runtimeRole)}, ${sql.identifier(bootstrapRole)}`)
    } finally {
      await setup.close()
    }
  })

  const store = createIdentityStore(runtime.db)
  await store.checkReadiness()
  async function person(name: string) {
    const identity = { provider: 'clerk', issuer: deployment.issuer, subject: `user_${name}${roleSuffix}` } as const
    const result = await store.provision(identity, context())
    if (result.status !== 'verified') assert.fail(result.status)
    accountIds.push(result.accountId)
    return { identity, accountId: result.accountId, session: `sess_${name}${roleSuffix}` }
  }
  const [owner, editor, viewer, other, identityOperator] = await Promise.all([
    person('owner'), person('editor'), person('viewer'), person('other'), person('identity'),
  ])
  const policy = {
    schemaVersion: 1, environment: 'test', version: 'governance.1', ownerRoles: ['founder'],
    roles: [
      { id: 'founder', kind: 'founder', permissions: [
        { action: 'governance.policy.change' }, { action: 'governance.history.read' },
        { action: 'governance.role.revoke', role: 'editor' }, { action: 'governance.role.grant', role: 'editor' },
        { action: 'governance.role.revoke', role: 'founder' }, { action: 'governance.role.grant', role: 'founder' },
        { action: 'settings.validate', section: 'presentation' }, { action: 'settings.publish', section: 'presentation' },
        { action: 'settings.rollback', section: 'presentation' }, { action: 'settings.history.read', section: 'presentation' },
        { action: 'settings.publish', section: 'identity' },
      ] },
      { id: 'editor', kind: 'operator', permissions: [{ action: 'settings.publish', section: 'presentation' }] },
      { id: 'revoker', kind: 'operator', permissions: [{ action: 'governance.role.revoke', role: 'editor' }] },
      { id: 'viewer', kind: 'operator', permissions: [{ action: 'settings.history.read', section: 'presentation' }] },
      { id: 'identity', kind: 'operator', permissions: [
        { action: 'settings.publish', section: 'identity' }, { action: 'settings.validate', section: 'identity' },
      ] },
    ],
  }
  const base = { ...fixture, policies: { ...fixture.policies, governance: policy } }
  const founderEvidence = 'founder-local.1'
  const config = {
    environment: 'test' as const, issuer: deployment.issuer, deploymentId, runtimeContext,
  }
  const admin = createPublicationGovernance(bootstrap.db, config)
  const service = createPublicationGovernance(commands.publisher.db, config, commands.authority)
  const plan = {
    environment: 'test', deploymentId, expectedActivePublication: null, requestId: randomUUID(),
    ownerId: owner.accountId, reason: 'Approved local first activation', runtime: base,
    grants: [
      { accountId: owner.accountId, roleId: 'founder', founderEvidence },
      { accountId: editor.accountId, roleId: 'editor' }, { accountId: viewer.accountId, roleId: 'viewer' },
      { accountId: identityOperator.accountId, roleId: 'identity' },
    ],
  }
  const competitor = { ...plan, requestId: randomUUID(), reason: 'Another approved local activation' }
  async function approve(input: typeof plan) {
    await setup.db.execute(sql`insert into config_bootstrap_approvals
      (environment, deployment_id, request_id, reference, approver_id, executor, expires_at, plan)
      values ('test', ${deploymentId}, ${input.requestId}, ${input.requestId}, ${owner.accountId},
        'local-deploy.1', now() + interval '10 minutes', ${JSON.stringify(input)}::jsonb)`)
  }
  async function qualify(id: string) {
    await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
      values ('test', ${deploymentId}, ${id}, ${JSON.stringify({ ...identityEvidence, id })}::jsonb)`)
  }
  async function state() {
    const { rows } = await setup.db.execute(sql`
      select
        (select count(*)::int from settings_versions where environment = 'test') as settings,
        (select count(*)::int from catalog_versions where environment = 'test') as catalogs,
        (select count(*)::int from config_publications where environment = 'test') as publications,
        (select count(*)::int from active_config_publications where environment = 'test') as active,
        (select count(*)::int from privileged_role_assignments where environment = 'test') as assignments,
        (select count(*)::int from release_owner_designations where environment = 'test') as owners,
        (select count(*)::int from config_bootstrap_approvals where deployment_id = ${deploymentId} and consumed_audit_id is not null) as approvals,
        (select count(*)::int from operator_actions where environment = 'test') as audits,
        (select count(*)::int from outbox_events where environment = 'test') as events
    `)
    return rows[0]
  }
  async function currentReference() {
    const { rows } = await setup.db.execute<{ id: string; version: number }>(sql`
      select p.id, p.version from active_config_publications a join config_publications p on a.publication_id = p.id
      where a.environment = 'test'
    `)
    return { kind: 'published' as const, publication: rows[0] }
  }

  const users = new Map([owner, editor, viewer, other, identityOperator].map((user) => [user.session, user]))
  const tokens = new Map([...users].map(([session, user]) =>
    [session, sessionToken({ sub: user.identity.subject, sid: session })]))
  let fixtureReads = 0
  let providerSessionAge = 120_000
  const { app } = createApi(fixtureBindings, runtime.checkReadiness, {
    deployment, store, runtimeContext,
    currentRuntime: () => { fixtureReads++; return base },
    clerk: createClerkVerifier(deployment, async (url) => {
      const id = new URL(String(url)).pathname.split('/').at(-1)!
      return Response.json(providerSession({ id, user_id: users.get(id)?.identity.subject, created_at: Date.now() - providerSessionAge }))
    }),
    limiter: { reserve: async () => () => {} },
  }, service)
  t.after(() => app.close())
  const origin = await app.listen({ host: '127.0.0.1', port: 0 })
  function headers(user: typeof owner) {
    return { [authIngress.gateway]: deployment.gatewaySecret, [authIngress.clientIp]: '127.0.0.1',
      [authIngress.action]: authIngress.governance, cookie: `__session=${tokens.get(user.session)}`,
      origin: deployment.origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }
  }
  function request(path: string, user: typeof owner, body?: unknown, edit: Record<string, string> = {}) {
    return fetch(new URL(path, origin), { method: body === undefined ? 'GET' : 'POST',
      headers: { ...headers(user), ...edit }, body: body === undefined ? undefined : JSON.stringify(body) })
  }
  const ops = (path: string, user: typeof owner, body?: unknown, edit?: Record<string, string>) =>
    request(`/api/ops/${path}`, user, body, edit)
  async function status(response: Response, expected: number) {
    const body = await response.json()
    assert.equal(response.status, expected, JSON.stringify(body))
    return body
  }

  await setup.db.execute(sql`create function public.test_suppress_publication_write() returns trigger
    language plpgsql as 'begin return null; end;'`)
  t.after(async () => {
    const cleanup = connectDatabase(settings)
    try { await cleanup.db.execute(sql`drop function public.test_suppress_publication_write() cascade`) } finally { await cleanup.close() }
  })
  async function withoutWrite(table: string, operation: 'insert' | 'update', run: () => Promise<void>) {
    const timing = operation === 'insert' ? sql`insert` : sql`update`
    const target = sql.identifier(table)
    await setup.db.execute(sql`create trigger test_suppress_write before ${timing} on ${target}
      for each row execute function public.test_suppress_publication_write()`)
    try { await run() } finally { await setup.db.execute(sql`drop trigger test_suppress_write on ${target}`) }
  }

  let winningPlan: typeof plan
  let initial: Awaited<ReturnType<typeof currentReference>>
  await t.test('rejects missing, changed and foreign approval and rolls back every required first-activation write', async (t) => {
    const empty = await state()
    await status(await request('/api/auth/session', owner), 503)
    assert.equal(fixtureReads, 0)
    await rejects(admin.bootstrap(context(), plan), 'access_denied')
    await setup.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
      values ('test', ${deploymentId}, ${owner.accountId}, ${founderEvidence})`)
    await approve(plan)
    await approve(competitor)
    await rejects(admin.bootstrap(context(), { ...plan, reason: 'Unapproved edit' }), 'access_denied')
    await rejects(admin.bootstrap(context(), { ...plan, ownerId: other.accountId }), 'access_denied')
    await rejects(service.bootstrap(context(), plan), 'unavailable')
    const wrongDeployment = createPublicationGovernance(bootstrap.db, { ...config, deploymentId: 'different.1' })
    await rejects(wrongDeployment.bootstrap(context(), { ...plan, deploymentId: 'different.1' }), 'access_denied')
    await rejects(admin.bootstrap(context(), plan), 'unavailable') // Exact plan still needs current qualification.
    await qualify(qualificationId)
    await setup.db.execute(sql`update governance_founder_eligibility set reference = 'founder-changed.2'
      where deployment_id = ${deploymentId} and account_id = ${owner.accountId}`)
    await rejects(admin.bootstrap(context(), plan), 'access_denied')
    await setup.db.execute(sql`update governance_founder_eligibility set reference = ${founderEvidence}
      where deployment_id = ${deploymentId} and account_id = ${owner.accountId}`)
    const updatingFounder = latch()
    const finishFounder = latch()
    const founderRevocation = setup.db.transaction(async (tx) => {
      await tx.execute(sql`update governance_founder_eligibility set revoked_at = now()
        where deployment_id = ${deploymentId} and account_id = ${owner.accountId}`)
      updatingFounder.resolve()
      await finishFounder.ready
    })
    await updatingFounder.ready
    const attempt = rejects(admin.bootstrap(context(), plan), 'access_denied')
    try { await waitForDatabaseLock('bootstrap_genesis', bootstrapRole) } finally { finishFounder.resolve() }
    await Promise.all([founderRevocation, attempt])
    await setup.db.execute(sql`update governance_founder_eligibility set revoked_at = null
      where deployment_id = ${deploymentId} and account_id = ${owner.accountId}`)
    await setup.db.execute(sql`update config_bootstrap_approvals set revoked_at = now() where request_id = ${plan.requestId}`)
    await rejects(admin.bootstrap(context(), plan), 'access_denied')
    await setup.db.execute(sql`update config_bootstrap_approvals set revoked_at = null where request_id = ${plan.requestId}`)
    await setup.db.execute(sql`update accounts set state = 'blocked' where id = ${owner.accountId}`)
    await rejects(admin.bootstrap(context(), plan), 'access_denied')
    await setup.db.execute(sql`update accounts set state = 'active' where id = ${owner.accountId}`)

    await setup.db.execute(sql`insert into settings_versions (environment, version, schema_version, settings, created_by)
      values ('test', 1, 1, '{}'::jsonb, ${owner.accountId})`)
    await rejects(admin.bootstrap(context(), plan), 'conflict')
    await status(await request('/api/auth/session', owner), 503)
    await setup.db.execute(sql`delete from settings_versions where environment = 'test'`)

    for (const table of ['privileged_role_assignments', 'release_owner_designations', 'operator_actions',
      'catalog_versions', 'settings_versions', 'config_publications', 'active_config_publications', 'outbox_events',
      'config_bootstrap_approvals']) {
      await withoutWrite(table, table === 'config_bootstrap_approvals' ? 'update' : 'insert', async () => {
        await rejects(admin.bootstrap(context(), plan), 'unavailable')
        assert.deepEqual(await state(), empty, table)
      })
    }
    const start = performance.now()
    const race = await Promise.allSettled([admin.bootstrap(context(), plan), admin.bootstrap(context(), competitor)])
    t.diagnostic(JSON.stringify({ label: 'Two competing first activations', elapsedMs: Number((performance.now() - start).toFixed(2)) }))
    assert.equal(race.filter(({ status }) => status === 'fulfilled').length, 1)
    assert.ok(race.some((result) => result.status === 'rejected' && result.reason.status === 'conflict'))
    winningPlan = race[0].status === 'fulfilled' ? plan : competitor
    const receipt = await admin.bootstrap(context(), winningPlan)
    assert.deepEqual(receipt, race.find((result) => result.status === 'fulfilled')?.value)
    assert.deepEqual(await state(), { settings: 1, catalogs: 1, publications: 1, active: 1, assignments: 4, owners: 1, approvals: 1, audits: 1, events: 1 })
    initial = await currentReference()
    assert.equal(initial.publication.version, 1)
    assert.deepEqual(await service.readPublishedRuntime!(), readRuntime(base, runtimeContext))
    const session = await status(await request('/api/auth/session', owner), 200)
    assert.equal(session.policyVersion, fixture.policies.identity.policy.version)
    const audit = await status(await ops('access/history', owner), 200)
    assert.equal(audit[0].id, receipt.auditId)
    assert.equal(audit[0].summary.designationVersion, 1)
    assert.equal(audit[0].summary.assignments.length, 4)
    assert.doesNotMatch(JSON.stringify(audit), /requestDigest|issuer|gateway|authRequestDeadlineMs/)
    await status(await ops('access/bootstrap', owner, plan), 404)
    await assert.rejects(runtime.db.execute(sql`update settings_versions set settings = '{}'::jsonb`),
      (error) => (error as { cause?: { code?: string } }).cause?.code === '42501')
    await assert.rejects(bootstrap.db.execute(sql`delete from catalog_versions`),
      (error) => (error as { cause?: { code?: string } }).cause?.code === '42501')
    await assert.rejects(runtime.db.execute(sql`update identity_qualifications set evidence = '{}'::jsonb`),
      (error) => (error as { cause?: { code?: string } }).cause?.code === '42501')
    await assert.rejects(bootstrap.db.execute(sql`update config_bootstrap_approvals set plan = '{}'::jsonb`),
      (error) => (error as { cause?: { code?: string } }).cause?.code === '42501')
    await assert.rejects(bootstrap.db.execute(sql`update governance_founder_eligibility set revoked_at = now()`),
      (error) => (error as { cause?: { code?: string } }).cause?.code === '42501')
  })

  const draft = (expected = initial, color = '#F8CC70') => ({
    schemaVersion: 1, expectedActivePublication: expected, reason: 'Reviewed palette',
    changes: [{ section: 'presentation', values: { ...fixture.policies.presentation.brand, '--rs-brand-highlight': color } }],
  })
  const publish = (proposal: unknown) => ({ requestId: randomUUID(), proposal })
  let afterRace: Awaited<ReturnType<typeof currentReference>>
  let committed: ReturnType<typeof publish>

  await t.test('validates and publishes through scoped Fastify routes with exact retries and compare-and-swap', async () => {
    const before = await state()
    const preview = await status(await ops('settings/validate', owner, draft()), 200)
    assert.deepEqual(preview.effects.map(({ section }: { section: string }) => section), ['presentation'])
    assert.equal(preview.candidate, undefined)
    await status(await ops('settings/validate', editor, draft()), 403)
    await status(await ops('settings/publish', viewer, publish(draft())), 403)
    await status(await ops('settings/publish', editor, publish(draft()), { [authIngress.action]: '' }), 403)
    await status(await ops('settings/publish', editor, publish(draft()), { origin: 'http://127.0.0.1:9999' }), 403)
    await status(await ops('settings/publish', editor, publish({ ...draft(), reason: 'x'.repeat(70_000) })), 400)
    await status(await ops('settings/publish', editor, publish({ ...draft(), changes: [
      ...draft().changes, { section: 'identity', values: {} },
    ] })), 403)
    await status(await ops('settings/publish', owner, publish({ ...draft(), changes: [{ section: 'governance', values: {} }] })), 400)
    await status(await ops('settings/publish', owner, publish({ ...draft(), catalog: { offers: [] } })), 400)
    assert.deepEqual(await state(), before)
    const contenders = [publish(draft()), publish(draft(initial, '#FFDF94'))]
    const results = await Promise.all(contenders.map((entry) => ops('settings/publish', editor, entry)))
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 409])
    const index = results.findIndex((result) => result.ok)
    committed = contenders[index]
    const receipt = await results[index].json()
    const permuted = { ...committed, proposal: { ...(committed.proposal as ReturnType<typeof draft>), reason: ' Reviewed palette ' } }
    assert.deepEqual(await status(await ops('settings/publish', editor, permuted), 200), receipt)
    await status(await ops('settings/publish', editor, { ...committed, proposal: draft(initial, '#FFF3B4') }), 409)
    afterRace = await currentReference()
    assert.equal(afterRace.publication.version, 2)
    assert.equal(afterRace.publication.id, receipt.targetId)
    const published = await service.readPublishedRuntime!()
    assert.notEqual(published.presentation.version, fixture.policies.presentation.version)
    assert.deepEqual(published.identity, readRuntime(base, runtimeContext).identity)
    const history = await status(await ops('settings/history', viewer, { sections: ['presentation'] }), 200)
    assert.deepEqual(history.map(({ version }: { version: number }) => version), [2])
    assert.deepEqual(history[0].changes, { sections: ['presentation'], versions: [{ section: 'presentation',
      before: fixture.policies.presentation.version, after: published.presentation.version }] })
    await status(await ops('settings/history', viewer, { sections: ['identity', 'presentation'] }), 403)
    assert.doesNotMatch(JSON.stringify(history), /Reviewed palette|rates|assignment|founder|clerk|requestDigest/)
  })

  await t.test('preserves the active pair on audit and outbox failure, and rolls back with new publication identity', async () => {
    const before = await state()
    const next = publish(draft(afterRace, '#FFF3B4'))
    for (const table of ['operator_actions', 'active_config_publications', 'outbox_events']) {
      await withoutWrite(table, table === 'active_config_publications' ? 'update' : 'insert', async () => {
        await status(await ops('settings/publish', editor, next), 503)
        assert.deepEqual(await state(), before)
        assert.deepEqual(await currentReference(), afterRace)
      })
    }
    await setup.db.execute(sql`alter table outbox_events add constraint test_reject_publication_event check (dedupe_key = '') not valid`)
    try {
      await status(await ops('settings/publish', editor, next), 503)
      assert.deepEqual(await currentReference(), afterRace)
      assert.deepEqual(await state(), before)
    } finally { await setup.db.execute(sql`alter table outbox_events drop constraint test_reject_publication_event`) }
    const rollback = { target: initial, expectedActivePublication: afterRace, reason: 'Restore reviewed settings', requestId: randomUUID() }
    await status(await ops('settings/rollback', editor, rollback), 403)
    await status(await ops('settings/rollback', owner, { ...rollback, target: { kind: 'published',
      publication: { id: randomUUID(), version: 1 } } }), 404)
    const receipt = await status(await ops('settings/rollback', owner, rollback), 200)
    assert.deepEqual(await status(await ops('settings/rollback', owner, rollback), 200), receipt)
    await status(await ops('settings/rollback', owner, { ...rollback, reason: 'Different reason' }), 409)
    assert.equal((await currentReference()).publication.version, 3)
    assert.deepEqual(await service.readPublishedRuntime!(), readRuntime(base, runtimeContext))
    assert.deepEqual(await state(), { ...before, publications: 3, audits: 3, events: 3 })
    const { rows } = await setup.db.execute(sql`select settings_id, catalog_id from config_publications
      where environment = 'test' and version in (1, 3) order by version`)
    assert.deepEqual(rows[0], rows[1])
  })

  async function waitForDatabaseLock(query: string, role = commands.publisherLogin) {
    for (let i = 0; i < 100; i++) {
      const { rows } = await setup.db.execute<{ waiting: boolean }>(sql`select exists (select from pg_stat_activity
        where usename = ${role} and wait_event_type = 'Lock' and query like ${'%' + query + '%'}) as waiting`)
      if (rows[0].waiting) return
      await delay(10)
    }
    assert.fail(`PostgreSQL did not report lock wait for ${query}`)
  }

  await t.test('rejects changed qualification under transaction lock and applies an approved identity budget', async () => {
    const expected = await currentReference()
    const alternate = 'identity-reviewed.2'
    await qualify(alternate)
    const { schemaVersion: _schema, version: _version, environment: _environment, ...values } = fixture.policies.identity.policy
    const proposal = { schemaVersion: 1, expectedActivePublication: expected, reason: 'Review identity budget',
      changes: [{ section: 'identity', qualification: alternate, values: { ...values,
        maxSessionAgeMs: values.maxSessionAgeMs - 1_000 } }] }
    await status(await ops('settings/validate', identityOperator, proposal), 200)
    const updating = latch()
    const finish = latch()
    const change = setup.db.transaction(async (tx) => {
      await tx.execute(sql`update identity_qualifications set evidence = evidence || '{"status":"revoked"}'::jsonb where id = ${alternate}`)
      updating.resolve()
      await finish.ready
    })
    await updating.ready
    const pending = ops('settings/publish', identityOperator, publish(proposal))
    try {
      await waitForDatabaseLock('write_settings_publication')
    } finally { finish.resolve() }
    await change
    await status(await pending, 400)
    assert.deepEqual(await currentReference(), expected)
    const allowed = { ...proposal, changes: [{ section: 'identity', values: { ...values, maxSessionAgeMs: 90_000 } }] }
    await status(await ops('settings/publish', identityOperator, publish(allowed)), 200)
    const policyVersion = (await service.readPublishedRuntime!()).identity?.policy.version
    assert.notEqual(policyVersion, fixture.policies.identity.policy.version)
    await status(await request('/api/auth/session', owner), 401)
    const restore = { ...allowed, expectedActivePublication: await currentReference(),
      changes: [{ section: 'identity', values }] }
    // Restore the synthetic session's validity using a refreshed provider observation below.
    providerSessionAge = 30_000
    const session = await status(await request('/api/auth/session', owner), 200)
    assert.equal(session.policyVersion, policyVersion)
    await status(await ops('settings/publish', identityOperator, publish(restore)), 200)
    assert.equal((await service.readPublishedRuntime!()).identity?.policy.maxSessionAgeMs, values.maxSessionAgeMs)

    const prior = await currentReference()
    const mixed = draft(prior)
    const scopedHistory = await status(await ops('settings/history', viewer, { sections: ['presentation'] }), 200)
    await status(await ops('settings/publish', owner, publish({ ...mixed, changes: [...mixed.changes,
      { section: 'identity', values: { ...values, maxSessionAgeMs: values.maxSessionAgeMs - 1_000 } },
    ] })), 200)
    assert.deepEqual(await status(await ops('settings/history', viewer, { sections: ['presentation'] }), 200), scopedHistory)
    await status(await ops('settings/rollback', owner, { target: prior, expectedActivePublication: await currentReference(),
      reason: 'Rollback requires every affected section', requestId: randomUUID() }), 403)
  })

  await t.test('serializes publisher revocation with a real publication in both commit orders', async () => {
    const audit = await status(await ops('access/history', owner), 200)
    const { id } = audit.find(({ action }: { action: string }) => action === 'bootstrap').summary.assignments
      .find(({ roleId }: { roleId: string }) => roleId === 'editor')
    const revoke = (assignmentId: string) => ops('access/revoke', owner, {
      requestId: randomUUID(), expectedPolicy: policy.version, assignmentId, reason: 'Remove publishing authority',
    })
    async function raceWrites(table: string, publishingFirst: boolean, first: () => Promise<Response>, second: () => Promise<Response>) {
      const publisher: [string, string] = ['write_settings_publication', commands.publisherLogin]
      const authority: [string, string] = ['revoke_operator_role', commands.authorityLogin]
      const lock = 'publication-test:' + table
      await setup.db.execute(sql`create function public.test_pause_publication_write() returns trigger language plpgsql as $$
        begin
          perform pg_advisory_xact_lock(hashtextextended('publication-test:' || TG_TABLE_NAME, 0));
          return new;
        end
      $$`)
      const target = sql.identifier(table)
      try {
        await setup.db.execute(sql`create trigger test_pause_write before insert on ${target}
          for each row execute function public.test_pause_publication_write()`)
        const locked = latch()
        const release = latch()
        const pause = setup.db.transaction(async (tx) => {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lock}, 0))`)
          locked.resolve()
          await release.ready
        })
        await locked.ready
        const leading = first()
        let trailing: Promise<Response> | undefined
        try {
          const [leadingQuery, leadingLogin] = publishingFirst ? publisher : authority
          await waitForDatabaseLock(leadingQuery, leadingLogin)
          trailing = second()
          const [trailingQuery, trailingLogin] = publishingFirst ? authority : publisher
          await waitForDatabaseLock(trailingQuery, trailingLogin)
        } finally { release.resolve() }
        await pause
        return Promise.all([leading, trailing!])
      } finally {
        await setup.db.execute(sql`drop function public.test_pause_publication_write() cascade`)
      }
    }
    const before = await currentReference()
    const publisherFirst = publish(draft(before, '#FFDF94'))
    const [written, revoked] = await raceWrites('outbox_events', true,
      () => ops('settings/publish', editor, publisherFirst), () => revoke(id))
    await status(written, 200)
    await status(revoked, 200)
    await status(await ops('settings/publish', editor, publisherFirst), 403)
    await status(await ops('settings/publish', editor, committed), 403)
    const renewed = await status(await ops('access/grant', owner, { requestId: randomUUID(), expectedPolicy: policy.version,
      accountId: editor.accountId, roleId: 'editor', expectedAssignment: null, reason: 'Restore authorized publishing' }), 200)
    const after = await currentReference()
    const [revokedFirst, denied] = await raceWrites('operator_actions', false,
      () => revoke(renewed.targetId), () => ops('settings/publish', editor, publish(draft(after, '#FFF3B4'))))
    await status(revokedFirst, 200)
    await status(denied, 403)
    assert.deepEqual(await currentReference(), after)
  })

  await t.test('pool-size-one commands serialize without borrowing a second connection', async () => {
    const one = connectDatabase({ connectionUrl: commands.publisherUrl, timeoutMs: 2_000, poolMax: 1 })
    const direct = createPublicationGovernance(one.db, config, commands.authority)
    const accepted = async () => {
      const policyVersion = (await service.readPublishedRuntime!()).identity!.policy.version
      return { ...owner, ...context(), identityPolicyVersion: policyVersion, sessionExpiresAt: Date.now() + 5_000 }
    }
    async function runOrder(authorityFirst: boolean, color: string) {
      const caller = await accepted()
      const before = await currentReference()
      const approval = { requestId: randomUUID(), expectedDesignation: 1, expectedPublicationId: before.publication.id,
        purpose: 'commerce-route', targetEvidenceDigest: 'b'.repeat(64), reason: 'One-slot authority serialization' }
      const proposal = publish(draft(before, color))
      const command = (authorityFirst ? 'release_approvals' : 'outbox_events')
      const table = sql.identifier(command)
      const barrier = latch()
      const release = latch()
      const pausing = setup.db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('governance-one-slot',0))`)
        barrier.resolve()
        await release.ready
      })
      await barrier.ready
      await setup.db.execute(sql`create function public.test_wait_governance_slot() returns trigger language plpgsql as $$
        begin perform pg_advisory_xact_lock(hashtextextended('governance-one-slot',0)); return new; end $$`)
      try {
        await setup.db.execute(sql`create trigger test_wait_governance_slot before insert on ${table}
          for each row execute function public.test_wait_governance_slot()`)
        // Use the same server-only authority command adapter with the real authenticated fixture context.
        const approved = () => commands.authority.run(caller, async (tx) => {
          const commandContext = { environment: 'test', deployment: deploymentId, issuer: deployment.issuer,
            actorId: owner.accountId, subject: owner.identity.subject, policyVersion: caller.identityPolicyVersion,
            expiresAt: new Date(caller.sessionExpiresAt).toISOString(), deadline: new Date(caller.deadline).toISOString() }
          return tx.execute(sql`select governance_access.record_commerce_approval(
            ${JSON.stringify(commandContext)}::jsonb, ${JSON.stringify(approval)}::jsonb)`)
        })
        const write = () => direct.publishSettings(caller, proposal)
        const lead = (authorityFirst ? approved() : write())
        let follow: ReturnType<typeof Promise.allSettled> | undefined
        try {
          await waitForDatabaseLock(authorityFirst ? 'record_commerce_approval' : 'write_settings_publication',
            authorityFirst ? commands.authorityLogin : commands.publisherLogin)
          follow = Promise.allSettled([authorityFirst ? write() : approved()])
          await waitForDatabaseLock(authorityFirst ? 'write_settings_publication' : 'record_commerce_approval',
            authorityFirst ? commands.publisherLogin : commands.authorityLogin)
        } finally { release.resolve() }
        await pausing
        await lead
        const [result] = await follow!
        if (authorityFirst) assert.equal(result.status, 'fulfilled')
        else {
          assert.equal(result.status, 'rejected')
          assert.equal(result.reason.cause?.code, '23505')
        }
        assert.equal(one.db.$client.totalCount, 1)
        assert.equal((await currentReference()).publication.version, before.publication.version + 1)
      } finally {
        release.resolve()
        await setup.db.execute(sql`drop function public.test_wait_governance_slot() cascade`)
      }
    }
    try {
      await runOrder(true, '#FFF3B4')
      await runOrder(false, '#FFDF94')
    } finally { await one.close() }
  })

  await t.test('restricted commands deny stale isolation and cross-deployment principals', async () => {
    const db = connectDatabase({ connectionUrl: commands.authorityUrl, timeoutMs: 2_000 })
    const before = await state()
    const identity = (await service.readPublishedRuntime!()).identity!
    const caller = { environment: 'test', deployment: deploymentId, issuer: deployment.issuer,
      actorId: owner.accountId, subject: owner.identity.subject, policyVersion: identity.policy.version,
      expiresAt: new Date(Date.now() + 5000).toISOString(), deadline: new Date(Date.now() + 5000).toISOString() }
    const input = { requestId: randomUUID(), expectedDesignation: 1,
      expectedPublicationId: (await currentReference()).publication.id, purpose: 'commerce-route',
      targetEvidenceDigest: 'b'.repeat(64), reason: 'Restricted SQL authority context fixture' }
    const read = (value: typeof caller) => sql`select governance_access.read_authority_command_context(
      ${JSON.stringify(value)}::jsonb, 'commerce.approve', ${JSON.stringify(input)}::jsonb) as context`
    const denied = (error: unknown) => (error as { cause?: { code?: string } }).cause?.code === '42501'
    try {
      assert.ok((await db.db.execute(read(caller))).rows[0].context)
      await assert.rejects(db.db.transaction(async (tx) => {
        await tx.execute(sql`select 1`)
        await tx.execute(read(caller))
      }, { isolationLevel: 'repeatable read' }), denied)
      for (const spoofed of [
        { ...caller, deployment: 'foreign-target.1' },
        { ...caller, issuer: 'https://foreign.clerk.accounts.dev' },
        { ...caller, policyVersion: 'stale-policy.1' },
        { ...caller, actorId: other.accountId },
      ]) {
        await assert.rejects(db.db.transaction(async (tx) => {
          await tx.execute(sql`set local role resume_governance_authority`)
          await tx.execute(read(spoofed))
        }), denied)
      }
      await assert.rejects(bootstrap.db.execute(sql`insert into public.policy_bundle_snapshots default values`), denied)
      assert.deepEqual(await state(), before)
    } finally { await db.close() }
  })

  await t.test('activates role policy only through its dedicated guarded path', async () => {
    const grant = { requestId: randomUUID(), reason: 'Verified additional founder', expectedPolicy: policy.version,
      roleId: 'founder', accountId: other.accountId, expectedAssignment: null }
    await status(await ops('access/grant', owner, grant), 403)
    await setup.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
      values ('test', ${deploymentId}, ${other.accountId}, 'founder-local.2')`)
    const granted = await status(await ops('access/grant', owner, grant), 200)
    await status(await ops('access/revoke', owner, { requestId: randomUUID(), reason: 'Remove test founder assignment',
      expectedPolicy: policy.version, assignmentId: granted.targetId }), 200)
    const expected = await currentReference()
    const { version: _version, environment: _environment, ...draftPolicy } = policy
    const request = { requestId: randomUUID(), reason: 'Review restricted role policy', expectedActivePublication: expected,
      policy: { ...draftPolicy, roles: draftPolicy.roles.map((role) => role.id === 'editor' ? { ...role, permissions: [] } : role) } }
    await status(await ops('access/policy', editor, request), 403)
    const receipt = await status(await ops('access/policy', owner, request), 200)
    assert.deepEqual(await status(await ops('access/policy', owner, request), 200), receipt)
    await status(await ops('settings/rollback', owner, { requestId: randomUUID(), reason: 'Disallowed policy restore',
      expectedActivePublication: await currentReference(), target: afterRace }), 403)
    assert.equal((await service.readPublishedRuntime!()).governance?.roles.find(({ id }) => id === 'editor')?.permissions.length, 0)
  })

  await t.test('continuity witnesses stay eligible through governance commit in both orders', async () => {
    const { rows: created } = await setup.db.execute<{ id: string }>(sql`
      insert into privileged_role_assignments(environment, account_id, role_id, role_kind, granted_by)
      values ('test', ${viewer.accountId}, 'revoker', 'operator', ${owner.accountId}),
        ('test', ${editor.accountId}, 'editor', 'operator', ${owner.accountId})
      returning id`)
    const assignment = created[1].id
    const policyVersion = (await service.readPublishedRuntime!()).governance!.version
    const revoke = () => ops('access/revoke', viewer, {
      assignmentId: assignment, expectedPolicy: policyVersion, reason: 'Continuity witness race', requestId: randomUUID(),
    })
    const databaseLogin = (await setup.db.execute<{ login: string }>(sql`select current_user as login`)).rows[0].login
    const beforeRevoke = await state()

    async function raceWitness(command: string, operation: () => Promise<Response>,
      disable: ReturnType<typeof sql>, restore: ReturnType<typeof sql>, updateQuery: string, assertUnchanged: () => Promise<void>) {
      const changing = latch()
      const release = latch()
      const identityFirst = setup.db.transaction(async (tx) => {
        await tx.execute(disable)
        changing.resolve()
        await release.ready
      })
      await changing.ready
      const denied = operation()
      try { await waitForDatabaseLock(command, commands.authorityLogin) }
      finally { release.resolve() }
      await identityFirst
      try {
        await status(await denied, 409)
        await assertUnchanged()
      } finally {
        await setup.db.execute(restore)
      }

      await setup.db.execute(sql`create function public.test_pause_continuity() returns trigger language plpgsql as $$
        begin perform pg_advisory_xact_lock(hashtextextended('governance-continuity', 0)); return new; end $$`)
      await setup.db.execute(sql`create trigger test_pause_continuity before insert on public.operator_actions
        for each row execute function public.test_pause_continuity()`)
      const locked = latch()
      const unlock = latch()
      const waiting = setup.db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('governance-continuity', 0))`)
        locked.resolve()
        await unlock.ready
      })
      await locked.ready
      const written = operation()
      try {
        await waitForDatabaseLock(command, commands.authorityLogin)
        const identityLast = setup.db.execute(disable).then(() => undefined)
        try { await waitForDatabaseLock(updateQuery, databaseLogin) }
        finally { unlock.resolve() }
        await waiting
        await status(await written, 200)
        await identityLast
      } finally {
        unlock.resolve()
        await setup.db.execute(sql`drop function public.test_pause_continuity() cascade`)
        await setup.db.execute(restore)
      }
    }

    await raceWitness('revoke_operator_role', revoke,
      sql`update public.auth_identities set revoked_at = clock_timestamp() where account_id = ${owner.accountId}`,
      sql`update public.auth_identities set revoked_at = null where account_id = ${owner.accountId}`,
      'update public.auth_identities set revoked_at = clock_timestamp()',
      async () => {
        assert.equal((await setup.db.execute(sql`select revoked_at from privileged_role_assignments where id = ${assignment}`)).rows[0].revoked_at, null)
        assert.deepEqual(await state(), beforeRevoke)
      })
    assert.ok((await setup.db.execute(sql`select revoked_at from privileged_role_assignments where id = ${assignment}`)).rows[0].revoked_at)

    await setup.db.execute(sql`insert into privileged_role_assignments(environment, account_id, role_id, role_kind, granted_by)
      values ('test', ${other.accountId}, 'founder', 'founder', ${owner.accountId})`)
    const { version: _version, environment: _environment, ...activePolicy } = (await service.readPublishedRuntime!()).governance!
    const beforePolicy = await currentReference()
    const beforeGovernance = await state()
    const activate = () => ops('access/policy', other, {
      expectedActivePublication: beforePolicy, reason: 'Verify eligibility through activation', requestId: randomUUID(),
      policy: { ...activePolicy, roles: activePolicy.roles.map((role) => role.id === 'identity'
        ? { ...role, permissions: role.permissions.filter(({ action }) => action !== 'settings.validate') } : role) },
    })
    await raceWitness('activate_governance_policy', activate,
      sql`update public.accounts set state = 'blocked' where id = ${owner.accountId}`,
      sql`update public.accounts set state = 'active' where id = ${owner.accountId}`,
      'update public.accounts set state =',
      async () => { assert.deepEqual(await state(), beforeGovernance) })
    assert.equal((await currentReference()).publication.version, beforePolicy.publication.version + 1)
  })

  await t.test('fails closed for a stale pointer, missing proof and foreign environment; recovery preserves committed history', async () => {
    const expected = await currentReference()
    const before = await state()
    const wrongDeployment = createPublicationGovernance(runtime.db, { ...config, deploymentId: 'different.1' })
    await assert.rejects(wrongDeployment.readPublishedRuntime!())
    const foreignDeployment = { ...deployment, environment: 'development' as const }
    const foreign = createPublicationGovernance(runtime.db, {
      ...config, environment: 'development', runtimeContext: verificationRuntimeContext(foreignDeployment),
    })
    await assert.rejects(foreign.readPublishedRuntime!())
    assert.throws(() => createPublicationGovernance(runtime.db, { ...config, environment: 'production' as 'test' }), /unavailable/)
    await setup.db.execute(sql`update active_config_publications set publication_id = ${initial.publication.id} where environment = 'test'`)
    await status(await request('/api/auth/session', owner), 503)
    await rejects(admin.bootstrap(context(), winningPlan), 'unavailable')
    await setup.db.execute(sql`delete from active_config_publications where environment = 'test'`)
    await status(await request('/api/auth/session', owner), 503)
    await rejects(admin.bootstrap(context(), winningPlan), 'unavailable')
    await setup.db.execute(sql`insert into active_config_publications (environment, publication_id)
      values ('test', ${expected.publication.id})`)
    await setup.db.execute(sql`update identity_qualifications set evidence = evidence || '{"status":"revoked"}'::jsonb where id = ${qualificationId}`)
    await status(await request('/api/auth/session', owner), 503)
    await status(await ops('settings/history', viewer, { sections: ['presentation'] }), 503)
    await setup.db.execute(sql`update identity_qualifications set evidence = evidence || '{"status":"current"}'::jsonb where id = ${qualificationId}`)
    await status(await request('/api/auth/session', owner), 200)
    assert.deepEqual(await currentReference(), expected)
    assert.deepEqual(await state(), before)
    assert.equal(fixtureReads, 0)
  })

  await t.test('delivers version-specific outbox refresh, safe fallback and authoritative checks', async (t) => {
    let nowMs = Date.now()
    const deliveryOptions = {
      environment: 'test' as const, maxAttempts: 3, leaseMs: 1_000, baseBackoffMs: 50, maxBackoffMs: 200,
      now: () => nowMs,
    }
    const delivery = createOutboxDelivery(runtime.db, deliveryOptions)
    const { store, cache, refresh } = createPublicationPresentationRefresh(runtime.db, config)
    const latest = await currentReference()
    let drainedBatches = 0
    const admissions = new Map<string, Awaited<ReturnType<typeof refresh>>>()
    while (true) {
      const batch = await delivery.deliver(refresh, 25)
      if (batch.claimed === 0) break
      drainedBatches++
      assert.equal(batch.dead + batch.retrying + batch.lost, 0)
      for (const result of batch.results) {
        assert.equal(result.outcome, 'delivered')
        if (result.value) admissions.set(result.event.aggregateId, result.value)
      }
    }
    assert.ok(drainedBatches >= 1)
    assert.equal(admissions.size, latest.publication.version)
    const publicationIds = await setup.db.execute<{ id: string; version: number }>(sql`
      select id, version from config_publications where environment = 'test' order by version asc
    `)
    const rollbackPublicationId = publicationIds.rows.find(({ version }) => Number(version) === 3)!.id
    const rollbackAdmission = admissions.get(rollbackPublicationId)!
    assert.equal(rollbackAdmission.status, 'admitted')
    if (rollbackAdmission.status === 'admitted') {
      assert.equal(rollbackAdmission.changed, true)
      assert.equal(rollbackAdmission.current.presentation.version, seedPresentationProjection.presentation.version)
    }
    const latestAdmission = admissions.get(latest.publication.id)!
    const latestSnapshot = await store.byId(latest.publication.id)
    assert.ok(latestSnapshot)
    assert.equal(latestAdmission.status, 'admitted')
    if (latestAdmission.status === 'admitted') {
      assert.equal(latestAdmission.changed, false)
      assert.equal(latestAdmission.preservedComponent, true)
      assert.deepEqual(latestAdmission.current.presentation, latestSnapshot.policies.presentation)
    }
    const publishedNow = await service.readPublishedRuntime!()
    assert.equal(cache.read().publicationVersion, latest.publication.version)
    assert.deepEqual(cache.projection(), {
      schemaVersion: 1, publicationVersion: latest.publication.version, presentation: publishedNow.presentation,
    })
    const drained = await delivery.status()
    assert.deepEqual(drained.counts, {
      pending: 0, leased: 0, delivered: latest.publication.version, dead: 0,
    })
    assert.equal(drained.maxAttempts, 1)
    assert.deepEqual(drained.deadLetters, [])
    assert.equal((await delivery.deliver(refresh, 25)).claimed, 0)
    const canonicalDuplicate = await refresh({ environment: 'test', eventKind: 'configuration.published',
      aggregateId: latest.publication.id })
    assert.equal(canonicalDuplicate.status, 'duplicate')
    await assert.rejects(refresh({ environment: 'development', eventKind: 'configuration.published',
      aggregateId: latest.publication.id }), (error) => error instanceof OutboxHandlerError &&
      error.code === 'publication_unavailable')
    await assert.rejects(refresh({ environment: 'test', eventKind: 'configuration.published',
      aggregateId: randomUUID() }), (error) => error instanceof OutboxHandlerError &&
      error.code === 'publication_unavailable')
    const development = createOutboxDelivery(runtime.db, { ...deliveryOptions, environment: 'development' })
    assert.equal((await development.status()).total, 0)
    assert.equal((await development.claim(10)).length, 0)

    const beforeRecovery = await currentReference()
    const recoveryReceipt = await status(await ops('settings/publish', owner, publish(draft(beforeRecovery, '#FFE7A3'))), 200)
    const recoveryReference = { kind: 'published' as const,
      publication: { id: recoveryReceipt.targetId, version: beforeRecovery.publication.version + 1 } }
    nowMs = Date.now()
    const firstClaim = await delivery.claim(1)
    assert.equal(firstClaim.length, 1)
    assert.equal(firstClaim[0].aggregateId, recoveryReference.publication.id)
    assert.equal(firstClaim[0].state, 'leased')
    assert.equal(firstClaim[0].attempts, 1)
    // The first worker refreshes the projection but drops before acknowledging; redelivery is idempotent.
    const firstAdmission = await refresh(firstClaim[0])
    assert.equal(firstAdmission.status, 'admitted')
    assert.equal(cache.read().publicationVersion, recoveryReference.publication.version)
    nowMs += 1_001
    const restarted = createOutboxDelivery(runtime.db, deliveryOptions)
    const recovered = await restarted.claim(1)
    assert.equal(recovered.length, 1)
    assert.equal(recovered[0].id, firstClaim[0].id)
    assert.equal(recovered[0].attempts, 2)
    assert.notEqual(recovered[0].leaseUntil.getTime(), firstClaim[0].leaseUntil.getTime())
    assert.equal((await restarted.complete(firstClaim[0])).status, 'lost')
    const recoveredAdmission = await refresh(recovered[0])
    assert.equal(recoveredAdmission.status, 'duplicate')
    assert.equal((await restarted.complete(recovered[0])).status, 'delivered')
    assert.equal((await restarted.complete(recovered[0])).status, 'duplicate')
    assert.equal(cache.read().publicationVersion, recoveryReference.publication.version)

    const reorderBase = await currentReference()
    const firstReceipt = await status(await ops('settings/publish', owner, publish(draft(reorderBase, '#F8CC70'))), 200)
    const afterFirst = { kind: 'published' as const,
      publication: { id: firstReceipt.targetId, version: reorderBase.publication.version + 1 } }
    const secondReceipt = await status(await ops('settings/publish', owner, publish(draft(afterFirst, '#FFDF94'))), 200)
    const afterSecond = { kind: 'published' as const,
      publication: { id: secondReceipt.targetId, version: afterFirst.publication.version + 1 } }
    nowMs = Date.now()
    const reversed = await delivery.claim(2)
    assert.equal(reversed.length, 2)
    const firstEvent = reversed.find(({ aggregateId }) => aggregateId === firstReceipt.targetId)!
    const secondEvent = reversed.find(({ aggregateId }) => aggregateId === secondReceipt.targetId)!
    assert.equal((await refresh(secondEvent)).status, 'admitted')
    assert.equal((await delivery.complete(secondEvent)).status, 'delivered')
    assert.equal((await refresh(firstEvent)).status, 'stale')
    assert.equal((await delivery.complete(firstEvent)).status, 'delivered')
    assert.equal(cache.read().publicationVersion, afterSecond.publication.version)
    assert.deepEqual(cache.projection().presentation, (await service.readPublishedRuntime!()).presentation)
    assert.equal(cache.projection().presentation.brand['--rs-brand-highlight'], '#FFDF94')

    const identityBase = await currentReference()
    const beforeIdentity = await service.readPublishedRuntime!()
    const { schemaVersion: _identitySchema, version: _identityVersion, environment: _identityEnvironment,
      ...identityValues } = beforeIdentity.identity!.policy
    const identityProposal = { schemaVersion: 1, expectedActivePublication: identityBase,
      reason: 'Unrelated identity budget change', changes: [{ section: 'identity',
        values: { ...identityValues, maxSessionAgeMs: identityValues.maxSessionAgeMs - 60_000 } }] }
    await status(await ops('settings/publish', identityOperator, publish(identityProposal)), 200)
    const cacheBeforeIdentityRefresh = cache.read()
    const duringDelay = await status(await request('/api/auth/session', owner), 200)
    const afterIdentityPublished = await service.readPublishedRuntime!()
    assert.equal(duringDelay.policyVersion, afterIdentityPublished.identity!.policy.version)
    assert.equal(cache.read().publicationVersion, cacheBeforeIdentityRefresh.publicationVersion)
    assert.equal(cache.read().publicationVersion, identityBase.publication.version)
    nowMs = Date.now()
    const unrelatedEvents = await delivery.claim(1)
    assert.equal(unrelatedEvents.length, 1)
    const unrelatedAdmission = await refresh(unrelatedEvents[0])
    assert.equal(unrelatedAdmission.status, 'admitted')
    if (unrelatedAdmission.status === 'admitted') {
      assert.equal(unrelatedAdmission.changed, false)
      assert.equal(unrelatedAdmission.preservedComponent, true)
    }
    assert.equal((await delivery.complete(unrelatedEvents[0])).status, 'delivered')
    const afterIdentity = await service.readPublishedRuntime!()
    assert.notEqual(afterIdentity.identity!.policy.version, beforeIdentity.identity!.policy.version)
    assert.equal(cache.projection().presentation.version, beforeIdentity.presentation.version)
    assert.deepEqual(cache.projection().presentation, beforeIdentity.presentation)
    assert.equal(cache.read().publicationVersion, identityBase.publication.version + 1)
    const identitySession = await status(await request('/api/auth/session', owner), 200)
    assert.equal(identitySession.policyVersion, afterIdentity.identity!.policy.version)

    const validated = cache.projection()
    assert.deepEqual(safePresentationProjection(cache.read(), 'test'), validated)
    assert.deepEqual(safePresentationProjection(undefined, 'test'), seedPresentationProjection)
    assert.deepEqual(Object.keys(validated).sort(), ['presentation', 'publicationVersion', 'schemaVersion'])
    await setup.db.execute(sql`update identity_qualifications set evidence = evidence || '{"status":"revoked"}'::jsonb
      where id = ${qualificationId}`)
    try {
      await status(await request('/api/auth/session', owner), 503)
      assert.deepEqual(cache.safeFallback(), validated)
    } finally {
      await setup.db.execute(sql`update identity_qualifications set evidence = evidence || '{"status":"current"}'::jsonb
        where id = ${qualificationId}`)
    }
    await status(await request('/api/auth/session', owner), 200)

    const latencies: { commitMs: number; propagationMs: number }[] = []
    let latencyBase = await currentReference()
    for (let index = 0; index < 10; index++) {
      const started = performance.now()
      const receipt = await status(await ops('settings/publish', owner,
        publish(draft(latencyBase, index % 2 ? '#FFDF94' : '#FFF3B4'))), 200)
      const committed = performance.now()
      const next = { kind: 'published' as const,
        publication: { id: receipt.targetId, version: latencyBase.publication.version + 1 } }
      nowMs = Date.now()
      const batch = await delivery.deliver(refresh, 5)
      assert.equal(batch.claimed, 1)
      assert.equal(batch.delivered, 1)
      assert.equal(cache.read().publicationVersion, next.publication.version)
      const propagated = performance.now()
      latencies.push({ commitMs: committed - started, propagationMs: propagated - committed })
      latencyBase = next
    }
    const percentile = (values: number[], fraction: number) => {
      const sorted = [...values].sort((left, right) => left - right)
      return Number(sorted[Math.ceil(sorted.length * fraction) - 1].toFixed(2))
    }
    t.diagnostic(JSON.stringify({
      label: 'Post-commit outbox delivery and presentation cache refresh', count: latencies.length,
      commitP50Ms: percentile(latencies.map(({ commitMs }) => commitMs), 0.5),
      commitP95Ms: percentile(latencies.map(({ commitMs }) => commitMs), 0.95),
      propagationP50Ms: percentile(latencies.map(({ propagationMs }) => propagationMs), 0.5),
      propagationP95Ms: percentile(latencies.map(({ propagationMs }) => propagationMs), 0.95), unit: 'ms',
    }))

    const failureBase = await currentReference()
    const failedReceipt = await status(await ops('settings/publish', owner, publish(draft(failureBase, '#F8CC70'))), 200)
    const cachedBeforeFailure = cache.read().publicationVersion
    nowMs = Date.now()
    const attemptOne = await delivery.deliver(async () => { throw new Error('injected delivery failure') }, 1)
    assert.equal(attemptOne.retrying, 1)
    assert.equal(attemptOne.results[0].failureCode, 'delivery_failed')
    assert.equal((await delivery.status()).nextAvailableAt?.getTime(), nowMs + 50)
    assert.equal((await delivery.deliver(refresh, 1)).claimed, 0)
    nowMs += 50
    const attemptTwo = await delivery.deliver(async () => { throw new OutboxHandlerError('publication_unavailable') }, 1)
    assert.equal(attemptTwo.retrying, 1)
    assert.equal(attemptTwo.results[0].failureCode, 'publication_unavailable')
    const pendingRow = await setup.db.execute<{ state: string; failure_code: string; available_at: Date }>(sql`
      select state, failure_code, available_at from outbox_events
      where environment = 'test' and aggregate_id = ${failedReceipt.targetId}
    `)
    assert.equal(pendingRow.rows[0].state, 'pending')
    assert.equal(pendingRow.rows[0].failure_code, 'publication_unavailable')
    assert.equal(new Date(pendingRow.rows[0].available_at).getTime(), nowMs + 100)
    nowMs += 100
    const attemptThree = await delivery.deliver(async () => { throw new Error('final delivery failure') }, 1)
    assert.equal(attemptThree.dead, 1)
    assert.equal(attemptThree.results[0].failureCode, 'delivery_failed')
    const deadStatus = await delivery.status()
    assert.equal(deadStatus.counts.dead, 1)
    assert.equal(deadStatus.counts.pending, 0)
    assert.equal(deadStatus.maxAttempts, 3)
    assert.equal(deadStatus.deadLetters.length, 1)
    assert.equal(deadStatus.deadLetters[0].aggregateId, failedReceipt.targetId)
    assert.equal(deadStatus.deadLetters[0].failureCode, 'delivery_failed')
    assert.equal(deadStatus.deadLetters[0].attempts, 3)
    assert.equal(cache.read().publicationVersion, cachedBeforeFailure)
    nowMs += 1_000_000
    assert.equal((await delivery.claim(1)).length, 0)

    const deadBase = await currentReference()
    const unavailableReceipt = await status(await ops('settings/publish', owner, publish(draft(deadBase, '#FFDF94'))), 200)
    nowMs = Date.now()
    const singleAttempt = createOutboxDelivery(runtime.db, { ...deliveryOptions, maxAttempts: 1 })
    const unavailable = await singleAttempt.deliver(async () => {
      throw new OutboxHandlerError('publication_unavailable')
    }, 1)
    assert.equal(unavailable.dead, 1)
    assert.equal(unavailable.results[0].failureCode, 'publication_unavailable')
    const deadAfterUnavailable = await delivery.status()
    assert.equal(deadAfterUnavailable.counts.dead, 2)
    assert.deepEqual(deadAfterUnavailable.deadLetters.map(({ aggregateId, failureCode }) => ({ aggregateId, failureCode })), [
      { aggregateId: failedReceipt.targetId, failureCode: 'delivery_failed' },
      { aggregateId: unavailableReceipt.targetId, failureCode: 'publication_unavailable' },
    ])
  })

  await t.test('measure authoritative reads, loopback validation and committed writes', async (t) => {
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
      t.diagnostic(JSON.stringify({ label, count, concurrency, p50: percentile(0.5), p95: percentile(0.95),
        p99: percentile(0.99), max: percentile(1), unit: 'ms' }))
    }
    const expected = await currentReference()
    await measure('PostgreSQL published runtime read', 100, 1, async () => { await service.readPublishedRuntime!() })
    await measure('Fastify loopback settings validation', 100, 1,
      async () => { await status(await ops('settings/validate', owner, draft(expected)), 200) })
    let active = expected
    await measure('Fastify loopback settings commit', 30, 1, async (index) => {
      const receipt = await status(await ops('settings/publish', owner, publish(draft(active, index % 2 ? '#FFDF94' : '#FFF3B4'))), 200)
      active = { kind: 'published', publication: { id: receipt.targetId, version: active.publication.version + 1 } }
    })
    const raceBase = await currentReference()
    let commits = 0
    await measure('Fastify loopback same-base publish contention', 24, 24, async () => {
      const response = await ops('settings/publish', owner, publish(draft(raceBase, '#F8CC70')))
      assert.ok([200, 409].includes(response.status), await response.clone().text())
      if (response.ok) commits++
      await response.json()
    })
    assert.equal(commits, 1)
    assert.equal(fixtureReads, 0)
  })
})
