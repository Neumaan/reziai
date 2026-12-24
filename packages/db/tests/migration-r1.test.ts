import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { connectDatabase } from '../src/client.ts'
import { migrateDatabase } from '../src/migrate.ts'
import { accounts, authIdentities } from '../src/schema.ts'
import { settings } from './settings.ts'

const requiredR1Indexes = [
  'consent_events_prior_idx',
  'eligibility_events_prior_idx',
  'eligibility_events_publication_idx',
  'operator_actions_actor_idx',
  'privileged_roles_account_idx',
  'policy_acceptance_events_catalog_idx',
  'policy_bundle_snapshots_catalog_idx',
] as const

async function verifySchemaInvariants(databaseUrl: string) {
  const conn = connectDatabase({ ...settings, connectionUrl: databaseUrl })
  try {
    const { rows: migRows } = await conn.db.execute<{ count: number }>(
      sql`select count(*)::int as count from drizzle.__drizzle_migrations`,
    )
    assert.equal(migRows[0].count, 12)

    const { rows: idxRows } = await conn.db.execute<{ indexname: string }>(sql`
      select indexname from pg_indexes
      where schemaname = 'public' and indexname in (${sql.join(requiredR1Indexes.map((n) => sql`${n}`), sql`, `)})
    `)
    assert.deepEqual(idxRows.map((r) => r.indexname).sort(), [...requiredR1Indexes].sort())

    const { rows: fnRows } = await conn.db.execute<{
      nspname: string; proname: string; public_exec: boolean; proconfig: string[] | null
    }>(sql`
      select n.nspname, p.proname,
        has_function_privilege('public', p.oid, 'EXECUTE') as public_exec,
        p.proconfig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('identity_access', 'governance_access', 'privacy_access', 'eligibility_access', 'policy_access', 'commerce_access')
      order by 1, 2
    `)
    assert.ok(fnRows.length >= 30)
    for (const fn of fnRows) {
      assert.equal(fn.public_exec, false, `PUBLIC execute must be revoked on ${fn.nspname}.${fn.proname}`)
      assert.ok(
        fn.proconfig?.some((c) => c.includes('search_path=pg_catalog, pg_temp')),
        `Locked search_path required for ${fn.nspname}.${fn.proname}`,
      )
    }

    const { rows: rlsRows } = await conn.db.execute<{ tablename: string; rowsecurity: boolean }>(sql`
      select tablename, rowsecurity from pg_tables
      where schemaname = 'public' and tablename in (
        'accounts', 'auth_identities', 'consent_events', 'eligibility_events', 'policy_acceptance_events'
      )
    `)
    assert.equal(rlsRows.length, 5)
    assert.ok(rlsRows.every((r) => r.rowsecurity))
  } finally {
    await conn.close()
  }
}

test('fresh 0000..0011 installation and populated upgrades preserve data, triggers, RLS, indexes and function hardening', async () => {
  const setup = connectDatabase(settings)
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const freshDb = `resume_r1_fresh_${suffix}`
  const upgradeDb = `resume_r1_upgrade_${suffix}`
  const tempMigrations = join(tmpdir(), `rezi-r1-mig-${suffix}`)
  const sourceMigrations = fileURLToPath(new URL('../migrations/', import.meta.url))
  const urlFor = (dbName: string) => {
    const u = new URL(settings.connectionUrl)
    u.pathname = `/${dbName}`
    return { ...settings, connectionUrl: u.href }
  }

  await setup.db.execute(sql`create database ${sql.identifier(freshDb)}`)
  await setup.db.execute(sql`create database ${sql.identifier(upgradeDb)}`)
  try {
    // 1. Fresh install + idempotent replay
    const freshSettings = urlFor(freshDb)
    await migrateDatabase(freshSettings)
    await migrateDatabase(freshSettings)
    await verifySchemaInvariants(freshSettings.connectionUrl)

    // 2. Populated 0006 -> 0007 upgrade preserving consent & eligibility events
    await mkdir(join(tempMigrations, 'meta'), { recursive: true })
    const journal = JSON.parse(await readFile(join(sourceMigrations, 'meta', '_journal.json'), 'utf8')) as {
      version: string; dialect: string; entries: Array<{ idx: number; tag: string }>
    }
    for (const entry of journal.entries.filter((entry) => entry.idx <= 10)) {
      await cp(join(sourceMigrations, `${entry.tag}.sql`), join(tempMigrations, `${entry.tag}.sql`))
    }
    const selectMigrations = (lastMigration: number) => writeFile(join(tempMigrations, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.filter((entry) => entry.idx <= lastMigration) }, null, 2))
    await selectMigrations(6)

    const upgradeSettings = urlFor(upgradeDb)
    const pre = connectDatabase(upgradeSettings)
    let accountId: string
    const reqConsent = randomUUID()
    const reqElig = randomUUID()
    const digest = 'a'.repeat(64)
    try {
      await migrate(pre.db, { migrationsFolder: tempMigrations })
      const [acc] = await pre.db.insert(accounts).values({ state: 'active' }).returning({ id: accounts.id })
      accountId = acc.id
      await pre.db.insert(authIdentities).values({
        accountId, provider: 'clerk', issuer: 'https://r1.clerk.accounts.dev', subject: `sub_${suffix}`,
      })
      await pre.db.execute(sql`
        insert into consent_events (account_id, purpose, decision, policy_version, request_id, request_digest, account_revision)
        values (${accountId}, 'optional-analytics', 'withdrawn', null, ${reqConsent}, ${digest}, 1)
      `)
      await pre.db.execute(sql`
        insert into eligibility_events (account_id, decision, origin, request_id, request_digest, account_revision)
        values (${accountId}, 'revoked', 'candidate', ${reqElig}, ${digest}, 1)
      `)
      await selectMigrations(10)
      await migrate(pre.db, { migrationsFolder: tempMigrations })
      const { rows } = await pre.db.execute<{ count: number }>(sql`
        select count(*)::int as count from drizzle.__drizzle_migrations
      `)
      assert.equal(rows[0].count, 11)
    } finally {
      await pre.close()
    }

    await migrateDatabase(upgradeSettings)
    await migrateDatabase(upgradeSettings)
    await verifySchemaInvariants(upgradeSettings.connectionUrl)

    const post = connectDatabase(upgradeSettings)
    try {
      const { rows: consentRows } = await post.db.execute<{ count: number }>(
        sql`select count(*)::int as count from public.consent_events where account_id = ${accountId}`,
      )
      assert.equal(consentRows[0].count, 1)
      const { rows: eligRows } = await post.db.execute<{ count: number }>(
        sql`select count(*)::int as count from public.eligibility_events where account_id = ${accountId}`,
      )
      assert.equal(eligRows[0].count, 1)

      // Append-only triggers remain active after 0007
      const isAppendOnlyError = (error: unknown) =>
        error instanceof Error &&
        error.cause instanceof Error &&
        (error.cause as { code?: string }).code === '42501' &&
        /append-only/i.test(error.cause.message)
      await assert.rejects(
        post.db.execute(sql`delete from public.consent_events where account_id = ${accountId}`),
        isAppendOnlyError,
      )
      await assert.rejects(
        post.db.execute(sql`delete from public.eligibility_events where account_id = ${accountId}`),
        isAppendOnlyError,
      )
    } finally {
      await post.close()
    }
  } finally {
    await rm(tempMigrations, { recursive: true, force: true })
    await setup.db.execute(sql`drop database if exists ${sql.identifier(freshDb)} with (force)`)
    await setup.db.execute(sql`drop database if exists ${sql.identifier(upgradeDb)} with (force)`)
    await setup.close()
  }
})
