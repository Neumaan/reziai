import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { deployment } from '../../auth/tests/fixtures.ts'
import { connectDatabase } from '../src/client.ts'
import { createPublicationGovernance } from '../src/governance.ts'
import { provisionGovernanceCommands } from './governance-command-fixture.ts'
import { migrateDatabase } from '../src/migrate.ts'
import { createPublicationStore } from '../src/publication.ts'
import { accounts, authIdentities } from '../src/schema.ts'
import { settings } from './settings.ts'

const context = (timeoutMs = 5_000) => ({ deadline: Date.now() + timeoutMs, signal: AbortSignal.timeout(timeoutMs) })

test('F-08 publication context ignores malformed unrelated identity-verification qualification rows via safeParse', async (t) => {
  await migrateDatabase(settings)
  const setup = connectDatabase(settings)
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const deploymentId = `local-pub-r4.${suffix}`
  const runtimeRole = `tr4_runtime_${suffix}`
  const bootstrapRole = `tr4_boot_${suffix}`
  const accountIds: string[] = []
  const connections: ReturnType<typeof connectDatabase>[] = []

  function connection(login: string) {
    const url = new URL(settings.connectionUrl)
    url.username = login
    url.password = 'fixture-runtime'
    return connectDatabase({ ...settings, connectionUrl: url.href })
  }

  await setup.db.execute(sql`create role ${sql.identifier(runtimeRole)} login password 'fixture-runtime' in role resume_governance_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(bootstrapRole)} login password 'fixture-runtime' in role resume_governance_bootstrap`)
  const commands = await provisionGovernanceCommands(t, setup.db, settings.connectionUrl, bootstrapRole, {
    environment: 'test', deploymentId, issuer: deployment.issuer,
  })

  const runtime = connection(runtimeRole)
  const bootstrap = connection(bootstrapRole)
  connections.push(runtime, bootstrap)

  t.after(async () => {
    await Promise.all(connections.map((c) => c.close()))
    try {
      if (accountIds.length) {
        const ids = sql.join(accountIds.map((id) => sql`${id}::uuid`), sql`, `)
        await setup.db.execute(sql`delete from config_bootstrap_approvals where deployment_id = ${deploymentId}`)
        await setup.db.transaction(async (tx) => {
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
      await setup.db.execute(sql`drop role if exists ${sql.identifier(runtimeRole)}, ${sql.identifier(bootstrapRole)}`)
    } finally {
      await setup.close()
    }
  })

  const [owner] = await setup.db.insert(accounts).values({}).returning({ id: accounts.id })
  accountIds.push(owner!.id)
  await setup.db.insert(authIdentities).values({
    accountId: owner!.id, provider: 'clerk', issuer: deployment.issuer, subject: `user_r4_${suffix}`,
  })

  const baseSnapshot = verificationRuntimeFixture('test')
  const runtimeContext = verificationRuntimeContext(deployment)
  const validQual = { ...runtimeContext.qualifications![0], source: 'local-publication' }
  const corruptUnrelatedQual = { kind: 'identity-verification', id: 'stale-corrupt.1', broken: true }
  await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence) values
    ('test', ${deploymentId}, ${baseSnapshot.policies.identity.qualification}, ${JSON.stringify(validQual)}::jsonb),
    ('test', ${deploymentId}, 'stale-corrupt.1', ${JSON.stringify(corruptUnrelatedQual)}::jsonb)`)

  const founderRef = `founder-r4-${suffix}`
  await setup.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
    values ('test', ${deploymentId}, ${owner!.id}, ${founderRef})`)

  const governancePolicy = {
    schemaVersion: 1 as const,
    version: 'governance.r4.1',
    environment: 'test' as const,
    ownerRoles: ['founder'],
    roles: [{
      id: 'founder',
      kind: 'founder' as const,
      permissions: [{ action: 'governance.policy.change' as const }],
    }],
  }
  const bootstrapPlan = {
    environment: 'test' as const,
    deploymentId,
    expectedActivePublication: null,
    requestId: randomUUID(),
    reason: 'F-08 safeParse identity qualification verification',
    ownerId: owner!.id,
    runtime: {
      ...baseSnapshot,
      policies: { ...baseSnapshot.policies, governance: governancePolicy },
    },
    grants: [{ accountId: owner!.id, roleId: 'founder', founderEvidence: founderRef }],
  }
  await setup.db.execute(sql`insert into config_bootstrap_approvals
    (environment, deployment_id, request_id, reference, approver_id, executor, expires_at, plan)
    values ('test', ${deploymentId}, ${bootstrapPlan.requestId}, ${bootstrapPlan.requestId}, ${owner!.id},
      'local-deploy.1', now() + interval '10 minutes', ${JSON.stringify(bootstrapPlan)}::jsonb)`)

  const config = { environment: 'test' as const, issuer: deployment.issuer, deploymentId, runtimeContext }
  const admin = createPublicationGovernance(bootstrap.db, config)
  await admin.bootstrap(context(), bootstrapPlan)

  const pubStore = createPublicationStore(runtime.db, config)
  const validationContext = await pubStore.context(
    setup.db as never,
    baseSnapshot.policies.identity.qualification,
    'stale-corrupt.1',
  )
  assert.equal(validationContext.qualifications?.length, 1)
  assert.equal(validationContext.qualifications?.[0]?.id, baseSnapshot.policies.identity.qualification)
  assert.equal((await pubStore.read()).identity?.policy.version, baseSnapshot.policies.identity.policy.version)
})
