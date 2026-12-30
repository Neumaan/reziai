import { randomUUID } from 'node:crypto'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { sql } from 'drizzle-orm'
import { connectDatabase } from '../src/client.ts'
import { migrateDatabase } from '../src/migrate.ts'
import { settings } from './settings.ts'

const groups = ['bootstrap', 'governance', 'authority', 'identity', 'privacy', 'eligibility', 'policy', 'commerce'] as const
type Group = typeof groups[number]

export function commerceDisposableFixture(t: TestContext, prefix: string, isolatePasswords = false) {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const database = `resume_${prefix}_${suffix}`
  const migrationOwner = `${prefix}_owner_${suffix}`
  const deploymentId = `srv-${prefix}.${suffix}`
  const logins = Object.fromEntries(groups.map((group) => [group, `${prefix}_${group}_${suffix}`])) as Record<Group, string>
  const adminUrl = new URL(settings.connectionUrl)
  adminUrl.pathname = '/postgres'
  adminUrl.searchParams.set('application_name', database)
  const fixtureUrl = new URL(settings.connectionUrl)
  fixtureUrl.pathname = `/${database}`
  const cluster = connectDatabase({ ...settings, connectionUrl: adminUrl.href })
  const closers: Array<() => Promise<unknown>> = []
  const roles: string[] = []
  let databaseCreated = false

  t.after(async () => {
    const failures: unknown[] = []
    const attempt = async (description: string, release: () => Promise<unknown>) => {
      try {
        await release()
      } catch (cause) {
        failures.push(new Error(description, { cause }))
      }
    }
    for (const close of closers.reverse()) await attempt('Close fixture connection', close)
    if (databaseCreated) {
      await attempt(`Confirm fixture connections closed for ${database}`, async () => {
        // pg Pool.end() may finish before the server observes the socket closing.
        const deadline = Date.now() + settings.timeoutMs
        do {
          const { rows } = await cluster.db.execute(sql`select pid from pg_stat_activity where datname = ${database}`)
          if (!rows.length) return
          await delay(10)
        } while (Date.now() < deadline)
        throw new Error('Fixture database still has open backend connections')
      })
      await attempt(`Drop fixture database ${database}`,
        () => cluster.db.execute(sql`drop database ${sql.identifier(database)} with (force)`))
    }
    for (const role of roles.reverse()) {
      await attempt(`Drop fixture role ${role}`, () => cluster.db.execute(sql`drop role ${sql.identifier(role)}`))
    }
    await attempt('Close fixture cluster pool', cluster.close)
    if (failures.length) throw new AggregateError(failures, 'Commerce fixture teardown failed')
  })

  const passwords = new Map<string, string>()
  function roleUrl(login: string) {
    const url = new URL(fixtureUrl)
    url.username = login
    url.password = passwords.get(login) ?? 'fixture-runtime'
    return url.href
  }

  async function createLogin(login: string, role: string) {
    const password = isolatePasswords ? randomUUID() : 'fixture-runtime'
    passwords.set(login, password)
    await cluster.db.execute(sql`create role ${sql.identifier(login)} login password ${sql.raw("'" + password + "'")}
      in role ${sql.identifier(role)}`)
    roles.push(login)
  }

  async function provision() {
    // Serialize only creation of the shared NOLOGIN fixture groups across test processes.
    await cluster.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('commerce-store-fixture-groups'))`)
      for (const role of ['resume_governance_publish', 'resume_provider_verifier', ...groups.map(groupRole)]) {
        const { rows } = await tx.execute(sql`select from pg_roles where rolname = ${role}`)
        if (!rows.length) await tx.execute(sql`create role ${sql.identifier(role)} nologin noinherit`)
      }
    })
    for (const group of groups) {
      await createLogin(logins[group], groupRole(group))
      if (group === 'governance') {
        await cluster.db.execute(sql`grant resume_governance_publish to ${sql.identifier(logins.governance)}`)
      }
    }
    await cluster.db.execute(sql`create role ${sql.identifier(migrationOwner)}
      login password 'fixture-runtime' nosuperuser nobypassrls in role pg_read_all_stats`)
    roles.push(migrationOwner)
    await cluster.db.execute(sql`create database ${sql.identifier(database)} owner ${sql.identifier(migrationOwner)}`)
    databaseCreated = true
    return { ...settings, connectionUrl: roleUrl(migrationOwner) }
  }

  async function setup(migrate = migrateDatabase) {
    const ownerSettings = await provision()
    await migrate(ownerSettings)
    const owner = connectDatabase(ownerSettings)
    closers.push(owner.close)
    return owner
  }

  return { suffix, database, migrationOwner, cluster, deploymentId, logins, closers, roleUrl, createLogin, provision, setup }
}

function groupRole(group: Group) {
  if (group === 'bootstrap' || group === 'authority') return `resume_governance_${group}`
  return `resume_${group}_runtime`
}
