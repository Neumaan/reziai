import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { authIngress } from '../../api-contract/src/auth.ts'
import { createClerkVerifier } from '../../auth/src/clerk.ts'
import {
  legalContractualBundleDigest, legalDocumentDigest, legalNoticeDigest,
} from '@resume-studio/config/legal-policy'
import type { LegalDraftValues } from '@resume-studio/config/legal-policy'
import { routes } from '@resume-studio/config/routes'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import {
  eligibilityQualificationRecordFixture, syntheticMarketA, syntheticMarketB,
  syntheticStatementTextA, syntheticStatementTextB,
} from '../../config/tests/eligibility-fixture.ts'
import { legalPolicyFixture, legalQualificationFixture } from '../../config/tests/legal-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../config/tests/privacy-fixture.ts'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../auth/tests/fixtures.ts'
import { createApi } from '../../../apps/api/src/app.ts'
import { purchaseAdmissionGuard } from '../../../apps/api/src/policy.ts'
import { createConfiguredApiServer } from '../../../apps/api/src/runtime-server.ts'
import { forwardAuth } from '../../../apps/marketing/src/auth-gateway.ts'
import { connectDatabase } from '../src/client.ts'
import { createEligibilityStore, EligibilityError } from '../src/eligibility.ts'
import { createPublicationGovernance } from '../src/governance.ts'
import { createIdentityStore } from '../src/identity.ts'
import { migrateDatabase } from '../src/migrate.ts'
import { createPolicyStore, PolicyError, ProtectedDomainError } from '../src/policy.ts'
import { createPrivacyStore, PrivacyError } from '../src/privacy.ts'
import { createPublicationStore } from '../src/publication.ts'
import { accounts, authIdentities } from '../src/schema.ts'
import { settings } from './settings.ts'

const context = (timeoutMs = 5_000) => ({ deadline: Date.now() + timeoutMs, signal: AbortSignal.timeout(timeoutMs) })

function adminConnection(dbName: string) {
  const url = new URL(settings.connectionUrl)
  url.pathname = `/${dbName}`
  return connectDatabase({ ...settings, connectionUrl: url.href })
}

function pgCode(error: unknown) {
  let current = error as { code?: unknown; cause?: unknown } | undefined
  while (current) {
    if (typeof current.code === 'string') return current.code
    current = current.cause as { code?: unknown; cause?: unknown } | undefined
  }
  return undefined
}

function legalQualForDraft(
  id: string,
  draft: LegalDraftValues,
  opts?: { expiresAtMs?: number; allowClarificationNoReacceptance?: boolean; status?: 'current' | 'revoked' | 'superseded' },
) {
  const baseLegalQual = { ...legalQualificationFixture('test'), source: 'local-publication' as const }
  const docs = {
    'terms-of-service': {
      version: draft.contractual.documents['terms-of-service'].version,
      digestSha256: legalDocumentDigest(draft.contractual.documents['terms-of-service']),
    },
    'refund-pass-terms': {
      version: draft.contractual.documents['refund-pass-terms'].version,
      digestSha256: legalDocumentDigest(draft.contractual.documents['refund-pass-terms']),
    },
  }
  const noticeDigestSha256 = legalNoticeDigest(draft.notice)
  const linkedPrivacyNotice = draft.contractual.requiresPrivacyNoticeBinding
    ? { requiredNoticeDocumentVersion: draft.notice.documentVersion, requiredNoticeDigestSha256: noticeDigestSha256 }
    : null
  return {
    ...baseLegalQual,
    id,
    status: opts?.status ?? 'current',
    ...(opts?.expiresAtMs !== undefined ? { expiresAtMs: opts.expiresAtMs } : {}),
    contractual: {
      bundleDigestSha256: legalContractualBundleDigest({
        acceptanceScope: draft.contractual.acceptanceScope,
        linkedPrivacyNotice,
        documents: docs,
      }),
      marketScope: draft.contractual.acceptanceScope.marketScope,
      offerScope: draft.contractual.acceptanceScope.offerScope,
      allowClarificationNoReacceptance: opts?.allowClarificationNoReacceptance ?? false,
      requiresPrivacyNoticeBinding: draft.contractual.requiresPrivacyNoticeBinding,
    },
    notice: {
      digestSha256: noticeDigestSha256,
    },
  }
}

function buildGovernancePolicy() {
  const sections = ['identity', 'presentation', 'privacy', 'eligibility', 'legal'] as const
  return {
    schemaVersion: 1 as const,
    version: 'governance.remed.1',
    environment: 'test' as const,
    ownerRoles: ['founder'],
    roles: [{
      id: 'founder',
      kind: 'founder' as const,
      permissions: [
        { action: 'governance.policy.change' as const },
        ...sections.flatMap((section) => ([
          { action: 'settings.validate' as const, section },
          { action: 'settings.publish' as const, section },
          { action: 'settings.rollback' as const, section },
          { action: 'settings.history.read' as const, section },
        ])),
      ],
    }],
  }
}

test('RS-004 P1 remediation reproduces 0008 missing-qualification bypass and enforces affirmative identity qualification across SQL, store and API barriers', async (t) => {
  await migrateDatabase(settings)
  const setup = connectDatabase(settings)
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const deploymentId = `local-remed-${suffix}`
  const reproDbName = `resume_repro_0008_${suffix}`
  const identityRole = `rm_id_${suffix}`
  const governanceRole = `rm_gov_${suffix}`
  const bootstrapRole = `rm_boot_${suffix}`
  const privacyRole = `rm_priv_${suffix}`
  const eligibilityRole = `rm_elig_${suffix}`
  const policyRole = `rm_pol_${suffix}`
  const runtimeRole = `rm_rt_${suffix}`
  const probeTable = `rm_checkouts_${suffix}`
  const accountIds: string[] = []
  const extraClosers: Array<() => Promise<unknown>> = []

  function roleUrl(login: string, dbName?: string) {
    const url = new URL(settings.connectionUrl)
    if (dbName) url.pathname = `/${dbName}`
    url.username = login
    url.password = 'fixture-runtime'
    return url.href
  }

  await setup.db.execute(sql`create role ${sql.identifier(identityRole)} login password 'fixture-runtime' in role resume_identity_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(governanceRole)} login password 'fixture-runtime' in role resume_governance_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(bootstrapRole)} login password 'fixture-runtime' in role resume_governance_bootstrap`)
  await setup.db.execute(sql`create role ${sql.identifier(privacyRole)} login password 'fixture-runtime' in role resume_privacy_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(eligibilityRole)} login password 'fixture-runtime' in role resume_eligibility_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(policyRole)} login password 'fixture-runtime' in role resume_policy_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(runtimeRole)} login password 'fixture-runtime' in role resume_governance_runtime, resume_identity_runtime`)

  await setup.db.execute(sql`create table ${sql.identifier(probeTable)} (
    id uuid primary key default gen_random_uuid(),
    account_id uuid not null,
    note text not null
  )`)
  await setup.db.execute(sql`grant select, insert on ${sql.identifier(probeTable)} to ${sql.identifier(policyRole)}`)

  t.after(async () => {
    await Promise.allSettled(extraClosers.map((fn) => fn()))
    try {
      await setup.db.execute(sql`drop table if exists ${sql.identifier(probeTable)}`)
      const postgresAdmin = adminConnection('postgres')
      try {
        await postgresAdmin.db.execute(sql`
          select pg_terminate_backend(pid) from pg_stat_activity
          where datname = ${reproDbName} and pid <> pg_backend_pid()
        `)
        await postgresAdmin.db.execute(sql`drop database if exists ${sql.identifier(reproDbName)}`)
      } finally {
        await postgresAdmin.close()
      }
      if (accountIds.length) {
        const ids = sql.join(accountIds.map((id) => sql`${id}::uuid`), sql`, `)
        await setup.db.execute(sql`delete from config_bootstrap_approvals where deployment_id = ${deploymentId}`)
        await setup.db.transaction(async (tx) => {
          const publicationIds = sql`select p.id from config_publications p join operator_actions a
            on a.id = p.audit_id where a.actor_id in (${ids})`
          await tx.execute(sql`alter table public.policy_acceptance_events disable trigger policy_acceptance_events_no_update_delete`)
          await tx.execute(sql`alter table public.policy_bundle_snapshots disable trigger policy_bundle_snapshots_no_update_delete`)
          await tx.execute(sql`alter table public.eligibility_events disable trigger eligibility_events_no_update_delete`)
          await tx.execute(sql`alter table public.consent_events disable trigger privacy_consent_no_update_delete`)
          try {
            await tx.execute(sql`delete from public.policy_acceptance_events where account_id in (${ids})`)
            await tx.execute(sql`delete from public.policy_bundle_snapshots where publication_id in (${publicationIds})`)
            await tx.execute(sql`delete from public.eligibility_events where account_id in (${ids})`)
            await tx.execute(sql`delete from public.consent_events where account_id in (${ids})`)
          } finally {
            await tx.execute(sql`alter table public.policy_acceptance_events enable trigger policy_acceptance_events_no_update_delete`)
            await tx.execute(sql`alter table public.policy_bundle_snapshots enable trigger policy_bundle_snapshots_no_update_delete`)
            await tx.execute(sql`alter table public.eligibility_events enable trigger eligibility_events_no_update_delete`)
            await tx.execute(sql`alter table public.consent_events enable trigger privacy_consent_no_update_delete`)
          }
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
      await setup.db.execute(sql`drop role if exists
        ${sql.identifier(policyRole)},
        ${sql.identifier(eligibilityRole)},
        ${sql.identifier(privacyRole)},
        ${sql.identifier(bootstrapRole)},
        ${sql.identifier(governanceRole)},
        ${sql.identifier(runtimeRole)},
        ${sql.identifier(identityRole)}`)
    } finally {
      await setup.close()
    }
  })

  await t.test('reproduces 0008 SQL NULL missing-qualification bypass and verifies 0008 -> 0009 upgrade closes it fail-closed', async () => {
    const postgresAdmin = adminConnection('postgres')
    try {
      await postgresAdmin.db.execute(sql`create database ${sql.identifier(reproDbName)}`)
    } finally {
      await postgresAdmin.close()
    }

    const migrationsDir = fileURLToPath(new URL('../migrations/', import.meta.url))
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'rezi-0008-repro-'))
    const reproUrl = new URL(settings.connectionUrl)
    reproUrl.pathname = `/${reproDbName}`
    const reproSettings = { ...settings, connectionUrl: reproUrl.href }
    const reproAdmin = connectDatabase(reproSettings)
    const reproPol = connectDatabase({ ...reproSettings, connectionUrl: roleUrl(policyRole, reproDbName) })
    const reproElig = connectDatabase({ ...reproSettings, connectionUrl: roleUrl(eligibilityRole, reproDbName) })
    const reproBoot = connectDatabase({ ...reproSettings, connectionUrl: roleUrl(bootstrapRole, reproDbName) })

    try {
      const journalRaw = JSON.parse(await readFile(path.join(migrationsDir, 'meta/_journal.json'), 'utf8')) as {
        version: string
        dialect: string
        entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }>
      }
      const pre0009 = journalRaw.entries.filter((entry) => entry.idx <= 8)
      assert.equal(pre0009.length, 9)
      await mkdir(path.join(tmpDir, 'meta'), { recursive: true })
      await writeFile(path.join(tmpDir, 'meta/_journal.json'), JSON.stringify({ ...journalRaw, entries: pre0009 }, null, 2))
      for (const entry of pre0009) {
        await copyFile(path.join(migrationsDir, `${entry.tag}.sql`), path.join(tmpDir, `${entry.tag}.sql`))
        const prefix = entry.tag.split('_')[0]!
        const snapshotPath = path.join(migrationsDir, `meta/${prefix}_snapshot.json`)
        if (existsSync(snapshotPath)) {
          await copyFile(snapshotPath, path.join(tmpDir, `meta/${prefix}_snapshot.json`))
        }
      }
      await migrate(reproAdmin.db, { migrationsFolder: tmpDir })

      const [ownerAcct] = await reproAdmin.db.insert(accounts).values({}).returning({ id: accounts.id })
      const [candAcct] = await reproAdmin.db.insert(accounts).values({}).returning({ id: accounts.id })
      const ownerSub = `user_repro_owner_${suffix}`
      const candSub = `user_repro_cand_${suffix}`
      await reproAdmin.db.insert(authIdentities).values([
        { accountId: ownerAcct!.id, provider: 'clerk', issuer: deployment.issuer, subject: ownerSub },
        { accountId: candAcct!.id, provider: 'clerk', issuer: deployment.issuer, subject: candSub },
      ])

      const largeProviderDeployment = {
        ...deployment,
        // Exercise 64-bit bigint boundary > 2^31-1 ms (30 days)
        providerMaxSessionAgeMs: 86_400_000 * 30,
      }
      const largeRuntimeContext = verificationRuntimeContext(largeProviderDeployment)
      const baseFixture = verificationRuntimeFixture('test')
      const qualLegalId = 'legal-repro.1'
      const qualAlphaId = 'qual-alpha-repro.1'
      const legalPolicy = legalPolicyFixture('test', {
        qualification: qualLegalId,
        sectionVersion: 'legal.repro.1',
        contractualVersion: 'contract.repro.1',
        noticeVersion: 'notice.repro.1',
        acceptanceScope: {
          marketScope: { kind: 'explicit', markets: [syntheticMarketA] },
          offerScope: { kind: 'explicit', offerIds: ['offer-pass-30d'] },
        },
      })
      const legalQual = legalQualificationFixture('test', legalPolicy, { source: 'local-publication' })
      const eligAlpha = eligibilityQualificationRecordFixture({
        id: qualAlphaId,
        source: 'local-publication',
        markets: [{ code: syntheticMarketA, minimumAgeYears: 18, statementVersion: 'synthetic-stmt-a.1', statementText: syntheticStatementTextA }],
      })
      const idQualPayload = { ...largeRuntimeContext.qualifications![0], source: 'local-publication' as const }
      await reproAdmin.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence) values
        ('test', ${deploymentId}, ${baseFixture.policies.identity.qualification}, ${JSON.stringify(idQualPayload)}::jsonb),
        ('test', ${deploymentId}, 'privacy-controls.1', ${JSON.stringify({ ...privacyQualificationFixture('test'), source: 'local-publication' })}::jsonb),
        ('test', ${deploymentId}, ${qualLegalId}, ${JSON.stringify(legalQual)}::jsonb),
        ('test', ${deploymentId}, ${qualAlphaId}, ${JSON.stringify(eligAlpha)}::jsonb)`)

      const founderRef = `founder-repro-${suffix}`
      await reproAdmin.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
        values ('test', ${deploymentId}, ${ownerAcct!.id}, ${founderRef})`)

      const bootstrapPlan = {
        environment: 'test' as const,
        deploymentId,
        expectedActivePublication: null,
        requestId: randomUUID(),
        reason: 'Repro 0008 missing qualification defect',
        ownerId: ownerAcct!.id,
        runtime: {
          ...baseFixture,
          policies: {
            ...baseFixture.policies,
            governance: buildGovernancePolicy(),
            privacy: privacyPolicyFixture('test'),
            eligibility: {
              schemaVersion: 1 as const,
              version: 'eligibility.repro.1',
              environment: 'test' as const,
              evidenceClass: 'self-attestation' as const,
              defaultDecision: 'denied' as const,
              markets: [
                { code: syntheticMarketA, policyVersion: 'elig-repro-a.1', minimumAgeYears: 18, statement: { version: 'synthetic-stmt-a.1', text: syntheticStatementTextA }, qualification: qualAlphaId },
              ],
            },
            legal: legalPolicy,
          },
        },
        grants: [{ accountId: ownerAcct!.id, roleId: 'founder', founderEvidence: founderRef }],
      }
      await reproAdmin.db.execute(sql`insert into config_bootstrap_approvals
        (environment, deployment_id, request_id, reference, approver_id, executor, expires_at, plan)
        values ('test', ${deploymentId}, ${bootstrapPlan.requestId}, ${bootstrapPlan.requestId}, ${ownerAcct!.id},
          'local-deploy.1', now() + interval '10 minutes', ${JSON.stringify(bootstrapPlan)}::jsonb)`)

      const reproCfg = { environment: 'test' as const, issuer: largeProviderDeployment.issuer, deploymentId, runtimeContext: largeRuntimeContext }
      const admin = createPublicationGovernance(reproBoot.db, reproCfg)
      await admin.bootstrap(context(), bootstrapPlan)

      const eligDigest = createHash('sha256').update(JSON.stringify({
        expectedMarketPolicyVersion: 'elig-repro-a.1',
        expectedStatementVersion: 'synthetic-stmt-a.1',
        market: syntheticMarketA,
      })).digest('hex')
      const { rows: pre0008EligRows } = await reproElig.db.execute<{ status: string }>(sql`
        select status from eligibility_access.append_eligibility(
          'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer}, ${candSub},
          'attested', ${syntheticMarketA}, 'elig-repro-a.1', 'synthetic-stmt-a.1',
          ${randomUUID()}::uuid, ${eligDigest}
        )
      `)
      assert.equal(pre0008EligRows[0]?.status, 'recorded')

      const polDigest = createHash('sha256').update(JSON.stringify({
        expectedBundleDigest: legalPolicy.contractual.bundleDigestSha256,
        expectedContractualVersion: legalPolicy.contractual.version,
        market: syntheticMarketA,
        offerId: 'offer-pass-30d',
        sourceContext: 'checkout_gate',
      })).digest('hex')
      const { rows: pre0008PolRows } = await reproPol.db.execute<{ status: string }>(sql`
        select status from policy_access.append_acceptance(
          'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer}, ${candSub},
          ${legalPolicy.contractual.version}, ${legalPolicy.contractual.bundleDigestSha256},
          ${syntheticMarketA}, 'offer-pass-30d', 'checkout_gate',
          ${randomUUID()}::uuid, ${polDigest}
        )
      `)
      assert.equal(pre0008PolRows[0]?.status, 'recorded')

      const candActor = {
        accountId: candAcct!.id,
        identity: { provider: 'clerk' as const, issuer: deployment.issuer, subject: candSub },
        ...context(),
      }

      // Remove current identity-verification qualification row to reproduce 0008 defect
      await reproAdmin.db.execute(sql`delete from identity_qualifications
        where environment = 'test' and deployment_id = ${deploymentId} and id = ${baseFixture.policies.identity.qualification}`)

      // On 0008, direct SQL is_identity_qualified(test, snapshot, NULL, 1000) returned SQL NULL (not false) and admitted purchase!
      const { rows: preFixQualRows } = await reproAdmin.db.execute<{ res: boolean | null }>(sql`
        select policy_access.is_identity_qualified(
          'test'::public.governance_environment,
          (select policy_access.active_legal_snapshot('test', ${deploymentId})->'snapshot'),
          NULL::jsonb,
          1000::bigint
        ) as res
      `)
      assert.equal(preFixQualRows[0]?.res, null)

      const { rows: preFixAdmitRows } = await reproPol.db.execute<{ outcome: string }>(sql`
        select outcome from policy_access.verify_purchase_admission(
          'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer}, ${candSub}, ${syntheticMarketA}, 'offer-pass-30d'
        )
      `)
      assert.equal(preFixAdmitRows[0]?.outcome, 'admitted')

      // Close role pools before applying forward migration 0009 and replaying idempotently
      await reproPol.close()
      await reproElig.close()
      await reproBoot.close()
      await reproAdmin.close()

      await migrateDatabase(reproSettings)
      await migrateDatabase(reproSettings)

      const postAdmin = connectDatabase(reproSettings)
      const postPol = connectDatabase({ ...reproSettings, connectionUrl: roleUrl(policyRole, reproDbName) })
      try {
        // After 0009, NULL identity qualification deterministically returns boolean false and denies purchase admission
        const { rows: postFixQualRows } = await postAdmin.db.execute<{ res: boolean | null }>(sql`
          select policy_access.is_identity_qualified(
            'test'::public.governance_environment,
            ${largeProviderDeployment.issuer},
            ${largeProviderDeployment.providerMaxSessionAgeMs}::bigint,
            ${largeProviderDeployment.providerActivityQualified},
            ${largeProviderDeployment.providerTokenLifetimeMs}::bigint,
            (select policy_access.active_legal_snapshot('test', ${deploymentId})->'snapshot'),
            NULL::jsonb,
            1000::bigint
          ) as res
        `)
        assert.strictEqual(postFixQualRows[0]?.res, false)

        const { rows: postFixAdmitRows } = await postPol.db.execute<{ outcome: string }>(sql`
          select outcome from policy_access.verify_purchase_admission(
            'test'::public.governance_environment,
            ${deploymentId},
            ${largeProviderDeployment.issuer},
            ${largeProviderDeployment.providerMaxSessionAgeMs}::bigint,
            ${largeProviderDeployment.providerActivityQualified},
            ${largeProviderDeployment.providerTokenLifetimeMs}::bigint,
            ${candSub},
            ${syntheticMarketA},
            'offer-pass-30d'
          )
        `)
        assert.equal(postFixAdmitRows[0]?.outcome, 'unavailable')

        const postPolicyStore = createPolicyStore(postPol.db, reproCfg)
        await assert.rejects(
          postPolicyStore.withPurchaseAdmission(candActor, context(), { market: syntheticMarketA, offerId: 'offer-pass-30d' }, async () => 'unreachable'),
          (err) => err instanceof PolicyError && err.status === 'unavailable',
        )

        // Restore valid qualification (with 30d bigint > 2^31-1 ms) -> existing candidate ledger & snapshot history admits again
        await postAdmin.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
          values ('test', ${deploymentId}, ${baseFixture.policies.identity.qualification}, ${JSON.stringify(idQualPayload)}::jsonb)`)
        const admitted = await postPolicyStore.withPurchaseAdmission(
          candActor,
          context(),
          { market: syntheticMarketA, offerId: 'offer-pass-30d' },
          async (_tx, adm) => adm,
        )
        assert.equal(admitted.accountId, candAcct!.id)
        assert.equal(admitted.contractualVersion, 'contract.repro.1')
      } finally {
        await postPol.close()
        await postAdmin.close()
      }
    } finally {
      await Promise.allSettled([reproPol.close(), reproElig.close(), reproBoot.close(), reproAdmin.close()])
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  // Shared 5-pool provisioned fixture setup for exhaustive SQL, store, concurrency, and guard tests
  async function createPerson(name: string) {
    const [account] = await setup.db.insert(accounts).values({}).returning({ id: accounts.id })
    const subject = `user_rm_${name}_${suffix}`
    await setup.db.insert(authIdentities).values({
      accountId: account!.id, provider: 'clerk', issuer: deployment.issuer, subject,
    })
    accountIds.push(account!.id)
    return {
      accountId: account!.id,
      identity: { provider: 'clerk' as const, issuer: deployment.issuer, subject },
      sessionId: `sess_rm_${name}_${suffix}`,
    }
  }

  const [owner, alice, bob] = await Promise.all([createPerson('owner'), createPerson('alice'), createPerson('bob')])
  const usersBySession = new Map([owner, alice, bob].map((u) => [u.sessionId, u]))
  const tokens = new Map([owner, alice, bob].map((u) => [u.sessionId, sessionToken({ sub: u.identity.subject, sid: u.sessionId })]))

  const runtimeContext = verificationRuntimeContext(deployment)
  const baseFixture = verificationRuntimeFixture('test')
  const qualLegalId = 'legal-rm.1'
  const qualAlphaId = 'qual-alpha-rm.1'
  const legalPolicyV1 = legalPolicyFixture('test', {
    qualification: qualLegalId,
    sectionVersion: 'legal.rm.1',
    contractualVersion: 'contract.rm.1',
    noticeVersion: 'notice.rm.1',
    acceptanceScope: {
      marketScope: { kind: 'explicit', markets: [syntheticMarketA] },
      offerScope: { kind: 'explicit', offerIds: ['offer-pass-30d'] },
    },
  })
  const legalQualV1 = legalQualificationFixture('test', legalPolicyV1, { source: 'local-publication' })
  const eligAlpha = eligibilityQualificationRecordFixture({
    id: qualAlphaId,
    source: 'local-publication',
    markets: [{ code: syntheticMarketA, minimumAgeYears: 18, statementVersion: 'synthetic-stmt-a.1', statementText: syntheticStatementTextA }],
  })
  const baseIdentityQual = { ...runtimeContext.qualifications![0], source: 'local-publication' as const }
  const basePrivacyQual = { ...privacyQualificationFixture('test'), source: 'local-publication' as const }

  await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence) values
    ('test', ${deploymentId}, ${baseFixture.policies.identity.qualification}, ${JSON.stringify(baseIdentityQual)}::jsonb),
    ('test', ${deploymentId}, 'privacy-controls.1', ${JSON.stringify(basePrivacyQual)}::jsonb),
    ('test', ${deploymentId}, ${qualLegalId}, ${JSON.stringify(legalQualV1)}::jsonb),
    ('test', ${deploymentId}, ${qualAlphaId}, ${JSON.stringify(eligAlpha)}::jsonb)`)
  const founderRef = `founder-rm-${suffix}`
  await setup.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
    values ('test', ${deploymentId}, ${owner.accountId}, ${founderRef})`)

  const bootstrapPlan = {
    environment: 'test' as const,
    deploymentId,
    expectedActivePublication: null,
    requestId: randomUUID(),
    reason: 'Remediation suite baseline bootstrap',
    ownerId: owner.accountId,
    runtime: {
      ...baseFixture,
      policies: {
        ...baseFixture.policies,
        governance: buildGovernancePolicy(),
        privacy: privacyPolicyFixture('test'),
        eligibility: {
          schemaVersion: 1 as const,
          version: 'eligibility.rm.1',
          environment: 'test' as const,
          evidenceClass: 'self-attestation' as const,
          defaultDecision: 'denied' as const,
          markets: [
            { code: syntheticMarketA, policyVersion: 'elig-rm-a.1', minimumAgeYears: 18, statement: { version: 'synthetic-stmt-a.1', text: syntheticStatementTextA }, qualification: qualAlphaId },
          ],
        },
        legal: legalPolicyV1,
      },
    },
    grants: [{ accountId: owner.accountId, roleId: 'founder', founderEvidence: founderRef }],
  }
  await setup.db.execute(sql`insert into config_bootstrap_approvals
    (environment, deployment_id, request_id, reference, approver_id, executor, expires_at, plan)
    values ('test', ${deploymentId}, ${bootstrapPlan.requestId}, ${bootstrapPlan.requestId}, ${owner.accountId},
      'local-deploy.1', now() + interval '10 minutes', ${JSON.stringify(bootstrapPlan)}::jsonb)`)

  const bootPool = connectDatabase({ connectionUrl: roleUrl(bootstrapRole), timeoutMs: 5_000 })
  try {
    await createPublicationGovernance(bootPool.db, {
      environment: 'test', issuer: deployment.issuer, deploymentId, runtimeContext,
    }).bootstrap(context(), bootstrapPlan)
  } finally {
    await bootPool.close()
  }

  const baseBindings = {
    ...fixtureBindings,
    DATABASE_URL: roleUrl(identityRole),
    GOVERNANCE_DATABASE_URL: roleUrl(governanceRole),
    PRIVACY_DATABASE_URL: roleUrl(privacyRole),
    ELIGIBILITY_DATABASE_URL: roleUrl(eligibilityRole),
    POLICY_DATABASE_URL: roleUrl(policyRole),
    DEPLOYMENT_ID: deploymentId,
    DATABASE_POOL_MAX: '4',
    OUTBOX_POLL_INTERVAL_MS: '60000',
  }
  const transport: typeof fetch = async (url) => {
    const id = new URL(String(url)).pathname.split('/').at(-1)!
    return Response.json(providerSession({
      id,
      user_id: usersBySession.get(id)?.identity.subject,
      status: 'active',
      created_at: Date.now() - 60_000,
    }))
  }

  const server = await createConfiguredApiServer(baseBindings, {
    host: '127.0.0.1',
    port: 0,
    listen: true,
    skipProviderBindingCheck: true,
    limiter: { reserve: async () => () => {} },
    report: () => {},
    transport,
  })
  extraClosers.push(() => server.close())
  const { port } = server.app.server.address() as AddressInfo
  const apiOrigin = `http://127.0.0.1:${port}`

  const idPool = connectDatabase({ connectionUrl: roleUrl(identityRole), timeoutMs: 5_000 })
  const rtPool = connectDatabase({ connectionUrl: roleUrl(runtimeRole), timeoutMs: 5_000 })
  const polPool = connectDatabase({ connectionUrl: roleUrl(policyRole), timeoutMs: 5_000 })
  const eligPool = connectDatabase({ connectionUrl: roleUrl(eligibilityRole), timeoutMs: 5_000 })
  const privPool = connectDatabase({ connectionUrl: roleUrl(privacyRole), timeoutMs: 5_000 })
  extraClosers.push(
    () => idPool.close(),
    () => rtPool.close(),
    () => polPool.close(),
    () => eligPool.close(),
    () => privPool.close(),
  )

  const storeCfg = { environment: 'test' as const, issuer: deployment.issuer, deploymentId, runtimeContext }
  const govService = createPublicationGovernance(rtPool.db, storeCfg)
  const policyStore = createPolicyStore(polPool.db, storeCfg)
  const eligStore = createEligibilityStore(eligPool.db, storeCfg)
  const privStore = createPrivacyStore(privPool.db, storeCfg)
  const authDeps = {
    deployment,
    clerk: createClerkVerifier(deployment, transport),
    store: createIdentityStore(idPool.db),
    limiter: { reserve: async () => () => {} },
    runtimeContext,
    currentRuntime: () => { throw new Error('Published runtime authoritative') },
    report: () => {},
  }
  const { app: guardApp } = createApi(
    fixtureBindings,
    async () => {},
    authDeps,
    govService,
    privStore,
    eligStore,
    {
      publishedRuntime: govService.readPublishedRuntime,
      readLegalSnapshot: server.readLegalSnapshot,
      policy: policyStore,
    },
  )

  let onLockWaitReady: (() => void) | undefined
  guardApp.post('/api/remed-checkout', purchaseAdmissionGuard(authDeps, policyStore, govService.readPublishedRuntime)(
    async (request, reply, { tx, admission }) => {
      const body = (request.body ?? {}) as {
        note?: string
        waitLockKey?: number
        recheckBeforeInsert?: boolean
        throwDomainError?: boolean
      }
      if (body.waitLockKey !== undefined) {
        onLockWaitReady?.()
        onLockWaitReady = undefined
        await tx.execute(sql`select pg_advisory_xact_lock(${body.waitLockKey})`)
      }
      if (body.recheckBeforeInsert) {
        await admission.recheck()
      }
      if (body.throwDomainError) {
        throw new ProtectedDomainError('conflict', 'checkout_aborted_domain')
      }
      await tx.execute(sql`
        insert into ${sql.identifier(probeTable)} (account_id, note)
        values (${admission.accountId}, ${body.note ?? 'guard-admitted'})
      `)
      return reply
        .code(201)
        .header('x-checkout-staged', 'yes')
        .send({ acceptanceId: admission.acceptanceId, contractualVersion: admission.contractualVersion })
    },
  ))
  await guardApp.ready()
  extraClosers.push(() => guardApp.close())

  const gatewayOrigin = deployment.origin
  const gatewayBindings = {
    APP_ENVIRONMENT: 'test',
    PUBLIC_ORIGIN: gatewayOrigin,
    AUTH_MODE: 'verification',
    AUTH_API_ORIGIN: apiOrigin,
    AUTH_GATEWAY_SECRET: deployment.gatewaySecret,
  }
  const gw = (person: typeof alice, routePath: string, init: { method?: string; action?: string; body?: unknown } = {}) => {
    const reqHeaders: Record<string, string> = {
      origin: gatewayOrigin,
      'sec-fetch-site': 'same-origin',
      cookie: `__session=${tokens.get(person.sessionId)}`,
    }
    if (init.action) {
      reqHeaders['content-type'] = 'application/json'
      reqHeaders[authIngress.action] = init.action
    }
    return forwardAuth(new Request(gatewayOrigin + routePath, {
      method: init.method ?? 'GET',
      headers: reqHeaders,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    }), gatewayBindings)
  }

  const aliceActor = { ...alice, ...context() }
  const bobActor = { ...bob, ...context() }

  // Baseline valid eligibility + acceptance + privacy consent for Alice
  const eligView = await (await gw(alice, routes.eligibility)).json()
  assert.equal(eligView.status, 'attestation_required')
  await eligStore.attest(aliceActor, {
    requestId: randomUUID(),
    action: 'attest',
    market: syntheticMarketA,
    expectedMarketPolicyVersion: 'elig-rm-a.1',
    expectedStatementVersion: 'synthetic-stmt-a.1',
  }, context())
  const polView = await (await gw(alice, `${routes.policy}?market=${syntheticMarketA}&offerId=offer-pass-30d`)).json()
  assert.equal(polView.status, 'available')
  await policyStore.accept(aliceActor, {
    requestId: randomUUID(),
    expectedContractualVersion: legalPolicyV1.contractual.version,
    expectedBundleDigest: legalPolicyV1.contractual.bundleDigestSha256,
    market: syntheticMarketA,
    offerId: 'offer-pass-30d',
    sourceContext: 'checkout_gate',
  }, context())
  const privRes = await privStore.grant(aliceActor, {
    requestId: randomUUID(),
    purpose: 'optional-analytics',
    decision: 'granted',
    expectedPolicyVersion: privacyPolicyFixture('test').version,
  }, context())
  assert.equal(privRes.decision, 'granted')

  const { rows: snapRows } = await setup.db.execute<{ payload: Record<string, unknown> }>(sql`
    select policy_access.active_legal_snapshot('test', ${deploymentId}) as payload
  `)
  const activePayload = snapRows[0]!.payload
  const activeSnap = activePayload.snapshot as Record<string, unknown>

  await t.test('SQL predicates and stores fail closed on NULL, malformed, negative, expired, revoked, superseded, wrong bindings and invalid deployment inputs', async () => {
    // Store constructors reject malformed identityDeployment metadata before reaching PG
    assert.throws(
      () => createPolicyStore(polPool.db, { ...storeCfg, runtimeContext: { ...runtimeContext, identityDeployment: undefined } }),
      /Policy deployment mismatch/,
    )
    assert.throws(
      () => createEligibilityStore(eligPool.db, {
        ...storeCfg,
        runtimeContext: { ...runtimeContext, identityDeployment: { ...deployment, providerMaxSessionAgeMs: Number.NaN } },
      }),
      /Eligibility deployment mismatch/,
    )
    assert.throws(
      () => createPrivacyStore(privPool.db, {
        ...storeCfg,
        runtimeContext: { ...runtimeContext, identityDeployment: { ...deployment, providerTokenLifetimeMs: 999 } },
      }),
      /Privacy deployment mismatch/,
    )

    // Direct predicate checks always return strict boolean (true/false), NEVER SQL NULL
    const { rows: validQual } = await setup.db.execute<{ res: boolean | null }>(sql`
      select policy_access.is_identity_qualified(
        'test'::public.governance_environment,
        ${deployment.issuer},
        ${deployment.providerMaxSessionAgeMs}::bigint,
        ${deployment.providerActivityQualified},
        ${deployment.providerTokenLifetimeMs}::bigint,
        ${JSON.stringify(activeSnap)}::jsonb,
        ${JSON.stringify({ ...baseIdentityQual, expiresAtMs: 2000 })}::jsonb,
        1999::bigint
      ) as res
    `)
    assert.strictEqual(validQual[0]?.res, true)

    const badIdentityInputs: Array<{ label: string; env?: string | null; issuer?: string | null; maxAge?: number; act?: boolean; tok?: number; qual: unknown; nowMs: number | null; snap?: unknown }> = [
      { label: 'sql-null-qual', qual: null, nowMs: 1000 },
      { label: 'json-null-qual', qual: 'null', nowMs: 1000 },
      { label: 'sql-null-now', qual: baseIdentityQual, nowMs: null },
      { label: 'negative-now', qual: baseIdentityQual, nowMs: -1 },
      { label: 'inviteOnly-false', qual: { ...baseIdentityQual, inviteOnly: false }, nowMs: 1000 },
      { label: 'inviteOnly-null', qual: { ...baseIdentityQual, inviteOnly: null }, nowMs: 1000 },
      { label: 'status-revoked', qual: { ...baseIdentityQual, status: 'revoked' }, nowMs: 1000 },
      { label: 'status-superseded', qual: { ...baseIdentityQual, status: 'superseded' }, nowMs: 1000 },
      { label: 'status-null', qual: { ...baseIdentityQual, status: null }, nowMs: 1000 },
      { label: 'exact-expiry', qual: { ...baseIdentityQual, expiresAtMs: 1000 }, nowMs: 1000 },
      { label: 'past-expiry', qual: { ...baseIdentityQual, expiresAtMs: 999 }, nowMs: 1000 },
      { label: 'overflow-expiry-string', qual: { ...baseIdentityQual, expiresAtMs: '99999999999999999999' }, nowMs: 1000 },
      { label: 'wrong-env', env: 'development', qual: baseIdentityQual, nowMs: 1000 },
      { label: 'wrong-issuer', qual: { ...baseIdentityQual, issuer: 'https://other.clerk.accounts.dev' }, nowMs: 1000 },
      { label: 'null-issuer', qual: { ...baseIdentityQual, issuer: null }, nowMs: 1000 },
      { label: 'mismatched-provider-max-session', qual: { ...baseIdentityQual, providerMaxSessionAgeMs: deployment.providerMaxSessionAgeMs + 1 }, nowMs: 1000 },
      { label: 'mismatched-provider-activity', qual: { ...baseIdentityQual, providerActivityQualified: !deployment.providerActivityQualified }, nowMs: 1000 },
      { label: 'mismatched-provider-token-lifetime', qual: { ...baseIdentityQual, providerTokenLifetimeMs: deployment.providerTokenLifetimeMs + 1 }, nowMs: 1000 },
      { label: 'extra-unknown-field', qual: { ...baseIdentityQual, injected: true }, nowMs: 1000 },
      { label: 'null-snapshot', qual: baseIdentityQual, nowMs: 1000, snap: null },
    ]
    for (const tc of badIdentityInputs) {
      const qualExpr = tc.qual === null
        ? sql`NULL::jsonb`
        : tc.qual === 'null'
          ? sql`'null'::jsonb`
          : sql`${JSON.stringify(tc.qual)}::jsonb`
      const snapExpr = tc.snap === undefined ? sql`${JSON.stringify(activeSnap)}::jsonb` : sql`NULL::jsonb`
      const { rows } = await setup.db.execute<{ res: boolean | null }>(sql`
        select policy_access.is_identity_qualified(
          ${tc.env ?? 'test'}::public.governance_environment,
          ${deployment.issuer},
          ${deployment.providerMaxSessionAgeMs}::bigint,
          ${deployment.providerActivityQualified},
          ${deployment.providerTokenLifetimeMs}::bigint,
          ${snapExpr},
          ${qualExpr},
          ${tc.nowMs}::bigint
        ) as res
      `)
      assert.strictEqual(rows[0]?.res, false, `expected strict false for ${tc.label}`)
    }

    // maxSessionAgeMs > bound_provider_max_session_age_ms and maxProviderIdleMs when providerActivityQualified=false fail closed
    const oversizedMaxAgeSnap = structuredClone(activeSnap) as {
      policies: { identity: { policy: Record<string, unknown> } }
    }
    oversizedMaxAgeSnap.policies.identity.policy.maxSessionAgeMs = deployment.providerMaxSessionAgeMs + 1
    const { rows: capRows } = await setup.db.execute<{ res: boolean | null }>(sql`
      select policy_access.is_identity_qualified(
        'test'::public.governance_environment,
        ${deployment.issuer},
        ${deployment.providerMaxSessionAgeMs}::bigint,
        ${deployment.providerActivityQualified},
        ${deployment.providerTokenLifetimeMs}::bigint,
        ${JSON.stringify(oversizedMaxAgeSnap)}::jsonb,
        ${JSON.stringify(baseIdentityQual)}::jsonb,
        1000::bigint
      ) as res
    `)
    assert.strictEqual(capRows[0]?.res, false)

    const unqualIdleSnap = structuredClone(activeSnap) as {
      policies: { identity: { policy: Record<string, unknown> } }
    }
    unqualIdleSnap.policies.identity.policy.maxProviderIdleMs = 60_000
    const { rows: idleRows } = await setup.db.execute<{ res: boolean | null }>(sql`
      select policy_access.is_identity_qualified(
        'test'::public.governance_environment,
        ${deployment.issuer},
        ${deployment.providerMaxSessionAgeMs}::bigint,
        false,
        ${deployment.providerTokenLifetimeMs}::bigint,
        ${JSON.stringify(unqualIdleSnap)}::jsonb,
        ${JSON.stringify(baseIdentityQual)}::jsonb,
        1000::bigint
      ) as res
    `)
    assert.strictEqual(idleRows[0]?.res, false)

    // Legal, market, and scope helpers fail closed strictly to false on NULL / malformed inputs
    const { rows: nullLegal } = await setup.db.execute<{ res: boolean | null }>(sql`
      select policy_access.is_legal_snapshot_valid(
        'test'::public.governance_environment,
        ${JSON.stringify(activeSnap)}::jsonb,
        NULL::jsonb,
        ${JSON.stringify(activePayload.bundleSnapshot)}::jsonb,
        1000::bigint
      ) as res
    `)
    assert.strictEqual(nullLegal[0]?.res, false)

    const { rows: nullMarket } = await setup.db.execute<{ res: boolean | null }>(sql`
      select eligibility_access.is_market_qualified(
        'test'::public.governance_environment,
        NULL::jsonb,
        ${JSON.stringify([eligAlpha])}::jsonb,
        NULL::bigint
      ) as res
    `)
    assert.strictEqual(nullMarket[0]?.res, false)

    const { rows: nullScope } = await setup.db.execute<{ res: boolean | null }>(sql`
      select policy_access.scope_allows(NULL::jsonb, 'all-qualified', 'markets', NULL::text) as res
    `)
    assert.strictEqual(nullScope[0]?.res, false)

    // Identity qualification invalidation in DB blocks policy/eligibility/privacy mutations AND checkout, while self-revocation/withdrawal still work
    for (const badState of ['missing', 'invite-only-false', 'revoked', 'superseded', 'expired', 'wrong-issuer'] as const) {
      try {
        if (badState === 'missing') {
          await setup.db.execute(sql`delete from identity_qualifications
            where environment = 'test' and deployment_id = ${deploymentId} and id = ${baseFixture.policies.identity.qualification}`)
        } else {
          const nextEvidence = badState === 'invite-only-false'
            ? { ...baseIdentityQual, inviteOnly: false }
            : badState === 'revoked'
              ? { ...baseIdentityQual, status: 'revoked' }
              : badState === 'superseded'
                ? { ...baseIdentityQual, status: 'superseded' }
                : badState === 'expired'
                  ? { ...baseIdentityQual, expiresAtMs: Date.now() - 10_000 }
                  : { ...baseIdentityQual, issuer: 'https://foreign.clerk.accounts.dev' }
          await setup.db.execute(sql`update identity_qualifications set evidence = ${JSON.stringify(nextEvidence)}::jsonb
            where environment = 'test' and deployment_id = ${deploymentId} and id = ${baseFixture.policies.identity.qualification}`)
        }

        await assert.rejects(
          policyStore.withPurchaseAdmission(aliceActor, context(), { market: syntheticMarketA, offerId: 'offer-pass-30d' }, async () => 'nope'),
          (err) => err instanceof PolicyError && err.status === 'unavailable',
        )
        await assert.rejects(
          policyStore.accept(bobActor, {
            requestId: randomUUID(),
            expectedContractualVersion: legalPolicyV1.contractual.version,
            expectedBundleDigest: legalPolicyV1.contractual.bundleDigestSha256,
            sourceContext: 'settings',
          }, context()),
          (err) => err instanceof PolicyError && err.status === 'unavailable',
        )
        await assert.rejects(
          eligStore.attest(bobActor, {
            requestId: randomUUID(),
            action: 'attest',
            market: syntheticMarketA,
            expectedMarketPolicyVersion: 'elig-rm-a.1',
            expectedStatementVersion: 'synthetic-stmt-a.1',
          }, context()),
          (err) => err instanceof EligibilityError && err.status === 'unavailable',
        )
        await assert.rejects(
          privStore.grant(bobActor, {
            requestId: randomUUID(),
            purpose: 'optional-analytics',
            decision: 'granted',
            expectedPolicyVersion: 'privacy.1',
          }, context()),
          (err) => err instanceof PrivacyError && err.status === 'unavailable',
        )

        // Candidate privacy withdrawal and eligibility revocation must remain available under self-service
        const withdrawReceipt = await privStore.withdraw(aliceActor, {
          requestId: randomUUID(),
          purpose: 'optional-analytics',
          decision: 'withdrawn',
        }, context())
        assert.equal(withdrawReceipt.decision, 'withdrawn')
        const revokeEligReceipt = await eligStore.revoke(bobActor, {
          requestId: randomUUID(),
          action: 'revoke',
        }, context())
        assert.equal(revokeEligReceipt.decision, 'revoked')
      } finally {
        await setup.db.execute(sql`
          insert into identity_qualifications (environment, deployment_id, id, evidence)
          values ('test', ${deploymentId}, ${baseFixture.policies.identity.qualification}, ${JSON.stringify(baseIdentityQual)}::jsonb)
          on conflict (environment, deployment_id, id)
          do update set evidence = excluded.evidence
        `)
      }
    }

    // Wrong market, wrong offer, and cross-environment eligibility publication fail closed
    await assert.rejects(
      policyStore.withPurchaseAdmission(aliceActor, context(), { market: syntheticMarketB, offerId: 'offer-pass-30d' }, async () => 'nope'),
      (err) => err instanceof PolicyError && err.status === 'market_unavailable',
    )
    await assert.rejects(
      policyStore.withPurchaseAdmission(aliceActor, context(), { market: syntheticMarketA, offerId: 'offer-other.1' }, async () => 'nope'),
      (err) => err instanceof PolicyError && err.status === 'scope_unavailable',
    )
    const { rows: wrongDepRows } = await polPool.db.execute<{ outcome: string }>(sql`
      select outcome from policy_access.verify_purchase_admission(
        'test'::public.governance_environment,
        'different-deployment-id',
        ${deployment.issuer},
        ${deployment.providerMaxSessionAgeMs}::bigint,
        ${deployment.providerActivityQualified},
        ${deployment.providerTokenLifetimeMs}::bigint,
        ${alice.identity.subject},
        ${syntheticMarketA},
        'offer-pass-30d'
      )
    `)
    assert.equal(wrongDepRows[0]?.outcome, 'unavailable')
  })

  await t.test('enforces affirmative qualification at API purchaseAdmissionGuard, lock-wait expiry, pre-effect recheck, concurrent revocation in both commit orders, RLS and role isolation', async () => {
    // 1. Legitimate affirmative purchase via Fastify purchaseAdmissionGuard persists exactly 1 checkout row
    const okRes = await guardApp.inject({
      method: 'POST',
      url: '/api/remed-checkout',
      headers: {
        [authIngress.gateway]: deployment.gatewaySecret,
        [authIngress.clientIp]: '127.0.0.1',
        origin: gatewayOrigin,
        'sec-fetch-site': 'same-origin',
        cookie: `__session=${tokens.get(alice.sessionId)}`,
        [authIngress.action]: authIngress.protected,
        'content-type': 'application/json',
      },
      payload: JSON.stringify({ market: syntheticMarketA, offerId: 'offer-pass-30d', note: 'legit-ok' }),
    })
    assert.equal(okRes.statusCode, 201)
    assert.equal(okRes.headers['x-checkout-staged'], 'yes')
    assert.equal(okRes.json().contractualVersion, 'contract.rm.1')

    // 2. Domain error rollback inside purchaseAdmissionGuard leaves 0 persisted rows
    const domainFailRes = await guardApp.inject({
      method: 'POST',
      url: '/api/remed-checkout',
      headers: {
        [authIngress.gateway]: deployment.gatewaySecret,
        [authIngress.clientIp]: '127.0.0.1',
        origin: gatewayOrigin,
        'sec-fetch-site': 'same-origin',
        cookie: `__session=${tokens.get(alice.sessionId)}`,
        [authIngress.action]: authIngress.protected,
        'content-type': 'application/json',
      },
      payload: JSON.stringify({ market: syntheticMarketA, offerId: 'offer-pass-30d', note: 'should-rollback-domain', throwDomainError: true }),
    })
    assert.equal(domainFailRes.statusCode, 409)
    assert.equal(domainFailRes.headers['x-checkout-staged'], undefined)

    // 3. Identity qualification expires during PG resource-lock wait:
    //    (a) caught at pre-effect recheck before protected write -> 503 unavailable, 0 rows
    //    (b) even without manual recheck, write followed by commit-boundary assertAdmitted rolls back TX -> 503 unavailable, 0 rows, staged 201 suppressed
    for (const mode of ['pre-effect-recheck', 'commit-boundary'] as const) {
      const expMs = Date.now() + 350
      await setup.db.execute(sql`update identity_qualifications set evidence = ${JSON.stringify({
        ...baseIdentityQual,
        expiresAtMs: expMs,
      })}::jsonb where environment = 'test' and deployment_id = ${deploymentId} and id = ${baseFixture.policies.identity.qualification}`)

      const lockKey = 70_100 + (mode === 'pre-effect-recheck' ? 1 : 2)
      let lockWaitEntered!: () => void
      const lockEnteredPromise = new Promise<void>((resolve) => { onLockWaitReady = () => lockWaitEntered(); lockWaitEntered = resolve })

      const holderConn = connectDatabase(settings)
      try {
        let releaseHolder!: () => void
        const holderDone = holderConn.db.transaction(async (tx) => {
          await tx.execute(sql`select pg_advisory_xact_lock(${lockKey})`)
          await new Promise<void>((resolve) => { releaseHolder = resolve })
        })
        await new Promise((resolve) => setTimeout(resolve, 40))

        const checkoutReq = guardApp.inject({
          method: 'POST',
          url: '/api/remed-checkout',
          headers: {
            [authIngress.gateway]: deployment.gatewaySecret,
            [authIngress.clientIp]: '127.0.0.1',
            origin: gatewayOrigin,
            'sec-fetch-site': 'same-origin',
            cookie: `__session=${tokens.get(alice.sessionId)}`,
            [authIngress.action]: authIngress.protected,
            'content-type': 'application/json',
          },
          payload: JSON.stringify({
            market: syntheticMarketA,
            offerId: 'offer-pass-30d',
            note: `expired-${mode}`,
            waitLockKey: lockKey,
            recheckBeforeInsert: mode === 'pre-effect-recheck',
          }),
        })
        await lockEnteredPromise
        const remaining = Math.max(40, expMs - Date.now() + 80)
        await new Promise((resolve) => setTimeout(resolve, remaining))
        releaseHolder()
        await holderDone

        const res = await checkoutReq
        assert.equal(res.statusCode, 503)
        assert.equal(res.json().status, 'unavailable')
        assert.equal(res.headers['x-checkout-staged'], undefined)
      } finally {
        await holderConn.close()
        await setup.db.execute(sql`update identity_qualifications set evidence = ${JSON.stringify(baseIdentityQual)}::jsonb
          where environment = 'test' and deployment_id = ${deploymentId} and id = ${baseFixture.policies.identity.qualification}`)
      }
    }

    // 4. Concurrent identity qualification revocation vs purchase admission in BOTH commit orders:
    // Order A: Admission enters verify_purchase_admission (#6 FOR SHARE) first while holding resource lock;
    //          concurrent revocation of identity_qualifications blocks on #6 until admission commits (succeeding cleanly),
    //          after which revocation commits and blocks any subsequent admission!
    {
      const lockKey = 70_201
      const waiterReady = new Promise<void>((resolve) => { onLockWaitReady = resolve })
      const holderConn = connectDatabase(settings)
      const revokerConn = connectDatabase(settings)
      try {
        let releaseHolder!: () => void
        const holderDone = holderConn.db.transaction(async (tx) => {
          await tx.execute(sql`select pg_advisory_xact_lock(${lockKey})`)
          await new Promise<void>((resolve) => { releaseHolder = resolve })
        })
        await new Promise((resolve) => setTimeout(resolve, 40))

        const admitPromise = guardApp.inject({
          method: 'POST',
          url: '/api/remed-checkout',
          headers: {
            [authIngress.gateway]: deployment.gatewaySecret,
            [authIngress.clientIp]: '127.0.0.1',
            origin: gatewayOrigin,
            'sec-fetch-site': 'same-origin',
            cookie: `__session=${tokens.get(alice.sessionId)}`,
            [authIngress.action]: authIngress.protected,
            'content-type': 'application/json',
          },
          payload: JSON.stringify({ market: syntheticMarketA, offerId: 'offer-pass-30d', note: 'order-a-admitted', waitLockKey: lockKey }),
        })
        await waiterReady

        let revokeSettled = false
        const revokePromise = revokerConn.db.execute(sql`
          update identity_qualifications
          set evidence = ${JSON.stringify({ ...baseIdentityQual, status: 'revoked' })}::jsonb
          where environment = 'test' and deployment_id = ${deploymentId} and id = ${baseFixture.policies.identity.qualification}
        `).then(() => { revokeSettled = true })

        await new Promise((resolve) => setTimeout(resolve, 80))
        assert.equal(revokeSettled, false, 'Concurrent identity qualification update must wait on #6 FOR SHARE held by in-flight admission')

        releaseHolder()
        await holderDone
        const admitRes = await admitPromise
        assert.equal(admitRes.statusCode, 201)
        await revokePromise
        assert.equal(revokeSettled, true)

        // Subsequent checkout after Order A revocation commits MUST fail closed
        const blockedAfterRevoke = await guardApp.inject({
          method: 'POST',
          url: '/api/remed-checkout',
          headers: {
            [authIngress.gateway]: deployment.gatewaySecret,
            [authIngress.clientIp]: '127.0.0.1',
            origin: gatewayOrigin,
            'sec-fetch-site': 'same-origin',
            cookie: `__session=${tokens.get(alice.sessionId)}`,
            [authIngress.action]: authIngress.protected,
            'content-type': 'application/json',
          },
          payload: JSON.stringify({ market: syntheticMarketA, offerId: 'offer-pass-30d', note: 'order-a-after-revoke' }),
        })
        assert.equal(blockedAfterRevoke.statusCode, 503)
        assert.equal(blockedAfterRevoke.json().status, 'unavailable')
      } finally {
        await Promise.allSettled([holderConn.close(), revokerConn.close()])
        await setup.db.execute(sql`update identity_qualifications set evidence = ${JSON.stringify(baseIdentityQual)}::jsonb
          where environment = 'test' and deployment_id = ${deploymentId} and id = ${baseFixture.policies.identity.qualification}`)
      }
    }

    // Order B: Revocation commits BEFORE admission's verify_purchase_admission acquires #1/#6 while admission waits on #1 shared configuration lock
    {
      const blockerConn = connectDatabase(settings)
      try {
        let releaseBlocker!: () => void
        const blockerPromise = blockerConn.db.transaction(async (tx) => {
          // Hold exclusive #1 configuration lock, revoke identity qualification, and commit BEFORE admission proceeds
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`resume-studio:configuration:test`}, 0))`)
          await new Promise<void>((resolve) => { releaseBlocker = resolve })
          await tx.execute(sql`
            update identity_qualifications
            set evidence = ${JSON.stringify({ ...baseIdentityQual, status: 'revoked' })}::jsonb
            where environment = 'test' and deployment_id = ${deploymentId} and id = ${baseFixture.policies.identity.qualification}
          `)
        })
        await new Promise((resolve) => setTimeout(resolve, 40))

        let admissionSettled = false
        const orderBReq = policyStore.withPurchaseAdmission(
          aliceActor,
          context(),
          { market: syntheticMarketA, offerId: 'offer-pass-30d' },
          async (tx) => {
            await tx.execute(sql`insert into ${sql.identifier(probeTable)} (account_id, note) values (${alice.accountId}, 'order-b-should-never-commit')`)
            return 'unexpected'
          },
        ).then(() => { admissionSettled = true }, (err) => { admissionSettled = true; return err })

        await new Promise((resolve) => setTimeout(resolve, 80))
        assert.equal(admissionSettled, false, 'Admission must block behind #1 configuration lock while revocation commits')

        releaseBlocker()
        await blockerPromise
        const orderBOutcome = await orderBReq
        assert.ok(orderBOutcome instanceof PolicyError && orderBOutcome.status === 'unavailable')
      } finally {
        await blockerConn.close()
        await setup.db.execute(sql`update identity_qualifications set evidence = ${JSON.stringify(baseIdentityQual)}::jsonb
          where environment = 'test' and deployment_id = ${deploymentId} and id = ${baseFixture.policies.identity.qualification}`)
      }
    }

    // 5. Cross-account isolation & unauthorized role enforcement
    await assert.rejects(
      policyStore.withPurchaseAdmission(
        { ...aliceActor, accountId: bob.accountId },
        context(),
        { market: syntheticMarketA, offerId: 'offer-pass-30d' },
        async () => 'nope',
      ),
      (err) => err instanceof PolicyError && err.status === 'access_denied',
    )
    await assert.rejects(
      policyStore.read({ ...aliceActor, accountId: bob.accountId }, context()),
      (err) => err instanceof PolicyError && err.status === 'access_denied',
    )

    // Restricted cross-domain roles cannot execute policy_access routines, and policy role cannot call internal predicate or touch eligibility directly
    for (const [poolName, pool] of [['eligibility', eligPool], ['privacy', privPool], ['identity', idPool], ['runtime', rtPool]] as const) {
      await assert.rejects(
        pool.db.execute(sql`
          select * from policy_access.verify_purchase_admission(
            'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
            ${deployment.providerMaxSessionAgeMs}::bigint, ${deployment.providerActivityQualified},
            ${deployment.providerTokenLifetimeMs}::bigint, ${alice.identity.subject},
            ${syntheticMarketA}, 'offer-pass-30d'
          )
        `),
        (err) => pgCode(err) === '42501',
        `${poolName} role must be denied policy_access.verify_purchase_admission`,
      )
    }
    await assert.rejects(
      polPool.db.execute(sql`
        select policy_access.is_identity_qualified(
          'test'::public.governance_environment, ${deployment.issuer},
          ${deployment.providerMaxSessionAgeMs}::bigint, ${deployment.providerActivityQualified},
          ${deployment.providerTokenLifetimeMs}::bigint, '{}'::jsonb, NULL::jsonb, 1000::bigint
        )
      `),
      (err) => pgCode(err) === '42501',
    )
    await assert.rejects(
      polPool.db.execute(sql`select count(*) from public.eligibility_events`),
      (err) => pgCode(err) === '42501',
    )

    // RLS prevents policy role from reading another account's rows without matching scoped GUC
    await polPool.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('resume_studio.account_id', ${bob.accountId}, true)`)
      const { rows: bobScoped } = await tx.execute<{ id: string }>(
        sql`select id from public.policy_acceptance_events where account_id = ${alice.accountId}`,
      )
      assert.equal(bobScoped.length, 0)
    })

    // Confirm exact probe table persisted rows: ONLY legit-ok and order-a-admitted! Zero leaked rows from failures/expiries/Order B
    const { rows: probeRows } = await setup.db.execute<{ note: string }>(
      sql`select note from ${sql.identifier(probeTable)} order by note`,
    )
    assert.deepEqual(probeRows.map((r) => r.note), ['legit-ok', 'order-a-admitted'])
  })
})
