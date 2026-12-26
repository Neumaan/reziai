import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { foundationPresentation } from '@resume-studio/config/presentation'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import {
  eligibilityQualificationRecordFixture, syntheticMarketA, syntheticMarketB, syntheticMarketC, syntheticStatementTextA,
  syntheticStatementTextB, syntheticStatementTextC,
} from '../../config/tests/eligibility-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../config/tests/privacy-fixture.ts'
import { deployment } from '../../auth/tests/fixtures.ts'
import { connectDatabase } from '../src/client.ts'
import { createEligibilityStore, EligibilityError } from '../src/eligibility.ts'
import { createPublicationGovernance } from '../src/governance.ts'
import { createIdentityStore } from '../src/identity.ts'
import { provisionGovernanceCommands, verifiedGovernanceActor } from './governance-command-fixture.ts'
import { migrateDatabase } from '../src/migrate.ts'
import { createPrivacyStore } from '../src/privacy.ts'
import { createPublicationStore } from '../src/publication.ts'
import { accounts, authIdentities } from '../src/schema.ts'
import { settings } from './settings.ts'

const context = (timeoutMs = 5_000) => ({ deadline: Date.now() + timeoutMs, signal: AbortSignal.timeout(timeoutMs) })
const rejectsEligibility = (promise: Promise<unknown>, status: string) =>
  assert.rejects(promise, (error) => error instanceof EligibilityError && error.status === status)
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

test('upgrades an existing 0005 database to 0006 without backfilling legacy columns and replays idempotently', async () => {
  const setup = connectDatabase(settings)
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const tempDbName = `resume_eligibility_upgrade_${suffix}`
  const tempMigrations = join(tmpdir(), `rezi-elig-migrate-${suffix}`)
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
    const upTo0005 = journal.entries.filter((entry) => entry.idx <= 5)
    for (const entry of upTo0005) {
      await cp(join(sourceMigrations, `${entry.tag}.sql`), join(tempMigrations, `${entry.tag}.sql`))
    }
    await writeFile(join(tempMigrations, 'meta', '_journal.json'), JSON.stringify({
      ...journal, entries: upTo0005,
    }, null, 2))
    const beforeUpgrade = connectDatabase(tempSettings)
    let legacyAccountId: string
    const legacyTime = new Date('2025-01-15T12:00:00.000Z')
    try {
      await migrate(beforeUpgrade.db, { migrationsFolder: tempMigrations })
      const [inserted] = await beforeUpgrade.db.insert(accounts).values({
        market: 'LEGACY-US',
        adultAttestedAt: legacyTime,
      }).returning({ id: accounts.id })
      legacyAccountId = inserted.id
      await beforeUpgrade.db.insert(authIdentities).values({
        accountId: legacyAccountId, provider: 'clerk', issuer: deployment.issuer, subject: `elig_upgrade_${suffix}`,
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
        has_table: boolean
        has_role: boolean
        has_append_fn: boolean
        legacy_market: string | null
        legacy_attested: Date | null
        elig_count: number
        column_names: string[]
      }>(sql`
        select
          to_regclass('public.eligibility_events') is not null as has_table,
          exists (select from pg_roles where rolname = 'resume_eligibility_runtime' and not rolcanlogin) as has_role,
          to_regproc('eligibility_access.append_eligibility') is not null as has_append_fn,
          (select market from public.accounts where id = ${legacyAccountId}) as legacy_market,
          (select adult_attested_at from public.accounts where id = ${legacyAccountId}) as legacy_attested,
          (select count(*)::int from public.eligibility_events where account_id = ${legacyAccountId}) as elig_count,
          (select array_agg(column_name::text order by ordinal_position) from information_schema.columns
            where table_schema = 'public' and table_name = 'eligibility_events') as column_names
      `)
      const row = rows[0]
      assert.equal(row.has_table, true)
      assert.equal(row.has_role, true)
      assert.equal(row.has_append_fn, true)
      assert.equal(row.legacy_market, 'LEGACY-US')
      assert.equal(new Date(row.legacy_attested ?? 0).getTime(), legacyTime.getTime())
      assert.equal(row.elig_count, 0)
      for (const forbidden of ['dob', 'birth_date', 'date_of_birth', 'age', 'address', 'ip', 'document']) {
        assert.equal(row.column_names.includes(forbidden), false, `Forbidden column ${forbidden} must not exist`)
      }
      const { rows: fnRows } = await upgraded.db.execute<{
        proname: string; prosecdef: boolean; proconfig: string[] | null; public_exec: boolean
      }>(sql`
        select p.proname, p.prosecdef, p.proconfig,
          has_function_privilege('public', p.oid, 'EXECUTE') as public_exec
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'eligibility_access'
        order by p.proname
      `)
      assert.ok(fnRows.length >= 6)
      for (const fn of fnRows) {
        assert.equal(fn.public_exec, false, `PUBLIC must not execute ${fn.proname}`)
        assert.ok(fn.proconfig?.some((item) => item.includes('search_path=pg_catalog, pg_temp')),
          `Locked search_path required for ${fn.proname}: ${JSON.stringify(fn.proconfig)}`)
      }
    } finally {
      await upgraded.close()
    }
  } finally {
    await rm(tempMigrations, { recursive: true, force: true })
    await setup.db.execute(sql`drop database if exists ${sql.identifier(tempDbName)} with (force)`)
    await setup.close()
  }
})

test('eligibility ledger enforces restricted isolation, provenance vs current authority, lifecycle and expiry boundary', async (t) => {
  await migrateDatabase(settings)
  const setup = connectDatabase(settings)
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const deploymentId = `local-eligibility.${suffix}`
  const runtimeRole = `telig_runtime_${suffix}`
  const bootstrapRole = `telig_bootstrap_${suffix}`
  const eligibilityRole = `telig_elig_${suffix}`
  const privacyRole = `telig_priv_${suffix}`
  const publicRole = `telig_public_${suffix}`
  const overRole = `telig_over_${suffix}`
  const accountIds: string[] = []
  const connections: ReturnType<typeof connectDatabase>[] = []
  const probeTable = `elig_protected_probe_${suffix}`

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
  await setup.db.execute(sql`create role ${sql.identifier(publicRole)} login password 'fixture-runtime'`)
  await setup.db.execute(sql`create role ${sql.identifier(overRole)} login password 'fixture-runtime' in role resume_eligibility_runtime, resume_governance_runtime`)
  await setup.db.execute(sql`create table ${sql.identifier(probeTable)} (
    id uuid primary key default gen_random_uuid(),
    account_id uuid not null,
    market text not null
  )`)
  await setup.db.execute(sql`grant select, insert on ${sql.identifier(probeTable)} to resume_eligibility_runtime`)

  const runtime = connection(runtimeRole)
  const bootstrap = connection(bootstrapRole)
  const eligDb = connection(eligibilityRole)
  const privDb = connection(privacyRole)
  const publicDb = connection(publicRole)
  const overDb = connection(overRole)
  connections.push(runtime, bootstrap, eligDb, privDb, publicDb, overDb)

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
      await setup.db.execute(sql`drop role if exists ${sql.identifier(publicRole)}`)
      await setup.db.execute(sql`drop role if exists ${sql.identifier(overRole)}`)
      await setup.db.execute(sql`drop role if exists ${sql.identifier(privacyRole)}`)
      await setup.db.execute(sql`drop role if exists ${sql.identifier(eligibilityRole)}`)
      await setup.db.execute(sql`drop role if exists ${sql.identifier(runtimeRole)}, ${sql.identifier(bootstrapRole)}`)
    } finally {
      await setup.close()
    }
  })

  async function person(
    name: string,
    options: { state?: 'active' | 'blocked' | 'erased'; revoked?: boolean; legacy?: boolean } = {},
  ): Promise<Person> {
    const values = options.state === 'erased'
      ? { state: 'erased' as const, deletedAt: new Date() }
      : options.state === 'blocked'
        ? { state: 'blocked' as const }
        : {}
    const [account] = await setup.db.insert(accounts).values({
      ...values,
      ...(options.legacy ? { market: syntheticMarketA, adultAttestedAt: new Date('2025-01-01T00:00:00.000Z') } : {}),
    }).returning({ id: accounts.id })
    const subject = `user_elig_${name}_${suffix}`
    await setup.db.insert(authIdentities).values({
      accountId: account.id,
      provider: 'clerk',
      issuer: deployment.issuer,
      subject,
      ...(options.revoked ? { revokedAt: new Date() } : {}),
    })
    accountIds.push(account.id)
    return { accountId: account.id, identity: { provider: 'clerk', issuer: deployment.issuer, subject } }
  }

  const [owner, publisher, alice, bob, carol, blocked, erased, revokedIdentity, legacyUser] = await Promise.all([
    person('owner'), person('publisher'), person('alice'), person('bob'), person('carol'),
    person('blocked', { state: 'blocked' }),
    person('erased', { state: 'erased' }),
    person('revoked', { revoked: true }),
    person('legacy', { legacy: true }),
  ])
  const actor = (entry: Person, timeoutMs = 5_000) => ({ ...context(timeoutMs), ...entry, ...verifiedGovernanceActor(baseSnapshot.policies.identity.policy.version, timeoutMs) })

  const baseSnapshot = verificationRuntimeFixture('test')
  const runtimeContext = verificationRuntimeContext(deployment)
  const governancePolicy = {
    schemaVersion: 1 as const,
    version: 'governance.elig.1',
    environment: 'test' as const,
    ownerRoles: ['founder'],
    roles: [
      { id: 'founder', kind: 'founder' as const, permissions: [{ action: 'governance.policy.change' as const }] },
      {
        id: 'publisher',
        kind: 'operator' as const,
        permissions: [
          { action: 'settings.validate' as const, section: 'eligibility' as const },
          { action: 'settings.publish' as const, section: 'eligibility' as const },
          { action: 'settings.rollback' as const, section: 'eligibility' as const },
          { action: 'settings.history.read' as const, section: 'eligibility' as const },
          { action: 'settings.validate' as const, section: 'presentation' as const },
          { action: 'settings.publish' as const, section: 'presentation' as const },
          { action: 'settings.rollback' as const, section: 'presentation' as const },
        ],
      },
    ],
  }
  const privacyPolicy = privacyPolicyFixture('test')
  const baseWithPrivacy = {
    ...baseSnapshot,
    policies: { ...baseSnapshot.policies, governance: governancePolicy, privacy: privacyPolicy },
  }

  const identityEvidence = { ...runtimeContext.qualifications![0], source: 'local-publication' }
  const privEvidence = { ...privacyQualificationFixture('test'), source: 'local-publication' }
  const qualAlphaId = 'qual-mkt-alpha.1'
  const qualBetaId = 'qual-mkt-beta.1'
  const qualGammaId = 'qual-mkt-gamma.1'
  const qualAlphaRev2Id = 'qual-mkt-alpha.2'

  const qualAlpha1 = eligibilityQualificationRecordFixture({
    id: qualAlphaId,
    source: 'local-publication',
    markets: [{ code: syntheticMarketA, minimumAgeYears: 18, statementVersion: 'synthetic-stmt-a.1', statementText: syntheticStatementTextA }],
  })
  const qualBeta1 = eligibilityQualificationRecordFixture({
    id: qualBetaId,
    source: 'local-publication',
    markets: [{ code: syntheticMarketB, minimumAgeYears: 21, statementVersion: 'synthetic-stmt-b.1', statementText: syntheticStatementTextB }],
  })
  const qualGamma1 = eligibilityQualificationRecordFixture({
    id: qualGammaId,
    source: 'local-publication',
    markets: [{ code: syntheticMarketC, minimumAgeYears: 18, statementVersion: 'synthetic-stmt-c.1', statementText: syntheticStatementTextC }],
  })
  const qualAlpha2 = eligibilityQualificationRecordFixture({
    id: qualAlphaRev2Id,
    source: 'local-publication',
    markets: [{ code: syntheticMarketA, minimumAgeYears: 20, statementVersion: 'synthetic-stmt-a.2', statementText: syntheticStatementTextA }],
  })

  await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence) values
    ('test', ${deploymentId}, ${baseSnapshot.policies.identity.qualification}, ${JSON.stringify(identityEvidence)}::jsonb),
    ('test', ${deploymentId}, 'privacy-controls.1', ${JSON.stringify(privEvidence)}::jsonb),
    ('test', ${deploymentId}, ${qualAlphaId}, ${JSON.stringify(qualAlpha1)}::jsonb),
    ('test', ${deploymentId}, ${qualBetaId}, ${JSON.stringify(qualBeta1)}::jsonb),
    ('test', ${deploymentId}, ${qualGammaId}, ${JSON.stringify(qualGamma1)}::jsonb),
    ('test', ${deploymentId}, ${qualAlphaRev2Id}, ${JSON.stringify(qualAlpha2)}::jsonb)`)
  const founderRef = `founder-ref-${suffix}`
  await setup.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
    values ('test', ${deploymentId}, ${owner.accountId}, ${founderRef})`)

  const bootstrapPlan = {
    environment: 'test' as const,
    deploymentId,
    expectedActivePublication: null,
    requestId: randomUUID(),
    reason: 'Initial eligibility suite bootstrap without eligibility section',
    ownerId: owner.accountId,
    runtime: baseWithPrivacy,
    grants: [
      { accountId: owner.accountId, roleId: 'founder', founderEvidence: founderRef },
      { accountId: publisher.accountId, roleId: 'publisher' },
    ],
  }
  await setup.db.execute(sql`insert into config_bootstrap_approvals
    (environment, deployment_id, request_id, reference, approver_id, executor, expires_at, plan)
    values ('test', ${deploymentId}, ${bootstrapPlan.requestId}, ${bootstrapPlan.requestId}, ${owner.accountId},
      'local-deploy.1', now() + interval '10 minutes', ${JSON.stringify(bootstrapPlan)}::jsonb)`)

  const identityStore = createIdentityStore(runtime.db)
  await identityStore.checkReadiness()
  const bootstrapGov = createPublicationGovernance(bootstrap.db, {
    environment: 'test', issuer: deployment.issuer, deploymentId, runtimeContext,
  })
  const runtimeGov = createPublicationGovernance(commands.publisher.db, {
    environment: 'test', issuer: deployment.issuer, deploymentId, runtimeContext,
  }, commands.authority)
  const pubStore = createPublicationStore(setup.db, { environment: 'test', deploymentId, runtimeContext })
  const privacyStore = createPrivacyStore(privDb.db, { environment: 'test', issuer: deployment.issuer, deploymentId, runtimeContext })
  const eligibilityStore = createEligibilityStore(eligDb.db, {
    environment: 'test', issuer: deployment.issuer, deploymentId, runtimeContext,
  })
  await bootstrapGov.bootstrap(actor(owner), bootstrapPlan)

  await t.test('readiness, role isolation, append-only triggers, legacy non-backfill, and policy-free revoke', async () => {
    await eligibilityStore.checkReadiness()
    for (const badDb of [setup.db, runtime.db, bootstrap.db, privDb.db, publicDb.db, overDb.db]) {
      await assert.rejects(createEligibilityStore(badDb, {
        environment: 'test', issuer: deployment.issuer, deploymentId, runtimeContext,
      }).checkReadiness(), /unavailable or overprivileged/)
    }

    // Restricted eligibility runtime cannot touch foreign tables or mutate ledger directly.
    for (const statement of [
      sql`select * from public.accounts`,
      sql`select * from public.auth_identities`,
      sql`select * from public.consent_events`,
      sql`select * from public.settings_versions`,
      sql`select * from public.config_publications`,
      sql`select * from public.identity_qualifications`,
      sql`insert into public.eligibility_events (account_id, decision, origin, account_revision)
        values (${alice.accountId}, 'revoked', 'candidate', 1)`,
      sql`update public.eligibility_events set decision = 'attested'`,
      sql`delete from public.eligibility_events`,
      sql`truncate public.eligibility_events`,
    ]) {
      await rejectsMessage(eligDb.db.execute(statement), /permission denied|must be owner/i)
    }
    // Foreign restricted roles cannot read eligibility ledger or invoke eligibility_access.
    for (const foreignDb of [runtime.db, privDb.db, publicDb.db]) {
      await rejectsMessage(foreignDb.execute(sql`select * from public.eligibility_events`), /permission denied/i)
      await rejectsMessage(foreignDb.execute(sql`select eligibility_access.active_eligibility_snapshot('test', ${deploymentId})`),
        /permission denied/i)
    }

    // Policy absent -> read reports policy_unavailable, attest/guard deny, while candidate revoke commits even under exclusive config lock!
    assert.deepEqual(await eligibilityStore.read(actor(alice), context()), { status: 'policy_unavailable' })
    assert.deepEqual(await eligibilityStore.read(actor(legacyUser), context()), { status: 'policy_unavailable' })
    await rejectsEligibility(eligibilityStore.withEligibleAccount(actor(legacyUser), context(), async () => 'no'), 'unavailable')
    await rejectsEligibility(eligibilityStore.attest(actor(alice), {
      requestId: randomUUID(),
      action: 'attest',
      market: syntheticMarketA,
      expectedMarketPolicyVersion: 'elig-mkt-alpha.1',
      expectedStatementVersion: 'synthetic-stmt-a.1',
    }, context()), 'unavailable')

    await setup.db.transaction(async (lockTx) => {
      await lockTx.execute(sql`select pg_advisory_xact_lock(hashtextextended('resume-studio:configuration:test', 0))`)
      const revoked = await eligibilityStore.revoke(actor(alice, 500), { requestId: randomUUID(), action: 'revoke' }, context(500))
      assert.equal(revoked.status, 'recorded')
      assert.equal(revoked.decision, 'revoked')
    })
  })

  const currentPub = async () => {
    const { rows } = await setup.db.execute<{ id: string; version: number }>(sql`
      select p.id, p.version from active_config_publications a
      join config_publications p on p.environment = 'test' and p.id = a.publication_id
      where a.environment = 'test'
    `)
    return { kind: 'published' as const, publication: rows[0] }
  }

  // Publish synthetic multi-market eligibility section: Alpha (18, qualAlphaId) and Beta (21, qualBetaId)
  const draftV2 = {
    schemaVersion: 1,
    expectedActivePublication: await currentPub(),
    reason: 'Publish synthetic multi-market Alpha and Beta eligibility policies',
    changes: [{
      section: 'eligibility',
      values: {
        evidenceClass: 'self-attestation',
        defaultDecision: 'denied',
        markets: [
          {
            code: syntheticMarketA,
            minimumAgeYears: 18,
            statement: { version: 'synthetic-stmt-a.1', text: syntheticStatementTextA },
            qualification: qualAlphaId,
          },
          {
            code: syntheticMarketB,
            minimumAgeYears: 21,
            statement: { version: 'synthetic-stmt-b.1', text: syntheticStatementTextB },
            qualification: qualBetaId,
          },
        ],
      },
    }],
  }
  await runtimeGov.publishSettings(actor(publisher), { requestId: randomUUID(), proposal: draftV2 })
  const pubV2 = await currentPub()

  const historyV2 = await runtimeGov.publicationHistory(actor(publisher), { sections: ['eligibility'] })
  assert.equal(historyV2.length, 1)
  assert.deepEqual(historyV2[0].changes.sections, ['eligibility'])
  assert.deepEqual(historyV2[0].changes.markets?.map(({ code }) => code), [syntheticMarketA, syntheticMarketB])
  assert.doesNotMatch(JSON.stringify(historyV2), /SYNTHETIC TEST STATEMENT/)

  const snapV2 = await pubStore.read()
  assert.ok(snapV2.eligibility)
  const alphaV2 = snapV2.eligibility!.markets.find(({ code }) => code === syntheticMarketA)!
  const betaV2 = snapV2.eligibility!.markets.find(({ code }) => code === syntheticMarketB)!

  await t.test('RLS isolation, append-only errors, provenance vs unrelated publication, idempotency, legacy inertness', async () => {
    // Legacy non-null accounts.market / adult_attested_at still cannot authorize!
    const legacyView = await eligibilityStore.read(actor(legacyUser), context())
    assert.equal(legacyView.status, 'attestation_required')
    await rejectsEligibility(eligibilityStore.withEligibleAccount(actor(legacyUser), context(), async () => 'no'), 'eligibility_required')

    // Wrong versions -> stale_policy with zero inserted events
    await rejectsEligibility(eligibilityStore.attest(actor(alice), {
      requestId: randomUUID(),
      action: 'attest',
      market: syntheticMarketA,
      expectedMarketPolicyVersion: 'wrong-version.1',
      expectedStatementVersion: alphaV2.statement.version,
    }, context()), 'stale_policy')
    await rejectsEligibility(eligibilityStore.attest(actor(alice), {
      requestId: randomUUID(),
      action: 'attest',
      market: 'ZZ-UNKNOWN',
      expectedMarketPolicyVersion: alphaV2.policyVersion,
      expectedStatementVersion: alphaV2.statement.version,
    }, context()), 'market_unavailable')

    // Alice attests under pubV2 -> stores original provenance pubV2.publication.id
    const aliceReqId = randomUUID()
    const aliceAttest = await eligibilityStore.attest(actor(alice), {
      requestId: aliceReqId,
      action: 'attest',
      market: syntheticMarketA,
      expectedMarketPolicyVersion: alphaV2.policyVersion,
      expectedStatementVersion: alphaV2.statement.version,
    }, context())
    assert.equal(aliceAttest.status, 'recorded')
    assert.equal(aliceAttest.decision, 'attested')
    if (aliceAttest.decision !== 'attested') assert.fail()
    assert.equal(aliceAttest.market, syntheticMarketA)
    assert.equal(aliceAttest.evidenceClass, 'self-attestation')
    assert.equal(aliceAttest.marketPolicyVersion, alphaV2.policyVersion)

    // Replay same request -> returns exact timestamp without new revision; changed digest -> idempotency_conflict
    const aliceReplay = await eligibilityStore.attest(actor(alice), {
      requestId: aliceReqId,
      action: 'attest',
      market: syntheticMarketA,
      expectedMarketPolicyVersion: alphaV2.policyVersion,
      expectedStatementVersion: alphaV2.statement.version,
    }, context())
    assert.equal(aliceReplay.recordedAt, aliceAttest.recordedAt)
    await rejectsEligibility(eligibilityStore.attest(actor(alice), {
      requestId: aliceReqId,
      action: 'attest',
      market: syntheticMarketB,
      expectedMarketPolicyVersion: betaV2.policyVersion,
      expectedStatementVersion: betaV2.statement.version,
    }, context()), 'idempotency_conflict')

    // Unset RLS sees 0 rows; Alice scope sees only Alice's rows
    assert.equal((await eligDb.db.execute(sql`select * from public.eligibility_events`)).rows.length, 0)
    await identityStore.withAccount(alice, context(), async () => {
      // identityStore sets resume_studio.account_id for this connection inside tx; check eligibility_events using eligDb
    }, false)
    await eligDb.db.transaction(async (tx) => {
      await tx.execute(sql`select outcome from eligibility_access.scope_eligibility_account(
        'test', ${alice.identity.issuer}, ${alice.identity.subject}, true, false)`)
      const rows = await tx.execute<{ account_id: string }>(sql`select account_id from public.eligibility_events`)
      assert.ok(rows.rows.length > 0 && rows.rows.every((r) => r.account_id === alice.accountId))
    })

    // Append-only triggers reject UPDATE/DELETE/TRUNCATE and invalid chains/shapes on owner connection
    const latestAlice = await setup.db.execute<{ id: string; account_revision: number; publication_id: string }>(sql`
      select id, account_revision, publication_id from public.eligibility_events
      where account_id = ${alice.accountId} order by account_revision desc limit 1
    `)
    assert.equal(latestAlice.rows[0].publication_id, pubV2.publication.id)
    await rejectsMessage(setup.db.execute(sql`update public.eligibility_events set decision = 'revoked'
      where id = ${latestAlice.rows[0].id}`), /append-only/i)
    await rejectsMessage(setup.db.execute(sql`delete from public.eligibility_events
      where id = ${latestAlice.rows[0].id}`), /append-only/i)
    await rejectsMessage(setup.db.execute(sql`truncate public.eligibility_events`), /append-only/i)
    await rejectsMessage(setup.db.execute(sql`
      insert into public.eligibility_events (account_id, decision, origin, request_id, request_digest, account_revision)
      values (${alice.accountId}, 'revoked', 'candidate', ${randomUUID()}, ${'a'.repeat(64)}, 1)
    `), /eligibility revision chain|unique/i)
    await rejectsMessage(setup.db.execute(sql`
      insert into public.eligibility_events (account_id, decision, evidence_class, market, origin, account_revision, prior_event_id)
      values (${alice.accountId}, 'revoked', 'independently-verified', 'MKT-ALPHA', 'account-state',
        ${latestAlice.rows[0].account_revision + 1}, ${latestAlice.rows[0].id})
    `), /shape_check|constraint/i)

    // Unrelated presentation publication (pubV3) changes active publication_id -> Alice's pubV2 provenance STILL eligible!
    await runtimeGov.publishSettings(actor(publisher), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1,
        expectedActivePublication: pubV2,
        reason: 'Update presentation highlight unrelated to eligibility',
        changes: [{
          section: 'presentation',
          values: { ...foundationPresentation.brand, '--rs-brand-highlight': '#F8CC70' },
        }],
      },
    })
    const pubV3 = await currentPub()
    assert.notEqual(pubV3.publication.id, pubV2.publication.id)
    const aliceAfterUnrelated = await eligibilityStore.read(actor(alice), context())
    assert.equal(aliceAfterUnrelated.status, 'eligible')
    const grantV3 = await eligibilityStore.withEligibleAccount(actor(alice), context(), async (_tx, grant) => grant)
    assert.equal(grantV3.publicationId, pubV2.publication.id)

    // Bob attests MKT-BETA AFTER pubV3 -> records pubV3 provenance while keeping Beta's unchanged policyVersion
    await eligibilityStore.attest(actor(bob), {
      requestId: randomUUID(),
      action: 'attest',
      market: syntheticMarketB,
      expectedMarketPolicyVersion: betaV2.policyVersion,
      expectedStatementVersion: betaV2.statement.version,
    }, context())
    const latestBob = await setup.db.execute<{ publication_id: string; policy_version: string }>(sql`
      select publication_id, policy_version from public.eligibility_events
      where account_id = ${bob.accountId} order by account_revision desc limit 1
    `)
    assert.equal(latestBob.rows[0].publication_id, pubV3.publication.id)
    assert.equal(latestBob.rows[0].policy_version, betaV2.policyVersion)

    // Privacy withdrawal works independently even while eligibility is revoked or before eligibility
    await eligibilityStore.revoke(actor(alice), { requestId: randomUUID(), action: 'revoke' }, context())
    assert.equal((await eligibilityStore.read(actor(alice), context())).status, 'attestation_required')
    const withdraw = await privacyStore.withdraw(actor(alice), {
      requestId: randomUUID(), purpose: 'optional-analytics', decision: 'withdrawn',
    }, context())
    assert.equal(withdraw.decision, 'withdrawn')

    // Replaying earlier attest requestId returns historical receipt ONLY and NEVER revives eligibility!
    const replayedOld = await eligibilityStore.attest(actor(alice), {
      requestId: aliceReqId,
      action: 'attest',
      market: syntheticMarketA,
      expectedMarketPolicyVersion: alphaV2.policyVersion,
      expectedStatementVersion: alphaV2.statement.version,
    }, context())
    assert.equal(replayedOld.recordedAt, aliceAttest.recordedAt)
    assert.equal((await eligibilityStore.read(actor(alice), context())).status, 'attestation_required')
    await rejectsEligibility(eligibilityStore.withEligibleAccount(actor(alice), context(), async () => 'no'), 'eligibility_required')
  })

  await t.test('market-scoped change, addition, removal/re-entry and rollback preserve unaffected markets and never revive evidence', async () => {
    // Re-attest Alice on Alpha (pubV3); Bob is already attested on Beta
    const snapBefore = await pubStore.read()
    const alphaBefore = snapBefore.eligibility!.markets.find(({ code }) => code === syntheticMarketA)!
    const betaBefore = snapBefore.eligibility!.markets.find(({ code }) => code === syntheticMarketB)!
    await eligibilityStore.attest(actor(alice), {
      requestId: randomUUID(),
      action: 'attest',
      market: syntheticMarketA,
      expectedMarketPolicyVersion: alphaBefore.policyVersion,
      expectedStatementVersion: alphaBefore.statement.version,
    }, context())
    assert.equal((await eligibilityStore.read(actor(alice), context())).status, 'eligible')

    // Publish Alpha change ONLY (new qualification & age 20 & statement synthetic-stmt-a.2) + add Gamma
    await runtimeGov.publishSettings(actor(publisher), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1,
        expectedActivePublication: await currentPub(),
        reason: 'Change Alpha and add Gamma while leaving Beta untouched',
        changes: [{
          section: 'eligibility',
          values: {
            evidenceClass: 'self-attestation',
            defaultDecision: 'denied',
            markets: [
              {
                code: syntheticMarketA,
                minimumAgeYears: 20,
                statement: { version: 'synthetic-stmt-a.2', text: syntheticStatementTextA },
                qualification: qualAlphaRev2Id,
              },
              {
                code: syntheticMarketB,
                minimumAgeYears: 21,
                statement: { version: 'synthetic-stmt-b.1', text: syntheticStatementTextB },
                qualification: qualBetaId,
              },
              {
                code: syntheticMarketC,
                minimumAgeYears: 18,
                statement: { version: 'synthetic-stmt-c.1', text: syntheticStatementTextC },
                qualification: qualGammaId,
              },
            ],
          },
        }],
      },
    })
    const pubV4 = await currentPub()
    const snapV4 = await pubStore.read()
    const alphaV4 = snapV4.eligibility!.markets.find(({ code }) => code === syntheticMarketA)!
    const betaV4 = snapV4.eligibility!.markets.find(({ code }) => code === syntheticMarketB)!
    assert.notEqual(alphaV4.policyVersion, alphaBefore.policyVersion)
    assert.equal(betaV4.policyVersion, betaBefore.policyVersion)
    // Alice (Alpha) is now stale/attestation_required; Bob (Beta) remains eligible!
    assert.equal((await eligibilityStore.read(actor(alice), context())).status, 'attestation_required')
    await rejectsEligibility(eligibilityStore.withEligibleAccount(actor(alice), context(), async () => 'no'), 'eligibility_required')
    assert.equal((await eligibilityStore.read(actor(bob), context())).status, 'eligible')

    // Re-attest Alice against Alpha v4, then remove Alpha, then rollback to pubV2 (containing Alpha v2 + Beta)!
    await eligibilityStore.attest(actor(alice), {
      requestId: randomUUID(),
      action: 'attest',
      market: syntheticMarketA,
      expectedMarketPolicyVersion: alphaV4.policyVersion,
      expectedStatementVersion: alphaV4.statement.version,
    }, context())
    assert.equal((await eligibilityStore.read(actor(alice), context())).status, 'eligible')

    // Remove Alpha (Beta + Gamma only)
    await runtimeGov.publishSettings(actor(publisher), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1,
        expectedActivePublication: pubV4,
        reason: 'Remove Alpha temporarily',
        changes: [{
          section: 'eligibility',
          values: {
            evidenceClass: 'self-attestation',
            defaultDecision: 'denied',
            markets: [
              {
                code: syntheticMarketB,
                minimumAgeYears: 21,
                statement: { version: 'synthetic-stmt-b.1', text: syntheticStatementTextB },
                qualification: qualBetaId,
              },
              {
                code: syntheticMarketC,
                minimumAgeYears: 18,
                statement: { version: 'synthetic-stmt-c.1', text: syntheticStatementTextC },
                qualification: qualGammaId,
              },
            ],
          },
        }],
      },
    })
    assert.equal((await eligibilityStore.read(actor(alice), context())).status, 'market_unavailable')
    await rejectsEligibility(eligibilityStore.withEligibleAccount(actor(alice), context(), async () => 'no'), 'market_unavailable')
    assert.equal((await eligibilityStore.read(actor(bob), context())).status, 'eligible')

    // Roll back to pubV2 (which had Alpha v2 + Beta):
    // - Beta matches active content -> keeps betaV4.policyVersion and Bob stays eligible!
    // - Alpha was absent -> re-enters with a BRAND-NEW policyVersion (never alphaBefore.policyVersion!) so old Alpha evidence cannot revive!
    // - Gamma was absent in target -> removed!
    await runtimeGov.rollbackSettings(actor(publisher), {
      requestId: randomUUID(),
      reason: 'Rollback to Alpha+Beta snapshot preserving Beta',
      expectedActivePublication: await currentPub(),
      target: pubV2,
    })
    const snapRolled = await pubStore.read()
    const alphaRolled = snapRolled.eligibility!.markets.find(({ code }) => code === syntheticMarketA)!
    const betaRolled = snapRolled.eligibility!.markets.find(({ code }) => code === syntheticMarketB)!
    assert.equal(snapRolled.eligibility!.markets.some(({ code }) => code === syntheticMarketC), false)
    assert.equal(betaRolled.policyVersion, betaBefore.policyVersion)
    assert.notEqual(alphaRolled.policyVersion, alphaBefore.policyVersion)
    assert.notEqual(alphaRolled.policyVersion, alphaV4.policyVersion)
    assert.equal((await eligibilityStore.read(actor(bob), context())).status, 'eligible')
    assert.equal((await eligibilityStore.read(actor(alice), context())).status, 'attestation_required')
  })

  await t.test('transient qualification outage vs durable invalidation, monotonic transitions, and boundary expiry recheck', async () => {
    const snapCurrent = await pubStore.read()
    const alphaCurrent = snapCurrent.eligibility!.markets.find(({ code }) => code === syntheticMarketA)!
    await eligibilityStore.attest(actor(alice), {
      requestId: randomUUID(),
      action: 'attest',
      market: syntheticMarketA,
      expectedMarketPolicyVersion: alphaCurrent.policyVersion,
      expectedStatementVersion: alphaCurrent.statement.version,
    }, context())
    assert.equal((await eligibilityStore.read(actor(alice), context())).status, 'eligible')
    assert.equal((await eligibilityStore.read(actor(bob), context())).status, 'eligible')

    // Transient outage of qualAlphaId while qualBetaId remains valid -> Alpha sees market_unavailable, Beta unaffected;
    // Wait: now hide BOTH -> policy_unavailable and 'unavailable' (503 semantics) with zero mutation; recovery restores!
    await setup.db.execute(sql`delete from identity_qualifications where deployment_id = ${deploymentId} and id = ${qualAlphaId}`)
    assert.equal((await eligibilityStore.read(actor(alice), context())).status, 'market_unavailable')
    assert.equal((await eligibilityStore.read(actor(bob), context())).status, 'eligible')

    await setup.db.execute(sql`delete from identity_qualifications where deployment_id = ${deploymentId} and id = ${qualBetaId}`)
    assert.equal((await eligibilityStore.read(actor(bob), context())).status, 'policy_unavailable')
    await rejectsEligibility(eligibilityStore.withEligibleAccount(actor(bob), context(), async () => 'no'), 'unavailable')

    // Restore both readable current records -> Alice & Bob BOTH become eligible again without re-attestation!
    await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence) values
      ('test', ${deploymentId}, ${qualAlphaId}, ${JSON.stringify(qualAlpha1)}::jsonb),
      ('test', ${deploymentId}, ${qualBetaId}, ${JSON.stringify(qualBeta1)}::jsonb)`)
    assert.equal((await eligibilityStore.read(actor(alice), context())).status, 'eligible')
    assert.equal((await eligibilityStore.read(actor(bob), context())).status, 'eligible')

    // Authoritative revocation on qualAlphaId -> monotonic trigger blocks returning to 'current' or altering markets;
    // Protected guard returns durable 'market_unavailable' (not transient 'unavailable'), while Beta stays unaffected!
    await setup.db.execute(sql`update identity_qualifications
      set evidence = jsonb_set(evidence, '{status}', '"revoked"'::jsonb)
      where environment = 'test' and deployment_id = ${deploymentId} and id = ${qualAlphaId}`)
    await rejectsMessage(setup.db.execute(sql`update identity_qualifications
      set evidence = jsonb_set(evidence, '{status}', '"current"'::jsonb)
      where environment = 'test' and deployment_id = ${deploymentId} and id = ${qualAlphaId}`), /monotonic/i)
    await rejectsMessage(setup.db.execute(sql`update identity_qualifications
      set evidence = jsonb_set(evidence, '{markets}', '[]'::jsonb)
      where environment = 'test' and deployment_id = ${deploymentId} and id = ${qualAlphaId}`), /monotonic/i)
    assert.equal((await eligibilityStore.read(actor(alice), context())).status, 'market_unavailable')
    await rejectsEligibility(eligibilityStore.withEligibleAccount(actor(alice), context(), async () => 'no'), 'market_unavailable')
    assert.equal((await eligibilityStore.read(actor(bob), context())).status, 'eligible')

    // Even when ONLY Beta exists and Beta's qualification expires, guard still sees durable 'market_unavailable'!
    const qualExpiringId = 'qual-mkt-beta.exp'
    const expiresAtMs = Date.now() + 260
    const qualExpiring = eligibilityQualificationRecordFixture({
      id: qualExpiringId,
      expiresAtMs,
      source: 'local-publication',
      markets: [{ code: syntheticMarketB, minimumAgeYears: 21, statementVersion: 'synthetic-stmt-b.2', statementText: syntheticStatementTextB }],
    })
    await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
      values ('test', ${deploymentId}, ${qualExpiringId}, ${JSON.stringify(qualExpiring)}::jsonb)`)
    await runtimeGov.publishSettings(actor(publisher), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1,
        expectedActivePublication: await currentPub(),
        reason: 'Publish single expiring Beta market for lock-wait recheck test',
        changes: [{
          section: 'eligibility',
          values: {
            evidenceClass: 'self-attestation',
            defaultDecision: 'denied',
            markets: [{
              code: syntheticMarketB,
              minimumAgeYears: 21,
              statement: { version: 'synthetic-stmt-b.2', text: syntheticStatementTextB },
              qualification: qualExpiringId,
            }],
          },
        }],
      },
    })
    const snapExp = await pubStore.read()
    const betaExp = snapExp.eligibility!.markets[0]
    await eligibilityStore.attest(actor(carol), {
      requestId: randomUUID(),
      action: 'attest',
      market: syntheticMarketB,
      expectedMarketPolicyVersion: betaExp.policyVersion,
      expectedStatementVersion: betaExp.statement.version,
    }, context())

    // Simulate a protected operation that starts while valid, waits ~300ms inside the tx (past expiresAtMs), and writes to probeTable;
    // Boundary recheck BEFORE commit aborts and rolls back the protected resource write!
    await rejectsEligibility(eligibilityStore.withEligibleAccount(actor(carol), context(), async (tx, grant) => {
      await tx.execute(sql`insert into ${sql.identifier(probeTable)} (account_id, market) values (${grant.accountId}, ${grant.market})`)
      await delay(300)
      return 'should_rollback'
    }), 'market_unavailable')
    const { rows: probeRows } = await setup.db.execute<{ count: number }>(
      sql`select count(*)::int as count from ${sql.identifier(probeTable)} where account_id = ${carol.accountId}`,
    )
    assert.equal(probeRows[0].count, 0)
    await rejectsEligibility(eligibilityStore.withEligibleAccount(actor(carol), context(), async () => 'no'), 'market_unavailable')

    // Monotonic expiry check: cannot unset expiresAtMs after expiry
    await rejectsMessage(setup.db.execute(sql`update identity_qualifications
      set evidence = evidence - 'expiresAtMs'
      where environment = 'test' and deployment_id = ${deploymentId} and id = ${qualExpiringId}`), /monotonic/i)
  })

  await t.test('account-state invalidation, blocked/erased denial, restoration non-revival, concurrency, timeout and deadlock rollback', async () => {
    // Publish healthy Gamma market for final tests
    const snapNow = await setup.db.execute<{ id: string; version: number }>(sql`
      select p.id, p.version from active_config_publications a
      join config_publications p on p.environment = 'test' and p.id = a.publication_id
      where a.environment = 'test'
    `)
    const currentRef = { kind: 'published' as const, publication: snapNow.rows[0] }
    await runtimeGov.publishSettings(actor(publisher), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1,
        expectedActivePublication: currentRef,
        reason: 'Publish Gamma for concurrency and account-state tests',
        changes: [{
          section: 'eligibility',
          values: {
            evidenceClass: 'self-attestation',
            defaultDecision: 'denied',
            markets: [{
              code: syntheticMarketC,
              minimumAgeYears: 18,
              statement: { version: 'synthetic-stmt-c.1', text: syntheticStatementTextC },
              qualification: qualGammaId,
            }],
          },
        }],
      },
    })
    const snapGamma = await pubStore.read()
    const gammaEntry = snapGamma.eligibility!.markets[0]

    // Blocked, erased and identity-revoked accounts deny everywhere
    for (const deniedUser of [blocked, erased, revokedIdentity]) {
      await rejectsEligibility(eligibilityStore.read(actor(deniedUser), context()), 'access_denied')
      await rejectsEligibility(eligibilityStore.revoke(actor(deniedUser), { requestId: randomUUID(), action: 'revoke' }, context()), 'access_denied')
    }

    // Attest Alice on Gamma, then transition account state active -> blocked; trigger appends 'account-state' 'revoked'.
    // Restoring Alice back to active WITHOUT fresh attestation leaves her DENIED until fresh attest!
    await eligibilityStore.attest(actor(alice), {
      requestId: randomUUID(),
      action: 'attest',
      market: syntheticMarketC,
      expectedMarketPolicyVersion: gammaEntry.policyVersion,
      expectedStatementVersion: gammaEntry.statement.version,
    }, context())
    assert.equal((await eligibilityStore.read(actor(alice), context())).status, 'eligible')

    await setup.db.execute(sql`update accounts set state = 'blocked' where id = ${alice.accountId}`)
    const latestAfterBlock = await setup.db.execute<{ decision: string; origin: string; request_id: string | null }>(sql`
      select decision, origin, request_id from public.eligibility_events
      where account_id = ${alice.accountId} order by account_revision desc limit 1
    `)
    assert.deepEqual(latestAfterBlock.rows[0], { decision: 'revoked', origin: 'account-state', request_id: null })
    await rejectsEligibility(eligibilityStore.read(actor(alice), context()), 'access_denied')

    // Synthetic restoration to 'active': must NOT revive prior eligibility!
    await setup.db.execute(sql`update accounts set state = 'active' where id = ${alice.accountId}`)
    assert.equal((await eligibilityStore.read(actor(alice), context())).status, 'attestation_required')
    await rejectsEligibility(eligibilityStore.withEligibleAccount(actor(alice), context(), async () => 'no'), 'eligibility_required')

    // Identity revocation trigger appends 'account-state' revocation too
    const bobRevBefore = await setup.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.eligibility_events where account_id = ${bob.accountId}
    `)
    await setup.db.execute(sql`update auth_identities set revoked_at = now() where account_id = ${bob.accountId}`)
    const bobLatest = await setup.db.execute<{ decision: string; origin: string }>(sql`
      select decision, origin from public.eligibility_events
      where account_id = ${bob.accountId} order by account_revision desc limit 1
    `)
    assert.deepEqual(bobLatest.rows[0], { decision: 'revoked', origin: 'account-state' })
    const bobRevAfter = await setup.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.eligibility_events where account_id = ${bob.accountId}
    `)
    assert.equal(bobRevAfter.rows[0].count, bobRevBefore.rows[0].count + 1)

    // 8 concurrent mixed attest/revoke operations for Alice produce an unbroken sequential revision chain
    const beforeConcurrent = await setup.db.execute<{ max_rev: number }>(sql`
      select coalesce(max(account_revision), 0)::int as max_rev from public.eligibility_events where account_id = ${alice.accountId}
    `)
    const concurrentResults = await Promise.all(Array.from({ length: 8 }, (_, index) => index % 2 === 0
      ? eligibilityStore.attest(actor(alice), {
          requestId: randomUUID(),
          action: 'attest',
          market: syntheticMarketC,
          expectedMarketPolicyVersion: gammaEntry.policyVersion,
          expectedStatementVersion: gammaEntry.statement.version,
        }, context())
      : eligibilityStore.revoke(actor(alice), { requestId: randomUUID(), action: 'revoke' }, context())))
    assert.equal(concurrentResults.length, 8)
    const afterConcurrent = await setup.db.execute<{ account_revision: number }>(sql`
      select account_revision from public.eligibility_events
      where account_id = ${alice.accountId} and account_revision > ${beforeConcurrent.rows[0].max_rev}
      order by account_revision asc
    `)
    assert.deepEqual(afterConcurrent.rows.map((r) => r.account_revision),
      Array.from({ length: 8 }, (_, i) => beforeConcurrent.rows[0].max_rev + i + 1))

    // Already-expired deadline fails closed cleanly with unavailable and writes nothing
    await rejectsEligibility(eligibilityStore.attest({
      ...alice, deadline: Date.now() - 10, signal: AbortSignal.timeout(100),
    }, {
      requestId: randomUUID(),
      action: 'attest',
      market: syntheticMarketC,
      expectedMarketPolicyVersion: gammaEntry.policyVersion,
      expectedStatementVersion: gammaEntry.statement.version,
    }, { deadline: Date.now() - 10, signal: AbortSignal.timeout(100) }), 'unavailable')

    // Real PostgreSQL 40P01 deadlock inside protected operation transaction rolls back cleanly to EligibilityError('unavailable')
    const deadlockLockA = `deadlock:a:${suffix}`
    const deadlockLockB = `deadlock:b:${suffix}`
    await eligibilityStore.attest(actor(alice), {
      requestId: randomUUID(),
      action: 'attest',
      market: syntheticMarketC,
      expectedMarketPolicyVersion: gammaEntry.policyVersion,
      expectedStatementVersion: gammaEntry.statement.version,
    }, context())
    let aliceStage!: () => void
    let setupStage!: () => void
    const aliceReady = new Promise<void>((resolve) => { aliceStage = resolve })
    const setupReady = new Promise<void>((resolve) => { setupStage = resolve })
    const aliceDeadlockTx = eligibilityStore.withEligibleAccount(actor(alice), context(), async (tx, grant) => {
      await tx.execute(sql`insert into ${sql.identifier(probeTable)} (account_id, market) values (${grant.accountId}, 'DEADLOCK')`)
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${deadlockLockA}, 0))`)
      aliceStage()
      await setupReady
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${deadlockLockB}, 0))`)
      return 'done'
    })
    const contenderTx = setup.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${deadlockLockB}, 0))`)
      setupStage()
      await aliceReady
      await delay(100)
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${deadlockLockA}, 0))`)
    }).catch((err: unknown) => err)

    const [aliceResult] = await Promise.allSettled([aliceDeadlockTx, contenderTx])
    assert.equal(aliceResult.status, 'rejected')
    if (aliceResult.status !== 'rejected') assert.fail()
    assert.ok(aliceResult.reason instanceof EligibilityError && aliceResult.reason.status === 'unavailable')
    const { rows: deadlockProbe } = await setup.db.execute<{ count: number }>(
      sql`select count(*)::int as count from ${sql.identifier(probeTable)} where market = 'DEADLOCK'`,
    )
    assert.equal(deadlockProbe[0].count, 0)
  })
})
