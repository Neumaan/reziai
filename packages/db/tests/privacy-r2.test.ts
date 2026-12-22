import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { sql } from 'drizzle-orm'
import { connectDatabase } from '../src/client.ts'
import { migrateDatabase } from '../src/migrate.ts'
import { PrivacyError, ProtectedDomainError, transactPrivacy } from '../src/privacy.ts'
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

const rejectsUnavailable = (promise: Promise<unknown>) =>
  assert.rejects(promise, (error) => error instanceof PrivacyError && error.status === 'unavailable')

test('R-2 privacy transaction preserves typed domain errors with PG rollback and fails closed on infra, commit, abort and deadline failures', async (t) => {
  await migrateDatabase(settings)
  const setup = connectDatabase(settings)
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const runtimeRole = `tpr2_runtime_${suffix}`
  const probeTable = `privacy_r2_probe_${suffix}`
  const deferredRefTable = `privacy_r2_ref_${suffix}`
  const deferredChildTable = `privacy_r2_child_${suffix}`
  const connections: ReturnType<typeof connectDatabase>[] = []

  const runtimeUrl = new URL(settings.connectionUrl)
  runtimeUrl.username = runtimeRole
  runtimeUrl.password = 'fixture-runtime'
  const runtime = connectDatabase({ ...settings, connectionUrl: runtimeUrl.href })
  connections.push(runtime)

  await setup.db.execute(sql`create role ${sql.identifier(runtimeRole)} login password 'fixture-runtime' in role resume_privacy_runtime`)
  await setup.db.execute(sql`create table ${sql.identifier(probeTable)} (
    id uuid primary key default gen_random_uuid(),
    note text not null
  )`)
  await setup.db.execute(sql`create table ${sql.identifier(deferredRefTable)} (id int primary key)`)
  await setup.db.execute(sql`create table ${sql.identifier(deferredChildTable)} (
    id uuid primary key default gen_random_uuid(),
    note text not null,
    ref_id int not null references ${sql.identifier(deferredRefTable)}(id) deferrable initially deferred
  )`)
  await setup.db.execute(sql`grant select, insert on ${sql.identifier(probeTable)},
    ${sql.identifier(deferredChildTable)} to resume_privacy_runtime`)

  t.after(async () => {
    await Promise.all(connections.map((connection) => connection.close()))
    try {
      await setup.db.execute(sql`drop table if exists ${sql.identifier(deferredChildTable)}`)
      await setup.db.execute(sql`drop table if exists ${sql.identifier(deferredRefTable)}`)
      await setup.db.execute(sql`drop table if exists ${sql.identifier(probeTable)}`)
      await setup.db.execute(sql`drop role if exists ${sql.identifier(runtimeRole)}`)
    } finally {
      await setup.close()
    }
  })

  async function probeCount() {
    const { rows } = await setup.db.execute<{ count: number }>(sql`
      select count(*)::int as count from ${sql.identifier(probeTable)}
    `)
    return rows[0]!.count
  }

  // 1. ProtectedDomainError rolls back writes and preserves code/status/httpStatus.
  await assert.rejects(
    transactPrivacy(runtime.db, context(), async (tx) => {
      await tx.execute(sql`insert into ${sql.identifier(probeTable)} (note) values ('domain-rollback')`)
      throw new ProtectedDomainError('conflict', 'consent_locked')
    }),
    (error: unknown) => error instanceof ProtectedDomainError &&
      error.kind === 'conflict' && error.status === 'consent_locked' && error.httpStatus === 409,
  )
  assert.equal(await probeCount(), 0)

  // 2. Custom non-infrastructure domain error with predicate preserves original error and rolls back.
  const custom = new CustomBusinessError('consent_version_conflict', 422)
  await assert.rejects(
    transactPrivacy(runtime.db, context(), async (tx) => {
      await tx.execute(sql`insert into ${sql.identifier(probeTable)} (note) values ('custom-rollback')`)
      throw custom
    }, (error) => error instanceof CustomBusinessError),
    (error: unknown) => error === custom,
  )
  assert.equal(await probeCount(), 0)

  // 3. Non-object throws and unexpected raw errors fail closed to unavailable without detail leakage.
  await rejectsUnavailable(transactPrivacy(runtime.db, context(), async (tx) => {
    await tx.execute(sql`insert into ${sql.identifier(probeTable)} (note) values ('non-object')`)
    throw 'string-failure'
  }, () => true))
  assert.equal(await probeCount(), 0)

  await rejectsUnavailable(transactPrivacy(runtime.db, context(), async (tx) => {
    await tx.execute(sql`insert into ${sql.identifier(probeTable)} (note) values ('raw-error')`)
    throw new Error('postgres://dbuser:top_secret_pw@127.0.0.1:5432/prod')
  }))
  assert.equal(await probeCount(), 0)

  // 4. Infrastructure PG errors never invoke the domain predicate and roll back.
  let predicateCalls = 0
  await rejectsUnavailable(transactPrivacy(runtime.db, context(), async (tx) => {
    await tx.execute(sql`insert into ${sql.identifier(probeTable)} (note) values ('pg-error')`)
    await tx.execute(sql`select * from ${sql.identifier(`missing_privacy_table_${suffix}`)}`)
  }, () => {
    predicateCalls++
    return true
  }))
  assert.equal(predicateCalls, 0)
  assert.equal(await probeCount(), 0)

  // 5. Deferred FK commit failure maps to unavailable and rolls back all writes.
  await rejectsUnavailable(transactPrivacy(runtime.db, context(), async (tx) => {
    await tx.execute(sql`insert into ${sql.identifier(probeTable)} (note) values ('deferred-rollback')`)
    await tx.execute(sql`insert into ${sql.identifier(deferredChildTable)} (note, ref_id) values ('deferred', 999999)`)
  }))
  assert.equal(await probeCount(), 0)

  // 6. Aborting during a protected transaction overrides even a domain error and rolls back.
  const controller = new AbortController()
  await rejectsUnavailable(transactPrivacy(runtime.db, { deadline: Date.now() + 5_000, signal: controller.signal }, async (tx) => {
    await tx.execute(sql`insert into ${sql.identifier(probeTable)} (note) values ('aborted')`)
    controller.abort()
    throw new ProtectedDomainError('conflict', 'aborted_conflict')
  }))
  assert.equal(await probeCount(), 0)

  // 7. Deadline expiry after writes maps to unavailable and rolls back.
  await rejectsUnavailable(transactPrivacy(runtime.db, { deadline: Date.now() + 150, signal: AbortSignal.timeout(5_000) }, async (tx) => {
    await tx.execute(sql`insert into ${sql.identifier(probeTable)} (note) values ('deadline')`)
    await delay(200)
    return 'too-late'
  }))
  assert.equal(await probeCount(), 0)

  // 8. Legitimate work commits normally.
  const committed = await transactPrivacy(runtime.db, context(), async (tx) => {
    await tx.execute(sql`insert into ${sql.identifier(probeTable)} (note) values ('committed')`)
    return 'ok'
  })
  assert.equal(committed, 'ok')
  assert.equal(await probeCount(), 1)
})
