import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { readRuntime, verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { routes } from '@resume-studio/config/routes'
import { safePresentationProjection, seedPresentationProjection } from '@resume-studio/config/projection'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../config/tests/privacy-fixture.ts'
import { createClerkVerifier } from '../../auth/src/clerk.ts'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../auth/tests/fixtures.ts'
import { authIngress } from '../../api-contract/src/auth.ts'
import { createApi } from '../../../apps/api/src/app.ts'
import { connectDatabase } from '../src/client.ts'
import { createPublicationGovernance } from '../src/governance.ts'
import { createIdentityStore } from '../src/identity.ts'
import { provisionGovernanceCommands } from './governance-command-fixture.ts'
import { migrateDatabase } from '../src/migrate.ts'
import { createOutboxDelivery, OutboxHandlerError } from '../src/outbox.ts'
import { createPrivacyStore, PrivacyError } from '../src/privacy.ts'
import { createPublicationPresentationRefresh } from '../src/refresh.ts'
import { accounts, authIdentities } from '../src/schema.ts'
import { settings } from './settings.ts'

const context = () => ({ deadline: Date.now() + 5_000, signal: AbortSignal.timeout(5_000) })
const rejectsPrivacy = (promise: Promise<unknown>, status: string) =>
  assert.rejects(promise, (error) => error instanceof PrivacyError && error.status === status)
const rejectsMessage = (promise: Promise<unknown>, pattern: RegExp) =>
  assert.rejects(promise, (error) => {
    if (!(error instanceof Error)) return false
    const cause = error.cause instanceof Error ? error.cause.message : ''
    return pattern.test(error.message) || pattern.test(cause)
  })

type Person = {
  identity: { provider: 'clerk'; issuer: string; subject: string }
  accountId: string
}

test('privacy consent ledger persists append-only account decisions under restricted PostgreSQL roles', async (t) => {
  await migrateDatabase(settings)
  const setup = connectDatabase(settings)
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const root = `/tmp/rezi-test-${suffix}`
  void root
  const deploymentId = `local-privacy.${suffix}`
  const runtimeRole = `tpr_runtime_${suffix}`
  const bootstrapRole = `tpr_bootstrap_${suffix}`
  const privacyRole = `tpr_privacy_${suffix}`
  const publicRole = `tpr_public_${suffix}`
  const overRole = `tpr_over_${suffix}`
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
  await setup.db.execute(sql`create role ${sql.identifier(privacyRole)} login password 'fixture-runtime' in role resume_privacy_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(publicRole)} login password 'fixture-runtime'`)
  await setup.db.execute(sql`create role ${sql.identifier(overRole)} login password 'fixture-runtime' in role resume_privacy_runtime, resume_governance_runtime`)
  const runtime = connection(runtimeRole)
  const bootstrap = connection(bootstrapRole)
  const privacyDb = connection(privacyRole)
  const publicDb = connection(publicRole)
  const overDb = connection(overRole)
  connections.push(runtime, bootstrap, privacyDb, publicDb, overDb)

  t.after(async () => {
    await Promise.all(connections.map((item) => item.close()))
    try {
      if (accountIds.length) {
        const ids = sql.join(accountIds.map((id) => sql`${id}::uuid`), sql`, `)
        await setup.db.execute(sql`delete from config_bootstrap_approvals where deployment_id = ${deploymentId}`)
        await setup.db.transaction(async (tx) => {
          await tx.execute(sql`alter table public.consent_events disable trigger privacy_consent_no_update_delete`)
          try {
            await tx.execute(sql`delete from public.consent_events where account_id in (${ids})`)
          } finally {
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
      await setup.db.execute(sql`drop role ${sql.identifier(publicRole)}`)
      await setup.db.execute(sql`drop role ${sql.identifier(overRole)}`)
      await setup.db.execute(sql`drop role ${sql.identifier(privacyRole)}`)
      await setup.db.execute(sql`drop role ${sql.identifier(runtimeRole)}, ${sql.identifier(bootstrapRole)}`)
    } finally {
      await setup.close()
    }
  })

  async function person(name: string, options: { state?: 'active' | 'blocked' | 'erased'; revoked?: boolean } = {}) {
    const [account] = await setup.db.insert(accounts).values(options.state === 'erased'
      ? { state: 'erased', deletedAt: new Date() } : options.state === 'blocked' ? { state: 'blocked' } : {})
      .returning({ id: accounts.id })
    const subject = `user_${name}_${suffix}`
    await setup.db.insert(authIdentities).values({ accountId: account.id, provider: 'clerk', issuer: deployment.issuer,
      subject, ...(options.revoked ? { revokedAt: new Date() } : {}) })
    accountIds.push(account.id)
    return { identity: { provider: 'clerk' as const, issuer: deployment.issuer, subject }, accountId: account.id }
  }

  const owner = await person('owner')
  const presentEditor = await person('present_editor')
  const alice = await person('alice')
  const bob = await person('bob')
  const blocked = await person('blocked', { state: 'blocked' })
  const erased = await person('erased', { state: 'erased' })
  const revoked = await person('revoked', { revoked: true })

  const runtimeContext = verificationRuntimeContext(deployment)
  const noticeVersion = 'synthetic-notice.1'
  const policy = privacyPolicyFixture('test')
  const sections = ['identity', 'presentation', 'privacy'] as const
  const governance = {
    schemaVersion: 1, environment: 'test', version: 'governance.1', ownerRoles: ['founder'],
    roles: [
      {
        id: 'founder', kind: 'founder',
        permissions: [
          { action: 'governance.policy.change' }, { action: 'governance.history.read' },
          { action: 'governance.role.grant', role: 'founder' }, { action: 'governance.role.revoke', role: 'founder' },
          ...sections.flatMap((section) => ([
            { action: 'settings.validate', section },
            { action: 'settings.publish', section },
            { action: 'settings.rollback', section },
            { action: 'settings.history.read', section },
          ])),
        ],
      },
      {
        id: 'presentation-editor', kind: 'operator',
        permissions: [
          { action: 'settings.validate', section: 'presentation' },
          { action: 'settings.publish', section: 'presentation' },
        ],
      },
    ],
  }
  const fixture = verificationRuntimeFixture('test')
  const bootstrapRuntime = {
    ...fixture,
    policies: { ...fixture.policies, governance, privacy: policy },
  }
  const founderEvidence = 'founder-local.1'
  await setup.db.execute(sql`insert into governance_founder_eligibility
    (environment, deployment_id, account_id, reference)
    values ('test', ${deploymentId}, ${owner.accountId}, ${founderEvidence})`)
  await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
    values ('test', ${deploymentId}, ${runtimeContext.qualifications![0].id},
      ${JSON.stringify({ ...runtimeContext.qualifications![0], source: 'local-publication' })}::jsonb)`)
  await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
    values ('test', ${deploymentId}, 'privacy-controls.1',
      ${JSON.stringify(privacyQualificationFixture('test', 'local-publication'))}::jsonb)`)

  const config = { environment: 'test' as const, issuer: deployment.issuer, deploymentId, runtimeContext }
  const admin = createPublicationGovernance(bootstrap.db, config)
  const service = createPublicationGovernance(commands.publisher.db, config, commands.authority)
  const privacyStore = createPrivacyStore(privacyDb.db, config)

  const plan = {
    environment: 'test', deploymentId, expectedActivePublication: null, requestId: randomUUID(),
    ownerId: owner.accountId, reason: 'Approved local first activation', runtime: bootstrapRuntime,
    grants: [
      { accountId: owner.accountId, roleId: 'founder', founderEvidence },
      { accountId: presentEditor.accountId, roleId: 'presentation-editor' },
    ],
  }
  await setup.db.execute(sql`insert into config_bootstrap_approvals
    (environment, deployment_id, request_id, reference, approver_id, executor, expires_at, plan)
    values ('test', ${deploymentId}, ${plan.requestId}, ${plan.requestId}, ${owner.accountId},
      'local-deploy.1', now() + interval '10 minutes', ${JSON.stringify(plan)}::jsonb)`)
  await admin.bootstrap(context(), plan)
  const { rows: initialPubRows } = await setup.db.execute<{ publication_id: string }>(sql`
    select publication_id from active_config_publications where environment = 'test'
  `)
  const initialReference = { kind: 'published' as const, publication: { id: initialPubRows[0].publication_id, version: 1 } }

  const actor = (entry: Person) => ({ ...context(), ...entry })
  const metadata = { surface: 'workspace', outcome: 'completed', count: 2, durationMs: 120 }
  const candidate = { purpose: 'optional-analytics' as const, metadata }

  await t.test('restricted roles, RLS, append-only content and function hardening hold', async () => {
    await privacyStore.checkReadiness()
    await assert.rejects(createPrivacyStore(bootstrap.db, config).checkReadiness(), /overprivileged|unavailable/)
    await assert.rejects(createPrivacyStore(runtime.db, config).checkReadiness(), /overprivileged|unavailable/)
    await assert.rejects(createPrivacyStore(overDb.db, config).checkReadiness(), /overprivileged|unavailable/)
    await assert.rejects(createPrivacyStore(setup.db, config).checkReadiness(), /overprivileged|unavailable/)

    await rejectsMessage(publicDb.db.execute(sql`select * from public.consent_events`), /permission denied/)
    await rejectsMessage(publicDb.db.execute(sql`select * from privacy_access.scope_consent_account(
      'test'::public.governance_environment, ${deployment.issuer}, ${alice.identity.subject}, false)`), /permission denied/)
    await rejectsMessage(privacyDb.db.execute(sql`insert into public.consent_events
      (account_id, purpose, decision, policy_version, request_id, request_digest, account_revision, prior_event_id)
      values (${alice.accountId}, 'optional-analytics', 'withdrawn', null, ${randomUUID()},
        ${'a'.repeat(64)}, 1, null)`), /permission denied/)
    await rejectsMessage(privacyDb.db.execute(sql`update public.consent_events set decision = 'granted'`), /permission denied/)
    await rejectsMessage(privacyDb.db.execute(sql`delete from public.consent_events`), /permission denied/)
    await rejectsMessage(privacyDb.db.execute(sql`truncate public.consent_events`), /permission denied|must be owner/)
    await rejectsMessage(privacyDb.db.execute(sql`select * from public.settings_versions`), /permission denied/)
    await rejectsMessage(privacyDb.db.execute(sql`select * from public.accounts`), /permission denied/)
    await rejectsMessage(runtime.db.execute(sql`select * from public.consent_events`), /permission denied/)
    await rejectsMessage(bootstrap.db.execute(sql`select * from public.consent_events`), /permission denied/)
    await rejectsMessage(runtime.db.execute(sql`select * from privacy_access.scope_consent_account(
      'test'::public.governance_environment, ${deployment.issuer}, ${alice.identity.subject}, false)`), /permission denied/)
    await rejectsMessage(bootstrap.db.execute(sql`select * from privacy_access.scope_consent_account(
      'test'::public.governance_environment, ${deployment.issuer}, ${alice.identity.subject}, false)`), /permission denied/)

    const { rows: functions } = await setup.db.execute<{ proname: string; prosecdef: boolean; proconfig: string[] | null;
      public_execute: boolean }>(sql`
      select p.proname, p.prosecdef, p.proconfig,
        has_function_privilege('public', p.oid, 'EXECUTE') as public_execute
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'privacy_access'
    `)
    assert.ok(functions.length >= 5)
    for (const entry of functions) {
      assert.equal(entry.prosecdef, true, entry.proname)
      assert.ok(entry.proconfig?.includes('search_path=pg_catalog, pg_temp'), entry.proname)
      assert.equal(entry.public_execute, false, entry.proname)
    }

    const first = await privacyStore.grant(actor(alice), { requestId: randomUUID(), purpose: 'optional-analytics',
      decision: 'granted', expectedPolicyVersion: policy.version }, context())
    await rejectsMessage(setup.db.execute(sql`update public.consent_events set request_digest = request_digest
      where account_id = ${alice.accountId}`), /append-only/)
    await rejectsMessage(setup.db.execute(sql`delete from public.consent_events
      where account_id = ${alice.accountId}`), /append-only/)
    await rejectsMessage(setup.db.execute(sql`truncate public.consent_events`), /append-only/)
    await rejectsMessage(setup.db.execute(sql`insert into public.consent_events
      (account_id, purpose, decision, policy_version, request_id, request_digest, account_revision, prior_event_id)
      values (${alice.accountId}, 'optional-analytics', 'withdrawn', null, ${randomUUID()},
        ${'b'.repeat(64)}, 5, null)`), /Invalid consent revision chain/)

    const { rows: unscoped } = await privacyDb.db.execute(sql`select count(*)::int as count from public.consent_events`)
    assert.equal(unscoped[0].count, 0)
    const { rows: isolated } = await privacyDb.db.execute(sql`
      select set_config('resume_studio.account_id', ${alice.accountId}, false)
    `)
    assert.ok(isolated.length === 1)
    try {
      const { rows: visible } = await privacyDb.db.execute(sql`select count(*)::int as count from public.consent_events`)
      assert.equal(visible[0].count, 1)
      const { rows: other } = await privacyDb.db.execute(sql`select count(*)::int as count from public.consent_events
        where account_id = ${bob.accountId}`)
      assert.equal(other[0].count, 0)
    } finally {
      await privacyDb.db.execute(sql`select set_config('resume_studio.account_id', '', false)`)
    }
    assert.equal(first.decision, 'granted')
  })

  await t.test('grants, idempotent replay, conflicts, withdrawal independence and admission rechecking', async () => {
    const read = await privacyStore.read(actor(alice), context())
    assert.equal(read.status, 'available')
    if (read.status !== 'available') assert.fail()
    assert.equal(read.policy.version, policy.version)
    assert.equal(read.policy.notice.text, policy.notice.text)
    assert.equal(read.policy.notice.version, noticeVersion)
    assert.deepEqual(read.policy.purposes, policy.purposes)
    assert.equal(read.consent.status, 'granted')
    assert.ok(read.consent.recordedAt)
    assert.deepEqual(await privacyStore.admit(actor(alice), candidate, context()), {
      admitted: true, purpose: 'optional-analytics', policyVersion: policy.version, metadata,
    })

    const otherRead = await privacyStore.read(actor(bob), context())
    assert.equal(otherRead.status, 'available')
    if (otherRead.status !== 'available') assert.fail()
    assert.equal(otherRead.consent.status, 'denied')
    assert.deepEqual(await privacyStore.admit(actor(bob), candidate, context()), {
      admitted: false, reason: 'consent_missing',
    })

    const requestId = randomUUID()
    const grantInput = { requestId, purpose: 'optional-analytics' as const, decision: 'granted' as const,
      expectedPolicyVersion: policy.version }
    const storedGrant = await privacyStore.grant(actor(alice), grantInput, context())
    const replayGrant = await privacyStore.grant(actor(alice), grantInput, context())
    assert.deepEqual(replayGrant, storedGrant)
    await rejectsPrivacy(privacyStore.withdraw(actor(alice), { requestId, purpose: 'optional-analytics',
      decision: 'withdrawn' }, context()), 'idempotency_conflict')
    await rejectsPrivacy(privacyStore.grant(actor(alice), { ...grantInput, expectedPolicyVersion: 'privacy.0' },
      context()), 'idempotency_conflict')
    const { rows: countBeforeWithdrawal } = await setup.db.execute<{ count: number }>(sql`
      select count(*)::int as count from consent_events where account_id = ${alice.accountId}
    `)
    assert.equal(countBeforeWithdrawal[0].count, 2)

    const withdrawalId = randomUUID()
    const withdrawal = await privacyStore.withdraw(actor(alice), { requestId: withdrawalId,
      purpose: 'optional-analytics', decision: 'withdrawn' }, context())
    assert.equal(withdrawal.status, 'recorded')
    assert.equal(withdrawal.decision, 'withdrawn')
    assert.equal(withdrawal.policyVersion, null)
    assert.deepEqual(await privacyStore.withdraw(actor(alice), { requestId: withdrawalId,
      purpose: 'optional-analytics', decision: 'withdrawn' }, context()), withdrawal)
    const withdrawnView = await privacyStore.read(actor(alice), context())
    assert.equal(withdrawnView.status, 'available')
    if (withdrawnView.status !== 'available') assert.fail()
    assert.equal(withdrawnView.consent.status, 'withdrawn')
    assert.deepEqual(await privacyStore.admit(actor(alice), candidate, context()), {
      admitted: false, reason: 'consent_withdrawn',
    })

    // Historical replay of the older grant never restores consent or adds a row.
    const historical = await privacyStore.grant(actor(alice), grantInput, context())
    assert.deepEqual(historical, storedGrant)
    const afterReplay = await privacyStore.read(actor(alice), context())
    assert.equal(afterReplay.status, 'available')
    if (afterReplay.status !== 'available') assert.fail()
    assert.equal(afterReplay.consent.status, 'withdrawn')
    assert.equal((await privacyStore.admit(actor(alice), candidate, context())).admitted, false)
    const { rows: countAfterReplay } = await setup.db.execute<{ count: number }>(sql`
      select count(*)::int as count from consent_events where account_id = ${alice.accountId}
    `)
    assert.equal(countAfterReplay[0].count, 3)

    for (const invalidCandidate of [
      { purpose: 'optional-analytics', metadata: { surface: 'workspace', outcome: 'completed', text: 'resume text' } },
      { purpose: 'optional-analytics', metadata: { surface: 'workspace', outcome: 'completed', nested: { a: 1 } } },
      { purpose: 'hosted-ai', metadata },
      { purpose: 'optional-analytics', metadata: { surface: 'email@example.test', outcome: 'completed' } },
    ]) {
      assert.equal((await privacyStore.admit(actor(bob), invalidCandidate, context())).admitted, false)
    }

    for (const denied of [blocked, erased, revoked]) {
      await rejectsPrivacy(privacyStore.read(actor(denied), context()), 'access_denied')
      await rejectsPrivacy(privacyStore.grant(actor(denied), { requestId: randomUUID(),
        purpose: 'optional-analytics', decision: 'granted', expectedPolicyVersion: policy.version },
        context()), 'access_denied')
      await rejectsPrivacy(privacyStore.withdraw(actor(denied), { requestId: randomUUID(),
        purpose: 'optional-analytics', decision: 'withdrawn' }, context()), 'access_denied')
      assert.equal((await privacyStore.admit(actor(denied), candidate, context())).admitted, false)
    }
  })

  await t.test('serializes concurrent decisions and rolls back timeout failures', async () => {
    const concurrent = await Promise.all(Array.from({ length: 8 }, () => privacyStore.grant(actor(bob), {
      requestId: randomUUID(), purpose: 'optional-analytics', decision: 'granted', expectedPolicyVersion: policy.version,
    }, context())))
    assert.ok(concurrent.every((receipt) => receipt.status === 'recorded' && receipt.decision === 'granted'))
    const { rows: revisions } = await setup.db.execute<{ account_revision: number; decision: string }>(sql`
      select account_revision, decision from consent_events where account_id = ${bob.accountId} order by account_revision
    `)
    assert.deepEqual(revisions.map((row) => row.account_revision), [1, 2, 3, 4, 5, 6, 7, 8])
    const latest = await privacyStore.read(actor(bob), context())
    assert.equal(latest.status, 'available')
    if (latest.status !== 'available') assert.fail()
    assert.equal(latest.consent.status, 'granted')

    const sameRequest = randomUUID()
    const same = await Promise.all(Array.from({ length: 6 }, () => privacyStore.withdraw(actor(bob), {
      requestId: sameRequest, purpose: 'optional-analytics', decision: 'withdrawn',
    }, context())))
    assert.ok(same.every((receipt) => JSON.stringify(receipt) === JSON.stringify(same[0])))
    const { rows: afterSame } = await setup.db.execute<{ count: number; max: number }>(sql`
      select count(*)::int as count, max(account_revision) as max from consent_events where account_id = ${bob.accountId}
    `)
    assert.equal(afterSame[0].count, 9)
    assert.equal(afterSame[0].max, 9)

    // Hold the per-account consent lock in another transaction and verify a bounded withdrawal times out
    // without inserting a partial event.
    let releaseLock!: () => void
    const locked = new Promise<void>((done) => { releaseLock = done })
    const lockHeld = new Promise<void>((ready) => {
      void setup.db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(
          ${'resume-studio:privacy:consent:' + bob.accountId}, 0))`)
        ready()
        await locked
      })
    })
    await lockHeld
    try {
      await rejectsPrivacy(privacyStore.withdraw(actor(bob), { requestId: randomUUID(),
        purpose: 'optional-analytics', decision: 'withdrawn' },
        { deadline: Date.now() + 150, signal: AbortSignal.timeout(2_000) }), 'unavailable')
    } finally {
      releaseLock()
    }
    const { rows: afterTimeout } = await setup.db.execute<{ count: number; max: number }>(sql`
      select count(*)::int as count, max(account_revision) as max from consent_events where account_id = ${bob.accountId}
    `)
    assert.equal(afterTimeout[0].count, 9)
    assert.equal(afterTimeout[0].max, 9)

    // Force a real PostgreSQL deadlock (40P01) between an external accounts update and privacy consent lock order.
    let externalLocked!: () => void
    const externalReady = new Promise<void>((done) => { externalLocked = done })
    const externalTx = setup.db.transaction(async (tx) => {
      await tx.execute(sql`set local deadlock_timeout = '50ms'`)
      await tx.execute(sql`select id from accounts where id = ${bob.accountId} for update`)
      externalLocked()
      await delay(30)
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('resume-studio:configuration:test', 0))`)
    })
    await externalReady
    const deadlockResult = await Promise.allSettled([
      externalTx,
      privacyStore.withdraw(actor(bob), { requestId: randomUUID(),
        purpose: 'optional-analytics', decision: 'withdrawn' }, context()),
    ])
    assert.equal(deadlockResult.filter(({ status }) => status === 'fulfilled').length, 1)
    assert.ok(deadlockResult.some((item) => item.status === 'rejected' && (
      (item.reason instanceof PrivacyError && item.reason.status === 'unavailable') ||
      (item.reason as { cause?: { code?: string } } | undefined)?.cause?.code === '40P01'
    )))
    const expectedCount = deadlockResult[1].status === 'fulfilled' ? 10 : 9
    const { rows: afterDeadlock } = await setup.db.execute<{ count: number }>(sql`
      select count(*)::int as count from consent_events where account_id = ${bob.accountId}
    `)
    assert.equal(afterDeadlock[0].count, expectedCount)
    const afterDeadlockWithdraw = await privacyStore.withdraw(actor(bob), {
      requestId: randomUUID(), purpose: 'optional-analytics', decision: 'withdrawn',
    }, context())
    assert.equal(afterDeadlockWithdraw.decision, 'withdrawn')
  })

  await t.test('withdrawal commits during missing, malformed and unqualified privacy while grants fail closed', async () => {
    const settingsRow = await setup.db.execute<{ id: string; settings: unknown }>(sql`
      select s.id, s.settings from active_config_publications a
      join config_publications p on p.id = a.publication_id and p.environment = a.environment
      join settings_versions s on s.id = p.settings_id and s.environment = p.environment
      where a.environment = 'test'
    `)
    const activeSettings = settingsRow.rows[0]
    assert.ok(activeSettings)
    const original = activeSettings.settings as Record<string, unknown>

    const readPublished = await service.readPublishedRuntime!()
    assert.equal(readPublished.privacy?.version, policy.version)
    assert.equal(readRuntime(bootstrapRuntime, { ...runtimeContext,
      privacyQualifications: [privacyQualificationFixture('test')],
    }).privacy?.version, policy.version)

    async function replaceSettings(policies: unknown) {
      await setup.db.execute(sql`update settings_versions set settings = ${JSON.stringify(policies)}::jsonb
        where id = ${activeSettings.id}`)
    }
    async function replacePrivacyQualification(evidence: unknown) {
      await setup.db.execute(sql`update identity_qualifications set evidence = ${JSON.stringify(evidence)}::jsonb
        where environment = 'test' and deployment_id = ${deploymentId} and id = 'privacy-controls.1'`)
    }
    const restore = async () => {
      await replaceSettings(original)
      await replacePrivacyQualification(privacyQualificationFixture('test', 'local-publication'))
    }

    try {
      await replaceSettings({ ...original, privacy: { ...policy, notice: { ...policy.notice, text: '<script>bad</script>' } } })
      const malformedRead = await privacyStore.read(actor(alice), context())
      assert.deepEqual(malformedRead, { status: 'unavailable' })
      await rejectsPrivacy(privacyStore.grant(actor(alice), { requestId: randomUUID(),
        purpose: 'optional-analytics', decision: 'granted', expectedPolicyVersion: policy.version },
        context()), 'unavailable')
      const deniedAdmission = await privacyStore.admit(actor(alice), candidate, context())
      assert.deepEqual(deniedAdmission, { admitted: false, reason: 'policy_unavailable' })
      // Public auth runtime read stays available for identity without exposing malformed privacy.
      const isolated = await service.readPublishedRuntime!()
      assert.equal(isolated.privacy, undefined)
      assert.equal(isolated.identity?.policy.version, fixture.policies.identity.policy.version)
      const withdrawalId = randomUUID()
      const committed = await privacyStore.withdraw(actor(alice), { requestId: withdrawalId,
        purpose: 'optional-analytics', decision: 'withdrawn' }, context())
      assert.equal(committed.decision, 'withdrawn')
      assert.equal(committed.policyVersion, null)
      await restore()

      await replaceSettings({ ...original, privacy: undefined })
      assert.deepEqual(await privacyStore.read(actor(alice), context()), { status: 'unavailable' })
      await rejectsPrivacy(privacyStore.grant(actor(alice), { requestId: randomUUID(),
        purpose: 'optional-analytics', decision: 'granted', expectedPolicyVersion: policy.version },
        context()), 'unavailable')
      const missingWithdrawal = await privacyStore.withdraw(actor(alice), { requestId: randomUUID(),
        purpose: 'optional-analytics', decision: 'withdrawn' }, context())
      assert.equal(missingWithdrawal.decision, 'withdrawn')
      await restore()

      await replacePrivacyQualification({ ...privacyQualificationFixture('test', 'local-publication'), status: 'revoked' })
      assert.deepEqual(await privacyStore.read(actor(alice), context()), { status: 'unavailable' })
      await rejectsPrivacy(privacyStore.grant(actor(alice), { requestId: randomUUID(),
        purpose: 'optional-analytics', decision: 'granted', expectedPolicyVersion: policy.version },
        context()), 'unavailable')
      assert.deepEqual(await privacyStore.admit(actor(alice), candidate, context()),
        { admitted: false, reason: 'policy_unavailable' })
      await replacePrivacyQualification({ kind: 'privacy-controls', id: 'privacy-controls.1' })
      assert.deepEqual(await privacyStore.read(actor(alice), context()), { status: 'unavailable' })
      const unqualifiedWithdrawal = await privacyStore.withdraw(actor(alice), { requestId: randomUUID(),
        purpose: 'optional-analytics', decision: 'withdrawn' }, context())
      assert.equal(unqualifiedWithdrawal.decision, 'withdrawn')
    } finally {
      await restore()
    }

    const strong = await privacyStore.withdraw(actor(alice), { requestId: randomUUID(),
      purpose: 'optional-analytics', decision: 'withdrawn' }, context())
    assert.equal(strong.decision, 'withdrawn')
    const freshGrant = await privacyStore.grant(actor(alice), { requestId: randomUUID(),
      purpose: 'optional-analytics', decision: 'granted', expectedPolicyVersion: policy.version }, context())
    assert.equal(freshGrant.policyVersion, policy.version)
    assert.equal((await privacyStore.admit(actor(alice), candidate, context())).admitted, true)
    void initialReference
  })

  await t.test('integrates privacy publication, re-versioned rollback, outbox delivery and HTTP-to-DB races', async (t) => {
    let activeSessionPerson = owner
    const identityStore = createIdentityStore(runtime.db)
    const clerk = createClerkVerifier(deployment, async (url) => {
      if (new URL(String(url)).pathname === '/v1/environment') {
        return Response.json({ user_settings: { sign_up: { mode: 'restricted' } } })
      }
      return Response.json(providerSession({ user_id: activeSessionPerson.identity.subject }))
    })
    const { app } = createApi(
      fixtureBindings,
      async () => {},
      {
        deployment,
        clerk,
        store: identityStore,
        limiter: { reserve: async () => () => undefined },
        runtimeContext,
        currentRuntime: () => { throw new Error('must use published PostgreSQL runtime') },
      },
      service,
      privacyStore,
    )
    t.after(() => app.close())
    const origin = await app.listen({ host: '127.0.0.1', port: 0 })

    const tokenFor = (entry: Person) => sessionToken({ sub: entry.identity.subject })
    const headersFor = (entry: Person) => ({
      [authIngress.gateway]: deployment.gatewaySecret,
      [authIngress.clientIp]: '127.0.0.1',
      origin: deployment.origin,
      'sec-fetch-site': 'same-origin',
      cookie: `__session=${tokenFor(entry)}`,
    })
    const ops = async (entry: Person, path: string, body: unknown) => {
      activeSessionPerson = entry
      return fetch(new URL(`/api/ops/${path}`, origin), {
        method: 'POST',
        headers: { ...headersFor(entry), [authIngress.action]: authIngress.governance, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    }
    const readPrivacyHttp = async (entry: Person) => {
      activeSessionPerson = entry
      return fetch(new URL(routes.privacy, origin), { method: 'GET', headers: headersFor(entry) })
    }
    const postConsentHttp = async (entry: Person, body: unknown) => {
      activeSessionPerson = entry
      return fetch(new URL(routes.privacyConsent, origin), {
        method: 'POST',
        headers: { ...headersFor(entry), [authIngress.action]: authIngress.privacy, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    }
    const jsonStatus = async (response: Response, expected: number) => {
      const body = await response.json() as Record<string, any>
      assert.equal(response.status, expected, JSON.stringify(body))
      return body
    }

    const privacyDraftProposal = (baseRef: typeof initialReference, noticeVer: string, noticeText: string) => ({
      schemaVersion: 1,
      expectedActivePublication: baseRef,
      reason: `Update synthetic privacy notice ${noticeVer}`,
      changes: [{
        section: 'privacy',
        values: {
          notice: { version: noticeVer, text: noticeText },
          purposes: {
            'optional-analytics': {
              consent: 'explicit-opt-in', defaultDecision: 'denied', withdrawal: 'immediate', noticeVersion: noticeVer,
            },
          },
        },
      }],
    })

    // Presentation-only operator is denied privacy publication.
    await jsonStatus(await ops(presentEditor, 'settings/publish', {
      requestId: randomUUID(), proposal: privacyDraftProposal(initialReference, 'synthetic-notice.2', 'SYNTHETIC TEST NOTICE - v2'),
    }), 403)

    // Owner publishes v2 privacy notice via Fastify HTTP -> PostgreSQL.
    const v2Notice = 'SYNTHETIC TEST NOTICE - v2'
    const publishV2Body = await jsonStatus(await ops(owner, 'settings/publish', {
      requestId: randomUUID(), proposal: privacyDraftProposal(initialReference, 'synthetic-notice.2', v2Notice),
    }), 200)
    const v2Ref = { kind: 'published' as const, publication: { id: publishV2Body.targetId as string, version: 2 } }

    // Audit summary and outbox contain no notice text.
    const historyRes = await ops(owner, 'settings/history', { sections: ['privacy'] })
    assert.equal(historyRes.status, 200)
    const historyText = await historyRes.text()
    assert.doesNotMatch(historyText, /SYNTHETIC TEST NOTICE/)
    const historyRows = JSON.parse(historyText) as Array<{ changes: { sections: string[] } }>
    assert.equal(historyRows.length, 1)
    assert.deepEqual(historyRows[0].changes.sections, ['privacy'])
    const { rows: auditLeaks } = await setup.db.execute<{ count: number }>(sql`
      select count(*)::int as count from operator_actions
      where environment = 'test' and change_summary::text like '%SYNTHETIC TEST NOTICE%'
    `)
    assert.equal(auditLeaks[0].count, 0)

    // Alice's earlier v1 grant is now stale under v2; HTTP GET reflects v2 and denied consent.
    const aliceV2Body = await jsonStatus(await readPrivacyHttp(alice), 200)
    const v2Version = aliceV2Body.policy.version as string
    assert.notEqual(v2Version, policy.version)
    assert.equal(aliceV2Body.policy.notice.text, v2Notice)
    assert.equal(aliceV2Body.consent.status, 'denied')
    assert.deepEqual(await privacyStore.admit(actor(alice), candidate, context()), {
      admitted: false, reason: 'policy_stale',
    })

    // Alice grants consent under v2 via HTTP POST.
    const aliceGrantV2Body = await jsonStatus(await postConsentHttp(alice, {
      requestId: randomUUID(), purpose: 'optional-analytics', decision: 'granted', expectedPolicyVersion: v2Version,
    }), 200)
    assert.equal(aliceGrantV2Body.policyVersion, v2Version)
    assert.equal((await privacyStore.admit(actor(alice), candidate, context())).admitted, true)

    // Publish v3 -> Alice's v2 grant becomes stale; Bob remains withdrawn.
    const v3Notice = 'SYNTHETIC TEST NOTICE - v3'
    const publishV3Body = await jsonStatus(await ops(owner, 'settings/publish', {
      requestId: randomUUID(), proposal: privacyDraftProposal(v2Ref, 'synthetic-notice.3', v3Notice),
    }), 200)
    const v3Ref = { kind: 'published' as const, publication: { id: publishV3Body.targetId as string, version: 3 } }
    assert.equal((await privacyStore.admit(actor(alice), candidate, context())).admitted, false)
    assert.equal((await privacyStore.admit(actor(bob), candidate, context())).admitted, false)

    // Rollback fails closed when privacy qualification is missing/revoked.
    await setup.db.execute(sql`update identity_qualifications set evidence = evidence || '{"status":"revoked"}'::jsonb
      where environment = 'test' and deployment_id = ${deploymentId} and id = 'privacy-controls.1'`)
    try {
      await jsonStatus(await ops(owner, 'settings/rollback', {
        requestId: randomUUID(), reason: 'Attempt rollback without privacy qualification',
        expectedActivePublication: v3Ref, target: v2Ref,
      }), 503)
    } finally {
      await setup.db.execute(sql`update identity_qualifications set evidence = evidence || '{"status":"current"}'::jsonb
        where environment = 'test' and deployment_id = ${deploymentId} and id = 'privacy-controls.1'`)
    }

    // Rollback to v2 succeeds and assigns a FRESH privacy.version; old v2 grant does NOT revive!
    const countBeforeRollback = await setup.db.execute<{ count: number }>(sql`
      select count(*)::int as count from consent_events where account_id in (${alice.accountId}, ${bob.accountId})
    `)
    const rollbackBody = await jsonStatus(await ops(owner, 'settings/rollback', {
      requestId: randomUUID(), reason: 'Rollback privacy to synthetic v2 terms',
      expectedActivePublication: v3Ref, target: v2Ref,
    }), 200)
    const v4Ref = { kind: 'published' as const, publication: { id: rollbackBody.targetId as string, version: 4 } }

    const aliceAfterRollback = await jsonStatus(await readPrivacyHttp(alice), 200)
    const rollbackPrivacyVersion = aliceAfterRollback.policy.version as string
    assert.equal(aliceAfterRollback.policy.notice.text, v2Notice)
    assert.notEqual(rollbackPrivacyVersion, v2Version)
    assert.notEqual(rollbackPrivacyVersion, policy.version)
    assert.equal(aliceAfterRollback.consent.status, 'denied')
    assert.deepEqual(await privacyStore.admit(actor(alice), candidate, context()), {
      admitted: false, reason: 'policy_stale',
    })
    const bobAfterRollback = await jsonStatus(await readPrivacyHttp(bob), 200)
    assert.equal(bobAfterRollback.consent.status, 'withdrawn')
    const countAfterRollback = await setup.db.execute<{ count: number }>(sql`
      select count(*)::int as count from consent_events where account_id in (${alice.accountId}, ${bob.accountId})
    `)
    assert.equal(countAfterRollback.rows[0].count, countBeforeRollback.rows[0].count)

    // Alice grants on rolled-back version; unrelated presentation publish preserves privacy version and grant.
    await jsonStatus(await postConsentHttp(alice, {
      requestId: randomUUID(), purpose: 'optional-analytics', decision: 'granted', expectedPolicyVersion: rollbackPrivacyVersion,
    }), 200)
    const beforePresentation = await service.readPublishedRuntime!()
    const presentationPublishBody = await jsonStatus(await ops(presentEditor, 'settings/publish', {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1, expectedActivePublication: v4Ref, reason: 'Unrelated brand highlight change',
        changes: [{
          section: 'presentation',
          values: { ...beforePresentation.presentation.brand, '--rs-brand-highlight': '#F8CC70' },
        }],
      },
    }), 200)
    const v5Ref = { kind: 'published' as const, publication: { id: presentationPublishBody.targetId as string, version: 5 } }
    assert.equal((await service.readPublishedRuntime!()).privacy?.version, rollbackPrivacyVersion)
    assert.deepEqual(await privacyStore.admit(actor(alice), candidate, context()), {
      admitted: true, purpose: 'optional-analytics', policyVersion: rollbackPrivacyVersion, metadata,
    })

    // Race grant vs publication in both commit orders:
    // Order 1: grant commits first under rollbackPrivacyVersion, then v6 publishes -> admission denies as stale.
    const grantFirst = await privacyStore.grant(actor(alice), {
      requestId: randomUUID(), purpose: 'optional-analytics', decision: 'granted', expectedPolicyVersion: rollbackPrivacyVersion,
    }, context())
    assert.equal(grantFirst.policyVersion, rollbackPrivacyVersion)
    const publishV6Body = await jsonStatus(await ops(owner, 'settings/publish', {
      requestId: randomUUID(), proposal: privacyDraftProposal(v5Ref, 'synthetic-notice.6', 'SYNTHETIC TEST NOTICE - v6'),
    }), 200)
    const v6Ref = { kind: 'published' as const, publication: { id: publishV6Body.targetId as string, version: 6 } }
    const v6Version = (await service.readPublishedRuntime!()).privacy!.version
    assert.deepEqual(await privacyStore.admit(actor(alice), candidate, context()), {
      admitted: false, reason: 'policy_stale',
    })

    // Order 2: race grant against concurrent publication v7 under configuration lock contention.
    let lockHeldResolve!: () => void
    const lockHeld = new Promise<void>((done) => { lockHeldResolve = done })
    let releaseConfigLock!: () => void
    const releasePromise = new Promise<void>((done) => { releaseConfigLock = done })
    const holdingPublish = setup.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('resume-studio:configuration:test', 0))`)
      lockHeldResolve()
      await releasePromise
    })
    await lockHeld
    const publishV7Promise = ops(owner, 'settings/publish', {
      requestId: randomUUID(), proposal: privacyDraftProposal(v6Ref, 'synthetic-notice.7', 'SYNTHETIC TEST NOTICE - v7'),
    })
    const racingGrant = privacyStore.grant(actor(alice), {
      requestId: randomUUID(), purpose: 'optional-analytics', decision: 'granted', expectedPolicyVersion: v6Version,
    }, context())
    await delay(25)
    releaseConfigLock()
    await holdingPublish
    const [racedGrantResult, publishV7Result] = await Promise.allSettled([racingGrant, publishV7Promise])
    assert.equal(publishV7Result.status, 'fulfilled')
    const publishV7Body = await jsonStatus(publishV7Result.value, 200)
    if (racedGrantResult.status === 'fulfilled') {
      assert.equal(racedGrantResult.value.policyVersion, v6Version)
    } else {
      assert.ok(racedGrantResult.reason instanceof PrivacyError && racedGrantResult.reason.status === 'stale_policy')
    }
    const v7Version = (await service.readPublishedRuntime!()).privacy!.version
    await rejectsPrivacy(privacyStore.grant(actor(alice), {
      requestId: randomUUID(), purpose: 'optional-analytics', decision: 'granted', expectedPolicyVersion: v6Version,
    }, context()), 'stale_policy')
    assert.deepEqual(await privacyStore.admit(actor(alice), candidate, context()), {
      admitted: false, reason: 'policy_stale',
    })

    // Withdrawal commits and subsequent admission denies immediately.
    await jsonStatus(await postConsentHttp(alice, {
      requestId: randomUUID(), purpose: 'optional-analytics', decision: 'granted', expectedPolicyVersion: v7Version,
    }), 200)
    assert.equal((await privacyStore.admit(actor(alice), candidate, context())).admitted, true)
    await jsonStatus(await postConsentHttp(alice, {
      requestId: randomUUID(), purpose: 'optional-analytics', decision: 'withdrawn',
    }), 200)
    assert.deepEqual(await privacyStore.admit(actor(alice), candidate, context()), {
      admitted: false, reason: 'consent_withdrawn',
    })

    // Unchanged outbox delivery, presentation cache refresh, retry, dead-letter & lease recovery pass.
    let nowMs = Date.now()
    const delivery = createOutboxDelivery(runtime.db, {
      environment: 'test', maxAttempts: 2, leaseMs: 1_000, baseBackoffMs: 50, maxBackoffMs: 200, now: () => nowMs,
    })
    const { cache, refresh } = createPublicationPresentationRefresh(runtime.db, config)
    let drained = 0
    while (true) {
      const batch = await delivery.deliver(refresh, 25)
      if (batch.claimed === 0) break
      drained += batch.delivered
      assert.equal(batch.dead + batch.retrying + batch.lost, 0)
    }
    assert.equal(drained, 7)
    assert.equal(cache.read().publicationVersion, 7)
    assert.deepEqual(safePresentationProjection(cache.read(), 'test').presentation.brand['--rs-brand-highlight'], '#F8CC70')
    assert.equal('privacy' in cache.projection(), false)
    assert.equal('privacy' in seedPresentationProjection, false)

    // Outbox failure + dead letter check after privacy publications.
    const v7Ref = { kind: 'published' as const, publication: { id: publishV7Body.targetId as string, version: 7 } }
    await jsonStatus(await ops(owner, 'settings/publish', {
      requestId: randomUUID(), proposal: privacyDraftProposal(v7Ref, 'synthetic-notice.8', 'SYNTHETIC TEST NOTICE - v8'),
    }), 200)
    nowMs = Date.now()
    const failOnce = await delivery.deliver(async () => { throw new OutboxHandlerError('publication_unavailable') }, 1)
    assert.equal(failOnce.retrying, 1)
    nowMs += 50
    const failTwice = await delivery.deliver(async () => { throw new Error('delivery failure') }, 1)
    assert.equal(failTwice.dead, 1)
    assert.equal((await delivery.status()).counts.dead, 1)

    // Local privacy latency and contention baseline. No pass threshold is defined.
    const currentView = await privacyStore.read(actor(alice), context())
    assert.equal(currentView.status, 'available')
    if (currentView.status !== 'available') assert.fail()
    await privacyStore.grant(actor(alice), { requestId: randomUUID(), purpose: 'optional-analytics',
      decision: 'granted', expectedPolicyVersion: currentView.policy.version }, context())
    assert.equal((await privacyStore.admit(actor(alice), candidate, context())).admitted, true)
    assert.deepEqual(await privacyStore.admit(actor(bob), candidate, context()), {
      admitted: false, reason: 'consent_withdrawn',
    })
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
    await measure('PostgreSQL privacy view read', 100, 1, async () => {
      assert.equal((await privacyStore.read(actor(alice), context())).status, 'available')
    })
    await measure('PostgreSQL optional-analytics admission (granted)', 100, 1, async () => {
      assert.equal((await privacyStore.admit(actor(alice), candidate, context())).admitted, true)
    })
    await measure('PostgreSQL optional-analytics admission (withdrawn)', 100, 1, async () => {
      assert.deepEqual(await privacyStore.admit(actor(bob), candidate, context()), {
        admitted: false, reason: 'consent_withdrawn',
      })
    })
    await measure('PostgreSQL privacy read/admission contention', 48, 24, async (index) => {
      assert.equal(index % 2 === 0
        ? (await privacyStore.read(actor(alice), context())).status === 'available'
        : (await privacyStore.admit(actor(alice), candidate, context())).admitted, true)
    })
  })
})

test('upgrades an existing 0004 database to 0005 and replays migrations idempotently', async () => {
  const setup = connectDatabase(settings)
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const tempDbName = `resume_privacy_upgrade_${suffix}`
  const tempMigrations = join(tmpdir(), `rezi-migrate-${suffix}`)
  const sourceMigrations = fileURLToPath(new URL('../migrations/', import.meta.url))
  const tempUrl = new URL(settings.connectionUrl)
  tempUrl.pathname = `/${tempDbName}`
  const tempSettings = { ...settings, connectionUrl: tempUrl.href }
  await setup.db.execute(sql`create database ${sql.identifier(tempDbName)}`)
  try {
    await mkdir(join(tempMigrations, 'meta'), { recursive: true })
    const journal = JSON.parse(await readFile(join(sourceMigrations, 'meta', '_journal.json'), 'utf8')) as {
      version: string; dialect: string; entries: Array<{ idx: number; tag: string }>
    }
    const upTo0004 = journal.entries.filter((entry) => entry.idx <= 4)
    for (const entry of upTo0004) {
      await cp(join(sourceMigrations, `${entry.tag}.sql`), join(tempMigrations, `${entry.tag}.sql`))
    }
    await writeFile(join(tempMigrations, 'meta', '_journal.json'), JSON.stringify({
      ...journal, entries: upTo0004,
    }, null, 2))
    const beforeUpgrade = connectDatabase(tempSettings)
    let seededAccountId: string
    try {
      await migrate(beforeUpgrade.db, { migrationsFolder: tempMigrations })
      const [inserted] = await beforeUpgrade.db.insert(accounts).values({}).returning({ id: accounts.id })
      seededAccountId = inserted.id
      await beforeUpgrade.db.insert(authIdentities).values({
        accountId: seededAccountId, provider: 'clerk', issuer: deployment.issuer, subject: `upgrade_${suffix}`,
      })
    } finally {
      await beforeUpgrade.close()
    }

    await migrateDatabase(tempSettings)
    await migrateDatabase(tempSettings)

    const upgraded = connectDatabase(tempSettings)
    try {
      await upgraded.checkReadiness()
      const { rows } = await upgraded.db.execute<{
        has_table: boolean; has_role: boolean; has_fn: boolean; account_count: number
      }>(sql`
        select
          to_regclass('public.consent_events') is not null as has_table,
          exists (select from pg_roles where rolname = 'resume_privacy_runtime' and not rolcanlogin) as has_role,
          to_regproc('privacy_access.append_consent') is not null as has_fn,
          (select count(*)::int from public.accounts where id = ${seededAccountId}) as account_count
      `)
      assert.deepEqual(rows[0], { has_table: true, has_role: true, has_fn: true, account_count: 1 })
    } finally {
      await upgraded.close()
    }
  } finally {
    await rm(tempMigrations, { recursive: true, force: true })
    await setup.db.execute(sql`drop database if exists ${sql.identifier(tempDbName)} with (force)`)
    await setup.close()
  }
})
