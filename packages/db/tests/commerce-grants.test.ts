import { provisionDodoBinding } from './provider-fixture.ts'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { commercePolicySchema, commerceRouteApprovalDigest, commerceRouteSchema, commerceTransitionDigest } from '@resume-studio/config/commerce-route'
import type { CommercePolicy, CommerceRoute } from '@resume-studio/config/commerce-route'
import { readCommerceCredentials } from '@resume-studio/config/commerce-deployment'
import { Client as PgClient } from 'pg'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { deployment } from '../../auth/tests/fixtures.ts'
import { eligibilityPolicyFixture, eligibilityQualificationsFixture, syntheticMarketA, syntheticMarketB } from '../../config/tests/eligibility-fixture.ts'
import { legalDraftFixture, legalPolicyFixture, legalQualificationFixture } from '../../config/tests/legal-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../config/tests/privacy-fixture.ts'
import { connectDatabase } from '../src/client.ts'
import { createGovernanceAuthorityConnection, createPublicationGovernance, GovernanceError } from '../src/governance.ts'
import { bindGovernanceLogins } from './governance-command-fixture.ts'
import { migrateDatabase } from '../src/migrate.ts'
import { migrateThrough0013 } from './commerce-baseline-migrations.ts'
import {
  accounts, authIdentities, paymentMerchantAccounts, sellerProfiles, settlementRouteVersions,
} from '../src/schema.ts'
import { settings } from './settings.ts'
import { bootstrapCommerceDevelopment } from './commerce-development-fixture.ts'
import { commitCommerceWitnessPayment, installCommerceSettlementFixture } from './commerce-settlement-fixture.ts'
import { COMMERCE_TEST_CLOCK_GUC, installCommerceClockSeam } from './commerce-clock-seam.ts'

function pgCode(error: unknown) {
  let current = error as { code?: unknown; cause?: unknown } | undefined
  while (current) {
    if (typeof current.code === 'string') return current.code
    current = current.cause as { code?: unknown; cause?: unknown } | undefined
  }
  return undefined
}

function pgMessage(error: unknown) {
  const parts: string[] = []
  let current = error as { message?: unknown; cause?: unknown } | undefined
  while (current) {
    if (typeof current.message === 'string') parts.push(current.message)
    current = current.cause as { message?: unknown; cause?: unknown } | undefined
  }
  return parts.join(' ')
}

function latch<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

const context = (timeoutMs = 8_000) => ({ deadline: Date.now() + timeoutMs, signal: AbortSignal.timeout(timeoutMs) })
const assertGovernance = (promise: Promise<unknown>, status: string) =>
  assert.rejects(promise, (error: unknown) => error instanceof GovernanceError && error.status === status)

const commerceEntryPoints = [
  'commerce_access.resolve_catalog_price(public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, char, uuid)',
  'commerce_access.admit_checkout(public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, uuid, uuid, uuid, uuid, bigint, char, timestamptz)',
  'commerce_access.effective_pass(public.governance_environment, text, text, text, uuid)',
  'commerce_access.read_pass_status(public.governance_environment, text, text, text, uuid)',
  'commerce_access.activate_pass(public.governance_environment, uuid)',
  'commerce_access.revoke_pass(public.governance_environment, text, uuid, uuid, uuid, text)',
  'commerce_access.restore_pass(public.governance_environment, text, uuid, uuid, uuid, uuid)',
] as const

const privateReaders = [
  'commerce_access.is_authorized_deployment(public.governance_environment, text)',
  'commerce_access.activation_settlement(public.governance_environment, uuid)',
  'commerce_access.activation_controls_allow(public.governance_environment, uuid)',
] as const

test('commerce migrations replay from fresh and populated 0011 databases with restricted commerce access intact', async (t) => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const database = `resume_grants_${suffix}`
  const upgradeDb = `resume_grants_upg_${suffix}`
  const restrictedOwner = `r_${suffix}`
  const restrictedDb = `resume_grants_ro_${suffix}`
  const upgradeRestrictedDb = `resume_grants_ro_upg_${suffix}`
  const adminUrl = new URL(settings.connectionUrl)
  adminUrl.pathname = '/postgres'
  const cluster = connectDatabase({ ...settings, connectionUrl: adminUrl.href })
  const fixtureUrl = new URL(settings.connectionUrl)
  fixtureUrl.pathname = `/${database}`
  const fixtureSettings = { ...settings, connectionUrl: fixtureUrl.href }
  const logins = {
    governance: `g_${suffix}`, commerce: `c_${suffix}`, policy: `p_${suffix}`, eligibility: `e_${suffix}`,
  }
  const closers: (() => Promise<unknown>)[] = []
  t.after(async () => {
    await Promise.allSettled(closers.map((close) => close()))
    try {
      await cluster.db.execute(sql`drop database if exists ${sql.identifier(database)} with (force)`)
      await cluster.db.execute(sql`drop database if exists ${sql.identifier(upgradeDb)} with (force)`)
      await cluster.db.execute(sql`drop database if exists ${sql.identifier(restrictedDb)} with (force)`)
      await cluster.db.execute(sql`drop database if exists ${sql.identifier(upgradeRestrictedDb)} with (force)`)
      await cluster.db.execute(sql`drop role if exists ${sql.identifier(restrictedOwner)}`)
      for (const login of Object.values(logins)) await cluster.db.execute(sql`drop role if exists ${sql.identifier(login)}`)
    } finally {
      await cluster.close()
    }
  })

  // 1. Fresh 0000..0013 installation plus idempotent migrator replay.
  await cluster.db.execute(sql`create database ${sql.identifier(database)}`)
  await migrateDatabase(fixtureSettings)
  await migrateDatabase(fixtureSettings)
  const admin = connectDatabase(fixtureSettings)
  closers.push(admin.close)
  for (const [group, role] of Object.entries(logins) as [keyof typeof logins, string][]) {
    const target = group === 'governance' ? 'resume_governance_runtime'
      : group === 'commerce' ? 'resume_commerce_runtime'
        : group === 'policy' ? 'resume_policy_runtime' : 'resume_eligibility_runtime'
    await admin.db.execute(sql`create role ${sql.identifier(role)} login password 'fixture-runtime' in role ${sql.identifier(target)}`)
  }
  function connect(group: keyof typeof logins) {
    const url = new URL(fixtureUrl)
    url.username = logins[group]
    url.password = 'fixture-runtime'
    const pool = connectDatabase({ ...settings, connectionUrl: url.href })
    closers.push(pool.close)
    return pool.db
  }
  const governanceDb = connect('governance')
  const commerceDb = connect('commerce')
  const policyDb = connect('policy')
  const eligibilityDb = connect('eligibility')

  const { rows: migrationRows } = await admin.db.execute<{ count: number }>(sql`
    select count(*)::int as count from drizzle.__drizzle_migrations
  `)
  assert.equal(migrationRows[0].count, 17)
  const { rows: extensionRows } = await admin.db.execute<{ extname: string }>(sql`
    select extname from pg_extension where extname = 'btree_gist'
  `)
  assert.equal(extensionRows.length, 1)
  const { rows: exclusionRows } = await admin.db.execute<{ conname: string }>(sql`
    select conname from pg_constraint
    where conrelid = 'public.access_grants'::regclass and contype = 'x'
  `)
  assert.equal(exclusionRows[0].conname, 'access_grants_no_overlapping_active_windows')
  const { rows: tableRows } = await admin.db.execute<{ relname: string }>(sql`
    select relname from pg_class where relnamespace = 'public'::regnamespace and relname in
      ('catalog_prices', 'checkouts', 'payments', 'access_grants', 'access_grant_events')
    order by relname
  `)
  assert.deepEqual(tableRows.map(({ relname }) => relname), ['access_grant_events', 'access_grants', 'catalog_prices', 'checkouts', 'payments'])
  const { rows: triggerRows } = await admin.db.execute<{ tgname: string }>(sql`
    select tgname from pg_trigger where tgrelid in (
      'public.catalog_prices'::regclass, 'public.checkouts'::regclass, 'public.payments'::regclass,
      'public.access_grants'::regclass, 'public.access_grant_events'::regclass)
      and not tgisinternal order by tgname
  `)
  const triggerNames = new Set(triggerRows.map(({ tgname }) => tgname))
  for (const expected of [
    'catalog_prices_no_update_delete', 'catalog_prices_no_truncate', 'catalog_prices_verified_route',
    'checkouts_guarded_pins', 'checkouts_no_truncate', 'payments_no_delete', 'payments_no_truncate',
    'access_grants_guarded_lifecycle', 'access_grants_no_truncate',
    'access_grant_events_append_only', 'access_grant_events_no_truncate',
  ]) {
    assert.ok(triggerNames.has(expected), `missing trigger ${expected}`)
  }

  // 2. Role isolation: zero direct table privileges and zero policy_access privileges for the
  // commerce role, EXECUTE on the restricted entry points and denial on the private readers.
  const { rows: privilegeRows } = await admin.db.execute<{ restricted: boolean }>(sql`
    select (select not exists (
        select from pg_class where relnamespace = 'public'::regnamespace
          and has_table_privilege(${logins.commerce}::name, oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
      )
      and not has_schema_privilege(${logins.commerce}::name, 'policy_access', 'USAGE')
      and not has_schema_privilege(${logins.commerce}::name, 'policy_access', 'CREATE')
      and (
        select count(*) = 0 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'policy_access'
          and has_function_privilege(${logins.commerce}::name, p.oid::regprocedure::text, 'EXECUTE')
      )
      and (
        select count(*) = 0 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'commerce_access' and p.proname in
          ('is_authorized_deployment', 'activation_settlement', 'activation_controls_allow')
          and has_function_privilege(${logins.commerce}::name, p.oid::regprocedure::text, 'EXECUTE')
      )) as restricted
  `)
  assert.equal(privilegeRows[0].restricted, true)
  for (const entryPoint of commerceEntryPoints) {
    const { rows } = await admin.db.execute<{ granted: boolean }>(sql`
      select has_function_privilege(${logins.commerce}::name, ${entryPoint}::regprocedure::text, 'EXECUTE') as granted
    `)
    assert.equal(rows[0].granted, true, `EXECUTE must be granted on ${entryPoint}`)
  }
  for (const reader of privateReaders) {
    const { rows } = await admin.db.execute<{ granted: boolean }>(sql`
      select has_function_privilege(${logins.commerce}::name, ${reader}::regprocedure::text, 'EXECUTE') as granted
    `)
    assert.equal(rows[0].granted, false, `runtime execution must be denied on ${reader}`)
  }
  const retainedGrants: Array<[keyof typeof logins, string]> = [
    ['governance', 'commerce_access.assert_registry_route(public.governance_environment, text, jsonb, jsonb)'],
    ['commerce', 'commerce_access.resolve_active_route(public.governance_environment, text, text, bigint, boolean, bigint, text, text)'],
    ['commerce', 'commerce_access.read_active_routes(public.governance_environment, text, text, bigint, boolean, bigint)'],
    ['commerce', 'commerce_access.resolve_originating_merchant(public.governance_environment, uuid)'],
    ['commerce', 'commerce_access.required_credentials(public.governance_environment, text)'],
  ]
  for (const [group, retained] of retainedGrants) {
    const { rows } = await admin.db.execute<{ granted: boolean }>(sql`
      select has_function_privilege(${logins[group]}::name, ${retained}::regprocedure::text, 'EXECUTE') as granted
    `)
    assert.equal(rows[0].granted, true, `retained 0011 grant must hold for ${retained}`)
  }
  await assert.rejects(commerceDb.execute(sql`select id from public.accounts limit 1 for update`),
    (error) => pgCode(error) === '42501')
  await assert.rejects(commerceDb.execute(sql`
    select outcome from policy_access.verify_purchase_admission('test'::public.governance_environment, 'any-deployment',
      ${deployment.issuer}, 1::bigint, true, 1::bigint, 'subject', ${syntheticMarketA}, 'pass.synthetic')
  `), (error) => pgCode(error) === '42501')
  for (const statement of [
    sql`select id from public.catalog_prices limit 1`,
    sql`select id from public.checkouts limit 1`,
    sql`insert into public.payments (checkout_id, account_id, merchant_account_id, provider_transaction_ref, currency,
      subtotal_minor, tax_minor, total_minor, refund_minor, status, provider_updated_at)
      values (gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'ref', 'CAD', 1, 0, 1, 0, 'fixture', now())`,
    sql`update public.access_grants set state = 'revoked'`,
    sql`delete from public.access_grant_events`,
  ]) {
    await assert.rejects(commerceDb.execute(statement), (error) => pgCode(error) === '42501')
  }

  // 3. Ledger and catalog truncation is rejected for every role: the owner hits the
  // append-only triggers, restricted roles hit privilege denial.
  for (const connection of [admin.db, governanceDb, commerceDb, policyDb, eligibilityDb]) {
    const restrictedLogin = connection !== admin.db
    await assert.rejects(connection.execute(sql`truncate public.access_grant_events`),
      (error) => restrictedLogin ? pgCode(error) === '42501' : /append-only|restricted/i.test(pgMessage(error)))
    await assert.rejects(connection.execute(sql`truncate public.catalog_prices`),
      (error) => restrictedLogin ? pgCode(error) === '42501'
        : /frozen|cannot truncate a table referenced in a foreign key constraint/i.test(pgMessage(error)))
  }

  // 4. Discriminating mutation probes: each safeguard, once removed on purpose in the
  // disposable database, lets the forbidden operation through - proving the battery above
  // discriminates on the safeguard itself rather than on incidental privileges.
  await admin.db.execute(sql`alter table public.access_grant_events disable trigger access_grant_events_no_truncate`)
  await admin.db.execute(sql`truncate public.access_grant_events`)
  await admin.db.execute(sql`alter table public.access_grant_events enable trigger access_grant_events_no_truncate`)
  await admin.db.execute(sql`grant execute on function commerce_access.is_authorized_deployment(public.governance_environment, text) to resume_commerce_runtime`)
  const { rows: mutated } = await admin.db.execute<{ granted: boolean }>(sql`
    select has_function_privilege(${logins.commerce}::name,
      'commerce_access.is_authorized_deployment(public.governance_environment, text)'::regprocedure::text, 'EXECUTE') as granted
  `)
  assert.equal(mutated[0].granted, true)
  await admin.db.execute(sql`revoke execute on function commerce_access.is_authorized_deployment(public.governance_environment, text) from resume_commerce_runtime`)

  // 5. Populated 0011 -> 0013 upgrade preserves prior data and applies the same invariants.
  const tempMigrations = join(tmpdir(), `rezi-grants-mig-${suffix}`)
  const sourceMigrations = fileURLToPath(new URL('../migrations/', import.meta.url))
  await mkdir(join(tempMigrations, 'meta'), { recursive: true })
  const journal = JSON.parse(await readFile(join(sourceMigrations, 'meta', '_journal.json'), 'utf8')) as {
    version: string; dialect: string; entries: Array<{ idx: number; tag: string }>
  }
  for (const entry of journal.entries.filter((item) => item.idx <= 11)) {
    await cp(join(sourceMigrations, `${entry.tag}.sql`), join(tempMigrations, `${entry.tag}.sql`))
  }
  await writeFile(join(tempMigrations, 'meta', '_journal.json'),
    JSON.stringify({ ...journal, entries: journal.entries.filter((item) => item.idx <= 11) }, null, 2))
  await cluster.db.execute(sql`create database ${sql.identifier(upgradeDb)}`)
  const upgradeUrl = new URL(settings.connectionUrl)
  upgradeUrl.pathname = `/${upgradeDb}`
  const upgradeSettings = { ...settings, connectionUrl: upgradeUrl.href }
  const upgrading = connectDatabase(upgradeSettings)
  try {
    await migrate(upgrading.db, { migrationsFolder: tempMigrations })
    const [persisted] = await upgrading.db.insert(accounts).values({ state: 'active' }).returning({ id: accounts.id })
    await upgrading.db.insert(authIdentities).values({
      accountId: persisted.id, provider: 'clerk', issuer: deployment.issuer, subject: `grants_upgrade_${suffix}`,
    })
    await upgrading.close()
    await migrateDatabase(upgradeSettings)
    await migrateDatabase(upgradeSettings)
    const post = connectDatabase(upgradeSettings)
    try {
      const { rows: upgradeCount } = await post.db.execute<{ count: number }>(sql`
        select count(*)::int as count from drizzle.__drizzle_migrations
      `)
      assert.equal(upgradeCount[0].count, 17)
      const { rows: identityRows } = await post.db.execute<{ count: number }>(sql`
        select count(*)::int as count from public.auth_identities where subject = ${`grants_upgrade_${suffix}`}
      `)
      assert.equal(identityRows[0].count, 1)
      const { rows: triggerRowsUpgraded } = await post.db.execute<{ count: number }>(sql`
        select count(*)::int as count from pg_trigger where tgrelid = 'public.access_grant_events'::regclass and not tgisinternal
      `)
      assert.equal(triggerRowsUpgraded[0].count, 3)
    } finally {
      await post.close()
    }
  } finally {
    await rm(tempMigrations, { recursive: true, force: true })
  }

  // 6. Deployment-equivalent restricted owner: a non-superuser database owner runs the
  // fresh and upgrade migration paths, the definer functions create without the
  // superuser-only plpgsql.variable_conflict setting, and the restricted privileges hold.
  await cluster.db.execute(sql`
    create role ${sql.identifier(restrictedOwner)} login password 'fixture-runtime'
      nosuperuser nobypassrls createdb
  `)
  await cluster.db.execute(sql`
    create database ${sql.identifier(restrictedDb)} owner ${sql.identifier(restrictedOwner)}
  `)
  const restrictedDbUrl = new URL(settings.connectionUrl)
  restrictedDbUrl.pathname = `/${restrictedDb}`
  restrictedDbUrl.username = restrictedOwner
  restrictedDbUrl.password = 'fixture-runtime'
  const freshRestricted = { ...settings, connectionUrl: restrictedDbUrl.href }
  await migrateDatabase(freshRestricted)
  await migrateDatabase(freshRestricted)
  const restrictedAdmin = connectDatabase(freshRestricted)
  closers.push(restrictedAdmin.close)
  {
    const { rows: freshCount } = await restrictedAdmin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from drizzle.__drizzle_migrations
    `)
    assert.equal(freshCount[0].count, 17)
    for (const entryPoint of commerceEntryPoints) {
      const { rows } = await restrictedAdmin.db.execute<{ runtime: boolean; public: boolean; owner: boolean }>(sql`
        select has_function_privilege('resume_commerce_runtime'::name, ${entryPoint}::regprocedure::text, 'EXECUTE') as runtime,
          has_function_privilege('public'::name, ${entryPoint}::regprocedure::text, 'EXECUTE') as public,
          pg_has_role(${restrictedOwner}::name, 'resume_commerce_runtime'::name, 'MEMBER') as owner
      `)
      assert.equal(rows[0].runtime, true, `the runtime EXECUTE grant must hold for ${entryPoint}`)
      assert.equal(rows[0].public, false, `PUBLIC must not hold EXECUTE on ${entryPoint}`)
      assert.equal(rows[0].owner, false, 'the restricted migration owner must not be a runtime role member')
    }
    // The audit premise reproduces exactly: the superuser-only SET clause is denied to the
    // restricted migration owner, so the shipped functions must not carry it.
    await assert.rejects(restrictedAdmin.db.execute(sql`
      create function commerce_probe_variable_conflict(x text) returns int
      language plpgsql set plpgsql.variable_conflict = use_variable as $$ begin return length(x); end $$
    `), (error) => pgCode(error) === '42501')
  }

  // Upgrade path under the same restricted owner: a populated 0011 database migrates to
  // 0013 cleanly, proving the definer functions create without superuser-only settings.
  await cluster.db.execute(sql`
    create database ${sql.identifier(upgradeRestrictedDb)} owner ${sql.identifier(restrictedOwner)}
  `)
  const upgradeRestrictedUrl = new URL(settings.connectionUrl)
  upgradeRestrictedUrl.pathname = `/${upgradeRestrictedDb}`
  upgradeRestrictedUrl.username = restrictedOwner
  upgradeRestrictedUrl.password = 'fixture-runtime'
  const upgradeRestricted = { ...settings, connectionUrl: upgradeRestrictedUrl.href }
  const upgradeRestrictedMigrations = join(tmpdir(), `rezi-grants-ro-mig-${suffix}`)
  await mkdir(join(upgradeRestrictedMigrations, 'meta'), { recursive: true })
  for (const entry of journal.entries.filter((item) => item.idx <= 11)) {
    await cp(join(sourceMigrations, `${entry.tag}.sql`), join(upgradeRestrictedMigrations, `${entry.tag}.sql`))
  }
  await writeFile(join(upgradeRestrictedMigrations, 'meta', '_journal.json'),
    JSON.stringify({ ...journal, entries: journal.entries.filter((item) => item.idx <= 11) }, null, 2))
  try {
    const restrictedUpgrading = connectDatabase(upgradeRestricted)
    try {
      await migrate(restrictedUpgrading.db, { migrationsFolder: upgradeRestrictedMigrations })
      await restrictedUpgrading.db.insert(accounts).values({ state: 'active' }).returning({ id: accounts.id })
      await restrictedUpgrading.close()
      await migrateDatabase(upgradeRestricted)
      await migrateDatabase(upgradeRestricted)
      const postRestricted = connectDatabase(upgradeRestricted)
      try {
        const { rows: upgradeCount } = await postRestricted.db.execute<{ count: number }>(sql`
          select count(*)::int as count from drizzle.__drizzle_migrations
        `)
        assert.equal(upgradeCount[0].count, 17)
        const { rows: functionRows } = await postRestricted.db.execute<{ prosrc: string }>(sql`
          select p.prosrc from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'commerce_access' and p.proname = 'resolve_catalog_price'
        `)
        assert.ok(functionRows.length >= 1)
        const { rows: settingsProbe } = await postRestricted.db.execute<{ proconfig: string[] | null }>(sql`
          select p.proconfig from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'commerce_access'
            and p.proname in ('resolve_catalog_price', 'activate_pass', 'restore_pass')
          order by p.proname
        `)
        for (const { proconfig } of settingsProbe) {
          assert.ok(!proconfig || !proconfig.some((item) => item.startsWith('plpgsql.variable_conflict=')),
            'no definer function may carry the superuser-only plpgsql.variable_conflict setting')
        }
      } finally {
        await postRestricted.close()
      }
    } finally {
      await restrictedUpgrading.close().catch(() => undefined)
    }
  } finally {
    await rm(upgradeRestrictedMigrations, { recursive: true, force: true })
  }
})

test('checkout admission, activation, restoration and revocation run through the restricted entry points', async (t) => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const database = `resume_passes_${suffix}`
  const migrationOwner = `fixture_owner_${suffix}`
  const adminUrl = new URL(settings.connectionUrl)
  adminUrl.pathname = '/postgres'
  const cluster = connectDatabase({ ...settings, connectionUrl: adminUrl.href })
  const fixtureUrl = new URL(settings.connectionUrl)
  fixtureUrl.pathname = `/${database}`
  const fixtureSettings = { ...settings, connectionUrl: fixtureUrl.href }
  const groups = ['bootstrap', 'governance', 'authority', 'identity', 'privacy', 'eligibility', 'policy', 'commerce'] as const
  const logins = Object.fromEntries(groups.map((group) => [group, `x_${group}_${suffix}`])) as Record<typeof groups[number], string>
  const closers: (() => Promise<unknown>)[] = []
  t.after(async () => {
    await Promise.allSettled(closers.map((close) => close()))
    try {
      await cluster.db.execute(sql`drop database if exists ${sql.identifier(database)} with (force)`)
      for (const login of Object.values(logins)) await cluster.db.execute(sql`drop role if exists ${sql.identifier(login)}`)
      await cluster.db.execute(sql`drop role if exists ${sql.identifier(migrationOwner)}`)
    } finally {
      await cluster.close()
    }
  })

  await cluster.db.execute(sql`do $$ begin
    if to_regrole('resume_governance_publish') is null then create role resume_governance_publish nologin; end if;
  end $$`)
  for (const group of groups) {
    const role = group === 'bootstrap' ? 'resume_governance_bootstrap'
      : group === 'authority' ? 'resume_governance_authority' : `resume_${group}_runtime`
    const { rows } = await cluster.db.execute(sql`select from pg_roles where rolname = ${role}`)
    if (!rows.length) await cluster.db.execute(sql`create role ${sql.identifier(role)} nologin noinherit`)
    await cluster.db.execute(sql`create role ${sql.identifier(logins[group])} login password 'fixture-runtime' in role ${sql.identifier(role)}`)
    if (group === 'governance') {
      await cluster.db.execute(sql`grant resume_governance_publish to ${sql.identifier(logins[group])}`)
    }
  }
  await cluster.db.execute(sql`create role ${sql.identifier(migrationOwner)}
    login password 'fixture-runtime' nosuperuser nobypassrls in role pg_read_all_stats`)
  await cluster.db.execute(sql`create database ${sql.identifier(database)} owner ${sql.identifier(migrationOwner)}`)
  const ownerUrl = new URL(fixtureSettings.connectionUrl)
  ownerUrl.username = migrationOwner
  ownerUrl.password = 'fixture-runtime'
  const ownerSettings = { ...fixtureSettings, connectionUrl: ownerUrl.href }
  await migrateThrough0013(ownerSettings)
  const admin = connectDatabase(ownerSettings)
  closers.push(admin.close)
  function connect(group: typeof groups[number]) {
    const url = new URL(fixtureUrl)
    url.username = logins[group]
    url.password = 'fixture-runtime'
    const pool = connectDatabase({ ...settings, connectionUrl: url.href })
    closers.push(pool.close)
    return pool.db
  }
  const bootstrapDb = connect('bootstrap')
  const governanceDb = connect('governance')
  const eligibilityDb = connect('eligibility')
  const policyDb = connect('policy')
  const commerceDb = connect('commerce')
  const deploymentId = `passes-${suffix}`
  const credentialJson = JSON.stringify({
    api: { 'key.1': { provider: 'dodo', value: `dodo_test_${'a'.repeat(40)}` } },
    webhooks: { 'hook.1': { provider: 'dodo', value: `whsec_${'a'.repeat(40)}` } },
  })
  const credentials = readCommerceCredentials({ APP_ENVIRONMENT: 'test', COMMERCE_CREDENTIALS_JSON: credentialJson })
  const runtimeContext = verificationRuntimeContext(deployment)
  const binding = {
    environment: 'test' as const, issuer: deployment.issuer, deploymentId, commerceCredentials: credentials,
    runtimeContext: { ...runtimeContext, supportedCapabilities: [...runtimeContext.supportedCapabilities,
      'commerce.seller-routes' as const, 'commerce.offers' as const] },
  }
  const identityDeployment = runtimeContext.identityDeployment!

  const [owner, ...buyerAccounts] = await admin.db.insert(accounts).values(Array.from({ length: 17 }, () => ({}))).returning()
  const ownerIdentity = { provider: 'clerk' as const, issuer: deployment.issuer, subject: `user_owner_${suffix}` }
  const buyers = buyerAccounts.map((account, index) => ({
    account,
    identity: { provider: 'clerk' as const, issuer: deployment.issuer, subject: `user_buyer_${index}_${suffix}` },
  }))
  await admin.db.insert(authIdentities).values([
    { ...ownerIdentity, accountId: owner.id },
    ...buyers.map(({ account, identity }) => ({ ...identity, accountId: account.id })),
  ])
  const actor = () => ({ ...context(), identity: ownerIdentity, accountId: owner.id,
    identityPolicyVersion: verificationRuntimeFixture('test').policies.identity!.policy.version, sessionExpiresAt: Date.now() + 5000 })
  const legal = legalPolicyFixture('test')
  const eligibility = eligibilityPolicyFixture('test')
  const privacy = privacyPolicyFixture('test')
  const baseRuntime = verificationRuntimeFixture('test')
  const governancePolicy = {
    schemaVersion: 1, environment: 'test', version: 'governance.1', ownerRoles: ['founder'],
    roles: [{ id: 'founder', kind: 'founder', permissions: [
      { action: 'governance.policy.change' }, { action: 'governance.history.read' },
      { action: 'commerce.seller.transition', section: 'commerce' },
      ...['commerce', 'legal', 'presentation'].flatMap((section) => ['settings.validate', 'settings.publish', 'settings.rollback',
        'settings.history.read'].map((action) => ({ action, section }))),
    ] }],
  }
  const evidence = [
    { ...runtimeContext.qualifications![0], source: 'local-publication' },
    ...eligibilityQualificationsFixture('test', 'local-publication'),
    legalQualificationFixture('test', legal, { source: 'local-publication' }),
    { ...privacyQualificationFixture('test'), source: 'local-publication' },
  ]
  for (const row of evidence) {
    await admin.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
      values ('test', ${deploymentId}, ${row.id}, ${JSON.stringify(row)}::jsonb)`)
  }
  const founderRef = `founder-${suffix}`
  await admin.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
    values ('test', ${deploymentId}, ${owner.id}, ${founderRef})`)
  const plan = {
    environment: 'test' as const, deploymentId, ownerId: owner.id, requestId: randomUUID(), expectedActivePublication: null,
    reason: 'Pass lifecycle bootstrap',
    runtime: { ...baseRuntime, policies: {
      ...baseRuntime.policies, governance: governancePolicy, legal, eligibility, privacy,
    } },
    grants: [{ accountId: owner.id, roleId: 'founder', founderEvidence: founderRef }],
  }
  await admin.db.execute(sql`insert into config_bootstrap_approvals
    (environment, deployment_id, request_id, reference, approver_id, executor, expires_at, plan)
    values ('test', ${deploymentId}, ${plan.requestId}, ${plan.requestId}, ${owner.id}, 'fixture', now() + interval '10 minutes',
      ${JSON.stringify(plan)}::jsonb)`)
  const bootstrap = createPublicationGovernance(bootstrapDb, binding)
  await bindGovernanceLogins(admin.db, logins, binding)
  const authorityUrl = new URL(fixtureUrl)
  authorityUrl.username = logins.authority
  authorityUrl.password = 'fixture-runtime'
  const authority = createGovernanceAuthorityConnection({ ...settings, connectionUrl: authorityUrl.href })
  closers.push(authority.close)
  const governance = createPublicationGovernance(governanceDb, binding, authority)
  await bootstrap.bootstrap(context(), plan)

  const [supplier] = await admin.db.insert(sellerProfiles).values({
    environment: 'test', founderAccountId: owner.id, supportContactRef: 'support.1', state: 'active', createdBy: owner.id,
  }).returning()
  const [merchant] = await admin.db.insert(paymentMerchantAccounts).values({
    id: 'f0000000-0000-4000-8000-000000000001',
    environment: 'test', sellerId: supplier.id, provider: 'dodo', providerMerchantRef: `fixture-merchant-${suffix}`,
    apiCredentialRef: 'key.1', webhookSecretRef: 'hook.1', state: 'active',
  }).returning()
  await provisionDodoBinding(admin.db, deploymentId, merchant.id)
  const routeVersionId = randomUUID()
  const route = commerceRouteSchema.parse({
    routeKey: 'fixture-route', sellerProfileId: supplier.id, merchantAccountId: merchant.id,
    routeVersionId, provider: 'dodo', sellerOfRecord: { reference: 'disclosure.1', label: 'Verification Merchant of Record' },
    supportedMarkets: [syntheticMarketA], chargeCurrency: 'CAD', remittanceCurrency: 'USD', bankCreditCurrency: 'EUR',
    qualification: `route-evidence.${suffix}`,
  })
  const registry = {
    environment: 'test' as const, deploymentId, version: 1, founderAccountId: supplier.founderAccountId,
    supportContactRef: supplier.supportContactRef, providerMerchantRef: merchant.providerMerchantRef,
    apiCredentialRef: merchant.apiCredentialRef, webhookSecretRef: merchant.webhookSecretRef,
    settlementAccountRef: 'bank.1', evidenceRef: 'fixture.1',
  }
  const routeDigest = commerceRouteApprovalDigest(route, registry)
  const release = await governance.approveCommerce(actor(), {
    requestId: randomUUID(), expectedPublicationId: (await currentPublication()).id, expectedDesignation: 1,
    purpose: 'commerce-route', targetEvidenceDigest: routeDigest, reason: 'Approve synthetic route evidence',
  })
  await admin.db.insert(settlementRouteVersions).values({
    id: routeVersionId, environment: 'test', sellerId: supplier.id, merchantAccountId: merchant.id,
    routeKey: route.routeKey, version: 1, supportedMarkets: route.supportedMarkets, chargeCurrency: route.chargeCurrency,
    remittanceCurrency: route.remittanceCurrency, bankCreditCurrency: route.bankCreditCurrency,
    sellerDisclosureRef: route.sellerOfRecord.reference, sellerDisclosureLabel: route.sellerOfRecord.label,
    settlementAccountRef: registry.settlementAccountRef, evidenceRef: registry.evidenceRef,
    releaseApprovalId: release.targetId, digestSha256: routeDigest,
  })
  const { qualification, ...qualified } = route
  const routeEvidence = { ...qualified, id: qualification, environment: 'test', kind: 'commerce-seller-route',
    source: 'local-publication', status: 'current', releaseOwnerApprovalDigest: routeDigest }
  await admin.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
    values ('test', ${deploymentId}, ${qualification}, ${JSON.stringify(routeEvidence)}::jsonb)`)

  // Second eligible merchant account under the SAME active seller profile (the commerce
  // contract binds every route to one active seller) on a distinct charge currency, so
  // resolve_active_route stays unique per market/currency pair while two merchants are
  // simultaneously eligible for the cross-route lock-order and race coverage.
  const [merchant2] = await admin.db.insert(paymentMerchantAccounts).values({
    id: '10000000-0000-4000-8000-000000000001',
    environment: 'test', sellerId: supplier.id, provider: 'dodo', providerMerchantRef: `fixture-merchant-two-${suffix}`,
    apiCredentialRef: 'key.1', webhookSecretRef: 'hook.1', state: 'active',
  }).returning()
  await provisionDodoBinding(admin.db, deploymentId, merchant2.id)
  const routeVersionId2 = randomUUID()
  const route2 = commerceRouteSchema.parse({
    routeKey: 'fixture-route-two', sellerProfileId: supplier.id, merchantAccountId: merchant2.id,
    routeVersionId: routeVersionId2, provider: 'dodo', sellerOfRecord: { reference: 'disclosure.2', label: 'Verification Merchant of Record Two' },
    supportedMarkets: [syntheticMarketA, syntheticMarketB], chargeCurrency: 'USD', remittanceCurrency: 'USD', bankCreditCurrency: 'EUR',
    qualification: `a-commerce-route.${suffix}`,
  })
  const registry2 = {
    environment: 'test' as const, deploymentId, version: 1, founderAccountId: supplier.founderAccountId,
    supportContactRef: supplier.supportContactRef, providerMerchantRef: merchant2.providerMerchantRef,
    apiCredentialRef: merchant2.apiCredentialRef, webhookSecretRef: merchant2.webhookSecretRef,
    settlementAccountRef: 'bank.2', evidenceRef: 'fixture.2',
  }
  const routeDigest2 = commerceRouteApprovalDigest(route2, registry2)
  const release2 = await governance.approveCommerce(actor(), {
    requestId: randomUUID(), expectedPublicationId: (await currentPublication()).id, expectedDesignation: 1,
    purpose: 'commerce-route', targetEvidenceDigest: routeDigest2, reason: 'Approve synthetic second route evidence',
  })
  await admin.db.insert(settlementRouteVersions).values({
    id: routeVersionId2, environment: 'test', sellerId: supplier.id, merchantAccountId: merchant2.id,
    routeKey: route2.routeKey, version: 1, supportedMarkets: route2.supportedMarkets, chargeCurrency: route2.chargeCurrency,
    remittanceCurrency: route2.remittanceCurrency, bankCreditCurrency: route2.bankCreditCurrency,
    sellerDisclosureRef: route2.sellerOfRecord.reference, sellerDisclosureLabel: route2.sellerOfRecord.label,
    settlementAccountRef: registry2.settlementAccountRef, evidenceRef: registry2.evidenceRef,
    releaseApprovalId: release2.targetId, digestSha256: routeDigest2,
  })
  const { qualification: qualification2, ...qualified2 } = route2
  const routeEvidence2 = { ...qualified2, id: qualification2, environment: 'test', kind: 'commerce-seller-route',
    source: 'local-publication', status: 'current', releaseOwnerApprovalDigest: routeDigest2 }
  await admin.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
    values ('test', ${deploymentId}, ${qualification2}, ${JSON.stringify(routeEvidence2)}::jsonb)`)
  const merchantAccounts = { one: merchant, two: merchant2 }

  const terms = legal.contractual.documents['refund-pass-terms']
  const offerFor = (amountMinor: number) => ({
    offerId: 'pass.synthetic', market: syntheticMarketA, currency: 'CAD', amountMinor, durationDays: 30,
    expiryTermsRef: terms.version, refundTermsRef: terms.version, providerPriceRef: 'fixture_price_1',
    routeVersionId,
    allowances: { allowancesSchemaVersion: 1, units: [
      { unit: 'ai.completions.budget', definitionVersion: 1, included: 4 },
      { unit: 'assessments.runs', definitionVersion: 1, included: 3 },
      { unit: 'exports.document.credits', definitionVersion: 1, included: 2 },
    ] },
  })
  const commercePolicyFor = (syntheticAmount: number): CommercePolicy =>
    commercePolicySchema.parse({
      schemaVersion: 1, environment: 'test', version: 'commerce.fixture', activeSellerProfileId: route.sellerProfileId,
      routes: [route],
      offers: { schemaVersion: 1, version: 'offers.fixture', offers: [
        offerFor(syntheticAmount),
        { ...offerFor(3000), offerId: 'pass.pro' },
      ] },
    })
  const offerForRouteTwo = (amountMinor: number) => ({
    offerId: 'pass.usd', market: syntheticMarketA, currency: 'USD', amountMinor, durationDays: 30,
    expiryTermsRef: terms.version, refundTermsRef: terms.version, providerPriceRef: 'fixture_price_usd_1',
    routeVersionId: routeVersionId2,
    allowances: { allowancesSchemaVersion: 1, units: [
      { unit: 'ai.completions.budget', definitionVersion: 1, included: 4 },
      { unit: 'assessments.runs', definitionVersion: 1, included: 3 },
      { unit: 'exports.document.credits', definitionVersion: 1, included: 2 },
    ] },
  })
  const twoRouteCommercePolicy = (syntheticAmount: number, usdAmount: number): CommercePolicy =>
    commercePolicySchema.parse({
      schemaVersion: 1, environment: 'test', version: 'commerce.fixture', activeSellerProfileId: route.sellerProfileId,
      routes: [route, route2],
      offers: { schemaVersion: 1, version: 'offers.fixture-two', offers: [
        offerFor(syntheticAmount),
        { ...offerFor(3000), offerId: 'pass.pro' },
        offerForRouteTwo(usdAmount),
      ] },
    })

  async function currentPublication() {
    const { rows } = await admin.db.execute<{ id: string; version: number }>(sql`
      select p.id, p.version from active_config_publications a
      join config_publications p on p.environment = a.environment and p.id = a.publication_id
      where a.environment = 'test'
    `)
    return { id: rows[0].id, version: rows[0].version }
  }
  async function publicationBy(version: number) {
    const { rows } = await admin.db.execute<{ id: string }>(sql`
      select id from config_publications where environment = 'test' and version = ${version}
    `)
    return { kind: 'published' as const, publication: { id: rows[0].id, version } }
  }
  async function currentDesignation() {
    const { rows } = await admin.db.execute<{ version: number }>(sql`
      select version from release_owner_designations where environment = 'test'
    `)
    return rows[0].version
  }
  async function publishOffers(next: CommercePolicy, previous: CommercePolicy | undefined) {
    const active = await currentPublication()
    const approval = await governance.approveCommerce(actor(), {
      requestId: randomUUID(), expectedPublicationId: active.id, expectedDesignation: await currentDesignation(),
      purpose: 'commerce-transition', targetEvidenceDigest: commerceTransitionDigest(previous, next, {}),
      reason: 'Approve synthetic commerce publication',
    })
    const receipt = await governance.publishSettings(actor(), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1, reason: 'Publish synthetic commerce policy',
        expectedActivePublication: { kind: 'published', publication: { id: active.id, version: active.version } },
        changes: [{ section: 'commerce', values: {
          activeSellerProfileId: next.activeSellerProfileId, routes: next.routes,
          ...(next.offers ? { offers: { schemaVersion: 1, offers: next.offers.offers } } : {}),
        } }],
      },
      commerceTransition: { approvalId: approval.targetId, reconciliations: {} },
    })
    return receipt.targetId
  }
  async function publishPresentationChange() {
    const active = await currentPublication()
    return governance.publishSettings(actor(), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1, reason: 'Publish synthetic presentation change',
        expectedActivePublication: { kind: 'published', publication: { id: active.id, version: active.version } },
        changes: [{ section: 'presentation', values: { ...baseRuntime.policies.presentation.brand, '--rs-brand-highlight': '#FFDF94' } }],
      },
    })
  }
  const frozenPrices = async () => (await admin.db.execute<{
    id: string; sku: string; amount_minor: string; catalog_version: string
  }>(sql`
    select cp.id, cp.sku, cp.amount_minor::text as amount_minor, cp.catalog_version_id::text as catalog_version
    from public.catalog_prices cp
    join public.config_publications p on p.environment = 'test' and p.catalog_id = cp.catalog_version_id
    join public.active_config_publications a on a.environment = 'test' and a.publication_id = p.id
    order by cp.sku
  `)).rows

  // Catalog A: the historical offer set.
  const catalogAPolicy = commercePolicyFor(1000)
  await publishOffers(catalogAPolicy, undefined)
  const priceRowsA = await frozenPrices()
  assert.equal(priceRowsA.length, 2)
  const priceASynthetic = priceRowsA.find(({ sku }) => sku === 'pass.synthetic')!
  const priceAPro = priceRowsA.find(({ sku }) => sku === 'pass.pro')!

  // Buyer eligibility attestations and policy acceptances (Gate 1 evidence).
  for (const { identity } of buyers) {
    const eligDigest = createHash('sha256').update(JSON.stringify({
      expectedMarketPolicyVersion: 'elig-mkt-alpha.1',
      expectedStatementVersion: 'synthetic-stmt-a.1',
      market: syntheticMarketA,
    })).digest('hex')
    const { rows: eligRows } = await eligibilityDb.execute<{ status: string }>(sql`
      select status from eligibility_access.append_eligibility(
        'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
        ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
        ${identityDeployment.providerTokenLifetimeMs}::bigint, ${identity.subject},
        'attested', ${syntheticMarketA}, 'elig-mkt-alpha.1', 'synthetic-stmt-a.1',
        ${randomUUID()}::uuid, ${eligDigest})
    `)
    assert.equal(eligRows[0].status, 'recorded')
    const policyDigest = createHash('sha256').update(JSON.stringify({
      expectedBundleDigest: legal.contractual.bundleDigestSha256,
      expectedContractualVersion: legal.contractual.version,
      market: syntheticMarketA,
      offerId: 'pass.synthetic',
      sourceContext: 'checkout_gate',
    })).digest('hex')
    const { rows: acceptRows } = await policyDb.execute<{ status: string }>(sql`
      select status from policy_access.append_acceptance(
        'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
        ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
        ${identityDeployment.providerTokenLifetimeMs}::bigint, ${identity.subject},
        ${legal.contractual.version}, ${legal.contractual.bundleDigestSha256},
        ${syntheticMarketA}, 'pass.synthetic', 'checkout_gate',
        ${randomUUID()}::uuid, ${policyDigest})
    `)
    assert.equal(acceptRows[0].status, 'recorded')
  }

  // Gate 1 binds the account's LATEST acceptance to the requested offer, so the USD offer
  // acceptance is appended only for the buyers whose admissions quote the second route.
  async function appendUsdAcceptance(buyer: (typeof buyers)[number]) {
    const usdDigest = createHash('sha256').update(JSON.stringify({
      expectedBundleDigest: legal.contractual.bundleDigestSha256,
      expectedContractualVersion: legal.contractual.version,
      market: syntheticMarketA,
      offerId: 'pass.usd',
      sourceContext: 'checkout_gate',
    })).digest('hex')
    const { rows: usdRows } = await policyDb.execute<{ status: string }>(sql`
      select status from policy_access.append_acceptance(
        'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
        ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
        ${identityDeployment.providerTokenLifetimeMs}::bigint, ${buyer.identity.subject},
        ${legal.contractual.version}, ${legal.contractual.bundleDigestSha256},
        ${syntheticMarketA}, 'pass.usd', 'checkout_gate',
        ${randomUUID()}::uuid, ${usdDigest})
    `)
    assert.equal(usdRows[0].status, 'recorded')
  }

  async function resolvePrice(buyer: (typeof buyers)[number], priceSku: string) {
    const { rows } = await commerceDb.execute<{
      outcome: string; price_id: string; route_version_id: string; merchant_account_id: string
      publication_version: number; amount_minor: string; currency_code: string; purchased_terms: unknown
    }>(sql`
      select * from commerce_access.resolve_catalog_price(
        'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
        ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
        ${identityDeployment.providerTokenLifetimeMs}::bigint, ${buyer.identity.subject},
        ${syntheticMarketA}, ${priceSku}, 'CAD', ${buyer.account.id})
    `)
    return rows[0]
  }
  // Fresh Gate 1 acceptance for a buyer against the CURRENT active legal publication, for
  // the fixture flows that follow a legal-only publication (§1.4.8: new admissions demand
  // fresh acceptance of a material legal change).
  async function reAccept(buyer: (typeof buyers)[number], offerId: string, market = syntheticMarketA) {
    const { rows: bundleRows } = await admin.db.execute<{
      contractual_version: string; bundle_digest: string
    }>(sql`
      select b.contractual_version, b.bundle_digest_sha256 as bundle_digest
      from public.policy_bundle_snapshots b
      where b.environment = 'test'
        and b.publication_id = (select publication_id from public.active_config_publications where environment = 'test')
      order by b.section_version desc limit 1
    `)
    const freshDigest = createHash('sha256').update(JSON.stringify({
      expectedBundleDigest: bundleRows[0].bundle_digest,
      expectedContractualVersion: bundleRows[0].contractual_version,
      market,
      offerId,
      sourceContext: 'checkout_gate',
    })).digest('hex')
    const { rows } = await policyDb.execute<{ status: string }>(sql`
      select status from policy_access.append_acceptance(
        'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
        ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
        ${identityDeployment.providerTokenLifetimeMs}::bigint, ${buyer.identity.subject},
        ${bundleRows[0].contractual_version}, ${bundleRows[0].bundle_digest},
        ${market}, ${offerId}, 'checkout_gate',
        ${randomUUID()}::uuid, ${freshDigest})
    `)
    assert.equal(rows[0].status, 'recorded')
  }

  // A dedicated backend connection to THIS disposable fixture database (parsed from the
  // fixture URL, never a hard-coded host) makes the lock rendezvous deterministic: the
  // queued operation dispatches immediately and observably parks on the held lock.
  async function connectCommerceClient() {
    const bound = new URL(fixtureUrl.href)
    const client = new PgClient({ host: bound.hostname, port: Number(bound.port || 5432),
      user: logins.commerce, password: 'fixture-runtime', database: bound.pathname.slice(1) })
    await client.connect()
    return client
  }
  async function quoteWindow() {
    const { rows } = await admin.db.execute<{ at: Date }>(sql`
      select clock_timestamp() + interval '10 minutes' as at
    `)
    return rows[0].at
  }
  async function admitCheckout(buyer: (typeof buyers)[number], price: { id: string; sku: string; amount_minor: string }, options?: {
    requestedOfferId?: string; market?: string; expiresAt?: Date; requestId?: string; merchantAccount?: string; currency?: string
  }) {
    const expiresAt = options?.expiresAt ?? await quoteWindow()
    return commerceDb.transaction(async (tx) => {
      await tx.execute(sql`select set_config('role', 'resume_commerce_runtime', true)`)
      const { rows } = await tx.execute<{
        outcome: string; checkout_id: string | null; account_id: string | null
        merchant_account_id: string | null; expires_at: Date | null
      }>(sql`
        select * from commerce_access.admit_checkout(
          'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
          ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
          ${identityDeployment.providerTokenLifetimeMs}::bigint, ${buyer.identity.subject},
          ${options?.market ?? syntheticMarketA}, ${options?.requestedOfferId ?? price.sku}, ${buyer.account.id},
          ${price.id}::uuid, ${options?.requestId ?? randomUUID()}::uuid, ${options?.merchantAccount ?? merchant.id}::uuid,
          ${Number(price.amount_minor)}::bigint, ${options?.currency ?? 'CAD'}, ${expiresAt})
      `)
      return rows[0]
    })
  }

  await t.test('early resolution serves the active catalog and rejects foreign accounts', async () => {
    const resolved = await resolvePrice(buyers[0], 'pass.synthetic')
    assert.equal(resolved.outcome, 'available')
    assert.equal(resolved.amount_minor, '1000')
    assert.equal(resolved.route_version_id, routeVersionId)
    assert.equal(resolved.merchant_account_id, merchant.id)
    assert.deepEqual(resolved.purchased_terms, {
      durationDays: 30,
      allowances: { allowancesSchemaVersion: 1, units: [
        { unit: 'ai.completions.budget', definitionVersion: 1, included: 4 },
        { unit: 'assessments.runs', definitionVersion: 1, included: 3 },
        { unit: 'exports.document.credits', definitionVersion: 1, included: 2 },
      ] },
      refundTermsRef: terms.version, expiryTermsRef: terms.version,
    })
    const { rows: foreign } = await commerceDb.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.resolve_catalog_price(
        'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
        ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
        ${identityDeployment.providerTokenLifetimeMs}::bigint, ${buyers[0].identity.subject},
        ${syntheticMarketA}, 'pass.synthetic', 'CAD', ${buyers[1].account.id})
    `)
    assert.equal(foreign[0].outcome, 'access_denied')
    const { rows: invalid } = await commerceDb.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.resolve_catalog_price(
        'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
        ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
        ${identityDeployment.providerTokenLifetimeMs}::bigint, ${buyers[0].identity.subject},
        'lower-market', 'pass.synthetic', 'CAD', ${buyers[0].account.id})
    `)
    assert.equal(invalid[0].outcome, 'invalid_request')
  })

  await t.test('entry points accept named and positional SQL notation with exact pinned signatures', async () => {
    // Positional call: the early-resolution fast path in its eleven-argument order.
    const positional = await resolvePrice(buyers[0], 'pass.synthetic')
    assert.equal(positional.outcome, 'available')
    // Named call: every parameter of the approved eleven-input resolver signature.
    const { rows: named } = await commerceDb.execute<{
      outcome: string; price_id: string; amount_minor: string; currency_code: string
    }>(sql`
      select outcome, price_id, amount_minor::text as amount_minor, currency_code
      from commerce_access.resolve_catalog_price(
        environment => 'test'::public.governance_environment,
        deployment => ${deploymentId},
        issuer => ${deployment.issuer},
        max_session_age_ms => ${identityDeployment.providerMaxSessionAgeMs}::bigint,
        activity_qualified => ${identityDeployment.providerActivityQualified},
        token_lifetime_ms => ${identityDeployment.providerTokenLifetimeMs}::bigint,
        subject => ${buyers[0].identity.subject},
        market => ${syntheticMarketA},
        sku => 'pass.synthetic',
        currency => 'CAD',
        requested_account_id => ${buyers[0].account.id}::uuid)
    `)
    assert.equal(named[0].outcome, 'available')
    assert.equal(named[0].amount_minor, positional.amount_minor)
    assert.equal(named[0].currency_code, 'CAD')
    assert.equal(named[0].price_id, positional.price_id)
    // Named calls for the other entry points keep their approved parameter names.
    const { rows: passNamed } = await commerceDb.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.effective_pass(
        bound_environment => 'test'::public.governance_environment,
        bound_deployment => ${deploymentId},
        bound_issuer => ${deployment.issuer},
        bound_subject => ${buyers[0].identity.subject},
        requested_account_id => ${buyers[0].account.id}::uuid)
    `)
    assert.equal(passNamed[0].outcome, 'no_effective_pass')
    const { rows: activateNamed } = await commerceDb.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.activate_pass(
        bound_environment => 'test'::public.governance_environment,
        payment_id => ${randomUUID()}::uuid)
    `)
    assert.equal(activateNamed[0].outcome, 'not_found')
    const { rows: revokeNamed } = await commerceDb.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.revoke_pass(
        bound_environment => 'test'::public.governance_environment,
        bound_deployment => ${deploymentId},
        payment_id => ${randomUUID()}::uuid,
        target_grant_id => ${randomUUID()}::uuid,
        verified_event_id => ${randomUUID()}::uuid,
        case_ref => 'case.named')
    `)
    assert.equal(revokeNamed[0].outcome, 'not_found')
    const { rows: restoreNamed } = await commerceDb.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.restore_pass(
        bound_environment => 'test'::public.governance_environment,
        bound_deployment => ${deploymentId},
        payment_id => ${randomUUID()}::uuid,
        grant_id => ${randomUUID()}::uuid,
        revoked_event_id => ${randomUUID()}::uuid,
        resolution_event_id => ${randomUUID()}::uuid)
    `)
    assert.equal(restoreNamed[0].outcome, 'not_found')
  })

  const state: {
    checkoutAId?: string; paymentId?: string; grantAId?: string; witnessPayment?: string; witnessCheckoutId?: string
    revokedGrantId?: string; revokedPaymentId?: string; revokedEventId?: string
    checkoutBId?: string; grantBId?: string; catalogBVersion?: string
    grantBPins?: {
      starts_at: string; ends_at: string; purchased_terms: unknown; catalog_price_id: string; amount_minor: string
    }
    checkoutBPins?: {
      quoted_amount_minor: string; catalog_id: string; catalog_price_id: string; route_version_id: string
      accepted_bundle_digest: string; accepted_material_version: string; acceptance_id: string
    }
  } = {}

  await t.test('the full admission transaction runs end-to-end under the commerce role in lock order', async () => {
    const expiresAt = await quoteWindow()
    const admitted = await commerceDb.transaction(async (tx) => {
      await tx.execute(sql`select set_config('role', 'resume_commerce_runtime', true)`)
      const { rows } = await tx.execute<{
        outcome: string; checkout_id: string | null; account_id: string | null
        merchant_account_id: string | null; expires_at: Date | null
      }>(sql`
        select * from commerce_access.admit_checkout(
          bound_environment => 'test'::public.governance_environment,
          bound_deployment => ${deploymentId},
          bound_issuer => ${deployment.issuer},
          bound_provider_max_session_age_ms => ${identityDeployment.providerMaxSessionAgeMs}::bigint,
          bound_provider_activity_qualified => ${identityDeployment.providerActivityQualified},
          bound_provider_token_lifetime_ms => ${identityDeployment.providerTokenLifetimeMs}::bigint,
          bound_subject => ${buyers[0].identity.subject},
          requested_market => ${syntheticMarketA},
          requested_offer_id => 'pass.synthetic',
          requested_account_id => ${buyers[0].account.id}::uuid,
          catalog_price_id => ${priceASynthetic.id}::uuid,
          request_id => ${randomUUID()}::uuid,
          merchant_account_id => ${merchant.id}::uuid,
          quoted_amount_minor => 1000::bigint,
          quoted_currency => 'CAD',
          quoted_expires_at => ${expiresAt})
      `)
      return rows[0]
    })
    assert.equal(admitted.outcome, 'admitted')
    assert.equal(admitted.account_id, buyers[0].account.id)
    assert.equal(admitted.merchant_account_id, merchant.id)
    const { rows: checkoutRows } = await admin.db.execute<{
      id: string; state: string; acceptance_id: string; policy_publication_id: string; catalog_id: string
      accepted_contractual_version: string; accepted_material_version: string; route_version_id: string
    }>(sql`select * from public.checkouts where id = ${admitted.checkout_id}`)
    const checkout = checkoutRows[0]
    assert.equal(checkout.state, 'pending')
    assert.equal(checkout.route_version_id, routeVersionId)
    assert.ok(checkout.acceptance_id)
    assert.ok(checkout.policy_publication_id)
    assert.ok(checkout.accepted_contractual_version)
    assert.ok(checkout.accepted_material_version)
    const { rows: acceptanceRows } = await admin.db.execute<{ catalog_id: string }>(sql`
      select catalog_id from public.policy_acceptance_events where id = ${checkout.acceptance_id}
    `)
    assert.equal(acceptanceRows[0].catalog_id, checkout.catalog_id)
    state.checkoutAId = admitted.checkout_id!
  })

  await t.test('pending checkouts and second admissions are blocked account-wide', async () => {
    const resolved = await resolvePrice(buyers[0], 'pass.synthetic')
    assert.equal(resolved.outcome, 'pending_checkout')
    const replay = await admitCheckout(buyers[0], priceASynthetic)
    assert.equal(replay.outcome, 'pending_checkout')
    const { rows: countRows } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.checkouts where account_id = ${buyers[0].account.id}
    `)
    assert.equal(countRows[0].count, 1)
  })

  await t.test('migrated SQL denies activation without the fixture harness', async () => {
    await admin.db.execute(sql`
      insert into public.payments (checkout_id, account_id, merchant_account_id, provider_transaction_ref, currency,
        subtotal_minor, tax_minor, total_minor, refund_minor, status, provider_updated_at)
      values (${state.checkoutAId}, ${buyers[0].account.id}, ${merchant.id}, 'txn-fixture-1',
        'CAD', 1000, 0, 1000, 0, 'fixture-verified', now())
    `)
    const { rows: paymentRows } = await admin.db.execute<{ id: string }>(sql`
      select id from public.payments where provider_transaction_ref = 'txn-fixture-1'
    `)
    state.paymentId = paymentRows[0].id
    const { rows: denial } = await commerceDb.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.activate_pass('test'::public.governance_environment, ${state.paymentId}::uuid)
    `)
    assert.equal(denial[0].outcome, 'authority_unavailable')
    const { rows: grants } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.access_grants
    `)
    assert.equal(grants[0].count, 0)
    const { rows: ledger } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.access_grant_events
    `)
    assert.equal(ledger[0].count, 0)
  })

  await installCommerceSettlementFixture(admin.db, [...buyers.map(({ account }) => account), owner])
  const commitWitnessPayment = (checkoutId: string, account: { id: string }, amountMinor: number, reference: string,
    validForMs?: number, values?: { taxMinor: number; totalMinor: number }) =>
    commitCommerceWitnessPayment(admin.db, merchant.id, checkoutId, account, amountMinor, reference, validForMs, values)

  type FixtureTx = Parameters<Parameters<typeof admin.db.transaction>[0]>[0]
  async function justGrantedFixtureEvent(tx: FixtureTx, grant: string, account: string, payment: string) {
    await tx.execute(sql`select set_config('resume_studio.commerce_ledger_insert', ${grant}, true)`)
    await tx.execute(sql`
      insert into public.access_grant_events (grant_id, account_id, payment_id, event_type, authority,
        case_ref, event_ref, reason, evidence_digest)
      values (${grant}, ${account}, ${payment}, 'granted', 'settlement', ${payment}, ${payment},
        'Structural grant fixture', decode(repeat('a', 64), 'hex'))
    `)
  }

  await t.test('activation succeeds through the fixture authority and the unchanged entry point', async () => {
    // The verified settlement witness needs its own admitted checkout: payments are unique
    // per checkout (§3 item 3), so the baseline fixture payment on the first checkout stays
    // untouched and a second checkout carries the verified payment.
    await admin.db.execute(sql`update public.checkouts set state = 'succeeded' where id = ${state.checkoutAId}`)
    const witnessAdmission = await admitCheckout(buyers[0], priceASynthetic)
    assert.equal(witnessAdmission.outcome, 'admitted')
    state.witnessCheckoutId = witnessAdmission.checkout_id!
    const witnessPayment = await commitWitnessPayment(witnessAdmission.checkout_id!, buyers[0].account, 1000, 'txn-witness-1')
    const { rows: activationRows } = await commerceDb.execute<{
      outcome: string; grant_id: string; account_id: string; starts_at: Date; ends_at: Date
    }>(sql`
      select * from commerce_access.activate_pass('test'::public.governance_environment, ${witnessPayment}::uuid)
    `)
    const activation = activationRows[0]
    assert.equal(activation.outcome, 'granted')
    assert.equal(activation.account_id, buyers[0].account.id)
    const { rows: ledgerRows } = await admin.db.execute<{
      event_type: string; authority: string; case_ref: string; event_ref: string; evidence_digest: Buffer
    }>(sql`
      select * from public.access_grant_events where grant_id = ${activation.grant_id}
    `)
    assert.equal(ledgerRows.length, 1)
    assert.equal(ledgerRows[0].event_type, 'granted')
    assert.equal(ledgerRows[0].authority, 'settlement')
    assert.equal(ledgerRows[0].event_ref, witnessPayment)
    assert.equal(ledgerRows[0].case_ref, witnessPayment)
    assert.equal(ledgerRows[0].evidence_digest.length, 32)
    const { rows: replayRows } = await commerceDb.execute<{ outcome: string; grant_id: string }>(sql`
      select outcome, grant_id from commerce_access.activate_pass('test'::public.governance_environment, ${witnessPayment}::uuid)
    `)
    assert.equal(replayRows[0].outcome, 'granted')
    assert.equal(replayRows[0].grant_id, activation.grant_id)
    const { rows: ledgerCount } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.access_grant_events where grant_id = ${activation.grant_id}
    `)
    assert.equal(ledgerCount[0].count, 1)
    state.grantAId = activation.grant_id
    state.witnessPayment = witnessPayment
  })

  await t.test('effective pass reads cover the account with pinned terms and window', async () => {
    const { rows } = await commerceDb.execute<{
      outcome: string; account_id: string; grant_id: string; starts_at: Date; ends_at: Date; purchased_terms: {
        durationDays: number; allowances: { allowancesSchemaVersion: number }
      }
    }>(sql`
      select * from commerce_access.effective_pass('test'::public.governance_environment, ${deploymentId},
        ${deployment.issuer}, ${buyers[0].identity.subject}, ${buyers[0].account.id})
    `)
    const effective = rows[0]
    assert.equal(effective.outcome, 'effective')
    assert.equal(effective.grant_id, state.grantAId)
    assert.equal(effective.purchased_terms.durationDays, 30)
    assert.equal(effective.purchased_terms.allowances.allowancesSchemaVersion, 1)
    const effectiveStart = new Date(effective.starts_at)
    const effectiveEnd = new Date(effective.ends_at)
    assert.ok(effectiveStart <= new Date() && new Date() < effectiveEnd)
    assert.equal(effectiveEnd.getTime() - effectiveStart.getTime(), 30 * 86_400_000)
  })

  await t.test('admission and early resolution block while an effective pass covers now', async () => {
    const resolved = await resolvePrice(buyers[0], 'pass.synthetic')
    assert.equal(resolved.outcome, 'active_pass')
    const denied = await admitCheckout(buyers[0], priceASynthetic)
    assert.equal(denied.outcome, 'active_pass')
  })

  await t.test('effective pass deployment and identity matrix fails closed', async () => {
    const call = (environment: string, deploymentIdentifier: string, accountId: string) => commerceDb.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.effective_pass(${environment}::public.governance_environment,
        ${deploymentIdentifier}, ${deployment.issuer}, ${buyers[0].identity.subject}, ${accountId}::uuid)
    `)
    assert.equal((await call('test', deploymentId, buyers[0].account.id)).rows[0].outcome, 'effective')
    await admin.db.execute(sql`
      insert into config_bootstrap_approvals (environment, deployment_id, request_id, reference, approver_id,
        executor, expires_at, plan)
      values ('test', ${deploymentId + '-other'}, ${randomUUID()}, ${randomUUID()}, ${owner.id}, 'fixture',
        now() + interval '10 minutes', '{}'::jsonb)
    `)
    assert.equal((await call('test', deploymentId + '-other', buyers[0].account.id)).rows[0].outcome, 'access_denied')
    await admin.db.execute(sql`
      update config_bootstrap_approvals set revoked_at = now()
      where environment = 'test' and deployment_id = ${deploymentId}
    `)
    assert.equal((await call('test', deploymentId, buyers[0].account.id)).rows[0].outcome, 'access_denied')
    await admin.db.execute(sql`
      update config_bootstrap_approvals set revoked_at = null
      where environment = 'test' and deployment_id = ${deploymentId}
    `)
    assert.equal((await call('development', deploymentId, buyers[0].account.id)).rows[0].outcome, 'access_denied')
    assert.equal((await call('test', deploymentId, buyers[1].account.id)).rows[0].outcome, 'access_denied')
    await admin.db.execute(sql`
      update auth_identities set revoked_at = now()
      where provider = 'clerk' and issuer = ${deployment.issuer} and subject = ${buyers[0].identity.subject}
    `)
    assert.equal((await call('test', deploymentId, buyers[0].account.id)).rows[0].outcome, 'access_denied')
    await admin.db.execute(sql`
      update auth_identities set revoked_at = null
      where provider = 'clerk' and issuer = ${deployment.issuer} and subject = ${buyers[0].identity.subject}
    `)
    await admin.db.execute(sql`
      update release_owner_designations set account_id = ${buyers[1].account.id}, version = version + 1
      where environment = 'test'
    `)
    assert.equal((await call('test', deploymentId, buyers[0].account.id)).rows[0].outcome, 'effective')
    await admin.db.execute(sql`
      update release_owner_designations set account_id = ${owner.id}, version = version + 1
      where environment = 'test'
    `)
  })

  await t.test('composite ownership foreign keys and Gate 1 pin freeze reject tampering', async () => {
    // A payment-free checkout of a ninth buyer carries the FK probes (payments are unique
    // per checkout, so the uniqueness constraint must not mask the ownership violations).
    const probeCheckout = await admitCheckout(buyers[9], priceASynthetic)
    assert.equal(probeCheckout.outcome, 'admitted')
    await assert.rejects(admin.db.execute(sql`
      insert into public.payments (checkout_id, account_id, merchant_account_id, provider_transaction_ref, currency,
        subtotal_minor, tax_minor, total_minor, refund_minor, status, provider_updated_at)
      values (${probeCheckout.checkout_id}, ${buyers[1].account.id}, ${merchant.id}, 'txn-foreign-account',
        'CAD', 1, 0, 1, 0, 'fixture', now())
    `), (error) => pgCode(error) === '23503')
    await assert.rejects(admin.db.execute(sql`
      insert into public.payments (checkout_id, account_id, merchant_account_id, provider_transaction_ref, currency,
        subtotal_minor, tax_minor, total_minor, refund_minor, status, provider_updated_at)
      values (${probeCheckout.checkout_id}, ${buyers[9].account.id}, ${randomUUID()}, 'txn-foreign-merchant',
        'CAD', 1, 0, 1, 0, 'fixture', now())
    `), (error) => pgCode(error) === '23503')
    await admin.db.execute(sql`update public.checkouts set state = 'succeeded' where id = ${probeCheckout.checkout_id}`)
    await assert.rejects(admin.db.execute(sql`
      update public.checkouts set acceptance_id = ${randomUUID()} where id = ${state.checkoutAId}
    `), (error) => /immutable/i.test(pgMessage(error)))
    await assert.rejects(admin.db.execute(sql`
      update public.checkouts set quoted_amount_minor = 5 where id = ${state.checkoutAId}
    `), (error) => /immutable/i.test(pgMessage(error)))
    await admin.db.execute(sql`
      update public.checkouts set state = 'dispatched', provider_checkout_ref = 'co_fixture_1' where id = ${state.checkoutAId}
    `)
    await admin.db.execute(sql`
      update public.checkouts set state = 'pending', provider_checkout_ref = null where id = ${state.checkoutAId}
    `)
    await assert.rejects(admin.db.execute(sql`delete from public.checkouts where id = ${state.checkoutAId}`),
      (error) => /permanent purchase records/i.test(pgMessage(error)))
    for (const statement of [
      sql`update public.catalog_prices set amount_minor = 1 where id = ${priceASynthetic.id}`,
      sql`delete from public.catalog_prices where id = ${priceASynthetic.id}`,
      sql`update public.access_grant_events set reason = 'tampered'`,
      sql`delete from public.access_grant_events`,
      sql`update public.access_grants set revoke_reason = 'tampered'`,
      sql`delete from public.access_grants where id = ${state.grantAId}`,
    ]) {
      await assert.rejects(admin.db.execute(statement),
        (error) => /append-only|immutable|restricted|permanent|frozen/i.test(pgMessage(error)))
    }
    await assert.rejects(admin.db.execute(sql`
      insert into public.access_grants (id, account_id, payment_id, starts_at, ends_at, state)
      values (gen_random_uuid(), ${buyers[0].account.id}, ${state.witnessPayment},
        clock_timestamp(), clock_timestamp() + interval '30 days', 'granted')
    `), (error) => /activate_pass/i.test(pgMessage(error)))
  })

  await t.test('one-active-pass exclusion and duration checks reject direct-SQL tampering', async () => {
    const { rows: grantRows } = await admin.db.execute<{ starts_at: Date; ends_at: Date }>(sql`
      select starts_at, ends_at from public.access_grants where id = ${state.grantAId}
    `)
    const grantRow = grantRows[0]
    const overlapId = randomUUID()
    await admin.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'insert:' + overlapId}, true)`)
      await assert.rejects(tx.execute(sql`
        insert into public.access_grants (id, account_id, payment_id, starts_at, ends_at, state)
        values (${overlapId}, ${buyers[0].account.id}, ${state.paymentId},
          ${grantRow.starts_at}, ${grantRow.ends_at}, 'granted')
      `), (error) => pgCode(error) === '23P01')
    })
    const durationId = randomUUID()
    await admin.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'insert:' + durationId}, true)`)
      await assert.rejects(tx.execute(sql`
        insert into public.access_grants (id, account_id, payment_id, starts_at, ends_at, state)
        values (${durationId}, ${buyers[0].account.id}, ${state.paymentId},
          clock_timestamp(), clock_timestamp() + interval '29 days', 'granted')
      `), (error) => pgCode(error) === '23514')
    })
  })

  await t.test('activation evidence isolation: expiry, mismatch, invalidation and per-axis controls deny', async () => {
    const { rows: grantsBefore } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.access_grants
    `)
    const { rows: ledgerBefore } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.access_grant_events
    `)
    // Each denial case runs on its own buyer with its own admitted checkout and payment,
    // then asserts zero grant and ledger changes account-wide.
    const denial = async (buyer: (typeof buyers)[number], txnRef: string,
      tamper: (payment: string) => Promise<void>, amounts?: { taxMinor: number; totalMinor: number }) => {
      const admitted = await admitCheckout(buyer, priceASynthetic)
      assert.equal(admitted.outcome, 'admitted')
      const payment = await commitWitnessPayment(admitted.checkout_id!, buyer.account, 1000, txnRef, undefined, amounts)
      await tamper(payment)
      const { rows } = await commerceDb.execute<{ outcome: string }>(sql`
        select outcome from commerce_access.activate_pass('test'::public.governance_environment, ${payment}::uuid)
      `)
      assert.equal(rows[0].outcome, 'authority_unavailable')
      const { rows: grantsAfter } = await admin.db.execute<{ count: number }>(sql`
        select count(*)::int as count from public.access_grants
      `)
      assert.equal(grantsAfter[0].count, grantsBefore[0].count)
      const { rows: ledgerAfter } = await admin.db.execute<{ count: number }>(sql`
        select count(*)::int as count from public.access_grant_events
      `)
      assert.equal(ledgerAfter[0].count, ledgerBefore[0].count)
      await admin.db.execute(sql`update public.checkouts set state = 'succeeded' where id = ${admitted.checkout_id}`)
      return admitted.checkout_id!
    }

    // Witness expiry before the authority read.
    await denial(buyers[5], 'txn-expired', async (payment) => {
      await admin.db.execute(sql`
        update commerce_fixture.settlement_witnesses set valid_until = clock_timestamp() - interval '1 second'
        where payment_id = ${payment}
      `)
    })
    // Witness amount no longer binding to the zero-tax payment and frozen quote.
    await denial(buyers[6], 'txn-mismatch', async (payment) => {
      await admin.db.execute(sql`
        update commerce_fixture.settlement_witnesses set amount_minor = 1001 where payment_id = ${payment}
      `)
    })
    // Witness invalidated outright.
    await denial(buyers[7], 'txn-invalid', async (payment) => {
      await admin.db.execute(sql`
        update commerce_fixture.settlement_witnesses set revoked_at = clock_timestamp() where payment_id = ${payment}
      `)
    })
    // The stored checkout binding: a witness reparented to another checkout never binds.
    await denial(buyers[8], 'txn-checkout', async (payment) => {
      await admin.db.execute(sql`
        update commerce_fixture.settlement_witnesses set checkout_id = ${randomUUID()} where payment_id = ${payment}
      `)
    })
    await denial(buyers[9], 'txn-paused', async () => {
      await admin.db.execute(sql`update commerce_fixture.environment_controls set state = 'paused'`)
    })
    await admin.db.execute(sql`update commerce_fixture.environment_controls set state = 'running'`)
    await denial(buyers[9], 'txn-wrong-total', async () => {}, { taxMinor: 0, totalMinor: 1001 })
    await denial(buyers[9], 'txn-nonzero-tax', async () => {}, { taxMinor: 1, totalMinor: 1000 })
    // The separate security axis denies independently of account liveness.
    await denial(buyers[10], 'txn-security', async (payment) => {
      const account = (await admin.db.execute<{ account_id: string }>(sql`
        select account_id::text as account_id from public.payments where id = ${payment}
      `)).rows[0].account_id
      await admin.db.execute(sql`
        update commerce_fixture.activation_controls set state = 'locked'
        where environment = 'test' and account_id = ${account} and key = 'account_security'
      `)
    })
    // The separate privacy axis denies independently as well.
    await denial(buyers[11], 'txn-privacy', async (payment) => {
      const account = (await admin.db.execute<{ account_id: string }>(sql`
        select account_id::text as account_id from public.payments where id = ${payment}
      `)).rows[0].account_id
      await admin.db.execute(sql`
        update commerce_fixture.activation_controls set state = 'restricted'
        where environment = 'test' and account_id = ${account} and key = 'account_privacy'
      `)
    })
    // Restore the per-account control states for the later activation flows.
    await admin.db.execute(sql`
      update commerce_fixture.activation_controls set state = 'clear'
      where environment = 'test' and key in ('account_security', 'account_privacy', 'pass_activation')
    `)

    // Unauthorized evidence writes: the commerce role can neither read nor write the
    // fixture authority, and the private readers stay unexecutable for it.
    await assert.rejects(commerceDb.execute(sql`select * from commerce_fixture.settlement_witnesses`),
      (error) => pgCode(error) === '42501')
    await assert.rejects(commerceDb.execute(sql`update commerce_fixture.activation_controls set state = 'running'`),
      (error) => pgCode(error) === '42501')
    await assert.rejects(commerceDb.execute(sql`
      select commerce_access.activation_settlement('test'::public.governance_environment, ${state.witnessPayment}::uuid)
    `), (error) => pgCode(error) === '42501')
  })

  await t.test('revocation and restoration deny fail-closed with zero state changes', async () => {
    const fabricatedGrant = randomUUID()
    const { rows: missingGrant } = await commerceDb.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.revoke_pass('test'::public.governance_environment, ${deploymentId},
        ${state.witnessPayment}, ${fabricatedGrant}::uuid, ${randomUUID()}::uuid, 'case.1')
    `)
    assert.equal(missingGrant[0].outcome, 'not_found')
    const { rows: revokeDenied } = await commerceDb.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.revoke_pass('test'::public.governance_environment, ${deploymentId},
        ${state.witnessPayment}, ${state.grantAId}::uuid, ${randomUUID()}::uuid, 'case.1')
    `)
    assert.equal(revokeDenied[0].outcome, 'authority_unavailable')

    // A fixture-fabricated revoked grant exercises the restoration bindings without any
    // durable verified billing authority, exactly as Topics 12.5/13.1 will once integrated.
    // Its payment is witness-backed so the authorized-replay path reaches the revoked-grant
    // conflict outcome with valid settlement authority in place.
    const revokedCheckout = await admitCheckout(buyers[4], priceASynthetic)
    assert.equal(revokedCheckout.outcome, 'admitted')
    const revokedPayment = await commitWitnessPayment(revokedCheckout.checkout_id!, buyers[4].account, 1000, 'txn-revoked-grant')
    const revokedGrant = randomUUID()
    const startsAt = new Date(Date.now() + 30 * 86_400_000)
    await admin.db.transaction(async (tx) => {
      await tx.execute(sql`select id from public.accounts where id = ${buyers[4].account.id} for update`)
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'insert:' + revokedGrant}, true)`)
      await tx.execute(sql`
        insert into public.access_grants (id, account_id, payment_id, starts_at, ends_at, state)
        values (${revokedGrant}, ${buyers[4].account.id}, ${revokedPayment},
          ${startsAt.toISOString()}, ${new Date(startsAt.getTime() + 30 * 86_400_000).toISOString()}, 'granted')
      `)
      await tx.execute(sql`select set_config('resume_studio.commerce_ledger_insert', ${revokedGrant}, true)`)
      await tx.execute(sql`
        insert into public.access_grant_events (id, grant_id, account_id, payment_id, event_type, authority,
          case_ref, event_ref, reason, evidence_digest)
        values (gen_random_uuid(), ${revokedGrant}, ${buyers[4].account.id}, ${revokedPayment},
          'granted', 'settlement', ${`case-${revokedGrant}`}, ${`event-${revokedGrant}`},
          'Fixture grant for restoration denial', ${'a'.repeat(64)}::bytea)
      `)
      await tx.execute(sql`select set_config('resume_studio.commerce_ledger_insert', ${revokedGrant}, true)`)
      await tx.execute(sql`
        insert into public.access_grant_events (id, grant_id, account_id, payment_id, event_type, authority,
          case_ref, event_ref, reason, evidence_digest)
        values (gen_random_uuid(), ${revokedGrant}, ${buyers[4].account.id}, ${revokedPayment},
          'revoked', 'dispute', ${`case-${revokedGrant}`}, ${`event-revoke-${revokedGrant}`},
          'Fixture revocation for restoration denial', ${'b'.repeat(64)}::bytea)
      `)
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'update:' + revokedGrant}, true)`)
      await tx.execute(sql`
        update public.access_grants set state = 'revoked', revoked_at = clock_timestamp(), revoke_reason = 'fixture'
        where id = ${revokedGrant}
      `)
    })
    await admin.db.execute(sql`update public.checkouts set state = 'succeeded' where id = ${revokedCheckout.checkout_id}`)
    const revokedEvent = (await admin.db.execute<{ id: string }>(sql`
      select id from public.access_grant_events where grant_id = ${revokedGrant} and event_type = 'revoked'
    `)).rows[0].id
    state.revokedGrantId = revokedGrant
    state.revokedPaymentId = revokedPayment
    state.revokedEventId = revokedEvent
    const { rows: restoreDenied } = await commerceDb.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.restore_pass('test'::public.governance_environment, ${deploymentId},
        ${revokedPayment}, ${revokedGrant}::uuid, ${revokedEvent}::uuid, ${randomUUID()}::uuid)
    `)
    assert.equal(restoreDenied[0].outcome, 'authority_unavailable')
    const { rows: wrongRevocation } = await commerceDb.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.restore_pass('test'::public.governance_environment, ${deploymentId},
        ${revokedPayment}, ${revokedGrant}::uuid, ${randomUUID()}::uuid, ${randomUUID()}::uuid)
    `)
    assert.equal(wrongRevocation[0].outcome, 'not_found')
    // Replay of a revoked grant's payment never returns granted (I3): the typed conflict
    // outcome denies re-activation; restoration is the separate §1.4.6 path.
    const { rows: revokedReplay } = await commerceDb.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.activate_pass('test'::public.governance_environment, ${revokedPayment}::uuid)
    `)
    assert.equal(revokedReplay[0].outcome, 'conflict')
    // An expired-window fixture grant denies restoration with a typed conflict (§1.4.6 vi).
    // Its payment lives on its own admitted checkout (payments are unique per checkout).
    const expiredGrant = randomUUID()
    const expiredCheckout = await admitCheckout(buyers[11], priceASynthetic)
    assert.equal(expiredCheckout.outcome, 'admitted')
    const expiredPayment = (await admin.db.execute<{ id: string }>(sql`
      insert into public.payments (checkout_id, account_id, merchant_account_id, provider_transaction_ref, currency,
        subtotal_minor, tax_minor, total_minor, refund_minor, status, provider_updated_at)
      values (${expiredCheckout.checkout_id}, ${buyers[11].account.id}, ${merchant.id}, 'txn-expired-grant',
        'CAD', 1, 0, 1, 0, 'fixture', now())
      returning id
    `)).rows[0].id
    await admin.db.transaction(async (tx) => {
      await tx.execute(sql`select id from public.accounts where id = ${buyers[11].account.id} for update`)
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'insert:' + expiredGrant}, true)`)
      await tx.execute(sql`
        insert into public.access_grants (id, account_id, payment_id, starts_at, ends_at, state)
        values (${expiredGrant}, ${buyers[11].account.id}, ${expiredPayment},
          now() - interval '744 hours', now() - interval '24 hours', 'granted')
      `)
      await tx.execute(sql`select set_config('resume_studio.commerce_ledger_insert', ${expiredGrant}, true)`)
      await tx.execute(sql`
        insert into public.access_grant_events (id, grant_id, account_id, payment_id, event_type, authority,
          case_ref, event_ref, reason, evidence_digest)
        values (gen_random_uuid(), ${expiredGrant}, ${buyers[11].account.id}, ${expiredPayment},
          'granted', 'settlement', ${`case-${expiredGrant}`}, ${`event-${expiredGrant}`},
          'Fixture grant for expiry denial', ${'c'.repeat(64)}::bytea)
      `)
      await tx.execute(sql`select set_config('resume_studio.commerce_ledger_insert', ${expiredGrant}, true)`)
      await tx.execute(sql`
        insert into public.access_grant_events (id, grant_id, account_id, payment_id, event_type, authority,
          case_ref, event_ref, reason, evidence_digest)
        values (gen_random_uuid(), ${expiredGrant}, ${buyers[11].account.id}, ${expiredPayment},
          'revoked', 'dispute', ${`case-${expiredGrant}`}, ${`event-revoke-${expiredGrant}`},
          'Fixture revocation for expiry denial', ${'d'.repeat(64)}::bytea)
      `)
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'update:' + expiredGrant}, true)`)
      await tx.execute(sql`
        update public.access_grants set state = 'revoked', revoked_at = now(), revoke_reason = 'fixture'
        where id = ${expiredGrant}
      `)
    })
    const expiredEvent = (await admin.db.execute<{ id: string }>(sql`
      select id from public.access_grant_events where grant_id = ${expiredGrant} and event_type = 'revoked'
    `)).rows[0].id
    const { rows: expiredRestore } = await commerceDb.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.restore_pass('test'::public.governance_environment, ${deploymentId},
        ${expiredPayment}, ${expiredGrant}::uuid, ${expiredEvent}::uuid, ${randomUUID()}::uuid)
    `)
    assert.equal(expiredRestore[0].outcome, 'conflict')
    const { rows: grantStates } = await admin.db.execute<{ state: string }>(sql`
      select state from public.access_grants where id in (${state.grantAId}, ${revokedGrant}, ${expiredGrant}) order by id
    `)
    assert.deepEqual(grantStates.map(({ state: grantState }) => grantState).sort(), ['granted', 'revoked', 'revoked'])
    // Two fixture revocations exist and nothing else: zero 'restored' rows, zero live
    // state changes from any denied transition, and no fabricated replay evidence.
    const { rows: revokedLedger } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.access_grant_events where event_type in ('revoked', 'restored')
    `)
    assert.equal(revokedLedger[0].count, 2)
    const { rows: restoredLedger } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.access_grant_events where event_type = 'restored'
    `)
    assert.equal(restoredLedger[0].count, 0)
  })

  const catalogBPolicy = commercePolicyFor(2000)
  catalogBPolicy.offers!.offers.find(({ offerId }) => offerId === 'pass.synthetic')!.allowances.units[0].included = 9

  await t.test('quote freshness: catalog cutover and SKU mismatch reject with zero inserts', async () => {
    await publishOffers(catalogBPolicy, catalogAPolicy)
    const priceRowsB = await frozenPrices()
    assert.equal(priceRowsB.length, 2)
    const priceBSynthetic = priceRowsB.find(({ sku }) => sku === 'pass.synthetic')!
    const priceBPro = priceRowsB.find(({ sku }) => sku === 'pass.pro')!
    assert.notEqual(priceBSynthetic.catalog_version, priceASynthetic.catalog_version)

    // A quote displaced by the catalog cutover rejects as offer_unavailable with zero inserts.
    const displaced = await admitCheckout(buyers[1], priceASynthetic)
    assert.equal(displaced.outcome, 'offer_unavailable')
    const { rows: zeroRows } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.checkouts where account_id = ${buyers[1].account.id}
    `)
    assert.equal(zeroRows[0].count, 0)

    // A SKU mismatch between the request and the quoted price row rejects identically.
    const mismatched = await admitCheckout(buyers[1], priceBPro, { requestedOfferId: 'pass.synthetic' })
    assert.equal(mismatched.outcome, 'offer_unavailable')
    const { rows: stillZero } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.checkouts where account_id = ${buyers[1].account.id}
    `)
    assert.equal(stillZero[0].count, 0)

    // A fresh quote with still-valid acceptance from an earlier publication succeeds; the
    // acceptance provenance catalog may differ from the quote catalog.
    const admitted = await admitCheckout(buyers[1], priceBSynthetic)
    assert.equal(admitted.outcome, 'admitted')
    const { rows: checkoutRows } = await admin.db.execute<{ catalog_id: string; catalog_price_id: string }>(sql`
      select catalog_id, catalog_price_id from public.checkouts where id = ${admitted.checkout_id}
    `)
    assert.equal(checkoutRows[0].catalog_price_id, priceBSynthetic.id)
    const { rows: acceptanceRows } = await admin.db.execute<{ catalog_id: string }>(sql`
      select e.catalog_id from public.policy_acceptance_events e
      join public.checkouts c on c.acceptance_id = e.id
      where c.id = ${admitted.checkout_id}
    `)
    assert.notEqual(acceptanceRows[0].catalog_id, priceBSynthetic.catalog_version)
    const resolvedPending = await resolvePrice(buyers[1], 'pass.synthetic')
    assert.equal(resolvedPending.outcome, 'pending_checkout')
    state.checkoutBId = admitted.checkout_id!
    state.catalogBVersion = priceBSynthetic.catalog_version

    // Catalog B also carries an EFFECTIVE PASS: buyer two admits a B checkout and activates
    // it, so catalog B holds both a pending checkout (buyer one) and an effective B pass
    // before catalog C is published (the explicit §1.4.5 restoration proof).
    const admittedBPass = await admitCheckout(buyers[2], priceBSynthetic)
    assert.equal(admittedBPass.outcome, 'admitted')
    const buyerBPassPayment = await commitWitnessPayment(admittedBPass.checkout_id!, buyers[2].account, 2000, 'txn-b-pass')
    const { rows: bPassRows } = await commerceDb.execute<{ outcome: string; grant_id: string }>(sql`
      select outcome, grant_id from commerce_access.activate_pass('test'::public.governance_environment, ${buyerBPassPayment}::uuid)
    `)
    assert.equal(bPassRows[0].outcome, 'granted')
    state.grantBId = bPassRows[0].grant_id
    const { rows: bPassDetail } = await admin.db.execute<{
      starts_at: string; ends_at: string; purchased_terms: unknown; catalog_price_id: string; amount_minor: string
    }>(sql`
      select g.starts_at::text as starts_at, g.ends_at::text as ends_at, cp.purchased_terms,
        c.catalog_price_id, cp.amount_minor::text as amount_minor
      from public.access_grants g
      join public.payments p on p.id = g.payment_id and p.account_id = g.account_id
      join public.checkouts c on c.id = p.checkout_id and c.account_id = g.account_id
      join public.catalog_prices cp on cp.id = c.catalog_price_id
      where g.id = ${state.grantBId}
    `)
    state.grantBPins = bPassDetail[0]
    const { rows: bCheckoutPins } = await admin.db.execute<{
      quoted_amount_minor: string; catalog_id: string; catalog_price_id: string; route_version_id: string
      accepted_bundle_digest: string; accepted_material_version: string; acceptance_id: string
    }>(sql`
      select quoted_amount_minor::text as quoted_amount_minor, catalog_id::text as catalog_id,
        catalog_price_id::text as catalog_price_id, route_version_id::text as route_version_id,
        accepted_bundle_digest, accepted_material_version, acceptance_id::text as acceptance_id
      from public.checkouts where id = ${state.checkoutBId}
    `)
    state.checkoutBPins = bCheckoutPins[0]
  })

  await t.test('catalog restoration through fresh publication preserves live obligations', async () => {
    // Catalog B holds BOTH a pending checkout (buyer one) and an effective B pass (buyer
    // two) when fresh catalog C is published from catalog A's offer definitions.

    // Publish catalog C restoring catalog A's offer definitions (a fresh publication, never
    // a rollback target), while the same obligations exist.
    const readFrozenOfferDefinitions = async (catalogId: string) =>
      (await admin.db.execute<{ offer: unknown }>(sql`
        select jsonb_build_object('offerId', sku, 'market', market, 'currency', currency,
          'amountMinor', amount_minor, 'routeVersionId', route_version_id, 'providerPriceRef', provider_price_ref)
          || purchased_terms as offer
        from public.catalog_prices where catalog_version_id = ${catalogId} order by sku, market, currency
      `)).rows.map(({ offer }) => offer)
    const definitionsA = await readFrozenOfferDefinitions(priceASynthetic.catalog_version)
    assert.equal(definitionsA.length, 2)
    const catalogCPolicy = commercePolicySchema.parse({
      ...catalogAPolicy, offers: { ...catalogAPolicy.offers!, offers: definitionsA },
    })
    await publishOffers(catalogCPolicy, catalogBPolicy)
    const priceRowsC = await frozenPrices()
    const priceCSynthetic = priceRowsC.find(({ sku }) => sku === 'pass.synthetic')!
    assert.equal(priceCSynthetic.amount_minor, '1000')
    // Fresh catalog C differs from BOTH the historical catalog A and catalog B versions.
    assert.notEqual(priceCSynthetic.catalog_version, priceASynthetic.catalog_version)
    assert.notEqual(priceCSynthetic.catalog_version, state.catalogBVersion)

    assert.deepEqual(await readFrozenOfferDefinitions(priceCSynthetic.catalog_version), definitionsA)

    // New resolution uses catalog C.
    const resolved = await resolvePrice(buyers[3], 'pass.synthetic')
    assert.equal(resolved.outcome, 'available')
    assert.equal(resolved.amount_minor, '1000')
    const { rows: resolvedCatalog } = await admin.db.execute<{ catalog_version: string }>(sql`
      select cp.catalog_version_id::text as catalog_version from public.catalog_prices cp
      where cp.sku = 'pass.synthetic' and cp.id = ${resolved.price_id}
    `)
    assert.equal(resolvedCatalog[0].catalog_version, priceCSynthetic.catalog_version)

    // The exact B pins of the effective pass are unchanged by the C publication: window,
    // purchased terms, catalog price row and amount compare one by one.
    const { rows: afterBPass } = await admin.db.execute<{
      starts_at: string; ends_at: string; purchased_terms: unknown; catalog_price_id: string; amount_minor: string
    }>(sql`
      select g.starts_at::text as starts_at, g.ends_at::text as ends_at, cp.purchased_terms,
        c.catalog_price_id::text as catalog_price_id, cp.amount_minor::text as amount_minor
      from public.access_grants g
      join public.payments p on p.id = g.payment_id and p.account_id = g.account_id
      join public.checkouts c on c.id = p.checkout_id and c.account_id = g.account_id
      join public.catalog_prices cp on cp.id = c.catalog_price_id
      where g.id = ${state.grantBId}
    `)
    assert.deepEqual(afterBPass[0], state.grantBPins)

    // The exact B pins of the pending checkout are equally unchanged.
    const { rows: afterBPins } = await admin.db.execute<{
      quoted_amount_minor: string; catalog_id: string; catalog_price_id: string; route_version_id: string
      accepted_bundle_digest: string; accepted_material_version: string; acceptance_id: string
    }>(sql`
      select quoted_amount_minor::text as quoted_amount_minor, catalog_id::text as catalog_id,
        catalog_price_id::text as catalog_price_id, route_version_id::text as route_version_id,
        accepted_bundle_digest, accepted_material_version, acceptance_id::text as acceptance_id
      from public.checkouts where id = ${state.checkoutBId}
    `)
    assert.deepEqual(afterBPins[0], state.checkoutBPins)

    // The pre-existing pending checkout still settles on its originally pinned catalog B row.
    const buyerBPayment = await commitWitnessPayment(state.checkoutBId!, buyers[1].account, 2000, 'txn-settle-b')
    const { rows: settlementRows } = await commerceDb.execute<{ outcome: string; grant_id: string }>(sql`
      select outcome, grant_id from commerce_access.activate_pass('test'::public.governance_environment, ${buyerBPayment}::uuid)
    `)
    assert.equal(settlementRows[0].outcome, 'granted')
    const { rows: settledTerms } = await admin.db.execute<{ amount_minor: string; purchased_terms: unknown }>(sql`
      select cp.amount_minor::text as amount_minor, cp.purchased_terms
      from public.access_grants g
      join public.payments p on p.id = g.payment_id
      join public.checkouts c on c.id = p.checkout_id
      join public.catalog_prices cp on cp.id = c.catalog_price_id
      where g.id = ${settlementRows[0].grant_id}
    `)
    assert.equal(settledTerms[0].amount_minor, '2000')
    assert.deepEqual(settledTerms[0].purchased_terms, state.grantBPins!.purchased_terms)

    const { rows: effectiveB } = await commerceDb.execute<{ outcome: string; purchased_terms: unknown }>(sql`
      select outcome, purchased_terms from commerce_access.effective_pass(
        'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
        ${buyers[2].identity.subject}, ${buyers[2].account.id})
    `)
    assert.equal(effectiveB[0].outcome, 'effective')
    assert.deepEqual(effectiveB[0].purchased_terms, state.grantBPins!.purchased_terms)
    assert.notDeepEqual((effectiveB[0].purchased_terms as { allowances: unknown }).allowances,
      catalogCPolicy.offers!.offers.find(({ offerId }) => offerId === 'pass.synthetic')!.allowances)
    const { rows: activeCatalog } = await admin.db.execute<{ catalog_id: string }>(sql`
      select catalog_id from config_publications p
      join active_config_publications a on a.environment = p.environment and a.publication_id = p.id
      where p.environment = 'test'
    `)
    const { rows: restoredRows } = await admin.db.execute<{ catalog_version: string }>(sql`
      select catalog_version_id::text as catalog_version from public.catalog_prices where id = ${priceCSynthetic.id}
    `)
    assert.equal(activeCatalog[0].catalog_id, restoredRows[0].catalog_version)
  })

  await t.test('same-catalog rollback of an unrelated section succeeds and catalog-changing rollback denies', async () => {
    const beforePresentation = await currentPublication()
    const rollbackBuyer = buyers[12]
    const price = (await frozenPrices()).find(({ sku }) => sku === 'pass.synthetic')!
    const checkout = await admitCheckout(rollbackBuyer, price)
    assert.equal(checkout.outcome, 'admitted')
    const readPending = async () => (await admin.db.execute<{ pins: unknown; state: string }>(sql`
      select to_jsonb(c) - 'updated_at' as pins, c.state
      from public.checkouts c where c.id = ${checkout.checkout_id}
    `)).rows[0]
    const pendingBefore = await readPending()
    assert.equal(pendingBefore.state, 'pending')
    const { rows: pinsBefore } = await admin.db.execute<{
      starts_at: string; ends_at: string; purchased_terms: unknown
    }>(sql`
      select g.starts_at::text as starts_at, g.ends_at::text as ends_at, cp.purchased_terms
      from public.access_grants g
      join public.payments p on p.id = g.payment_id and p.account_id = g.account_id
      join public.checkouts c on c.id = p.checkout_id and c.account_id = g.account_id
      join public.catalog_prices cp on cp.id = c.catalog_price_id
      where g.id = ${state.grantBId}
    `)
    await publishPresentationChange()
    const presentationPublication = await currentPublication()
    const receipt = await governance.rollbackSettings(actor(), {
      requestId: randomUUID(), reason: 'Roll back the unrelated presentation change',
      expectedActivePublication: { kind: 'published', publication: { id: presentationPublication.id, version: presentationPublication.version } },
      target: { kind: 'published', publication: { id: beforePresentation.id, version: beforePresentation.version } },
    })
    assert.ok(receipt)
    assert.deepEqual(await readPending(), pendingBefore)
    const { rows: pinsAfter } = await admin.db.execute<{
      starts_at: string; ends_at: string; purchased_terms: unknown
    }>(sql`
      select g.starts_at::text as starts_at, g.ends_at::text as ends_at, cp.purchased_terms
      from public.access_grants g
      join public.payments p on p.id = g.payment_id and p.account_id = g.account_id
      join public.checkouts c on c.id = p.checkout_id and c.account_id = g.account_id
      join public.catalog_prices cp on cp.id = c.catalog_price_id
      where g.id = ${state.grantBId}
    `)
    assert.deepEqual(pinsAfter[0], pinsBefore[0])

    const settlement = await commitWitnessPayment(checkout.checkout_id!, rollbackBuyer.account, 1000, 'txn-after-rollback')
    const { rows: settled } = await commerceDb.execute<{ outcome: string; grant_id: string }>(sql`
      select outcome, grant_id from commerce_access.activate_pass('test', ${settlement}::uuid)
    `)
    assert.equal(settled[0].outcome, 'granted')
    const { rows: settledPrice } = await admin.db.execute<{ catalog_price_id: string }>(sql`
      select c.catalog_price_id from public.access_grants g
      join public.payments p on p.id = g.payment_id join public.checkouts c on c.id = p.checkout_id
      where g.id = ${settled[0].grant_id}
    `)
    assert.equal(settledPrice[0].catalog_price_id, price.id)
    assert.deepEqual(await readPending(), pendingBefore)

    // A rollback targeting a publication of a different catalog version is denied outright.
    const active = await currentPublication()
    await assertGovernance(governance.rollbackSettings(actor(), {
      requestId: randomUUID(), reason: 'Roll back to a publication with a different catalog',
      expectedActivePublication: { kind: 'published', publication: { id: active.id, version: active.version } },
      target: await publicationBy(2),
    }), 'access_denied')
    const { rows: afterRows } = await admin.db.execute<{ version: number }>(sql`
      select p.version from config_publications p
      join active_config_publications a on a.environment = p.environment and a.publication_id = p.id
      where p.environment = 'test'
    `)
    assert.equal(afterRows[0].version, active.version)
  })

  await t.test('quote expiry during the account wait denies pre-insert with zero insert attempts', async () => {
    const buyer = buyers[3]
    const priceRows = await frozenPrices()
    const price = priceRows.find(({ sku }) => sku === 'pass.synthetic')!
    const { rows: windowRows } = await admin.db.execute<{ at: Date }>(sql`
      select clock_timestamp() + interval '400 milliseconds' as at
    `)
    const expiresAt = windowRows[0].at
    // The insert-attempt trace: a session-scoped advisory lock taken by an AFTER INSERT
    // trigger survives transaction rollback, so a live lock proves an insert was attempted
    // while its absence proves zero insert attempts.
    await admin.db.execute(sql`
      create or replace function commerce_fixture.trace_checkout_insert() returns trigger
      language plpgsql as $trace$
      begin
        perform pg_advisory_lock(6161001);
        return null;
      end
      $trace$
    `)
    await admin.db.execute(sql`
      create trigger checkouts_trace_insert after insert on public.checkouts
      for each row execute function commerce_fixture.trace_checkout_insert()
    `)
    const holderReady = latch<void>()
    const releaseHolder = latch<void>()
    const holder = admin.db.transaction(async (tx) => {
      await tx.execute(sql`select id from public.accounts where id = ${buyer.account.id} for update`)
      holderReady.resolve()
      await releaseHolder.promise
    })
    await holderReady.promise
    const admission = admitCheckout(buyer, price, { expiresAt })
    let blocked = false
    const deadline = Date.now() + 4_000
    do {
      const { rows } = await admin.db.execute<{ blocked: boolean }>(sql`
        select exists (
          select from pg_stat_activity where usename = ${logins.commerce} and wait_event_type = 'Lock'
            and query ilike '%admit_checkout%'
        ) as blocked
      `)
      blocked = rows[0].blocked
      if (blocked) break
      await delay(10)
    } while (Date.now() < deadline)
    assert.ok(blocked, 'the admission must wait on the held account row lock')
    await delay(450)
    releaseHolder.resolve()
    await holder
    const denied = await admission
    assert.equal(denied.outcome, 'offer_unavailable')
    const { rows: zeroRows } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.checkouts where account_id = ${buyer.account.id}
    `)
    assert.equal(zeroRows[0].count, 0)
    const { rows: attemptRows } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from pg_locks where locktype = 'advisory' and objid = 6161001
    `)
    assert.equal(attemptRows[0].count, 0, 'zero insert attempts must be observable through the trace lock')
    await admin.db.execute(sql`drop trigger checkouts_trace_insert on public.checkouts`)
    await admin.db.execute(sql`drop function commerce_fixture.trace_checkout_insert()`)
  })

  await t.test('independently forced post-insert quote expiry aborts with rollback and no receipt', async (subtest) => {
    const buyer = buyers[4]
    const priceRows = await frozenPrices()
    const price = priceRows.find(({ sku }) => sku === 'pass.synthetic')!
    const { rows: beforeRows } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.checkouts where account_id = ${buyer.account.id}
    `)
    const { rows: windowRows } = await admin.db.execute<{ at: Date }>(sql`
      select clock_timestamp() + interval '1200 milliseconds' as at
    `)
    const expiresAt = windowRows[0].at
    // Intercept only the last offer probe, after checkout INSERT and the initial
    // post-write clock check. The price membership predicate itself still runs.
    await admin.db.execute(sql`
      alter function commerce_access.active_offer_matches(public.governance_environment, uuid)
        rename to fixture_original_offer_matches;
      create function commerce_access.active_offer_matches(
        bound_environment public.governance_environment, bound_price_id uuid
      ) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $trace$
      begin
        if exists (select from public.checkouts c where c.account_id = ${sql.raw(`'${buyer.account.id}'::uuid`)}
          and c.catalog_price_id = bound_price_id) then
          perform pg_advisory_lock(6161002);
          perform pg_advisory_xact_lock(6161003);
        end if;
        return commerce_access.fixture_original_offer_matches(bound_environment, bound_price_id);
      end
      $trace$;
      revoke all on function commerce_access.active_offer_matches(public.governance_environment, uuid) from public;
    `)
    subtest.after(async () => {
      await admin.db.execute(sql`
        drop function commerce_access.active_offer_matches(public.governance_environment, uuid);
        alter function commerce_access.fixture_original_offer_matches(public.governance_environment, uuid)
          rename to active_offer_matches;
      `)
    })
    const rendezvousReady = latch<void>()
    const releaseRendezvous = latch<void>()
    const rendezvous = admin.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(6161003)`)
      rendezvousReady.resolve()
      await releaseRendezvous.promise
    })
    await rendezvousReady.promise
    const outcome = admitCheckout(buyer, price, { expiresAt }).then(() => null, (error: unknown) => error)
    let inserted = false
    const deadline = Date.now() + 4_000
    do {
      const { rows } = await admin.db.execute<{ count: number }>(sql`
        select count(*)::int as count from pg_locks where locktype = 'advisory' and objid = 6161002
      `)
      inserted = rows[0].count > 0
      if (inserted) break
      await delay(10)
    } while (Date.now() < deadline)
    try {
      assert.ok(inserted, 'the final offer probe must run after the inserted checkout is visible')
      await delay(1_300)
    } finally {
      releaseRendezvous.resolve()
    }
    await rendezvous
    assert.equal(pgCode(await outcome), '40001')
    const { rows: zeroRows } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.checkouts where account_id = ${buyer.account.id}
    `)
    assert.equal(zeroRows[0].count, beforeRows[0].count)
    // The trace lock proves the insert really executed before the whole transaction, its
    // checkout row included, rolled back with no receipt.
    const { rows: proofRows } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from pg_locks where locktype = 'advisory' and objid = 6161002
    `)
    assert.equal(proofRows[0].count, 1)

  })


  await t.test('NULL Gate 1 outcomes deny before insertion and roll back after insertion', async () => {
    const buyer = buyers[4]
    const price = (await frozenPrices()).find(({ sku }) => sku === 'pass.synthetic')!
    const { rows } = await admin.db.execute<{ definition: string }>(sql`
      select pg_get_functiondef('policy_access.verify_purchase_admission(
        public.governance_environment,text,text,bigint,boolean,bigint,text,text,text)'::regprocedure) as definition
    `)
    const { definition } = rows[0]
    assert.ok(definition.includes("RETURN QUERY SELECT 'admitted'::text,"))
    const requestId = randomUUID()
    try {
      await admin.db.execute(sql.raw(definition.replace("SELECT 'admitted'::text,", 'SELECT NULL::text,')))
      assert.equal((await admitCheckout(buyer, price, { requestId })).outcome, 'unavailable')
      await admin.db.execute(sql.raw(definition.replace("SELECT 'admitted'::text,", `SELECT CASE WHEN EXISTS (
        SELECT FROM public.checkouts c WHERE c.request_id = '${requestId}'::uuid
      ) THEN NULL::text ELSE 'admitted'::text END,`)))
      await assert.rejects(admitCheckout(buyer, price, { requestId }), (error) => pgCode(error) === '40001')
      const { rows: inserted } = await admin.db.execute(sql`select id from public.checkouts where request_id = ${requestId}`)
      assert.equal(inserted.length, 0)
    } finally {
      await admin.db.execute(sql.raw(definition))
    }
  })

  await t.test('admission and activation serialize deterministically in both commit orders across two eligible merchants', async () => {
    // Publish a fresh catalog with BOTH eligible merchant routes so concurrent admissions
    // can quote different routes concurrently.
    await publishOffers(twoRouteCommercePolicy(1000, 1500), commercePolicyFor(1000))
    await appendUsdAcceptance(buyers[7])
    await appendUsdAcceptance(buyers[8])
    const priceRows = await frozenPrices()
    assert.equal(priceRows.length, 3)
    const price = priceRows.find(({ sku }) => sku === 'pass.synthetic')!
    const usdPrice = priceRows.find(({ sku }) => sku === 'pass.usd')!

    // Order A - activation commits first: while the activation waits on the exclusive #2
    // account lock, the second admission is held back deterministically, then sees the
    // committed pass as an active_pass denial.
    const buyerA = buyers[3]
    const admittedA = await admitCheckout(buyerA, price)
    assert.equal(admittedA.outcome, 'admitted')
    const paymentA = await commitWitnessPayment(admittedA.checkout_id!, buyerA.account, 1000, 'txn-order-a')
    await admin.db.execute(sql`update public.checkouts set state = 'succeeded' where id = ${admittedA.checkout_id}`)
    const activationReady = latch<void>()
    const releaseActivation = latch<void>()
    const activationHolder = admin.db.transaction(async (tx) => {
      await tx.execute(sql`select id from public.accounts where id = ${buyerA.account.id} for update`)
      activationReady.resolve()
      await releaseActivation.promise
    })
    await activationReady.promise
    // A dedicated backend connection (not the pool) makes the rendezvous deterministic:
    // the activation dispatches immediately and observably parks on the held #2 lock.
    const commerceActivationClient = await connectCommerceClient()
    const activationFirst = commerceActivationClient
      .query<{ outcome: string; grant_id: string }>(
        'select outcome, grant_id from commerce_access.activate_pass($1::public.governance_environment, $2::uuid)',
        ['test', paymentA],
      )
    let activationBlocked = false
    let deadlineA = Date.now() + 4_000
    do {
      const { rows } = await admin.db.execute<{ blocked: boolean }>(sql`
        select exists (
          select from pg_stat_activity where usename = ${logins.commerce} and wait_event_type = 'Lock'
            and query ilike '%activate_pass%'
        ) as blocked
      `)
      activationBlocked = rows[0].blocked
      if (activationBlocked) break
      await delay(10)
    } while (Date.now() < deadlineA)
    try {
      assert.ok(activationBlocked, 'the activation must wait on the held #2 account row lock')
    } finally {
      releaseActivation.resolve()
    }
    await activationHolder
    const activatedFirst = await activationFirst
    await commerceActivationClient.end()
    assert.equal(activatedFirst.rows[0].outcome, 'granted')
    const secondAdmission = await admitCheckout(buyerA, price)
    assert.equal(secondAdmission.outcome, 'active_pass')

    // Order B - admission commits first: the admission holds the #2 lock through its
    // transaction while the activation waits deterministically, then settles the admitted
    // checkout once released.
    const buyerB = buyers[4]
    const admissionReady = latch<void>()
    const releaseAdmission = latch<void>()
    const admissionHolder = admin.db.transaction(async (tx) => {
      await tx.execute(sql`select id from public.accounts where id = ${buyerB.account.id} for update`)
      admissionReady.resolve()
      await releaseAdmission.promise
    })
    await admissionReady.promise
    const commerceAdmissionClient = await connectCommerceClient()
    const expiresAtB = await quoteWindow()
    const admissionFirst = commerceAdmissionClient
      .query<{ outcome: string; checkout_id: string | null }>(
        `select outcome, checkout_id from commerce_access.admit_checkout(
          $1::public.governance_environment, $2, $3, $4::bigint, $5, $6::bigint, $7, $8, $9,
          $10::uuid, $11::uuid, $12::uuid, $13::uuid, 1000::bigint, 'CAD', $14)`,
        ['test', deploymentId, deployment.issuer, identityDeployment.providerMaxSessionAgeMs,
          identityDeployment.providerActivityQualified, identityDeployment.providerTokenLifetimeMs,
          buyerB.identity.subject, syntheticMarketA, 'pass.synthetic', buyerB.account.id,
          price.id, randomUUID(), merchant.id, new Date(expiresAtB as unknown as string).toISOString()],
      )
    let admissionBlocked = false
    let deadlineB = Date.now() + 4_000
    do {
      const { rows } = await admin.db.execute<{ blocked: boolean }>(sql`
        select exists (
          select from pg_stat_activity where usename = ${logins.commerce} and wait_event_type = 'Lock'
            and query ilike '%admit_checkout%'
        ) as blocked
      `)
      admissionBlocked = rows[0].blocked
      if (admissionBlocked) break
      await delay(10)
    } while (Date.now() < deadlineB)
    try {
      assert.ok(admissionBlocked, 'the admission must wait on the held #2 account row lock')
    } finally {
      releaseAdmission.resolve()
    }
    await admissionHolder
    const admittedB = await admissionFirst
    await commerceAdmissionClient.end()
    assert.equal(admittedB.rows[0].outcome, 'admitted')
    const paymentB = await commitWitnessPayment(admittedB.rows[0].checkout_id!, buyerB.account, 1000, 'txn-order-b')
    const raceActivation = await commerceDb.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.activate_pass('test'::public.governance_environment, ${paymentB}::uuid)
    `)
    assert.equal(raceActivation.rows[0].outcome, 'granted')
    await admin.db.execute(sql`update public.checkouts set state = 'succeeded' where id = ${admittedB.rows[0].checkout_id}`)

    // Two concurrent admissions across the two eligible merchants quote different routes
    // concurrently and both commit without deadlock or denial.
    const [routeOne, routeTwo] = await Promise.all([
      admitCheckout(buyers[6], price),
      admitCheckout(buyers[8], usdPrice, { merchantAccount: merchant2.id, currency: 'USD' }),
    ])
    assert.equal(routeOne.outcome, 'admitted')
    assert.equal(routeTwo.outcome, 'admitted')
    assert.equal(routeOne.merchant_account_id, merchant.id)
    assert.equal(routeTwo.merchant_account_id, merchant2.id)
    await admin.db.execute(sql`update public.checkouts set state = 'succeeded' where id = ${routeOne.checkout_id}`)
    await admin.db.execute(sql`update public.checkouts set state = 'succeeded' where id = ${routeTwo.checkout_id}`)
  })

  // 12.1.5 audit remediation (§4 race matrix "Concurrent new-checkout admission vs.
  // activation of an earlier verified payment"): actual same-account contention through the
  // restricted entry points — both operations concurrently in flight, the lock winner
  // parked INSIDE its exclusive-#2 critical section on a fixture row so the loser provably
  // queues on the WINNING OPERATION's backend (pg_blocking_pids), in both commit orders and
  // at the exact expiry instant (§4 F4: "both commit orders and the boundary instant").
  function boundedLatch<T>(deadlineMs = 10_000) {
    let resolve!: (value: T) => void
    let reject!: (error: Error) => void
    const timer = setTimeout(() => reject(new Error('fixture latch deadline exceeded')), deadlineMs)
    timer.unref?.()
    const promise = new Promise<T>((done, fail) => {
      resolve = (value) => { clearTimeout(timer); done(value) }
      reject = (error) => { clearTimeout(timer); fail(error) }
    })
    return { promise, resolve, fail: reject }
  }
  type GrantsAdminTx = Parameters<Parameters<typeof admin.db.transaction>[0]>[0]
  function grantsRowHold(execute: (tx: GrantsAdminTx) => Promise<unknown>, acquireDeadlineMs = 10_000) {
    const locked = boundedLatch<number>(acquireDeadlineMs)
    const release = boundedLatch<void>()
    const held = admin.db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
      await execute(tx)
      locked.resolve(rows[0]!.pid)
      await release.promise
    })
    held.then(() => {}, (error) => {
      locked.fail(error instanceof Error ? error : new Error('fixture holder transaction failed', { cause: error }))
    })
    return { locked, release, held }
  }
  async function grantsSessionBlockedBy(blocker: number, pattern: RegExp, limitMs = 5_000) {
    const deadline = Date.now() + limitMs
    for (;;) {
      const { rows } = await admin.db.execute<{ pid: number; blockers: number[]; query: string }>(sql`
        select pid, pg_blocking_pids(pid) as blockers, query from pg_stat_activity
        where cardinality(pg_blocking_pids(pid)) > 0 and pid <> pg_backend_pid()`)
      const hit = rows.find(({ blockers, query }) => blockers.includes(blocker) && pattern.test(query))
      if (hit) return hit
      if (Date.now() > deadline) return undefined
      await delay(25)
    }
  }
  // The dedicated backend's pid (pg maintains it at runtime; the typings omit it).
  const backendPid = (client: PgClient) => (client as unknown as { processID: number }).processID
  async function stageAuditRacer(name: string) {
    const [account] = await admin.db.insert(accounts).values({}).returning()
    const racer = { account, identity: { provider: 'clerk' as const, issuer: deployment.issuer, subject: `user_buyer_${name}_${suffix}` } }
    await admin.db.insert(authIdentities).values({ ...racer.identity, accountId: account.id })
    for (const key of ['account_security', 'account_privacy']) {
      await admin.db.execute(sql`insert into commerce_fixture.activation_controls
        (environment, account_id, key, state, valid_until)
        values ('test', ${account.id}, ${key}, 'clear', clock_timestamp() + interval '2 hours')`)
    }
    const eligDigest = createHash('sha256').update(JSON.stringify({
      expectedMarketPolicyVersion: 'elig-mkt-alpha.1',
      expectedStatementVersion: 'synthetic-stmt-a.1',
      market: syntheticMarketA,
    })).digest('hex')
    const { rows: eligRows } = await eligibilityDb.execute<{ status: string }>(sql`
      select status from eligibility_access.append_eligibility(
        'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
        ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
        ${identityDeployment.providerTokenLifetimeMs}::bigint, ${racer.identity.subject},
        'attested', ${syntheticMarketA}, 'elig-mkt-alpha.1', 'synthetic-stmt-a.1',
        ${randomUUID()}::uuid, ${eligDigest})
    `)
    assert.equal(eligRows[0].status, 'recorded')
    await reAccept(racer, 'pass.synthetic')
    return racer
  }
  const raceAdmitSql = `select outcome, checkout_id from commerce_access.admit_checkout(
    $1::public.governance_environment, $2, $3, $4::bigint, $5, $6::bigint, $7, $8, $9,
    $10::uuid, $11::uuid, $12::uuid, $13::uuid, $14::bigint, 'CAD', $15)`
  const raceActivateSql = 'select outcome, grant_id from commerce_access.activate_pass($1::public.governance_environment, $2::uuid)'
  const raceAdmitArgs = (buyer: { account: { id: string }; identity: { subject: string } },
    priceId: string, amountMinor: number, requestId: string, quotedExpiresAt: string) =>
    ['test', deploymentId, deployment.issuer, identityDeployment.providerMaxSessionAgeMs,
      identityDeployment.providerActivityQualified, identityDeployment.providerTokenLifetimeMs,
      buyer.identity.subject, syntheticMarketA, 'pass.synthetic', buyer.account.id,
      priceId, requestId, merchant.id, amountMinor, quotedExpiresAt]
  const grantsCheckoutStates = async (accountId: string) => (await admin.db.execute<{ state: string }>(sql`
    select state from public.checkouts where account_id = ${accountId}::uuid order by state, id
  `)).rows.map(({ state }) => state)
  const grantsGrantLedger = async (accountId: string) => (await admin.db.execute<{ event_type: string }>(sql`
    select event_type from public.access_grant_events where account_id = ${accountId}::uuid
  `)).rows.map(({ event_type }) => event_type)

  await t.test('same-account admission and activation contend on #2 in both commit orders', async () => {
    const priceRow = (await frozenPrices()).find(({ sku }) => sku === 'pass.synthetic')!

    // Order one — the activation wins #2: it is parked inside its critical section on the
    // fixture activation controls (read FOR SHARE immediately after #2), so the racing
    // admission queues on the ACTIVATION backend holding the account lock.
    const racerOne = await stageAuditRacer('racerone')
    const stagedOne = await admitCheckout(racerOne, priceRow)
    assert.equal(stagedOne.outcome, 'admitted')
    const paymentOne = await commitWitnessPayment(stagedOne.checkout_id!, racerOne.account, 1000, `txn-race-one-${suffix}`)
    await admin.db.execute(sql`update public.checkouts set state = 'succeeded' where id = ${stagedOne.checkout_id}`)

    const controlsHold = grantsRowHold((tx) => tx.execute(sql`update commerce_fixture.activation_controls
      set state = state where environment = 'test' and account_id = ${racerOne.account.id}
        and key in ('account_security', 'account_privacy')`))
    const controlsHolderPid = await controlsHold.locked.promise
    const activationOne = await connectCommerceClient()
    const admissionOne = await connectCommerceClient()
    let activationPromise: Promise<{ rows: Array<{ outcome: string; grant_id: string }> }> | undefined
    let admissionPromise: Promise<{ rows: Array<{ outcome: string; checkout_id: string }> }> | undefined
    try {
      activationPromise = activationOne.query(raceActivateSql, ['test', paymentOne])
      const parkedActivation = await grantsSessionBlockedBy(controlsHolderPid, /activate_pass/)
      assert.ok(parkedActivation, 'the activation must park inside its #2 critical section on the fixture controls')
      assert.equal(parkedActivation.pid, backendPid(activationOne), 'the parked activation backend is the dispatched client')
      admissionPromise = admissionOne.query(raceAdmitSql,
        raceAdmitArgs(racerOne, priceRow.id, 1000, randomUUID(), await quoteWindow() as unknown as string))
      try {
        const queuedAdmission = await grantsSessionBlockedBy(backendPid(activationOne), /admit_checkout/)
        assert.ok(queuedAdmission, 'the racing admission must be blocked by the activation backend holding #2')
        assert.equal(queuedAdmission.pid, backendPid(admissionOne), 'the racing admission backend is the dispatched client')
        assert.ok(queuedAdmission.blockers.includes(backendPid(activationOne)),
          'pg_blocking_pids proves the admission waits on the activation backend')
        // Both operations are now concurrently in flight on the same account.
      } finally {
        controlsHold.release.resolve()
      }
      await controlsHold.held
      const activationRows = (await activationPromise).rows
      const admissionRows = (await admissionPromise).rows
      assert.equal(activationRows[0].outcome, 'granted', 'the activation-first order grants the pass')
      assert.equal(admissionRows[0].outcome, 'active_pass',
        'the racing admission rejects active_pass after the activation commits')
      const { rows: oneGrantRows } = await admin.db.execute<{ count: number }>(sql`
        select count(*)::int as count from public.access_grants where account_id = ${racerOne.account.id}::uuid`)
      assert.equal(oneGrantRows[0].count, 1, 'exactly one grant survives the race')
      const { rows: oneWindow } = await admin.db.execute<{ starts_at: string; ends_at: string }>(sql`
        select starts_at::text, ends_at::text from public.access_grants where account_id = ${racerOne.account.id}::uuid`)
      assert.equal(Date.parse(oneWindow[0].ends_at) - Date.parse(oneWindow[0].starts_at), 30 * 86_400_000,
        'the surviving grant spans exactly 30 days (I2)')
      assert.deepEqual(await grantsGrantLedger(racerOne.account.id), ['granted'],
        'exactly one granted ledger row survives the race (I8)')
      assert.deepEqual(await grantsCheckoutStates(racerOne.account.id), ['succeeded'],
        'the denied admission leaves zero checkout rows')
    } finally {
      await activationPromise?.catch(() => {})
      await admissionPromise?.catch(() => {})
      await activationOne.end().catch(() => {})
      await admissionOne.end().catch(() => {})
    }

    // Order two — the admission wins #2: it is parked inside its critical section on the
    // active route qualification row (the sorted FOR SHARE union read right after #2), so
    // the racing activation queues on the ADMISSION backend. A pending checkout alone
    // never blocks a verified payment's activation (§4).
    const racerTwo = await stageAuditRacer('racertwo')
    const stagedTwo = await admitCheckout(racerTwo, priceRow)
    assert.equal(stagedTwo.outcome, 'admitted')
    const paymentTwo = await commitWitnessPayment(stagedTwo.checkout_id!, racerTwo.account, 1000, `txn-race-two-${suffix}`)
    await admin.db.execute(sql`update public.checkouts set state = 'succeeded' where id = ${stagedTwo.checkout_id}`)

    const qualificationHold = grantsRowHold((tx) => tx.execute(sql`update public.identity_qualifications
      set evidence = evidence where environment = 'test' and deployment_id = ${deploymentId} and id = ${qualification}`))
    const qualificationHolderPid = await qualificationHold.locked.promise
    const admissionTwo = await connectCommerceClient()
    const activationTwo = await connectCommerceClient()
    let admissionTwoPromise: Promise<{ rows: Array<{ outcome: string; checkout_id: string }> }> | undefined
    let activationTwoPromise: Promise<{ rows: Array<{ outcome: string; grant_id: string }> }> | undefined
    try {
      admissionTwoPromise = admissionTwo.query(raceAdmitSql,
        raceAdmitArgs(racerTwo, priceRow.id, 1000, randomUUID(), await quoteWindow() as unknown as string))
      const parkedAdmission = await grantsSessionBlockedBy(qualificationHolderPid, /admit_checkout/)
      assert.ok(parkedAdmission, 'the admission must park inside its #2 critical section on the qualification union')
      assert.equal(parkedAdmission.pid, backendPid(admissionTwo), 'the parked admission backend is the dispatched client')
      activationTwoPromise = activationTwo.query(raceActivateSql, ['test', paymentTwo])
      try {
        const queuedActivation = await grantsSessionBlockedBy(backendPid(admissionTwo), /activate_pass/)
        assert.ok(queuedActivation, 'the racing activation must be blocked by the admission backend holding #2')
        assert.equal(queuedActivation.pid, backendPid(activationTwo), 'the racing activation backend is the dispatched client')
        assert.ok(queuedActivation.blockers.includes(backendPid(admissionTwo)),
          'pg_blocking_pids proves the activation waits on the admission backend')
      } finally {
        qualificationHold.release.resolve()
      }
      await qualificationHold.held
      const admissionRows = (await admissionTwoPromise).rows
      const activationRows = (await activationTwoPromise).rows
      assert.equal(admissionRows[0].outcome, 'admitted', 'the admission-first order commits the new checkout')
      assert.equal(activationRows[0].outcome, 'granted',
        'the racing activation still grants after the admission commits')
      const { rows: twoGrantRows } = await admin.db.execute<{ count: number }>(sql`
        select count(*)::int as count from public.access_grants where account_id = ${racerTwo.account.id}::uuid`)
      assert.equal(twoGrantRows[0].count, 1, 'exactly one grant survives the race')
      assert.deepEqual(await grantsGrantLedger(racerTwo.account.id), ['granted'],
        'exactly one granted ledger row survives the race (I8)')
      assert.deepEqual(await grantsCheckoutStates(racerTwo.account.id), ['pending', 'succeeded'],
        'the committed admission leaves exactly one pending checkout row')
    } finally {
      await admissionTwoPromise?.catch(() => {})
      await activationTwoPromise?.catch(() => {})
      await admissionTwo.end().catch(() => {})
      await activationTwo.end().catch(() => {})
    }
  })

  await t.test('the same-account race at the exact expiry instant resolves deterministically in both commit orders', async () => {
    // §4 F4: at now_ts = ends_at the old pass no longer covers, a new grant may start, and
    // the admission is no longer blocked by the expired pass. The boundary instant is
    // captured once from the database and pinned through the disposable clock seam on both
    // racing backends, so both orders are observed at the exact instant, deterministically.
    const priceRow = (await frozenPrices()).find(({ sku }) => sku === 'pass.synthetic')!
    const { rows: instantRows } = await admin.db.execute<{ boundary: string; quote_expiry: string }>(sql`
      select t.ends_at::text as boundary, (t.ends_at + interval '10 minutes')::text as quote_expiry
      from (select clock_timestamp() - interval '1 hour' as ends_at) t
    `)
    const boundary = instantRows[0].boundary
    const quoteExpiry = instantRows[0].quote_expiry
    const stageBoundaryRacer = async (name: string) => {
      const racer = await stageAuditRacer(name)
      const stagedOld = await admitCheckout(racer, priceRow)
      assert.equal(stagedOld.outcome, 'admitted')
      const oldPayment = await commitWitnessPayment(stagedOld.checkout_id!, racer.account, 1000, `txn-race-bx-old-${name}-${suffix}`)
      await admin.db.execute(sql`update public.checkouts set state = 'succeeded' where id = ${stagedOld.checkout_id}`)
      const stagedNew = await admitCheckout(racer, priceRow)
      assert.equal(stagedNew.outcome, 'admitted')
      const newPayment = await commitWitnessPayment(stagedNew.checkout_id!, racer.account, 1000, `txn-race-bx-new-${name}-${suffix}`)
      await admin.db.execute(sql`update public.checkouts set state = 'succeeded' where id = ${stagedNew.checkout_id}`)
      return { racer, oldPayment, newPayment }
    }
    const insertExpiredPassFixture = async (racer: Awaited<ReturnType<typeof stageAuditRacer>>, paymentId: string) => {
      const oldGrantId = randomUUID()
      await admin.db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'insert:' + oldGrantId}, true)`)
        await tx.execute(sql`
          insert into public.access_grants (id, account_id, payment_id, starts_at, ends_at, state)
          values (${oldGrantId}, ${racer.account.id}, ${paymentId},
            ${boundary}::timestamptz - interval '720 hours', ${boundary}::timestamptz, 'granted')
        `)
        await tx.execute(sql`select set_config('resume_studio.commerce_ledger_insert', ${oldGrantId}, true)`)
        await tx.execute(sql`
          insert into public.access_grant_events
            (id, grant_id, account_id, payment_id, event_type, authority, case_ref, event_ref, reason, evidence_digest)
          values (${randomUUID()}, ${oldGrantId}, ${racer.account.id}, ${paymentId},
            'granted', 'settlement', ${`case-race-bx-${suffix}`}, ${`txn-race-bx-${suffix}`},
            'Test-only expired-pass race fixture evidence', decode(repeat('ab', 32), 'hex'))
        `)
      })
      return oldGrantId
    }
    const pinned = async <Row extends Record<string, unknown>>(client: Awaited<ReturnType<typeof connectCommerceClient>>,
      instant: string, text: string, params: unknown[]) => {
      await client.query('begin')
      await client.query('select set_config($1, $2, true)', [COMMERCE_TEST_CLOCK_GUC, instant])
      const result = await client.query<Row>(text, params)
      await client.query('commit')
      return result.rows
    }

    const racerBoundaryA = await stageBoundaryRacer('racerbxone')
    await insertExpiredPassFixture(racerBoundaryA.racer, racerBoundaryA.oldPayment)
    const racerBoundaryB = await stageBoundaryRacer('racerbxtwo')
    await insertExpiredPassFixture(racerBoundaryB.racer, racerBoundaryB.oldPayment)

    const restoreSeam = await installCommerceClockSeam(admin.db)
    try {
      // Order one at the exact instant — the admission wins #2 (parked on the qualification
      // union) while the activation queues on the admission backend.
      const qualificationHold = grantsRowHold((tx) => tx.execute(sql`update public.identity_qualifications
        set evidence = evidence where environment = 'test' and deployment_id = ${deploymentId} and id = ${qualification}`))
      const qualificationHolderPid = await qualificationHold.locked.promise
      const admissionOne = await connectCommerceClient()
      const activationOne = await connectCommerceClient()
      let admissionOnePromise: Promise<Array<{ outcome: string; checkout_id: string }>> | undefined
      let activationOnePromise: Promise<Array<{ outcome: string; grant_id: string }>> | undefined
      try {
        admissionOnePromise = pinned(admissionOne, boundary, raceAdmitSql,
          raceAdmitArgs(racerBoundaryA.racer, priceRow.id, 1000, randomUUID(), quoteExpiry))
        const parkedAdmission = await grantsSessionBlockedBy(qualificationHolderPid, /admit_checkout/)
        assert.ok(parkedAdmission, 'the pinned admission must park inside its #2 critical section on the qualification union')
        activationOnePromise = pinned(activationOne, boundary, raceActivateSql, ['test', racerBoundaryA.newPayment])
        try {
          const queuedActivation = await grantsSessionBlockedBy(backendPid(admissionOne), /activate_pass/)
          assert.ok(queuedActivation, 'at the exact expiry instant the activation queues behind the admission on #2')
        } finally {
          qualificationHold.release.resolve()
        }
        await qualificationHold.held
        const admittedAtBoundary = await admissionOnePromise
        const grantedAtBoundary = await activationOnePromise
        assert.equal(admittedAtBoundary[0].outcome, 'admitted',
          'admission at the exact expiry instant is not blocked by the expired pass')
        assert.equal(grantedAtBoundary[0].outcome, 'granted',
          'activation at the exact expiry instant may start a new grant')
        const { rows: exactStartOne } = await admin.db.execute<{ exact_start: boolean }>(sql`
          select starts_at = ${boundary}::timestamptz as exact_start
          from public.access_grants where id = ${grantedAtBoundary[0].grant_id}::uuid`)
        assert.equal(exactStartOne[0].exact_start, true,
          'the order-one boundary grant starts at exactly the old ends_at instant')
        assert.deepEqual(await grantsCheckoutStates(racerBoundaryA.racer.account.id),
          ['pending', 'succeeded', 'succeeded'], 'the boundary admission leaves exactly one pending checkout')
        assert.equal((await grantsGrantLedger(racerBoundaryA.racer.account.id)).filter((type) => type === 'granted').length, 2,
          'I8: the fixture grant and the boundary activation each leave one ledger row')
      } finally {
        await admissionOnePromise?.catch(() => {})
        await activationOnePromise?.catch(() => {})
        await admissionOne.end().catch(() => {})
        await activationOne.end().catch(() => {})
      }

      // Order two at the exact instant — the activation wins #2 (parked on the fixture
      // controls) while the admission queues on the activation backend and then rejects
      // active_pass on the new boundary grant.
      const controlsHold = grantsRowHold((tx) => tx.execute(sql`update commerce_fixture.activation_controls
        set state = state where environment = 'test' and account_id = ${racerBoundaryB.racer.account.id}
          and key in ('account_security', 'account_privacy')`))
      const controlsHolderPid = await controlsHold.locked.promise
      const activationTwo = await connectCommerceClient()
      const admissionTwo = await connectCommerceClient()
      let activationTwoPromise: Promise<Array<{ outcome: string; grant_id: string }>> | undefined
      let admissionTwoPromise: Promise<Array<{ outcome: string; checkout_id: string }>> | undefined
      try {
        activationTwoPromise = pinned(activationTwo, boundary, raceActivateSql, ['test', racerBoundaryB.newPayment])
        const parkedActivation = await grantsSessionBlockedBy(controlsHolderPid, /activate_pass/)
        assert.ok(parkedActivation, 'the pinned activation must park inside its #2 critical section on the fixture controls')
        admissionTwoPromise = pinned(admissionTwo, boundary, raceAdmitSql,
          raceAdmitArgs(racerBoundaryB.racer, priceRow.id, 1000, randomUUID(), quoteExpiry))
        try {
          const queuedAdmission = await grantsSessionBlockedBy(backendPid(activationTwo), /admit_checkout/)
          assert.ok(queuedAdmission, 'at the exact expiry instant the admission queues behind the activation on #2')
        } finally {
          controlsHold.release.resolve()
        }
        await controlsHold.held
        const grantedAtBoundary = await activationTwoPromise
        const deniedAtBoundary = await admissionTwoPromise
        assert.equal(grantedAtBoundary[0].outcome, 'granted',
          'activation at the exact expiry instant may start a new grant')
        assert.equal(deniedAtBoundary[0].outcome, 'active_pass',
          'the admission at the exact expiry instant rejects active_pass on the new grant')
        const { rows: exactStartTwo } = await admin.db.execute<{ exact_start: boolean }>(sql`
          select starts_at = ${boundary}::timestamptz as exact_start
          from public.access_grants where id = ${grantedAtBoundary[0].grant_id}::uuid`)
        assert.equal(exactStartTwo[0].exact_start, true,
          'the order-two boundary grant starts at exactly the old ends_at instant')
        assert.deepEqual(await grantsCheckoutStates(racerBoundaryB.racer.account.id),
          ['succeeded', 'succeeded'], 'the denied boundary admission leaves zero new checkout rows')
        assert.equal((await grantsGrantLedger(racerBoundaryB.racer.account.id)).filter((type) => type === 'granted').length, 2,
          'I8: the fixture grant and the boundary activation each leave one ledger row')
      } finally {
        await activationTwoPromise?.catch(() => {})
        await admissionTwoPromise?.catch(() => {})
        await activationTwo.end().catch(() => {})
        await admissionTwo.end().catch(() => {})
      }
    } finally {
      await restoreSeam()
    }
  })

  await t.test('competing payments on distinct admitted checkouts serialize with one grant and immutable payments', async () => {
    const buyer = buyers[6]
    const priceRows = await frozenPrices()
    const price = priceRows.find(({ sku }) => sku === 'pass.synthetic')!
    const { rows: activeGrants } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.access_grants where account_id = ${buyer.account.id}
    `)
    assert.equal(activeGrants[0].count, 0)
    const { rows: pendingRows } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.checkouts where account_id = ${buyer.account.id} and state = 'pending'
    `)
    assert.equal(pendingRows[0].count, 0)
    // Two DISTINCT admitted checkouts: the first is dispatched and settled by the provider
    // while the account has no pass yet, then the second is admitted - the payments compete
    // under the #2 account lock rather than on one shared checkout row.
    const admittedOne = await admitCheckout(buyer, price)
    assert.equal(admittedOne.outcome, 'admitted')
    const paymentOne = await commitWitnessPayment(admittedOne.checkout_id!, buyer.account, 1000, 'txn-compete-1')
    await admin.db.execute(sql`update public.checkouts set state = 'succeeded' where id = ${admittedOne.checkout_id}`)
    await reAccept(buyer, 'pass.pro')
    const secondPrice = priceRows.find(({ sku }) => sku === 'pass.pro')!
    const admittedTwo = await admitCheckout(buyer, secondPrice)
    assert.equal(admittedTwo.outcome, 'admitted')
    const paymentTwo = await commitWitnessPayment(admittedTwo.checkout_id!, buyer.account, 3000, 'txn-compete-2')

    // Payment checkout uniqueness: a second payment for the same checkout is rejected.
    await assert.rejects(admin.db.execute(sql`
      insert into public.payments (checkout_id, account_id, merchant_account_id, provider_transaction_ref, currency,
        subtotal_minor, tax_minor, total_minor, refund_minor, status, provider_updated_at)
      values (${admittedTwo.checkout_id}, ${buyer.account.id}, ${merchant.id}, 'txn-duplicate',
        'CAD', 1000, 0, 1000, 0, 'fixture', now())
    `), (error) => pgCode(error) === '23505')

    // Payment identity and purchase linkage are immutable: reparenting a payment to the
    // differently priced checkout, or rewriting its identity, is rejected.
    await assert.rejects(admin.db.execute(sql`
      update public.payments set checkout_id = ${admittedTwo.checkout_id} where id = ${paymentOne}
    `), (error) => /immutable/i.test(pgMessage(error)))
    await assert.rejects(admin.db.execute(sql`
      update public.payments set provider_transaction_ref = 'txn-reparented' where id = ${paymentOne}
    `), (error) => /immutable/i.test(pgMessage(error)))

    // The two verified payments on their distinct checkouts race for the account lock:
    // exactly one grant and one granted ledger event survive.
    const activations = await Promise.all([paymentOne, paymentTwo].map((payment) =>
      commerceDb.execute<{ outcome: string; grant_id: string }>(sql`
        select outcome, grant_id from commerce_access.activate_pass('test'::public.governance_environment, ${payment}::uuid)
      `)))
    const outcomes = activations.map(({ rows }) => rows[0])
    assert.equal(outcomes.length, 2)
    assert.ok(outcomes.some(({ outcome }) => outcome === 'granted'))
    assert.ok(outcomes.some(({ outcome }) => outcome === 'active_pass'))
    const { rows: grantRows } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.access_grants where account_id = ${buyer.account.id}
    `)
    assert.equal(grantRows[0].count, 1)
    const { rows: ledgerRows } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.access_grant_events where event_type = 'granted'
        and account_id = ${buyer.account.id}
    `)
    assert.equal(ledgerRows[0].count, 1)

    // The baseline grant composite key and ledger provenance keys exist in the deployed DDL.
    const { rows: constraintRows } = await admin.db.execute<{ conname: string }>(sql`
      select conname from pg_constraint where conrelid = 'public.access_grants'::regclass
        and conname in ('access_grants_account_owner_unique', 'access_grants_payment_unique')
      union all
      select conname from pg_constraint where conrelid = 'public.access_grant_events'::regclass
        and conname in ('access_grant_events_grant_fk', 'access_grant_events_payment_fk')
      order by conname
    `)
    assert.deepEqual(constraintRows.map(({ conname }) => conname), [
      'access_grant_events_grant_fk', 'access_grant_events_payment_fk',
      'access_grants_account_owner_unique', 'access_grants_payment_unique',
    ])
  })


  await t.test('half-open entitlement windows decide exactly at the boundary', async () => {
    const buyer = buyers[9]
    const priceRowsBoundary = await frozenPrices()
    const boundaryPrice = priceRowsBoundary.find(({ sku }) => sku === 'pass.synthetic')!
    const admittedOne = await admitCheckout(buyer, boundaryPrice)
    assert.equal(admittedOne.outcome, 'admitted')
    const paymentOne = (await admin.db.execute<{ id: string }>(sql`
      insert into public.payments (checkout_id, account_id, merchant_account_id, provider_transaction_ref, currency,
        subtotal_minor, tax_minor, total_minor, refund_minor, status, provider_updated_at)
      values (${admittedOne.checkout_id}, ${buyer.account.id}, ${merchant.id}, 'txn-boundary-1',
        'CAD', 1, 0, 1, 0, 'fixture', now())
      returning id
    `)).rows[0].id
    await admin.db.execute(sql`update public.checkouts set state = 'succeeded' where id = ${admittedOne.checkout_id}`)
    const admittedTwo = await admitCheckout(buyer, boundaryPrice)
    assert.equal(admittedTwo.outcome, 'admitted')
    const paymentTwo = (await admin.db.execute<{ id: string }>(sql`
      insert into public.payments (checkout_id, account_id, merchant_account_id, provider_transaction_ref, currency,
        subtotal_minor, tax_minor, total_minor, refund_minor, status, provider_updated_at)
      values (${admittedTwo.checkout_id}, ${buyer.account.id}, ${merchant.id}, 'txn-boundary-2',
        'CAD', 1, 0, 1, 0, 'fixture', now())
      returning id
    `)).rows[0].id
    await admin.db.transaction(async (tx) => {
      const expiredId = randomUUID()
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'insert:' + expiredId}, true)`)
      await tx.execute(sql`
        insert into public.access_grants (id, account_id, payment_id, starts_at, ends_at, state)
        values (${expiredId}, ${buyer.account.id}, ${paymentOne},
          now() - interval '720 hours', now(), 'granted')
      `)
      await justGrantedFixtureEvent(tx, expiredId, buyer.account.id, paymentOne)
      const coveringId = randomUUID()
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'insert:' + coveringId}, true)`)
      await tx.execute(sql`
        insert into public.access_grants (id, account_id, payment_id, starts_at, ends_at, state)
        values (${coveringId}, ${buyer.account.id}, ${paymentTwo},
          now(), now() + interval '720 hours', 'granted')
      `)
      await justGrantedFixtureEvent(tx, coveringId, buyer.account.id, paymentTwo)
    })
    const { rows: effective } = await commerceDb.execute<{ grant_id: string }>(sql`
      select grant_id from commerce_access.effective_pass('test'::public.governance_environment, ${deploymentId},
        ${deployment.issuer}, ${buyer.identity.subject}, ${buyer.account.id})
    `)
    assert.equal(effective.length, 1)
    const { rows: startsNow } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.access_grants
      where id = ${effective[0].grant_id} and starts_at <= clock_timestamp() and clock_timestamp() < ends_at
    `)
    assert.equal(startsNow[0].count, 1)
  })
  await t.test('catalog publication boundary: forged markers, late appends, malformed terms and invalidating legal changes deny', async () => {
    const priceRows = await frozenPrices()
    const activeSynthetic = priceRows.find(({ sku }) => sku === 'pass.synthetic')!
    const activePublication = await currentPublication()
    const activeCatalog = (await admin.db.execute<{ catalog_id: string }>(sql`
      select catalog_id from public.config_publications where environment = 'test' and id = ${activePublication.id}
    `)).rows[0].catalog_id
    const validTerms = JSON.stringify({
      durationDays: 30,
      allowances: { allowancesSchemaVersion: 1, units: [
        { unit: 'ai.completions.budget', definitionVersion: 1, included: 4 },
        { unit: 'assessments.runs', definitionVersion: 1, included: 3 },
        { unit: 'exports.document.credits', definitionVersion: 1, included: 2 },
      ] },
      refundTermsRef: terms.version, expiryTermsRef: terms.version,
    })

    const insertPrice = (catalog: string, purchasedTerms: unknown) => sql`
      insert into public.catalog_prices (catalog_version_id, route_version_id, sku, market, currency,
        amount_minor, purchased_terms, provider_price_ref)
      values (${catalog}, ${routeVersionId}, 'pass.forged', ${syntheticMarketA},
        'CAD', 1000, ${JSON.stringify(purchasedTerms)}::jsonb, 'fixture_price_forged')
    `
    // Owning the configuration lock and setting a marker do not authorize either a
    // fresh insertion or an append to an active or historical catalog.
    for (const catalog of [randomUUID(), activeCatalog, priceASynthetic.catalog_version]) {
      await assert.rejects(governanceDb.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('resume-studio:configuration:test', 0))`)
        await tx.execute(sql`select set_config('resume_studio.commerce_catalog_insert', 'on', true)`)
        await tx.execute(insertPrice(catalog, JSON.parse(validTerms)))
      }), (error) => pgCode(error) === '42501' && /catalog_prices/.test(pgMessage(error)))
    }

    await assert.rejects(admin.db.execute(insertPrice(activeCatalog, JSON.parse(validTerms))),
      (error) => pgCode(error) === '42501' && /catalogs are frozen/.test(pgMessage(error)))
    const oldPublication = (await publicationBy(2)).publication.id
    const oldChild = (await publicationBy(3)).publication.id
    const { rows: lineage } = await admin.db.execute<{ prior_id: string; catalog_id: string }>(sql`
      select prior_id, catalog_id from public.config_publications where id = ${oldChild}
    `)
    assert.equal(lineage[0].prior_id, oldPublication)
    assert.notEqual(lineage[0].catalog_id, activeCatalog)
    await assert.rejects(governanceDb.execute(sql`
      update public.active_config_publications set publication_id = ${oldChild} where environment = 'test'
    `), (error) => pgCode(error) === '42501')
    await assert.rejects(governanceDb.execute(sql`
      select governance_access.activate_next_publication('test', ${oldPublication}, ${oldChild})
    `), (error) => pgCode(error) === '42883')

    const { rows: raw } = await admin.db.execute<{ commerce: CommercePolicy }>(sql`
      select s.settings->'commerce' as commerce from public.config_publications p
      join public.settings_versions s on s.environment = p.environment and s.id = p.settings_id
      where p.environment = 'test' and p.id = ${activePublication.id}
    `)
    const matchingDigest = commerceTransitionDigest(raw[0].commerce, raw[0].commerce, {})
    const forgedApproval = randomUUID()
    await assert.rejects(governanceDb.execute(sql`
      insert into public.release_approvals (id, environment, deployment_id, signer_account_id,
        designation_version, publication_id, catalog_id, purpose, target_evidence_digest, authority_issued_at)
      values (${forgedApproval}, 'test', ${deploymentId}, ${owner.id}, 1,
        ${activePublication.id}, ${activeCatalog}, 'commerce-transition', ${matchingDigest}, clock_timestamp())
    `), (error) => pgCode(error) === '42501' && /release_approvals/.test(pgMessage(error)))
    await assert.rejects(governanceDb.execute(sql`
      insert into public.operator_actions (environment, actor_id, action_kind, target_id,
        request_id, request_digest, reason, change_summary, result_code)
      values ('test', ${owner.id}, 'commerce.approve', ${forgedApproval}, gen_random_uuid(),
        repeat('b', 64), 'Forged release-owner approval fixture', '{}'::jsonb, 'committed')
    `), (error) => pgCode(error) === '42501' && /operator_actions/.test(pgMessage(error)))
    await assert.rejects(governanceDb.execute(sql`
      select governance_access.record_commerce_approval('{}'::jsonb, '{}'::jsonb)
    `), (error) => pgCode(error) === '42501' && /record_commerce_approval/.test(pgMessage(error)))
    await assert.rejects(governanceDb.execute(sql`
      update public.release_owner_designations set account_id = ${buyers[0].account.id} where environment = 'test'
    `), (error) => pgCode(error) === '42501')

    // Even a previously importable 0011 approval with a matching digest and an
    // owner-attributed audit row is not independently issued for a fresh catalog.
    await admin.db.execute(sql`
      insert into public.release_approvals (id, environment, deployment_id, signer_account_id,
        designation_version, publication_id, catalog_id, purpose, target_evidence_digest)
      values (${forgedApproval}, 'test', ${deploymentId}, ${owner.id}, 1,
        ${activePublication.id}, ${activeCatalog}, 'commerce-transition', ${matchingDigest})
    `)
    await admin.db.execute(sql`
      insert into public.operator_actions (environment, actor_id, action_kind, target_id,
        request_id, request_digest, reason, change_summary, result_code)
      values ('test', ${owner.id}, 'commerce.approve', ${forgedApproval}, gen_random_uuid(),
        repeat('b', 64), 'Legacy release ledger fixture', '{}'::jsonb, 'committed');
    `)
    const request = { proposal: { expectedActivePublication: { kind: 'published', publication: activePublication } },
      commerceTransition: { approvalId: forgedApproval, reconciliations: {} }, requestId: randomUUID(), reason: 'Legacy approval' }
    const { rows: candidate } = await admin.db.execute<{ settings: Record<string, unknown>; catalog_id: string }>(sql`
      select s.settings, p.catalog_id from public.config_publications p
      join public.settings_versions s on s.environment = p.environment and s.id = p.settings_id
      where p.id = ${activePublication.id}
    `)
    const altered = structuredClone(candidate[0].settings) as { commerce: CommercePolicy }
    altered.commerce.offers!.offers[0].amountMinor += 1
    const writer = { environment: 'test', deployment: deploymentId, issuer: deployment.issuer,
      actorId: owner.id, subject: ownerIdentity.subject, policyVersion: actor().identityPolicyVersion,
      expiresAt: new Date(Date.now() + 5_000).toISOString(), deadline: new Date(Date.now() + 5_000).toISOString() }
    await assert.rejects(governanceDb.execute(sql`
      select governance_access.write_settings_publication(${JSON.stringify(writer)}::jsonb, 'settings.publish',
        ${JSON.stringify(request)}::jsonb, ${JSON.stringify({ publicationId: randomUUID(), catalogId: randomUUID(),
          settingsId: randomUUID(), settings: altered, summary: {} })}::jsonb)
    `), (error) => pgCode(error) === '42501' && /Release approval does not bind/.test(pgMessage(error)))
    assert.deepEqual(await currentPublication(), activePublication)

    // Exercise the storage guard as the disposable owner, independently of runtime ACLs.
    const units = JSON.parse(validTerms).allowances.units
    for (const invalidUnits of [units.slice(1), [units[0], units[0], units[2]],
      [{ ...units[0], definitionVersion: 2 }, ...units.slice(1)]]) {
      const catalog = randomUUID()
      await assert.rejects(admin.db.transaction(async (tx) => {
        await tx.execute(sql`insert into public.catalog_versions (id, environment, version, created_by)
          values (${catalog}, 'test', 5000, ${owner.id})`)
        await tx.execute(insertPrice(catalog, { ...JSON.parse(validTerms),
          allowances: { allowancesSchemaVersion: 1, units: invalidUnits } }))
      }), (error) => pgCode(error) === '23514' && /versioned registry/.test(pgMessage(error)))
    }
    const pinnedBuyer = buyers[13]
    const pending = await admitCheckout(pinnedBuyer, activeSynthetic)
    assert.equal(pending.outcome, 'admitted')

    // An exact mismatch at the published-offer boundary denies independently of legal acceptance.
    const { rows: settingsRows } = await admin.db.execute<{ id: string; settings: unknown }>(sql`
      select s.id, s.settings from public.settings_versions s
      join public.config_publications p on p.environment = 'test' and p.settings_id = s.id
      join public.active_config_publications a on a.environment = 'test' and a.publication_id = p.id
    `)
    const settingsJson = JSON.parse(JSON.stringify(settingsRows[0].settings))
    const offersArray = settingsJson.commerce.offers.offers
    const syntheticIndex = offersArray.findIndex((offer: { offerId: string }) => offer.offerId === 'pass.synthetic')
    offersArray[syntheticIndex].amountMinor = 1001
    await admin.db.execute(sql`
      update public.settings_versions set settings = ${JSON.stringify(settingsJson)}::jsonb where id = ${settingsRows[0].id}
    `)
    const tamperedResolve = await resolvePrice(buyers[10], 'pass.synthetic')
    assert.equal(tamperedResolve.outcome, 'offer_unavailable')
    const { rows: buyerTenBefore } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.checkouts where account_id = ${buyers[10].account.id}
    `)
    const tamperedAdmission = await admitCheckout(buyers[10], activeSynthetic)
    assert.equal(tamperedAdmission.outcome, 'offer_unavailable')
    const { rows: tamperedRows } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.checkouts where account_id = ${buyers[10].account.id}
    `)
    assert.equal(tamperedRows[0].count, buyerTenBefore[0].count)
    offersArray[syntheticIndex].amountMinor = 1000
    await admin.db.execute(sql`
      update public.settings_versions set settings = ${JSON.stringify(settingsJson)}::jsonb where id = ${settingsRows[0].id}
    `)
    assert.equal((await resolvePrice(buyers[10], 'pass.synthetic')).outcome, 'available')

    // Publish qualified legal terms without changing offers or catalog identity.
    const invalidatingDraft = legalDraftFixture({
      qualification: `legal-policy-acceptance-two.${suffix}`,
      refundVersion: 'synthetic-refund.2', contractualKind: 'material',
      refundText: 'SYNTHETIC TEST PASS RULES TWO - not production legal copy.',
    })
    const invalidatingPolicy = legalPolicyFixture('test', {
      qualification: `legal-policy-acceptance-two.${suffix}`,
      refundVersion: 'synthetic-refund.2', contractualKind: 'material',
      refundText: 'SYNTHETIC TEST PASS RULES TWO - not production legal copy.',
    })
    const invalidatingEvidence = legalQualificationFixture('test', invalidatingPolicy, { source: 'local-publication' })
    await admin.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
      values ('test', ${deploymentId}, ${`legal-policy-acceptance-two.${suffix}`}, ${JSON.stringify(invalidatingEvidence)}::jsonb)`)
    await governance.publishSettings(actor(), {
      requestId: randomUUID(),
      proposal: { schemaVersion: 1, reason: 'Change the qualified pass legal document',
        expectedActivePublication: { kind: 'published', publication: activePublication },
        changes: [{ section: 'legal', values: invalidatingDraft }] },
    })
    const invalidatedBuyer = buyers[10]
    assert.equal((await admitCheckout(invalidatedBuyer, activeSynthetic)).outcome, 'stale_policy')
    await reAccept(invalidatedBuyer, 'pass.synthetic')
    const { rows: gateOne } = await policyDb.execute<{ outcome: string }>(sql`
      select outcome from policy_access.verify_purchase_admission('test', ${deploymentId}, ${deployment.issuer},
        ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
        ${identityDeployment.providerTokenLifetimeMs}::bigint, ${invalidatedBuyer.identity.subject},
        ${syntheticMarketA}, 'pass.synthetic')
    `)
    assert.equal(gateOne[0].outcome, 'admitted')
    assert.equal((await resolvePrice(invalidatedBuyer, 'pass.synthetic')).outcome, 'offer_unavailable')
    assert.equal((await admitCheckout(invalidatedBuyer, activeSynthetic)).outcome, 'offer_unavailable')
    const { rows: deniedRows } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.checkouts where account_id = ${invalidatedBuyer.account.id}
    `)
    assert.equal(deniedRows[0].count, buyerTenBefore[0].count)

    const payment = await commitWitnessPayment(pending.checkout_id!, pinnedBuyer.account, 1000, 'txn-pinned-before-legal')
    const { rows: settled } = await commerceDb.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.activate_pass('test', ${payment}::uuid)
    `)
    assert.equal(settled[0].outcome, 'granted')
    const { rows: policyRows } = await admin.db.execute<{ commerce: CommercePolicy; terms_version: string }>(sql`
      select s.settings->'commerce' as commerce,
        s.settings #>> '{legal,contractual,documents,refund-pass-terms,version}' as terms_version
      from public.settings_versions s join public.config_publications p on p.environment = s.environment and p.settings_id = s.id
      join public.active_config_publications a on a.environment = p.environment and a.publication_id = p.id
      where a.environment = 'test'
    `)
    const { commerce, terms_version: termsVersion } = policyRows[0]
    const validated = commercePolicySchema.parse({
      ...commerce, offers: { ...commerce.offers!, offers: commerce.offers!.offers.map((offer) => ({
        ...offer, refundTermsRef: termsVersion, expiryTermsRef: termsVersion,
      })) },
    })
    await publishOffers(validated, commerce)
    assert.equal((await resolvePrice(invalidatedBuyer, 'pass.synthetic')).outcome, 'available')

    const twoOffers = commercePolicySchema.parse({
      ...validated,
      offers: { ...validated.offers!, offers: validated.offers!.offers.filter(({ offerId }) => offerId !== 'pass.usd') },
    })
    await publishOffers(twoOffers, validated)
    assert.deepEqual((await frozenPrices()).map(({ sku }) => sku), ['pass.pro', 'pass.synthetic'])

    const narrowed = {
      qualification: `legal-policy-acceptance-scope.${suffix}`,
      refundVersion: termsVersion,
      refundText: 'SYNTHETIC TEST PASS RULES TWO - not production legal copy.',
      contractualKind: 'material',
      acceptanceScope: { marketScope: { kind: 'all-qualified' },
        offerScope: { kind: 'explicit', offerIds: ['pass.synthetic'] } },
    } as const
    const narrowEvidence = legalQualificationFixture('test', legalPolicyFixture('test', {
      ...narrowed, acceptanceScope: {
        ...narrowed.acceptanceScope, offerScope: { kind: 'explicit', offerIds: ['pass.synthetic'] },
      },
    }), { source: 'local-publication' })
    await admin.db.execute(sql`insert into public.identity_qualifications (environment, deployment_id, id, evidence)
      values ('test', ${deploymentId}, ${narrowed.qualification}, ${JSON.stringify(narrowEvidence)}::jsonb)`)
    const beforeScope = await currentPublication()
    const narrowedPrice = (await frozenPrices()).find(({ sku }) => sku === 'pass.synthetic')!
    await governance.publishSettings(actor(), {
      requestId: randomUUID(), proposal: { schemaVersion: 1,
        reason: 'Narrow the legal scope without changing frozen offers',
        expectedActivePublication: { kind: 'published', publication: beforeScope },
        changes: [{ section: 'legal', values: legalDraftFixture({ ...narrowed, acceptanceScope: {
          ...narrowed.acceptanceScope, offerScope: { kind: 'explicit', offerIds: ['pass.synthetic'] },
        } }) }],
      },
    })
    await reAccept(invalidatedBuyer, 'pass.synthetic')
    const { rows: scopeGate } = await policyDb.execute<{ outcome: string }>(sql`
      select outcome from policy_access.verify_purchase_admission('test', ${deploymentId}, ${deployment.issuer},
        ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
        ${identityDeployment.providerTokenLifetimeMs}::bigint, ${invalidatedBuyer.identity.subject},
        ${syntheticMarketA}, 'pass.synthetic')
    `)
    assert.equal(scopeGate[0].outcome, 'admitted')
    assert.equal((await resolvePrice(invalidatedBuyer, 'pass.synthetic')).outcome, 'offer_unavailable')
    assert.equal((await admitCheckout(invalidatedBuyer, narrowedPrice)).outcome, 'offer_unavailable')
    assert.equal((await resolvePrice(invalidatedBuyer, 'pass.pro')).outcome, 'offer_unavailable')
    const { rows: scopeDenials } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.checkouts where account_id = ${invalidatedBuyer.account.id}
    `)
    assert.equal(scopeDenials[0].count, buyerTenBefore[0].count)

    await governance.publishSettings(actor(), {
      requestId: randomUUID(), proposal: { schemaVersion: 1, reason: 'Restore the offer scope',
        expectedActivePublication: { kind: 'published', publication: await currentPublication() },
        changes: [{ section: 'legal', values: invalidatingDraft }],
      },
    })

    await publishOffers(validated, twoOffers)
    for (const buyer of [buyers[5], buyers[9], buyers[10]]) await reAccept(buyer, 'pass.synthetic')
    for (const buyer of [buyers[7], buyers[8]]) await reAccept(buyer, 'pass.usd')

  })

  async function holdFixtureLock(statement: ReturnType<typeof sql>) {
    const ready = latch<number>()
    const release = latch<void>()
    const done = admin.db.transaction(async (tx) => {
      await tx.execute(statement)
      const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
      ready.resolve(rows[0].pid)
      await release.promise
    })
    return { pid: await Promise.race([ready.promise, done.then(() => { throw new Error('Fixture lock did not start') })]),
      release: release.resolve, done }
  }

  async function waitOnFixturePid(blocker: number, routine: string, waiters = 1) {
    const deadline = Date.now() + 4_000
    do {
      const { rows } = await admin.db.execute<{ count: number }>(sql`
        select count(*)::int as count from pg_stat_activity a
        where a.usename = ${logins.commerce} and a.query ilike ${`%${routine}%`}
          and ${blocker} = any(pg_blocking_pids(a.pid))
      `)
      if (rows[0].count === waiters) return
      await delay(10)
    } while (Date.now() < deadline)
    assert.fail(`${routine} did not park ${waiters} backend(s) on fixture PID ${blocker}`)
  }

  await t.test('acquires policy locks and the complete sorted qualification union before Gate 1', async () => {
    const buyer = buyers[5]
    const price = (await frozenPrices()).find(({ sku }) => sku === 'pass.synthetic')!
    // The unquoted USD route sorts before the CAD quote and before the existing policy
    // qualifications. Its merchant also sorts first, so an early quoted-merchant lock
    // is observable while the actual canonical merchant scan is blocked.
    const qual = (id: string) => sql`select id from public.identity_qualifications
      where environment = 'test' and deployment_id = ${deploymentId} and id = ${id} for update`
    const merchantLock = (id: string) => sql`select id from public.payment_merchant_accounts
      where id = ${id} for update`
    const policyLock = await holdFixtureLock(sql`select pg_advisory_xact_lock(
      hashtextextended('resume-studio:policy:' || ${buyer.account.id}::text, 0))`)
    const lowerQual = await holdFixtureLock(qual(route2.qualification))
    const lowerMerchant = await holdFixtureLock(merchantLock(merchant2.id))
    const admission = admitCheckout(buyer, price)
    try {
      await waitOnFixturePid(policyLock.pid, 'admit_checkout')
      await admin.db.execute(sql`${qual(route.qualification)} nowait`)
      policyLock.release()
      await policyLock.done
      await waitOnFixturePid(lowerQual.pid, 'admit_checkout')
      await admin.db.execute(sql`${qual(route.qualification)} nowait`)
      // 0009 would already hold the identity qualification if Gate 1 had run first.
      await admin.db.execute(sql`${qual(runtimeContext.qualifications![0].id)} nowait`)
      await admin.db.execute(sql`${merchantLock(merchant.id)} nowait`)
      lowerQual.release()
      await lowerQual.done
      await waitOnFixturePid(lowerMerchant.pid, 'admit_checkout')
      await admin.db.execute(sql`${merchantLock(merchant.id)} nowait`)
    } finally {
      policyLock.release()
      lowerQual.release()
      lowerMerchant.release()
      await Promise.all([policyLock.done, lowerQual.done, lowerMerchant.done])
      await admission.catch(() => {})
    }
    const admitted = await admission
    assert.equal(admitted.outcome, 'admitted')
    assert.equal(admitted.merchant_account_id, merchant.id)
    await admin.db.execute(sql`update public.checkouts set state = 'succeeded' where id = ${admitted.checkout_id}`)
  })

  await t.test('pass duration is exactly 720 elapsed hours across both DST transitions and finite', async () => {
    const buyer = buyers[10]
    const priceRows = await frozenPrices()
    const boundaryPrice = priceRows.find(({ sku }) => sku === 'pass.synthetic')!
    // Four sequentially admitted checkouts, each carrying exactly one payment (the unique
    // checkout binding): two for the 720-hour DST windows and two for the rejection probes.
    const payments: string[] = []
    for (let index = 1; index <= 4; index += 1) {
      const admitted = await admitCheckout(buyer, boundaryPrice)
      assert.equal(admitted.outcome, 'admitted')
      const { rows } = await admin.db.execute<{ id: string }>(sql`
        insert into public.payments (checkout_id, account_id, merchant_account_id, provider_transaction_ref, currency,
          subtotal_minor, tax_minor, total_minor, refund_minor, status, provider_updated_at)
        values (${admitted.checkout_id}, ${buyer.account.id}, ${merchant.id}, ${`txn-dst-${index}`},
          'CAD', 1, 0, 1, 0, 'fixture', now())
        returning id
      `)
      payments.push(rows[0].id)
      await admin.db.execute(sql`update public.checkouts set state = 'succeeded' where id = ${admitted.checkout_id}`)
    }

    // Both DST transitions in a DST session time zone: the spring-forward window and the
    // fall-back window each span exactly 720 elapsed hours.
    const springGrant = randomUUID()
    const fallGrant = randomUUID()
    await admin.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('TimeZone', 'America/New_York', true)`)
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'insert:' + springGrant}, true)`)
      await tx.execute(sql`
        insert into public.access_grants (id, account_id, payment_id, starts_at, ends_at, state)
        values (${springGrant}, ${buyer.account.id}, ${payments[0]},
          '2026-03-08 01:30:00-05'::timestamptz, '2026-03-08 01:30:00-05'::timestamptz + interval '720 hours', 'granted')
      `)
      await justGrantedFixtureEvent(tx, springGrant, buyer.account.id, payments[0])
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'insert:' + fallGrant}, true)`)
      await tx.execute(sql`
        insert into public.access_grants (id, account_id, payment_id, starts_at, ends_at, state)
        values (${fallGrant}, ${buyer.account.id}, ${payments[1]},
          '2026-11-01 01:30:00-04'::timestamptz, '2026-11-01 01:30:00-04'::timestamptz + interval '720 hours', 'granted')
      `)
      await justGrantedFixtureEvent(tx, fallGrant, buyer.account.id, payments[1])
    })
    const { rows: elapsedRows } = await admin.db.execute<{ grant_id: string; seconds: string }>(sql`
      select id::text as grant_id, extract(epoch from (ends_at - starts_at))::text as seconds
      from public.access_grants where id in (${springGrant}, ${fallGrant})
    `)
    assert.equal(elapsedRows.length, 2)
    for (const { seconds } of elapsedRows) {
      assert.equal(Number(seconds), 2_592_000)
    }

    const orphan = randomUUID()
    await assert.rejects(admin.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'insert:' + orphan}, true)`)
      await tx.execute(sql`
        insert into public.access_grants (id, account_id, payment_id, starts_at, ends_at, state)
        values (${orphan}, ${buyer.account.id}, ${payments[2]}, statement_timestamp() + interval '72 hours',
          statement_timestamp() + interval '792 hours', 'granted')
      `)
    }), (error) => pgCode(error) === '23514' && /same transaction/.test(pgMessage(error)))
    await assert.rejects(admin.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'update:' + springGrant}, true)`)
      await tx.execute(sql`
        update public.access_grants set state = 'revoked', revoked_at = clock_timestamp(), revoke_reason = 'Fixture only'
        where id = ${springGrant}
      `)
    }), (error) => pgCode(error) === '23514' && /before changing state/.test(pgMessage(error)))
    let recorded = false
    await assert.rejects(admin.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('resume_studio.commerce_ledger_insert', ${springGrant}, true)`)
      await tx.execute(sql`
        insert into public.access_grant_events (grant_id, account_id, payment_id, event_type, authority,
          case_ref, event_ref, reason, evidence_digest)
        values (${springGrant}, ${buyer.account.id}, ${payments[0]}, 'revoked', 'dispute',
          'fixture.case', 'fixture.event', 'Unpaired fixture event', decode(repeat('a', 64), 'hex'))
      `)
      recorded = true
    }), (error) => pgCode(error) === '23514' && /same transaction/.test(pgMessage(error)))
    assert.equal(recorded, true, 'the ledger row is accepted first and rejected at commit without its state change')
    await assert.rejects(admin.db.transaction(async (tx) => {
      await justGrantedFixtureEvent(tx, springGrant, buyer.account.id, payments[0])
    }), (error) => pgCode(error) === '23514' && /matching pass transition/.test(pgMessage(error)))

    // A 30-day interval is NOT 720 elapsed hours across either transition and is rejected.
    const springProbe = randomUUID()
    await assert.rejects(admin.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('TimeZone', 'America/New_York', true)`)
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'insert:' + springProbe}, true)`)
      await tx.execute(sql`
        insert into public.access_grants (id, account_id, payment_id, starts_at, ends_at, state)
        values (${springProbe}, ${buyer.account.id}, ${payments[2]},
          '2026-03-08 01:30:00-05'::timestamptz, '2026-03-08 01:30:00-05'::timestamptz + interval '30 days', 'granted')
      `)
    }), (error) => pgCode(error) === '23514')
    const fallProbe = randomUUID()
    await assert.rejects(admin.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('TimeZone', 'America/New_York', true)`)
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'insert:' + fallProbe}, true)`)
      await tx.execute(sql`
        insert into public.access_grants (id, account_id, payment_id, starts_at, ends_at, state)
        values (${fallProbe}, ${buyer.account.id}, ${payments[3]},
          '2026-11-01 01:30:00-04'::timestamptz, '2026-11-01 01:30:00-04'::timestamptz + interval '30 days', 'granted')
      `)
    }), (error) => pgCode(error) === '23514')

    // Infinite timestamps are rejected outright.
    const infinityProbe = randomUUID()
    await assert.rejects(admin.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'insert:' + infinityProbe}, true)`)
      await tx.execute(sql`
        insert into public.access_grants (id, account_id, payment_id, starts_at, ends_at, state)
        values (${infinityProbe}, ${buyer.account.id}, ${payments[2]},
          clock_timestamp(), 'infinity'::timestamptz, 'granted')
      `)
    }), (error) => pgCode(error) === '23514')
  })

  await t.test('pause and expiry after a lock wait and the forced final denial commit nothing', async () => {
    const buyer = buyers[14]
    await reAccept(buyer, 'pass.synthetic')
    const priceRows = await frozenPrices()
    const price = priceRows.find(({ sku }) => sku === 'pass.synthetic')!
    const { rows: grantsAtStart } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.access_grants where account_id = ${buyer.account.id}
    `)

    // A single uncommitted pause writer blocks activation for two different accounts.
    const anotherBuyer = buyers[15]
    await reAccept(anotherBuyer, 'pass.synthetic')
    const subjects = [buyer, anotherBuyer]
    const checkouts = await Promise.all(subjects.map((candidate) => admitCheckout(candidate, price)))
    for (const checkout of checkouts) assert.equal(checkout.outcome, 'admitted')
    const payments = await Promise.all(checkouts.map((checkout, index) =>
      commitWitnessPayment(checkout.checkout_id!, subjects[index].account, 1000, `txn-env-pause-${index}`)))
    const pause = await holdFixtureLock(sql`update commerce_fixture.environment_controls set state = 'paused'
      where environment = 'test' and key = 'pass_activation'`)
    const attempts = payments.map((payment) => commerceDb.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.activate_pass('test', ${payment}::uuid)
    `).then((result) => result))
    try {
      await waitOnFixturePid(pause.pid, 'activate_pass', 2)
    } finally {
      pause.release()
      await pause.done
    }
    for (const result of await Promise.all(attempts)) assert.equal(result.rows[0].outcome, 'authority_unavailable')
    const { rows: pausedWrites } = await admin.db.execute<{ grants: number; ledger: number }>(sql`
      select (select count(*)::int from public.access_grants where payment_id in (${sql.join(payments, sql`, `)})) as grants,
        (select count(*)::int from public.access_grant_events where payment_id in (${sql.join(payments, sql`, `)})) as ledger
    `)
    assert.deepEqual(pausedWrites[0], { grants: 0, ledger: 0 })
    await admin.db.execute(sql`update commerce_fixture.environment_controls set state = 'running'
      where environment = 'test' and key = 'pass_activation'`)
    for (const checkout of checkouts) {
      await admin.db.execute(sql`update public.checkouts set state = 'succeeded' where id = ${checkout.checkout_id}`)
    }

    // Case 2 - witness expiry after a lock wait: the verified settlement witness expires
    // while the activation waits on the held #2 account lock, so the settlement authority
    // read returns nothing and the typed denial commits zero rows.
    const expiryCheckout = await admitCheckout(buyer, price)
    assert.equal(expiryCheckout.outcome, 'admitted')
    const expiryPayment = await commitWitnessPayment(expiryCheckout.checkout_id!, buyer.account, 1000, 'txn-expiry-wait', 400)
    const expiryReady = latch<void>()
    const releaseExpiry = latch<void>()
    const expiryHolder = admin.db.transaction(async (tx) => {
      await tx.execute(sql`select id from public.accounts where id = ${buyer.account.id} for update`)
      expiryReady.resolve()
      await releaseExpiry.promise
    })
    await expiryReady.promise
    const expiryClient = await connectCommerceClient()
    const expiryActivation = expiryClient.query<{ outcome: string }>(
      'select outcome from commerce_access.activate_pass($1::public.governance_environment, $2::uuid)',
      ['test', expiryPayment],
    )
    let expiryBlocked = false
    let expiryDeadline = Date.now() + 4_000
    do {
      const { rows } = await admin.db.execute<{ blocked: boolean }>(sql`
        select exists (
          select from pg_stat_activity where usename = ${logins.commerce} and wait_event_type = 'Lock'
            and query ilike '%activate_pass%'
        ) as blocked
      `)
      expiryBlocked = rows[0].blocked
      if (expiryBlocked) break
      await delay(10)
    } while (Date.now() < expiryDeadline)
    assert.ok(expiryBlocked, 'the expiry-case activation must wait on the held #2 account row lock')
    await delay(500)
    releaseExpiry.resolve()
    await expiryHolder
    const expiryResult = await expiryActivation
    await expiryClient.end()
    assert.equal(expiryResult.rows[0].outcome, 'authority_unavailable')
    const { rows: expiryGrants } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.access_grants where account_id = ${buyer.account.id}
    `)
    assert.equal(expiryGrants[0].count, grantsAtStart[0].count)

    // Case 3 - forced final denial with zero committed grant or ledger rows: the activation
    // inserts the grant, the trace trigger parks it on the rendezvous, the short-lived
    // witness validity lapses inside the parked transaction, and the final boundary's exact
    // witness comparison fails so the whole transaction rolls back.
    await admin.db.execute(sql`update public.checkouts set state = 'succeeded' where id = ${expiryCheckout.checkout_id}`)
    const forcedCheckout = await admitCheckout(buyer, price)
    assert.equal(forcedCheckout.outcome, 'admitted')
    const forcedPayment = await commitWitnessPayment(forcedCheckout.checkout_id!, buyer.account, 1000, 'txn-forced-final', 900)
    const { rows: grantsBefore } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.access_grants where account_id = ${buyer.account.id}
    `)
    const { rows: ledgerBefore } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.access_grant_events
    `)
    await admin.db.execute(sql`
      create or replace function commerce_fixture.trace_grant_insert() returns trigger
      language plpgsql as $trace$
      begin
        perform pg_advisory_lock(6163001);
        perform pg_advisory_lock(6163002);
        return null;
      end
      $trace$
    `)
    await admin.db.execute(sql`
      create trigger grants_trace_insert after insert on public.access_grants
      for each row execute function commerce_fixture.trace_grant_insert()
    `)
    const forcedReady = latch<void>()
    const releaseForced = latch<void>()
    const forcedRendezvous = admin.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(6163002)`)
      forcedReady.resolve()
      await releaseForced.promise
    })
    await forcedReady.promise
    const forcedClient = await connectCommerceClient()
    const forcedActivation = forcedClient.query<{ outcome: string }>(
      'select outcome from commerce_access.activate_pass($1::public.governance_environment, $2::uuid)',
      ['test', forcedPayment],
    )
    let grantWritten = false
    let forcedDeadline = Date.now() + 4_000
    do {
      const { rows } = await admin.db.execute<{ count: number }>(sql`
        select count(*)::int as count from pg_locks where locktype = 'advisory' and objid = 6163001
      `)
      grantWritten = rows[0].count > 0
      if (grantWritten) break
      await delay(10)
    } while (Date.now() < forcedDeadline)
    assert.ok(grantWritten, 'the grant insert must execute and take the trace lock')
    try {
      await delay(1_100)
    } finally {
      releaseForced.resolve()
    }
    await forcedRendezvous
    await assert.rejects(forcedActivation, (error) => /final write boundary/i.test(pgMessage(error)))
    const { rows: grantsAfter } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.access_grants where account_id = ${buyer.account.id}
    `)
    assert.equal(grantsAfter[0].count, grantsBefore[0].count)
    const { rows: ledgerAfter } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.access_grant_events
    `)
    assert.equal(ledgerAfter[0].count, ledgerBefore[0].count)
    // The trace lock still held by the live (not yet closed) connection proves the grant
    // insert really executed before the whole transaction rolled back.
    const { rows: proofRows } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from pg_locks where locktype = 'advisory' and objid = 6163001
    `)
    assert.equal(proofRows[0].count, 1)
    await forcedClient.end()
    await admin.db.execute(sql`drop trigger grants_trace_insert on public.access_grants`)
    await admin.db.execute(sql`drop function commerce_fixture.trace_grant_insert()`)
  })

  await t.test('a replay waiting on payment cannot use expired live controls', async () => {
    const payment = state.witnessPayment!
    const { rows: counts } = await admin.db.execute<{ ledger: number }>(sql`
      select count(*)::int as ledger from public.access_grant_events where payment_id = ${payment}
    `)
    const { rows: expiry } = await admin.db.execute<{ at: Date }>(sql`
      update commerce_fixture.activation_controls set valid_until = clock_timestamp() + interval '1100 milliseconds'
      where environment = 'test' and account_id = ${buyers[0].account.id} and key = 'account_security'
      returning valid_until as at
    `)
    const lock = await holdFixtureLock(sql`select id from public.payments where id = ${payment} for update`)
    const replay = commerceDb.execute<{ outcome: string; grant_id: string | null }>(sql`
      select outcome, grant_id from commerce_access.activate_pass('test', ${payment}::uuid)
    `).then((result) => result)
    try {
      await waitOnFixturePid(lock.pid, 'activate_pass')
      await admin.db.execute(sql`select pg_sleep(greatest(0, extract(epoch from
        (${expiry[0].at}::timestamptz - clock_timestamp()))) + 0.02)`)
    } finally {
      lock.release()
      await lock.done
    }
    assert.deepEqual((await replay).rows[0], { outcome: 'authority_unavailable', grant_id: null })
    await admin.db.execute(sql`
      update commerce_fixture.activation_controls set valid_until = clock_timestamp() + interval '1 hour'
      where environment = 'test' and account_id = ${buyers[0].account.id} and key = 'account_security'
    `)
    const { rows: after } = await admin.db.execute<{ ledger: number }>(sql`
      select count(*)::int as ledger from public.access_grant_events where payment_id = ${payment}
    `)
    assert.deepEqual(after, counts)
  })

  await t.test('market mismatch and qualification expiry during a lock wait deny with zero inserts', async () => {
    // Both cases quote the second route's USD offer, whose buyers carry the usd acceptance
    // as their latest Gate 1 evidence (buyers seven and eight from the two-route race).
    const buyer = buyers[7]
    const priceRows = await frozenPrices()
    const price = priceRows.find(({ sku }) => sku === 'pass.synthetic')!
    const usdPrice = priceRows.find(({ sku }) => sku === 'pass.usd')!
    // Both markets are qualified on the same USD route. Only the requested market
    // differs from the frozen price row, after successful Gate 1 for market B.
    const eligibilityDigest = createHash('sha256').update(JSON.stringify({
      expectedMarketPolicyVersion: 'elig-mkt-beta.1', expectedStatementVersion: 'synthetic-stmt-b.1', market: syntheticMarketB,
    })).digest('hex')
    const { rows: eligible } = await eligibilityDb.execute<{ status: string }>(sql`
      select status from eligibility_access.append_eligibility('test', ${deploymentId}, ${deployment.issuer},
        ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
        ${identityDeployment.providerTokenLifetimeMs}::bigint, ${buyer.identity.subject}, 'attested',
        ${syntheticMarketB}, 'elig-mkt-beta.1', 'synthetic-stmt-b.1', ${randomUUID()}::uuid, ${eligibilityDigest})
    `)
    assert.equal(eligible[0].status, 'recorded')
    await reAccept(buyer, 'pass.usd', syntheticMarketB)
    const holderReady = latch<void>()
    const releaseHolder = latch<void>()
    const holder = admin.db.transaction(async (tx) => {
      await tx.execute(sql`select id from public.accounts where id = ${buyer.account.id} for update`)
      holderReady.resolve()
      await releaseHolder.promise
    })
    await holderReady.promise
    const admission = admitCheckout(buyer, usdPrice, { market: syntheticMarketB, currency: 'USD', merchantAccount: merchant2.id })
    let blocked = false
    const deadline = Date.now() + 4_000
    do {
      const { rows } = await admin.db.execute<{ blocked: boolean }>(sql`
        select exists (
          select from pg_stat_activity where usename = ${logins.commerce} and wait_event_type = 'Lock'
            and query ilike '%admit_checkout%'
        ) as blocked
      `)
      blocked = rows[0].blocked
      if (blocked) break
      await delay(10)
    } while (Date.now() < deadline)
    assert.ok(blocked, 'the admission must wait on the held account row lock')
    const { rows: mismatchBefore } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.checkouts where account_id = ${buyer.account.id}
    `)
    releaseHolder.resolve()
    await holder
    const mismatched = await admission
    assert.equal(mismatched.outcome, 'offer_unavailable')
    const { rows: zeroRows } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.checkouts where account_id = ${buyer.account.id}
    `)
    assert.equal(zeroRows[0].count, mismatchBefore[0].count)

    // Qualification expiry during the lock wait: the second route's qualification expires
    // while the admission waits on the account row (the monotonic expiry-shortening guard
    // permits exactly this transition), and the locked quote re-resolution denies the now
    // unqualified route with zero insert attempts.
    const buyer2 = buyers[8]
    const holder2Ready = latch<void>()
    const release2 = latch<void>()
    const holder2 = admin.db.transaction(async (tx) => {
      await tx.execute(sql`select id from public.accounts where id = ${buyer2.account.id} for update`)
      holder2Ready.resolve()
      await release2.promise
    })
    await holder2Ready.promise
    const admission2 = admitCheckout(buyer2, usdPrice, { merchantAccount: merchant2.id, currency: 'USD' })
    let blocked2 = false
    const expiryDeadline = Date.now() + 4_000
    do {
      const { rows } = await admin.db.execute<{ blocked: boolean }>(sql`
        select exists (
          select from pg_stat_activity where usename = ${logins.commerce} and wait_event_type = 'Lock'
            and query ilike '%admit_checkout%'
        ) as blocked
      `)
      blocked2 = rows[0].blocked
      if (blocked2) break
      await delay(10)
    } while (Date.now() < expiryDeadline)
    assert.ok(blocked2, 'the second admission must wait on the held account row lock')
    await admin.db.execute(sql`
      update public.identity_qualifications set evidence = jsonb_set(evidence, '{expiresAtMs}',
        ((floor(extract(epoch from clock_timestamp()) * 1000))::bigint - 1000)::text::jsonb)
      where environment = 'test' and deployment_id = ${deploymentId} and id = ${route2.qualification}
    `)
    const { rows: expiryBefore } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.checkouts where account_id = ${buyer2.account.id}
    `)
    try {
      await delay(50)
    } finally {
      release2.resolve()
    }
    await holder2
    const expired = await admission2
    assert.equal(expired.outcome, 'offer_unavailable')
    const { rows: stillZero } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.checkouts where account_id = ${buyer2.account.id}
    `)
    assert.equal(stillZero[0].count, expiryBefore[0].count)
  })

  await t.test('a second independently authorized environment denies cross-environment pass reads and revocation targets', async () => {
    // Bootstrap a full second environment ('development') through the same restricted
    // governance entry points, with its own deployment and its own founder evidence.
    const devDeploymentId = `passes-dev-${suffix}`
    const devBootstrapRole = `dev_bootstrap_${suffix}`
    await cluster.db.execute(sql`create role ${sql.identifier(devBootstrapRole)} login password 'fixture-runtime' in role resume_governance_bootstrap`)
    const devUrl = new URL(fixtureUrl)
    devUrl.username = devBootstrapRole
    devUrl.password = 'fixture-runtime'
    const devPool = connectDatabase({ ...settings, connectionUrl: devUrl.href })
    closers.push(devPool.close)
    t.after(async () => {
      const connection = connectDatabase({ ...settings, connectionUrl: adminUrl.href })
      try { await connection.db.execute(sql`drop role if exists ${sql.identifier(devBootstrapRole)}`) }
      finally { await connection.close() }
    })
    const { deployment: deploymentDev, runtime: devBaseRuntime } = await bootstrapCommerceDevelopment(
      admin.db, devPool.db, devBootstrapRole,
      { deploymentId: devDeploymentId, ownerId: owner.id, suffix, credentialJson, context: context() },
    )

    // The development deployment is genuinely authorized, and the test-environment buyer
    // pass stays readable through its own environment.
    const { rows: devAuthorized } = await admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from config_bootstrap_approvals
      where environment = 'development' and deployment_id = ${devDeploymentId}
        and revoked_at is null and consumed_audit_id is not null
    `)
    assert.equal(devAuthorized[0].count, 1)
    const devCommand = { environment: 'development', deployment: devDeploymentId, issuer: deploymentDev.issuer,
      actorId: owner.id, subject: ownerIdentity.subject, policyVersion: devBaseRuntime.policies.identity.policy.version,
      expiresAt: new Date(Date.now() + 5000).toISOString(), deadline: new Date(Date.now() + 5000).toISOString() }
    const { rows: devActive } = await admin.db.execute<{ publication_id: string }>(sql`
      select publication_id from public.active_config_publications where environment = 'development'`)
    const devApproval = { requestId: randomUUID(), expectedPublicationId: devActive[0].publication_id,
      expectedDesignation: 1, purpose: 'commerce-route', targetEvidenceDigest: 'c'.repeat(64), reason: 'Foreign login denial' }
    const authorityDb = connect('authority')
    await assert.rejects(authorityDb.transaction(async (tx) => {
      await tx.execute(sql`set local role resume_governance_authority`)
      await tx.execute(sql`select governance_access.record_commerce_approval(
        ${JSON.stringify(devCommand)}::jsonb, ${JSON.stringify(devApproval)}::jsonb)`)
    }), (error) => pgCode(error) === '42501' && /command login denied/.test(pgMessage(error)))
    await assert.rejects(governanceDb.execute(sql`select governance_access.write_settings_publication(
      ${JSON.stringify(devCommand)}::jsonb, 'settings.publish', '{}'::jsonb)`),
    (error) => pgCode(error) === '42501' && /command login denied/.test(pgMessage(error)))
    const { rows: sameEnv } = await commerceDb.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.effective_pass('test'::public.governance_environment, ${deploymentId},
        ${deployment.issuer}, ${buyers[0].identity.subject}, ${buyers[0].account.id}::uuid)
    `)
    assert.equal(sameEnv[0].outcome, 'effective')

    // A covering grant in ANOTHER environment returns access_denied with ZERO pass fields.
    const { rows: crossEnv } = await commerceDb.execute<{
      outcome: string; account_id: string | null; grant_id: string | null; starts_at: Date | null
      ends_at: Date | null; purchased_terms: unknown
    }>(sql`
      select * from commerce_access.effective_pass('development'::public.governance_environment,
        ${devDeploymentId}, ${deploymentDev.issuer}, ${buyers[0].identity.subject}, ${buyers[0].account.id}::uuid)
    `)
    assert.equal(crossEnv[0].outcome, 'access_denied')
    assert.equal(crossEnv[0].account_id, null)
    assert.equal(crossEnv[0].grant_id, null)
    assert.equal(crossEnv[0].starts_at, null)
    assert.equal(crossEnv[0].ends_at, null)
    assert.equal(crossEnv[0].purchased_terms, null)

    // Revocation and restoration bind the deployment AND the target grant's environment
    // before any target-specific outcome: a development-authorized caller cannot revoke or
    // restore a test-environment grant.
    const { rows: crossEnvRevoke } = await commerceDb.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.revoke_pass('development'::public.governance_environment,
        ${devDeploymentId}, ${state.witnessPayment}, ${state.grantAId}::uuid, ${randomUUID()}::uuid, 'case.dev')
    `)
    assert.equal(crossEnvRevoke[0].outcome, 'access_denied')
    const { rows: crossEnvRestore } = await commerceDb.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.restore_pass('development'::public.governance_environment,
        ${devDeploymentId}, ${state.revokedPaymentId}, ${state.revokedGrantId}::uuid,
        ${state.revokedEventId}::uuid, ${randomUUID()}::uuid)
    `)
    assert.equal(crossEnvRestore[0].outcome, 'access_denied')

    // The test-environment calls keep their own semantics under the test deployment.
    const { rows: sameEnvRevoke } = await commerceDb.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.revoke_pass('test'::public.governance_environment,
        ${deploymentId}, ${state.witnessPayment}, ${state.grantAId}::uuid, ${randomUUID()}::uuid, 'case.same')
    `)
    assert.equal(sameEnvRevoke[0].outcome, 'authority_unavailable')
    const { rows: unknownDeployment } = await commerceDb.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.effective_pass('development'::public.governance_environment,
        'unknown-deployment', ${deploymentDev.issuer}, ${buyers[0].identity.subject}, ${buyers[0].account.id}::uuid)
    `)
    assert.equal(unknownDeployment[0].outcome, 'access_denied')
  })
})
