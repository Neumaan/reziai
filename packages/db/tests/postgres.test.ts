import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readDatabaseDeployment } from '@resume-studio/config/deployment'
import { connectDatabase } from '../src/client.ts'
import { migrateDatabase } from '../src/migrate.ts'
import { accounts, authIdentities } from '../src/schema.ts'

import { settings } from './settings.ts'

test('replays the identity migration and rejects a duplicate live or revoked provider identity', async (t) => {
  await migrateDatabase(settings)
  await migrateDatabase(settings)
  const database = connectDatabase(settings)
  t.after(() => database.close())
  await database.checkReadiness()

  const rollback = new Error('rollback test data')
  await assert.rejects(database.db.transaction(async (transaction) => {
    const [first, second] = await transaction.insert(accounts).values([{}, {}]).returning()
    assert.notEqual(first.id, second.id)
    const identity = { provider: 'clerk', issuer: 'https://identity.example.test', subject: 'fixture' }
    await transaction.insert(authIdentities).values({ ...identity, accountId: first.id, revokedAt: new Date() })
    await assert.rejects(
      transaction.transaction((savepoint) => savepoint.insert(authIdentities).values({ ...identity, accountId: second.id })),
      (error) => error instanceof Error && (error.cause as { code?: string } | undefined)?.code === '23505',
    )
    await assert.rejects(
      transaction.transaction((savepoint) => savepoint.insert(accounts).values({ state: 'erased' })),
      (error) => error instanceof Error && (error.cause as { code?: string } | undefined)?.code === '23514',
    )
    throw rollback
  }), (error) => error === rollback)
})

test('provisions one stable identity under concurrency and isolates pooled requests as a restricted login', async (t) => {
  await migrateDatabase(settings)
  const owner = connectDatabase(settings)
  t.after(() => owner.close())
  const { sql } = await import('drizzle-orm')
  const { createIdentityStore } = await import('../src/identity.ts')
  const fixture = sql.identifier('resume_identity_fixture')
  await owner.db.execute(sql`create role ${fixture} login password 'fixture-runtime' in role resume_identity_runtime`)
  await owner.db.execute(sql`create table identity_scope_fixture (
    account_id uuid primary key references accounts(id), note text not null
  )`)
  t.after(async () => {
    const cleanup = connectDatabase(settings)
    try {
      await cleanup.db.execute(sql`drop table identity_scope_fixture`)
      await cleanup.db.execute(sql`drop role ${fixture}`)
    } finally { await cleanup.close() }
  })
  await owner.db.execute(sql`alter table identity_scope_fixture enable row level security`)
  await owner.db.execute(sql`create policy owned_fixture on identity_scope_fixture to resume_identity_runtime
    using (account_id = identity_access.current_account_id())
    with check (account_id = identity_access.current_account_id())`)
  await owner.db.execute(sql`grant select, insert, update, delete on identity_scope_fixture to resume_identity_runtime`)
  const url = new URL(settings.connectionUrl)
  url.username = 'resume_identity_fixture'
  url.password = 'fixture-runtime'
  const runtime = connectDatabase(readDatabaseDeployment({ APP_ENVIRONMENT: 'test', DATABASE_URL: url.href }))
  t.after(() => runtime.close())

  const store = createIdentityStore(runtime.db)
  await store.checkReadiness()
  await assert.rejects(createIdentityStore(owner.db).checkReadiness(), /role unavailable or overprivileged/)
  const context = () => ({ deadline: Date.now() + 5000, signal: AbortSignal.timeout(5000) })
  const first = { provider: 'clerk', issuer: 'https://fixture.clerk.accounts.dev', subject: 'user_first' } as const
  const second = { ...first, subject: 'user_second' }
  const deleted = { ...first, subject: 'user_deleted' }
  assert.deepEqual(await store.resolve(first, context()), { status: 'setup_required' })
  const prior = await owner.db.execute<{ count: number }>(sql`select count(*)::int as count from accounts`)
  const simultaneous = await Promise.all(Array.from({ length: 8 }, () => store.provision(first, context())))
  const winner = simultaneous[0]
  assert.equal(winner.status, 'verified')
  assert.ok(simultaneous.every((result) => JSON.stringify(result) === JSON.stringify(winner)))
  assert.deepEqual(await store.provision(first, context()), winner)
  const after = await owner.db.execute<{ count: number }>(sql`select count(*)::int as count from accounts`)
  assert.equal(after.rows[0].count, prior.rows[0].count + 1)

  const other = await store.provision(second, context())
  const erased = await store.provision(deleted, context())
  assert.equal(other.status, 'verified')
  assert.equal(erased.status, 'verified')
  if (winner.status !== 'verified' || other.status !== 'verified' || erased.status !== 'verified') assert.fail()
  assert.notEqual(winner.accountId, other.accountId)
  assert.equal((await runtime.db.execute(sql`select id from accounts`)).rows.length, 0)
  await assert.rejects(runtime.db.execute(sql`select * from auth_identities`), /query/)
  await assert.rejects(runtime.db.execute(sql`delete from accounts`), /query/)
  await store.withAccount({ identity: first, accountId: winner.accountId }, context(), async (tx) => {
    const rows = await tx.execute(sql`select id from accounts`)
    assert.deepEqual(rows.rows, [{ id: winner.accountId }])
    await tx.execute(sql`insert into identity_scope_fixture values (${winner.accountId}, 'first')`)
  }, true)
  await store.withAccount({ identity: second, accountId: other.accountId }, context(), async (tx) => {
    const rows = await tx.execute(sql`select id from accounts`)
    assert.deepEqual(rows.rows, [{ id: other.accountId }])
    assert.equal((await tx.execute(sql`select * from identity_scope_fixture`)).rows.length, 0)
    assert.equal((await tx.execute(sql`update identity_scope_fixture set note = 'changed'`)).rowCount, 0)
    assert.equal((await tx.execute(sql`delete from identity_scope_fixture`)).rowCount, 0)
  }, true)
  assert.equal((await runtime.db.execute(sql`select * from identity_scope_fixture`)).rows.length, 0)
  await assert.rejects(store.withAccount({ identity: second, accountId: winner.accountId }, context(), async () => {
    assert.fail('foreign scope')
  }, true), /denied/)

  await owner.db.update(authIdentities).set({ revokedAt: new Date() }).where(sql`subject = ${first.subject}`)
  await owner.db.update(accounts).set({ state: 'blocked' }).where(sql`id = ${other.accountId}`)
  await owner.db.update(accounts).set({ state: 'erased', deletedAt: new Date() }).where(sql`id = ${erased.accountId}`)
  try {
    assert.deepEqual(await store.resolve(first, context()), { status: 'access_denied' })
    assert.deepEqual(await store.provision(first, context()), { status: 'access_denied' })
    assert.deepEqual(await store.resolve(second, context()), { status: 'access_denied' })
    assert.deepEqual(await store.resolve(deleted, context()), { status: 'access_denied' })
  } finally {
    await owner.db.transaction(async (tx) => {
      await tx.execute(sql`alter table public.eligibility_events disable trigger eligibility_events_no_update_delete`)
      try {
        await tx.execute(sql`delete from public.eligibility_events where account_id in (${winner.accountId}, ${other.accountId}, ${erased.accountId})`)
      } finally {
        await tx.execute(sql`alter table public.eligibility_events enable trigger eligibility_events_no_update_delete`)
      }
      await tx.delete(authIdentities).where(sql`issuer = ${first.issuer}`)
      await tx.execute(sql`delete from identity_scope_fixture`)
      await tx.delete(accounts).where(sql`id in (${winner.accountId}, ${other.accountId}, ${erased.accountId})`)
    })
  }
})
