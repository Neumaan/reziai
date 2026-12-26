import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { createApi } from '../../../apps/api/src/app.ts'
import { authIngress } from '../../../packages/api-contract/src/auth.ts'
import { createClerkVerifier } from '../../../packages/auth/src/clerk.ts'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../../packages/auth/tests/fixtures.ts'
import { connectDatabase } from '../src/client.ts'
import { createGovernance, GovernanceError } from '../src/governance.ts'
import { createIdentityStore } from '../src/identity.ts'
import { migrateDatabase } from '../src/migrate.ts'
import { settings } from './settings.ts'

const fixture = verificationRuntimeFixture('test')
const runtimeContext = verificationRuntimeContext(deployment)
const permissions = (action: string, ...sections: string[]) => sections.map((section) => ({ action, section }))
const policy = {
  schemaVersion: 1, version: 'governance.1', environment: 'test',
  ownerRoles: ['founder'],
  roles: [
    { id: 'founder', kind: 'founder', permissions: [
      { action: 'governance.owner.transfer' }, { action: 'governance.history.read' },
      { action: 'governance.role.grant', role: 'founder' },
      { action: 'governance.role.revoke', role: 'founder' },
      { action: 'governance.role.revoke', role: 'policy-admin' },
      { action: 'governance.role.grant', role: 'preview' }, { action: 'governance.role.revoke', role: 'preview' },
      { action: 'governance.role.grant', role: 'publisher' }, { action: 'governance.role.revoke', role: 'publisher' },
      ...permissions('settings.validate', 'presentation'), ...permissions('settings.publish', 'presentation'),
    ] },
    { id: 'policy-admin', kind: 'operator', permissions: [{ action: 'governance.policy.change' }] },
    { id: 'preview', kind: 'operator', permissions: permissions('settings.validate', 'presentation') },
    { id: 'publisher', kind: 'operator', permissions: permissions('settings.publish', 'presentation') },
    { id: 'rollback', kind: 'operator', permissions: permissions('settings.rollback', 'presentation') },
    { id: 'history', kind: 'operator', permissions: permissions('settings.history.read', 'presentation') },
    { id: 'helper', kind: 'operator', permissions: [{ action: 'governance.role.grant', role: 'publisher' }] },
    { id: 'delegator', kind: 'operator', permissions: [
      { action: 'governance.role.grant', role: 'publisher' }, { action: 'governance.role.grant', role: 'helper' },
    ] },
  ],
}
const base = { ...fixture, policies: { ...fixture.policies, governance: policy } }
const expected = fixture.source
const context = (durationMs = 5_000) => ({ deadline: Date.now() + durationMs, signal: AbortSignal.timeout(durationMs) })
const policyRequest = (policy: unknown) => ({ targetId: randomUUID(), requestId: randomUUID(), reason: 'Reviewed policy update', policy })
const change = () => ({ expectedPolicy: policy.version, requestId: randomUUID(), reason: 'Reviewed governance fixture change' })
function latch() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}
const assertStatus = (result: Promise<unknown>, status: string) =>
  assert.rejects(result, (error) => error instanceof GovernanceError && error.status === status)
const requestBody = {
  schemaVersion: 1, expectedActivePublication: expected, reason: 'Review highlight color',
  changes: [{ section: 'presentation', values: { ...fixture.policies.presentation.brand, '--rs-brand-highlight': '#F8CC70' } }],
}
const candidate = { ...base, policies: { ...base.policies, presentation: {
  ...base.policies.presentation, version: 'presentation.2', brand: requestBody.changes[0].values,
} } }

test('restricted bootstrap and verified governance against PostgreSQL', async (t) => {
  await migrateDatabase(settings)
  const setup = connectDatabase(settings)
  const runId = randomUUID().replaceAll('-', '')
  const runtimeRole = `t74_runtime_${runId}`
  const bootstrapRole = `t74_bootstrap_${runId}`
  const authorityRole = `t74_authority_${runId}`
  const fixtureAccounts: string[] = []
  await setup.db.execute(sql`create role ${sql.identifier(runtimeRole)} login password 'fixture-runtime' in role resume_governance_runtime, resume_identity_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(bootstrapRole)} login password 'fixture-runtime' in role resume_governance_bootstrap`)
  await setup.db.execute(sql`create role ${sql.identifier(authorityRole)} login password 'fixture-runtime' in role resume_identity_runtime`)
  const restricted = (name: string) => {
    const url = new URL(settings.connectionUrl)
    url.username = name
    url.password = 'fixture-runtime'
    return connectDatabase({ ...settings, connectionUrl: url.href })
  }
  const runtime = restricted(runtimeRole)
  const authority = restricted(authorityRole)
  const bootstrap = restricted(bootstrapRole)
  t.after(async () => {
    await Promise.all([runtime.close(), bootstrap.close(), authority.close()])
    try {
      if (fixtureAccounts.length) {
        const ids = sql.join(fixtureAccounts.map((id) => sql`${id}::uuid`), sql`, `)
        await setup.db.transaction(async (tx) => {
          await tx.execute(sql`alter table public.eligibility_events disable trigger eligibility_events_no_update_delete`)
          try {
            await tx.execute(sql`delete from public.eligibility_events where account_id in (${ids})`)
          } finally {
            await tx.execute(sql`alter table public.eligibility_events enable trigger eligibility_events_no_update_delete`)
          }
          await tx.execute(sql`delete from operator_actions where actor_id in (${ids})`)
          await tx.execute(sql`delete from release_owner_designations where account_id in (${ids})`)
          await tx.execute(sql`delete from privileged_role_assignments where account_id in (${ids})`)
          await tx.execute(sql`delete from auth_identities where account_id in (${ids})`)
          await tx.execute(sql`delete from accounts where id in (${ids})`)
        })
      }
      await setup.db.execute(sql`drop role ${sql.identifier(runtimeRole)}, ${sql.identifier(bootstrapRole)}, ${sql.identifier(authorityRole)}`)
    } finally { await setup.close() }
  })
  const store = createIdentityStore(runtime.db)
  await store.checkReadiness()
  async function account(name: string, issuer = deployment.issuer) {
    const identity = { provider: 'clerk', issuer, subject: `user_governance${name}${randomUUID().replaceAll('-', '')}` } as const
    const result = await store.provision(identity, context())
    assert.equal(result.status, 'verified')
    if (result.status !== 'verified') assert.fail()
    fixtureAccounts.push(result.accountId)
    return { accountId: result.accountId, identity }
  }
  const [first, second, preview, publisher, rollback, history, delegator, spare, foreign] = await Promise.all([
    account('first'), account('second'), account('preview'), account('publisher'), account('rollback'),
    account('history'), account('delegate'), account('spare'), account('foreign', 'https://foreign.clerk.accounts.dev'),
  ])
  const actor = (person: typeof first, timeout?: number) => ({ ...person, ...context(timeout) })
  let currentRuntime = base
  let interceptedRead: (() => Promise<void>) | undefined
  const config = {
    environment: 'test' as const, issuer: deployment.issuer, deploymentId: 'isolated-test.1', runtimeContext,
    currentRuntime: async () => {
      const intercept = interceptedRead
      interceptedRead = undefined
      await intercept?.()
      return currentRuntime
    },
    founderEvidence: (_tx: unknown, id: string) => [first.accountId, second.accountId].includes(id) ? 'founder-reviewed.1' : undefined,
  }
  const service = createGovernance(runtime.db, config, authority.db)
  const bootstrapService = createGovernance(bootstrap.db, config)
  const plan = {
    environment: 'test', deploymentId: config.deploymentId, requestId: randomUUID(),
    reason: 'Approved isolated bootstrap', ownerId: first.accountId, expectedActivePublication: null,
    runtime: base, grants: [
      ...[first, second].map(({ accountId }) => ({ accountId, roleId: 'founder', founderEvidence: 'founder-reviewed.1' })),
      { accountId: first.accountId, roleId: 'policy-admin' },
      { accountId: preview.accountId, roleId: 'preview' },
      { accountId: publisher.accountId, roleId: 'publisher' },
      { accountId: rollback.accountId, roleId: 'rollback' },
      { accountId: history.accountId, roleId: 'history' },
      { accountId: delegator.accountId, roleId: 'delegator' },
    ],
  }
  const approvals = (approved: unknown = plan) => ({ kind: 'isolated-fixture' as const, current: true,
    approverId: first.accountId, reference: 'approved-first-plan.1', executor: 'restricted-deploy-runner.1',
    expiresAtMs: Date.now() + 30_000, plan: approved,
  })
  let activations = 0
  const adapter = { approval: () => approvals(), currentPublication: async () => null, activate: async () => { activations++ } }
  let adminAssignmentId: string
  let publisherAssignmentId: string

  await t.test('binds exact approval and commits all initial state only once', async () => {
    await assertStatus(service.validateSettings(actor(preview), JSON.stringify(requestBody)), 'unavailable')
    for (const edited of [
      { ...plan, ownerId: second.accountId }, { ...plan, requestId: randomUUID() },
      { ...plan, reason: 'Different approved reason' },
      { ...plan, runtime: candidate },
      { ...plan, grants: plan.grants.slice(1) },
    ]) await assertStatus(bootstrapService.bootstrap(context(), edited, adapter), 'access_denied')
    await assertStatus(bootstrapService.bootstrap(context(), { ...plan, deploymentId: 'foreign.1' }, adapter), 'invalid_request')
    await assertStatus(bootstrapService.bootstrap(context(), { ...plan, environment: 'production' }, adapter), 'invalid_request')
    await assertStatus(bootstrapService.bootstrap(context(), plan, { ...adapter, approval: () => undefined }), 'access_denied')
    await assertStatus(bootstrapService.bootstrap(context(), plan, {
      ...adapter, approval: () => ({ ...approvals(), expiresAtMs: 0 }),
    }), 'access_denied')
    const invalidOwner = { ...plan, ownerId: preview.accountId }
    await assertStatus(bootstrapService.bootstrap(context(), invalidOwner, {
      ...adapter, approval: () => approvals(invalidOwner),
    }), 'conflict')
    const foreignPlan = { ...plan, grants: [...plan.grants, { accountId: foreign.accountId, roleId: 'preview' }] }
    await assertStatus(bootstrapService.bootstrap(context(), foreignPlan, {
      ...adapter, approval: () => approvals(foreignPlan),
    }), 'not_found')
    await assertStatus(service.bootstrap(context(), plan, adapter), 'unavailable')
    await assertStatus(bootstrapService.bootstrap(context(), plan, {
      ...adapter, activate: async (tx) => { await tx.execute(sql`select 1 / 0`) },
    }), 'unavailable')
    const competing = { ...plan, requestId: randomUUID() }
    const attempts = await Promise.allSettled([
      bootstrapService.bootstrap(context(), plan, adapter),
      bootstrapService.bootstrap(context(), competing, { ...adapter, approval: () => approvals(competing) }),
    ])
    assert.equal(attempts.filter((attempt) => attempt.status === 'fulfilled').length, 1)
    assert.equal(activations, 1)
    const winner = attempts[0].status === 'fulfilled' ? plan : competing
    const exact = { ...adapter, approval: () => approvals(winner) }
    const replay = await bootstrapService.bootstrap(context(), winner, exact)
    assert.ok(attempts.some((attempt) => attempt.status === 'fulfilled' && attempt.value.auditId === replay.auditId))
    assert.equal(activations, 1)
    await assertStatus(bootstrapService.bootstrap(context(), winner, {
      ...exact, approval: () => ({ ...approvals(winner), reference: 'replacement-approval.2' }),
    }), 'conflict')
    const audit = await service.governanceHistory(actor(first))
    assert.equal(audit.length, 1)
    await assertStatus(createGovernance(setup.db, config).checkReadiness(), 'unavailable')
    await assert.rejects(runtime.db.execute(sql`update operator_actions set reason = 'forbidden'`),
      (error) => (error as { cause?: { code?: string } }).cause?.code === '42501')
    const devDeployment = { ...deployment, environment: 'development' as const }
    const devBase = { ...verificationRuntimeFixture('development'), policies: {
      ...verificationRuntimeFixture('development').policies, governance: { ...policy, environment: 'development' },
    } }
    const isolated = createGovernance(runtime.db, { ...config, environment: 'development',
      runtimeContext: verificationRuntimeContext(devDeployment), currentRuntime: () => devBase,
    })
    await assertStatus(isolated.governanceHistory(actor(first)), 'unavailable')
    const summary = audit[0].summary as { designationVersion: number; assignments: { id: string; roleId: string }[] }
    assert.equal(summary.designationVersion, 1)
    adminAssignmentId = summary.assignments.find(({ roleId }) => roleId === 'policy-admin')!.id
    publisherAssignmentId = summary.assignments.find(({ roleId }) => roleId === 'publisher')!.id
    assert.doesNotMatch(JSON.stringify(audit), /clerk\.accounts\.dev|subject|requestDigest/)
  })

  await t.test('uses verified sessions and rejects direct and indirect escalation', async () => {
    let revoked = false
    const tokens = new Map<string, string>()
    const tokenFor = (person: typeof first) => {
      const existing = tokens.get(person.accountId)
      if (existing) return existing
      const token = sessionToken({ sub: person.identity.subject })
      tokens.set(person.accountId, token)
      return token
    }
    const { app } = createApi(fixtureBindings, async () => {}, {
      deployment, store, runtimeContext, currentRuntime: () => currentRuntime,
      clerk: createClerkVerifier(deployment, async () =>
        Response.json(providerSession({ user_id: selected.identity.subject, status: revoked ? 'revoked' : 'active' }))),
      limiter: { reserve: async () => () => {} },
    }, service)
    t.after(() => app.close())
    let selected = preview
    async function post(path: string, payload: unknown, who = preview, edit: Record<string, string> = {}) {
      selected = who
      return app.inject({ method: 'POST', url: '/api/ops/' + path, payload: JSON.stringify(payload),
        headers: { [authIngress.gateway]: deployment.gatewaySecret, [authIngress.clientIp]: '127.0.0.1',
          [authIngress.action]: authIngress.governance, cookie: `__session=${tokenFor(who)}`,
          origin: deployment.origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', ...edit },
      })
    }
    assert.equal((await post('settings/validate', requestBody, preview, { origin: 'http://localhost:9999' })).statusCode, 403)
    assert.equal((await post('settings/validate', requestBody, preview, { [authIngress.action]: '' })).statusCode, 403)
    const allowed = await post('settings/validate', requestBody)
    assert.equal(allowed.statusCode, 200, allowed.body)
    assert.equal(allowed.json().status, 'valid')
    assert.equal(allowed.json().candidate, undefined)
    assert.equal((await post('settings/validate', requestBody, publisher)).statusCode, 403)
    const forbiddenPolicy = { ...requestBody, changes: [{ section: 'governance', values: { accountId: preview.accountId } }] }
    assert.equal((await post('settings/validate', forbiddenPolicy)).statusCode, 400)
    const broader = { ...requestBody, changes: [...requestBody.changes, { section: 'identity', values: {} }] }
    assert.equal((await post('settings/validate', broader)).statusCode, 403)
    assert.equal((await post('settings/publish', requestBody, first)).statusCode, 404)
    assert.equal((await post('access/bootstrap', plan, first)).statusCode, 404)
    revoked = true
    assert.equal((await post('settings/validate', requestBody)).statusCode, 401)
    revoked = false

    const grant = (to: typeof first, roleId: string) => ({ ...change(), accountId: to.accountId, roleId, expectedAssignment: null })
    assert.equal((await post('access/grant', grant(delegator, 'publisher'), delegator)).statusCode, 403)
    assert.equal((await post('access/grant', grant(spare, 'publisher'), delegator)).statusCode, 403)
    assert.equal((await post('access/grant', grant(spare, 'helper'), delegator)).statusCode, 403)
    assert.equal((await post('access/grant', grant(publisher, 'helper'), delegator)).statusCode, 403)
    assert.equal((await post('access/grant', grant(preview, 'publisher'), spare)).statusCode, 403)

    await assertStatus(service.revoke(actor(first), { ...change(), assignmentId: adminAssignmentId }), 'conflict')
    const draft = grant(spare, 'preview')
    const written = await post('access/grant', draft, first)
    assert.equal(written.statusCode, 200, written.body)
    const receipt = written.json()
    assert.deepEqual((await post('access/grant', draft, first)).json(), receipt)
    assert.equal((await post('access/grant', { ...draft, reason: 'Changed content' }, first)).statusCode, 409)
    assert.equal((await post('settings/validate', requestBody, spare)).statusCode, 200)
    assert.equal((await post('access/revoke', { ...change(), assignmentId: receipt.targetId }, first)).statusCode, 200)
    assert.equal((await post('settings/validate', requestBody, spare)).statusCode, 403)
    const regrant = await service.grant(actor(first), grant(spare, 'preview'))
    assert.notEqual(regrant.targetId, receipt.targetId)
    await assert.rejects(runtime.db.execute(sql`update privileged_role_assignments
      set revoked_by = null, revoked_at = null where id = ${receipt.targetId}`),
    (error) => (error as { cause?: { code?: string } }).cause?.code === '23514')
    await assertStatus(service.revoke(actor(first), { ...change(), assignmentId: receipt.targetId }), 'conflict')
    assert.equal((await post('settings/validate', requestBody, spare)).statusCode, 200)

    const concurrent = await Promise.allSettled([
      service.grant(actor(first), grant(history, 'preview')),
      service.grant(actor(first), grant(history, 'preview')),
    ])
    assert.equal(concurrent.filter(({ status }) => status === 'fulfilled').length, 1)
    assert.ok(concurrent.some((result) => result.status === 'rejected' && result.reason.status === 'conflict'))

    const outcomes = []
    for (let i = 0; i < 75; i++) {
      const started = performance.now()
      assert.equal((await post('settings/validate', requestBody)).statusCode, 200)
      outcomes.push(performance.now() - started)
    }
    t.diagnostic(JSON.stringify(measure('Fastify settings validation with live-shaped session and PostgreSQL', outcomes)))
  })

  await t.test('keeps history, validation, publication, rollback and designation authority distinct', async () => {
    const load = async () => [
      { sections: ['presentation'] as const, projection: 'visible' },
      { sections: ['presentation', 'identity'] as const, projection: 'hidden' },
    ]
    assert.deepEqual(await service.settingsHistory(actor(history), ['presentation'], load), ['visible'])
    await assertStatus(service.settingsHistory(actor(preview), ['presentation'], load), 'access_denied')
    await assertStatus(service.settingsWrite(actor(preview), 'settings.publish', expected, async () => candidate, async () => assert.fail()), 'access_denied')
    await assertStatus(service.settingsWrite(actor(publisher), 'settings.rollback', expected, async () => candidate, async () => assert.fail()), 'access_denied')
    assert.equal(await service.settingsWrite(actor(publisher), 'settings.publish', expected, async () => candidate, async () => 'published-seam'), 'published-seam')
    assert.equal(await service.settingsWrite(actor(rollback), 'settings.rollback', expected, async () => candidate, async () => 'rollback-seam'), 'rollback-seam')
    const governed = { ...candidate, policies: { ...candidate.policies, governance: { ...policy, version: 'governance.earlier' } } }
    await assertStatus(service.settingsWrite(actor(rollback), 'settings.rollback', expected, async () => governed, async () => assert.fail()), 'access_denied')

    const direct = { ...policy, version: 'governance.2', roles: policy.roles.map((role) => role.id === 'founder' ?
      { ...role, permissions: [...role.permissions, { action: 'settings.publish', section: 'identity' }] } : role) }
    await assertStatus(service.policyWrite(actor(first), expected, policyRequest(direct), async () => new Set(), async () => assert.fail()), 'access_denied')
    const indirect = { ...policy, version: 'governance.2', roles: policy.roles.map((role) => role.id === 'preview' ?
      { ...role, permissions: [...role.permissions, { action: 'settings.publish', section: 'identity' }] } : role) }
    await assertStatus(service.policyWrite(actor(first), expected, policyRequest(indirect), async () => new Set(), async () => assert.fail()), 'access_denied')
    const removal = { ...policy, version: 'governance.2', roles: policy.roles.map((role) =>
      role.id === 'policy-admin' ? { ...role, permissions: [] } : role) }
    await assertStatus(service.policyWrite(actor(first), expected, policyRequest(removal), async () => new Set(), async () => assert.fail()), 'conflict')
    const updated = { ...policy, version: 'governance.2', roles: policy.roles.map((role) =>
      role.id === 'preview' ? { ...role, permissions: [] } : role) }
    const update = policyRequest(updated)
    await assertStatus(service.policyWrite(actor(first), expected, update, async () => new Set(), async (tx) => {
      await tx.execute(sql`select 1 / 0`)
    }), 'unavailable')
    const applied = await service.policyWrite(actor(first), expected, update, async () => new Set(), async (_tx, next) => {
      assert.equal(next.version, 'governance.2')
    })
    assert.deepEqual(await service.policyWrite(actor(first), expected, update, async () => new Set(), async () => assert.fail()), applied)
    assert.equal((await service.governanceHistory(actor(first))).filter(({ action }) => action === 'governance.policy.change').length, 1)
    // Simulate the later publication adapter selecting that same validated snapshot.
    currentRuntime = { ...base, policies: { ...base.policies, governance: updated } }
    await assertStatus(service.validateSettings(actor(preview), JSON.stringify(requestBody)), 'access_denied')
    currentRuntime = base

    const transfer = { ...change(), accountId: second.accountId, expectedDesignation: 1 }
    await assertStatus(service.transfer(actor(preview), transfer), 'access_denied')
    await assertStatus(service.transfer(actor(first), { ...transfer, accountId: preview.accountId }), 'not_found')
    const transfers = await Promise.allSettled([service.transfer(actor(first), transfer),
      service.transfer(actor(first), { ...transfer, requestId: randomUUID() })])
    assert.equal(transfers.filter((outcome) => outcome.status === 'fulfilled').length, 1)
    assert.ok(transfers.some((result) => result.status === 'rejected' && result.reason.status === 'conflict'))
    await assertStatus(service.withCurrentOwner(actor(first), 1, async () => assert.fail()), 'access_denied')
    await assertStatus(service.withCurrentOwner(actor(second), 1, async () => assert.fail()), 'conflict')
    assert.equal(await service.withCurrentOwner(actor(second), 2, async () => 'current-owner'), 'current-owner')
  })

  function measure(name: string, values: number[]) {
    const ordered = values.sort((a, b) => a - b)
    const percentile = (p: number) => Number(ordered[Math.ceil(p * ordered.length) - 1].toFixed(2))
    return { name, samples: ordered.length, unit: 'ms', p50: percentile(.50), p95: percentile(.95), p99: percentile(.99) }
  }

  await t.test('serializes contention, fails closed on deadlocks, and permits identity-first revocation', async () => {
    const race = async (concurrency: number) => {
      const timings: number[] = []
      await Promise.all(Array.from({ length: 3 }, async () => {
        for (let sample = 0; sample < 8; sample++) {
          await Promise.all(Array.from({ length: concurrency }, async () => {
            const began = performance.now()
            await service.settingsWrite(actor(publisher), 'settings.publish', expected, async () => candidate, async () => undefined)
            timings.push(performance.now() - began)
          }))
        }
      }))
      t.diagnostic(JSON.stringify(measure(`governed settings write seam with ${3 * concurrency} in flight`, timings)))
    }
    await race(1)
    await race(8)
    const commit = () => service.settingsWrite(actor(publisher), 'settings.publish', expected, async () => candidate,
      async (tx) => { await tx.execute(sql`do $$ begin raise exception using errcode = '40P01', message = 'isolated rollback check'; end $$`) })
    await assertStatus(commit(), 'unavailable')
    assert.equal(await service.settingsWrite(actor(publisher), 'settings.publish', expected, async () => candidate, async () => true), true)

    // Hold the advisory guard with a normal authorized writer and verify a bounded waiter rolls back.
    const entered = latch()
    const release = latch()
    const holder = service.settingsWrite(actor(publisher), 'settings.publish', expected, async () => candidate, async () => {
      entered.resolve()
      await release.promise
    })
    await entered.promise
    try {
      await assertStatus(service.settingsWrite(actor(publisher, 75), 'settings.publish', expected, async () => candidate,
        async () => assert.fail()), 'unavailable')
    } finally { release.resolve() }
    await holder

    // Reject a deliberate audit insertion failure and prove the assignment write rolled back.
    await setup.db.execute(sql.raw(`create function governance_test_audit_failure() returns trigger language plpgsql as $$
      begin
        if new.reason = 'Fixture forces an audit failure' then raise exception 'test audit failure'; end if;
        return new;
      end $$`))
    try {
      await setup.db.execute(sql`create trigger governance_test_audit_failure before insert on operator_actions
        for each row execute function governance_test_audit_failure()`)
      const plan = { ...change(), accountId: publisher.accountId, roleId: 'preview', expectedAssignment: null }
      await assertStatus(service.grant(actor(first), { ...plan, reason: 'Fixture forces an audit failure' }), 'unavailable')
      assert.ok((await service.grant(actor(first), plan)).auditId)
    } finally {
      await setup.db.execute(sql`drop trigger if exists governance_test_audit_failure on operator_actions`)
      await setup.db.execute(sql`drop function governance_test_audit_failure()`)
    }

    // Force a real PostgreSQL deadlock between the guarded write and a separate account-state transaction.
    const otherReady = latch()
    const governanceReady = latch()
    const external = setup.db.transaction(async (tx) => {
      await tx.execute(sql`set local deadlock_timeout = '50ms'`)
      await tx.execute(sql`select pg_advisory_xact_lock(74002)`)
      otherReady.resolve()
      await governanceReady.promise
      await tx.execute(sql`update accounts set updated_at = now() where id = ${publisher.accountId}`)
    })
    const guarded = service.settingsWrite(actor(publisher), 'settings.publish', expected, async () => candidate, async (tx) => {
      await otherReady.promise
      governanceReady.resolve()
      await tx.execute(sql`select pg_advisory_xact_lock(74002)`)
    })
    const deadlock = await Promise.allSettled([external, guarded])
    assert.equal(deadlock.filter(({ status }) => status === 'fulfilled').length, 1)
    assert.ok(deadlock.some((result) => result.status === 'rejected' &&
      (result.reason.status === 'unavailable' || result.reason.cause?.code === '40P01')))
    assert.equal(await service.settingsWrite(actor(publisher), 'settings.publish', expected, async () => candidate, async () => true), true)

    const staged = latch()
    const letCommit = latch()
    const publishing = service.settingsWrite(actor(publisher), 'settings.publish', expected, async () => candidate, async () => {
      staged.resolve()
      await letCommit.promise
      return 'committed first'
    })
    await staged.promise
    const revokeAfter = service.revoke(actor(first), { ...change(), assignmentId: publisherAssignmentId })
    letCommit.resolve()
    assert.equal(await publishing, 'committed first')
    await revokeAfter
    await assertStatus(service.settingsWrite(actor(publisher), 'settings.publish', expected, async () => candidate,
      async () => assert.fail()), 'access_denied')

    const renewed = await service.grant(actor(first), {
      ...change(), accountId: publisher.accountId, roleId: 'publisher', expectedAssignment: null,
    })
    const revoking = latch()
    const finishRevocation = latch()
    interceptedRead = async () => {
      revoking.resolve()
      await finishRevocation.promise
    }
    const revokeFirst = service.revoke(actor(first), { ...change(), assignmentId: renewed.targetId })
    await revoking.promise
    const afterRevoke = assertStatus(service.settingsWrite(actor(publisher), 'settings.publish', expected, async () => candidate,
      async () => assert.fail()), 'access_denied')
    finishRevocation.resolve()
    await Promise.all([revokeFirst, afterRevoke])

    await setup.db.execute(sql`update accounts set state = 'blocked' where id = ${second.accountId}`)
    await assertStatus(service.withCurrentOwner(actor(second), 2, async () => assert.fail()), 'access_denied')
    await service.transfer(actor(first), { ...change(), accountId: first.accountId, expectedDesignation: 2 })
    assert.equal(await service.withCurrentOwner(actor(first), 3, async () => 'recovered'), 'recovered')
    await assertStatus(service.transfer(actor(first), { ...change(), accountId: second.accountId, expectedDesignation: 3 }), 'not_found')
    // Identity revocation and account erasure remain valid even for the last administrator and current owner.
    await setup.db.execute(sql`update auth_identities set revoked_at = now() where account_id = ${first.accountId}`)
    await setup.db.execute(sql`update accounts set state = 'erased', deleted_at = now() where id = ${first.accountId}`)
    await assertStatus(service.withCurrentOwner(actor(first), 3, async () => assert.fail()), 'access_denied')
    await assertStatus(service.governanceHistory(actor(first)), 'access_denied')
  })
})
