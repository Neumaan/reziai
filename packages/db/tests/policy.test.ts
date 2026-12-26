import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import {
  legalContractualBundleDigest, legalDocumentDigest, legalNoticeDigest,
} from '@resume-studio/config/legal-policy'
import type { LegalDraftValues, LegalPolicy } from '@resume-studio/config/legal-policy'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import {
  syntheticMarketA, syntheticMarketB, syntheticMarketC, syntheticStatementTextA, syntheticStatementTextB,
  eligibilityQualificationRecordFixture,
} from '../../config/tests/eligibility-fixture.ts'
import { legalDraftFixture, legalQualificationFixture } from '../../config/tests/legal-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../config/tests/privacy-fixture.ts'
import { deployment } from '../../auth/tests/fixtures.ts'
import { connectDatabase } from '../src/client.ts'
import { createEligibilityStore } from '../src/eligibility.ts'
import { createPublicationGovernance } from '../src/governance.ts'
import { provisionGovernanceCommands, verifiedGovernanceActor } from './governance-command-fixture.ts'
import { migrateDatabase } from '../src/migrate.ts'
import { createOutboxDelivery } from '../src/outbox.ts'
import { createPolicyStore, PolicyError, ProtectedDomainError, transactPolicy } from '../src/policy.ts'
import { createPublicationStore } from '../src/publication.ts'
import { createPublicationPresentationRefresh } from '../src/refresh.ts'
import { accounts, authIdentities } from '../src/schema.ts'
import { settings } from './settings.ts'

function pgCode(error: unknown) {
  let current = error as { code?: unknown; cause?: unknown } | undefined
  while (current) {
    if (typeof current.code === 'string') return current.code
    current = current.cause as { code?: unknown; cause?: unknown } | undefined
  }
  return undefined
}

const context = (timeoutMs = 5_000) => ({ deadline: Date.now() + timeoutMs, signal: AbortSignal.timeout(timeoutMs) })

function pgMessage(error: unknown) {
  const parts: string[] = []
  let current = error as { message?: unknown; cause?: unknown } | undefined
  while (current) {
    if (typeof current.message === 'string') parts.push(current.message)
    current = current.cause as { message?: unknown; cause?: unknown } | undefined
  }
  return parts.join(' ')
}

function noticeValue(overrides: {
  version: string
  documentVersion: string
  body: string
  kind?: 'initial' | 'clarification' | 'material'
  supersedesVersion?: string | null
  effectiveAt?: string
}) {
  const doc = {
    documentVersion: overrides.documentVersion,
    title: 'Synthetic Privacy Notice',
    summary: 'Synthetic notice summary for PostgreSQL ledger verification.',
    bodyPlainText: overrides.body,
  }
  const effectiveAt = overrides.effectiveAt ?? '2026-12-22T00:00:00.000Z'
  return {
    version: overrides.version,
    documentVersion: doc.documentVersion,
    title: doc.title,
    summary: doc.summary,
    bodyPlainText: doc.bodyPlainText,
    digestSha256: legalNoticeDigest(doc),
    changeNotice: {
      kind: overrides.kind ?? 'initial',
      summaryPlainText: `Synthetic ${overrides.kind ?? 'initial'} privacy notice summary.`,
      announcedAt: '2026-12-20T00:00:00.000Z',
      effectiveAt,
      supersedesVersion: overrides.supersedesVersion ?? null,
    },
  }
}

function buildContractual(overrides: {
  version: string
  materialVersion: string
  tosVersion: string
  tosBody: string
  refundVersion: string
  refundBody: string
  changeKind: 'initial' | 'clarification' | 'material'
  reacceptanceRequired: boolean
  supersedesVersion?: string | null
  noticeRef?: { requiredNoticeDocumentVersion: string; requiredNoticeDigestSha256: string } | null
  markets?: readonly string[]
  offerIds?: readonly string[]
}) {
  const acceptanceScope = {
    marketScope: overrides.markets ? { kind: 'explicit' as const, markets: [...overrides.markets] } : { kind: 'all-qualified' as const },
    offerScope: overrides.offerIds ? { kind: 'explicit' as const, offerIds: [...overrides.offerIds] } : { kind: 'all-active' as const },
  }
  const tosDoc = {
    version: overrides.tosVersion,
    title: 'Synthetic Terms of Service',
    summary: 'Synthetic contractual terms summary.',
    bodyPlainText: overrides.tosBody,
  }
  const refundDoc = {
    version: overrides.refundVersion,
    title: 'Synthetic Refund & Pass Terms',
    summary: 'Synthetic pass & cancellation summary.',
    bodyPlainText: overrides.refundBody,
  }
  const documents = {
    'terms-of-service': { ...tosDoc, digestSha256: legalDocumentDigest(tosDoc) },
    'refund-pass-terms': { ...refundDoc, digestSha256: legalDocumentDigest(refundDoc) },
  }
  const linkedPrivacyNotice = overrides.noticeRef === undefined ? null : overrides.noticeRef
  return {
    version: overrides.version,
    materialVersion: overrides.materialVersion,
    acceptanceScope,
    linkedPrivacyNotice,
    changeNotice: {
      kind: overrides.changeKind,
      summaryPlainText: `Synthetic ${overrides.changeKind} contractual change notice.`,
      announcedAt: '2026-12-20T00:00:00.000Z',
      effectiveAt: '2026-12-22T00:00:00.000Z',
      reacceptanceRequired: overrides.reacceptanceRequired,
      supersedesVersion: overrides.supersedesVersion ?? null,
    },
    documents,
    bundleDigestSha256: legalContractualBundleDigest({
      acceptanceScope,
      linkedPrivacyNotice,
      documents,
    }),
  }
}

test('policy acceptance ledger enforces 0008 upgrade, role isolation, RLS, immutability, versioning, rollback and atomic admission', async (t) => {
  await migrateDatabase(settings)
  const setup = connectDatabase(settings)
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const deploymentId = `local-pol.${suffix}`
  const runtimeRole = `tpol_rt_${suffix}`
  const bootstrapRole = `tpol_boot_${suffix}`
  const policyRole = `tpol_pol_${suffix}`
  const overprivRole = `tpol_over_${suffix}`
  const eligibilityRole = `tpol_elig_${suffix}`
  const privacyRole = `tpol_priv_${suffix}`
  const probeTable = `pol_probe_${suffix}`
  const upgradeDbName = `resume_pol_upg_${suffix}`
  const accountIds: string[] = []
  const connections: ReturnType<typeof connectDatabase>[] = []

  function connection(login: string, dbName?: string) {
    const url = new URL(settings.connectionUrl)
    url.username = login
    url.password = 'fixture-runtime'
    if (dbName) url.pathname = `/${dbName}`
    return connectDatabase({ ...settings, connectionUrl: url.href })
  }

  function adminConnection(dbName?: string) {
    const url = new URL(settings.connectionUrl)
    if (dbName) url.pathname = `/${dbName}`
    return connectDatabase({ ...settings, connectionUrl: url.href })
  }

  await setup.db.execute(sql`create role ${sql.identifier(runtimeRole)} login password 'fixture-runtime' in role resume_governance_runtime, resume_identity_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(bootstrapRole)} login password 'fixture-runtime' in role resume_governance_bootstrap`)
  const commands = await provisionGovernanceCommands(t, setup.db, settings.connectionUrl, bootstrapRole, {
    environment: 'test', deploymentId, issuer: deployment.issuer,
  })
  await setup.db.execute(sql`create role ${sql.identifier(policyRole)} login password 'fixture-runtime' in role resume_policy_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(overprivRole)} login password 'fixture-runtime' in role resume_policy_runtime`)
  await setup.db.execute(sql`grant select on public.accounts to ${sql.identifier(overprivRole)}`)
  await setup.db.execute(sql`create role ${sql.identifier(eligibilityRole)} login password 'fixture-runtime' in role resume_eligibility_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(privacyRole)} login password 'fixture-runtime' in role resume_privacy_runtime`)

  await setup.db.execute(sql`create table ${sql.identifier(probeTable)} (
    id uuid primary key default gen_random_uuid(),
    account_id uuid not null,
    note text not null,
    constraint ${sql.identifier(`${probeTable}_fk`)} foreign key (account_id)
      references public.accounts(id) deferrable initially deferred
  )`)
  await setup.db.execute(sql`grant select, insert on ${sql.identifier(probeTable)} to ${sql.identifier(policyRole)}`)

  const runtime = connection(runtimeRole)
  const bootstrap = connection(bootstrapRole)
  const polDb = connection(policyRole)
  const overDb = connection(overprivRole)
  const eligDb = connection(eligibilityRole)
  const privDb = connection(privacyRole)
  connections.push(runtime, bootstrap, polDb, overDb, eligDb, privDb)

  t.after(async () => {
    await Promise.all(connections.map((item) => item.close()))
    try {
      await setup.db.execute(sql`drop table if exists ${sql.identifier(probeTable)}`)
      const postgresAdmin = adminConnection('postgres')
      try {
        await postgresAdmin.db.execute(sql`drop database if exists ${sql.identifier(upgradeDbName)} with (force)`)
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
      await setup.db.execute(sql`revoke all privileges on public.accounts from ${sql.identifier(overprivRole)}`)
      await setup.db.execute(sql`drop role if exists ${sql.identifier(policyRole)}, ${sql.identifier(overprivRole)},
        ${sql.identifier(eligibilityRole)}, ${sql.identifier(privacyRole)},
        ${sql.identifier(runtimeRole)}, ${sql.identifier(bootstrapRole)}`)
    } finally {
      await setup.close()
    }
  })

  await t.test('upgrades populated 0007 database to 0008 and replays idempotently', async () => {
    const postgresAdmin = adminConnection('postgres')
    try {
      await postgresAdmin.db.execute(sql`create database ${sql.identifier(upgradeDbName)}`)
    } finally {
      await postgresAdmin.close()
    }
    const migrationsDir = fileURLToPath(new URL('../migrations/', import.meta.url))
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'rezi-0007-upgrade-'))
    const upgUrl = new URL(settings.connectionUrl)
    upgUrl.pathname = `/${upgradeDbName}`
    const upgSettings = { ...settings, connectionUrl: upgUrl.href }
    const upgDb = connectDatabase(upgSettings)
    try {
      const journalRaw = JSON.parse(await readFile(path.join(migrationsDir, 'meta/_journal.json'), 'utf8')) as {
        version: string
        dialect: string
        entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }>
      }
      const pre0008 = journalRaw.entries.filter((entry) => entry.idx <= 7)
      assert.equal(pre0008.length, 8)
      await mkdir(path.join(tmpDir, 'meta'), { recursive: true })
      await writeFile(path.join(tmpDir, 'meta/_journal.json'), JSON.stringify({ ...journalRaw, entries: pre0008 }, null, 2))
      for (const entry of pre0008) {
        await copyFile(path.join(migrationsDir, `${entry.tag}.sql`), path.join(tmpDir, `${entry.tag}.sql`))
        const prefix = entry.tag.split('_')[0]!
        const snapshotPath = path.join(migrationsDir, `meta/${prefix}_snapshot.json`)
        if (existsSync(snapshotPath)) {
          await copyFile(snapshotPath, path.join(tmpDir, `meta/${prefix}_snapshot.json`))
        }
      }
      await migrate(upgDb.db, { migrationsFolder: tmpDir })
      const [acct] = await upgDb.db.insert(accounts).values({}).returning({ id: accounts.id })
      await upgDb.db.insert(authIdentities).values({
        accountId: acct!.id, provider: 'clerk', issuer: deployment.issuer, subject: `user_upg_${suffix}`,
      })
      await upgDb.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
        values ('test', ${deploymentId}, 'legal-policy-acceptance.1', ${JSON.stringify({
          ...legalQualificationFixture('test'), source: 'local-publication',
        })}::jsonb)`)
      await upgDb.close()

      await migrateDatabase(upgSettings)
      await migrateDatabase(upgSettings)

      const verifyDb = connectDatabase(upgSettings)
      try {
        const { rows: acctRows } = await verifyDb.db.execute<{ count: string }>(
          sql`select count(*)::text as count from accounts where id = ${acct!.id}`,
        )
        assert.equal(acctRows[0]?.count, '1')
        const { rows: trigRows } = await verifyDb.db.execute<{ count: string }>(sql`
          select count(*)::text as count from pg_trigger t
          join pg_class c on c.oid = t.tgrelid
          where c.relname in ('policy_acceptance_events', 'policy_bundle_snapshots') and not t.tgisinternal
        `)
        assert.equal(trigRows[0]?.count, '5')
      } finally {
        await verifyDb.close()
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  async function createPerson(name: string) {
    const [account] = await setup.db.insert(accounts).values({}).returning({ id: accounts.id })
    const identity = { provider: 'clerk' as const, issuer: deployment.issuer, subject: `user_pol_${name}_${suffix}` }
    await setup.db.insert(authIdentities).values({
      accountId: account!.id, provider: identity.provider, issuer: identity.issuer, subject: identity.subject,
    })
    accountIds.push(account!.id)
    return { accountId: account!.id, identity }
  }

  const [owner, alice, bob] = await Promise.all([createPerson('owner'), createPerson('alice'), createPerson('bob')])
  const baseRuntime = verificationRuntimeFixture('test')
  const runtimeContext = verificationRuntimeContext(deployment)
  const sections = ['identity', 'presentation', 'privacy', 'eligibility', 'legal'] as const
  const governancePolicy = {
    schemaVersion: 1 as const,
    version: 'governance.pol.1',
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

  const qualAlpha1Id = 'qual-alpha.1'
  const qualBeta1Id = 'qual-beta.1'

  const baseLegalQual = { ...legalQualificationFixture('test'), source: 'local-publication' as const }
  const qualLegal1Id = baseLegalQual.id
  const qualLegalClarifyId = 'legal-policy-acceptance.clarify'
  const qualLegal2Id = 'legal-policy-acceptance.2'
  const qualLegal3Id = 'legal-policy-acceptance.3'
  const qualLegalExpId = 'legal-policy-acceptance.exp'
  const eligAlpha1 = eligibilityQualificationRecordFixture({
    id: qualAlpha1Id,
    source: 'local-publication',
    markets: [{ code: syntheticMarketA, minimumAgeYears: 18, statementVersion: 'synthetic-stmt-a.1', statementText: syntheticStatementTextA }],
  })
  const eligBeta1 = eligibilityQualificationRecordFixture({
    id: qualBeta1Id,
    source: 'local-publication',
    markets: [{ code: syntheticMarketB, minimumAgeYears: 21, statementVersion: 'synthetic-stmt-b.1', statementText: syntheticStatementTextB }],
  })

  const noticeV1 = noticeValue({
    version: 'notice.1',
    documentVersion: 'privacy-doc.1',
    body: 'Initial synthetic privacy notice text for test verification.',
  })
  const legalPolicyV1 = {
    schemaVersion: 1 as const,
    version: 'legal.1',
    environment: 'test' as const,
    qualification: qualLegal1Id,
    notice: noticeV1,
    contractual: buildContractual({
      version: 'contract.1',
      materialVersion: 'contract.1',
      tosVersion: 'tos.1',
      tosBody: 'Initial synthetic terms of service v1.',
      refundVersion: 'refund.1',
      refundBody: 'Initial synthetic refund terms v1.',
      changeKind: 'initial',
      reacceptanceRequired: true,
      markets: [syntheticMarketA, syntheticMarketB],
      offerIds: ['offer-pass-30d'],
      noticeRef: null,
    }),
  }

  function legalQualFor(
    id: string,
    policy: Pick<LegalPolicy, 'notice' | 'contractual'>,
    opts?: { expiresAtMs?: number; allowClarificationNoReacceptance?: boolean },
  ) {
    return {
      ...baseLegalQual,
      id,
      ...(opts?.expiresAtMs !== undefined ? { expiresAtMs: opts.expiresAtMs } : {}),
      contractual: {
        bundleDigestSha256: policy.contractual.bundleDigestSha256,
        marketScope: policy.contractual.acceptanceScope.marketScope,
        offerScope: policy.contractual.acceptanceScope.offerScope,
        allowClarificationNoReacceptance: opts?.allowClarificationNoReacceptance ?? false,
        requiresPrivacyNoticeBinding: policy.contractual.linkedPrivacyNotice !== null,
      },
      notice: {
        digestSha256: policy.notice.digestSha256,
      },
    }
  }

  function legalQualForDraft(
    id: string,
    draft: LegalDraftValues,
    opts?: { expiresAtMs?: number; allowClarificationNoReacceptance?: boolean },
  ) {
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

  await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence) values
    ('test', ${deploymentId}, ${baseRuntime.policies.identity.qualification},
      ${JSON.stringify({ ...runtimeContext.qualifications![0], source: 'local-publication' })}::jsonb),
    ('test', ${deploymentId}, 'privacy-controls.1',
      ${JSON.stringify({ ...privacyQualificationFixture('test'), source: 'local-publication' })}::jsonb),
    ('test', ${deploymentId}, ${qualLegal1Id}, ${JSON.stringify(legalQualFor(qualLegal1Id, legalPolicyV1))}::jsonb),
    ('test', ${deploymentId}, ${qualAlpha1Id}, ${JSON.stringify(eligAlpha1)}::jsonb),
    ('test', ${deploymentId}, ${qualBeta1Id}, ${JSON.stringify(eligBeta1)}::jsonb)`)

  const founderRef = `founder-pol-${suffix}`
  await setup.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
    values ('test', ${deploymentId}, ${owner.accountId}, ${founderRef})`)

  const bootstrapRuntime = {
    ...baseRuntime,
    policies: {
      ...baseRuntime.policies,
      governance: governancePolicy,
      privacy: privacyPolicyFixture('test'),
      eligibility: {
        schemaVersion: 1 as const,
        version: 'eligibility.pol.1',
        environment: 'test' as const,
        evidenceClass: 'self-attestation' as const,
        defaultDecision: 'denied' as const,
        markets: [
          { code: syntheticMarketA, policyVersion: 'elig-alpha.1', minimumAgeYears: 18, statement: { version: 'synthetic-stmt-a.1', text: syntheticStatementTextA }, qualification: qualAlpha1Id },
          { code: syntheticMarketB, policyVersion: 'elig-beta.1', minimumAgeYears: 21, statement: { version: 'synthetic-stmt-b.1', text: syntheticStatementTextB }, qualification: qualBeta1Id },
        ],
      },
      legal: legalPolicyV1,
    },
  }
  const bootstrapPlan = {
    environment: 'test' as const,
    deploymentId,
    expectedActivePublication: null,
    requestId: randomUUID(),
    reason: 'Initial legal policy test bootstrap',
    ownerId: owner.accountId,
    runtime: bootstrapRuntime,
    grants: [{ accountId: owner.accountId, roleId: 'founder', founderEvidence: founderRef }],
  }
  await setup.db.execute(sql`insert into config_bootstrap_approvals
    (environment, deployment_id, request_id, reference, approver_id, executor, expires_at, plan)
    values ('test', ${deploymentId}, ${bootstrapPlan.requestId}, ${bootstrapPlan.requestId}, ${owner.accountId},
      'local-deploy.1', now() + interval '10 minutes', ${JSON.stringify(bootstrapPlan)}::jsonb)`)

  const config = { environment: 'test' as const, issuer: deployment.issuer, deploymentId, runtimeContext }
  const admin = createPublicationGovernance(bootstrap.db, config)
  const gov = createPublicationGovernance(commands.publisher.db, config, commands.authority)
  const pubStore = createPublicationStore(setup.db, config)
  const eligStore = createEligibilityStore(eligDb.db, config)
  const policyStore = createPolicyStore(polDb.db, config)
  const refresher = createPublicationPresentationRefresh(setup.db, config)
  const outbox = createOutboxDelivery(setup.db, { environment: 'test' })

  await policyStore.checkReadiness()
  await admin.bootstrap(context(), bootstrapPlan)
  await refresher.hydrate()
  assert.equal(refresher.legalCache.read().projection.status, 'available')

  const ownerActor = () => ({ ...owner, ...context(), ...verifiedGovernanceActor(baseRuntime.policies.identity.policy.version) })
  const actor = (person: typeof alice, timeoutMs = 5_000) => ({ ...person, ...context(timeoutMs), ...verifiedGovernanceActor(baseRuntime.policies.identity.policy.version, timeoutMs) })
  const currentPub = async () => {
    const { rows } = await setup.db.execute<{ id: string; version: number }>(sql`
      select p.id, p.version from active_config_publications a
      join config_publications p on p.environment = 'test' and p.id = a.publication_id
      where a.environment = 'test'
    `)
    return { kind: 'published' as const, publication: rows[0]! }
  }

  await t.test('readiness isolation, direct table denial, RLS isolation, and append-only triggers hold', async () => {
    for (const badDb of [setup.db, runtime.db, eligDb.db, privDb.db, overDb.db]) {
      await assert.rejects(createPolicyStore(badDb, config).checkReadiness(), /unavailable or overprivileged/)
    }
    for (const forbidden of [
      sql`select id from public.accounts limit 1`,
      sql`select id from public.auth_identities limit 1`,
      sql`select publication_id from public.policy_bundle_snapshots limit 1`,
      sql`select id from public.config_publications limit 1`,
      sql`select id from public.eligibility_events limit 1`,
      sql`select id from public.consent_events limit 1`,
      sql`select id from public.identity_qualifications limit 1`,
      sql`delete from public.policy_acceptance_events`,
    ]) {
      await assert.rejects(polDb.db.execute(forbidden), (err) => pgCode(err) === '42501')
    }

    const r1 = await policyStore.accept(actor(alice), {
      requestId: randomUUID(),
      expectedContractualVersion: legalPolicyV1.contractual.version,
      expectedBundleDigest: legalPolicyV1.contractual.bundleDigestSha256,
      market: syntheticMarketA,
      offerId: 'offer-pass-30d',
      sourceContext: 'checkout_gate',
    }, context())
    assert.equal(r1.acceptedMarket, syntheticMarketA)
    assert.equal(r1.noticeDocumentVersion, null)

    await polDb.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('resume_studio.account_id', ${bob.accountId}, true)`)
      const { rows } = await tx.execute<{ id: string }>(sql`select id from public.policy_acceptance_events`)
      assert.equal(rows.length, 0)
    })
    await polDb.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('resume_studio.account_id', ${alice.accountId}, true)`)
      const { rows } = await tx.execute<{ id: string }>(sql`select id from public.policy_acceptance_events`)
      assert.equal(rows.length, 1)
    })

    for (const mutate of [
      sql`update public.policy_acceptance_events set decision = 'invalidated' where id = ${r1.acceptanceId}`,
      sql`delete from public.policy_acceptance_events where id = ${r1.acceptanceId}`,
      sql`truncate public.policy_acceptance_events`,
      sql`update public.policy_bundle_snapshots set section_version = 'tampered.1'`,
      sql`delete from public.policy_bundle_snapshots`,
    ]) {
      // Migration 0012 pins accepted checkouts to their acceptance events (Topic 12.2 §3 item 2),
      // so PostgreSQL now also rejects truncating the ledger through the referencing foreign key
      // before the append-only trigger fires; both rejections preserve the ledger guarantee.
      await assert.rejects(setup.db.execute(mutate),
        (err) => /append-only|cannot truncate a table referenced in a foreign key constraint/i.test(pgMessage(err)))
    }

    await assert.rejects(setup.db.execute(sql`
      insert into public.policy_acceptance_events (account_id, decision, origin, account_revision)
      values (${bob.accountId}, 'invalidated', 'account-state', 2)
    `), (err) => /Invalid initial policy acceptance event/i.test(pgMessage(err)))
  })

  await t.test('scope checks, idempotency, standalone notice, clarification, and material reacceptance work cleanly', async () => {
    const viewBobInitial = await policyStore.read(actor(bob), context(), { market: syntheticMarketB, offerId: 'offer-pass-30d' })
    assert.equal(viewBobInitial.status, 'available')
    if (viewBobInitial.status !== 'available') assert.fail()
    assert.equal(viewBobInitial.acceptanceStatus, 'acceptance_required')
    assert.equal(viewBobInitial.requestedScopeSupported, true)

    await assert.rejects(policyStore.accept(actor(bob), {
      requestId: randomUUID(),
      expectedContractualVersion: legalPolicyV1.contractual.version,
      expectedBundleDigest: legalPolicyV1.contractual.bundleDigestSha256,
      market: syntheticMarketC,
      offerId: 'offer-pass-30d',
      sourceContext: 'checkout_gate',
    }, context()), (err) => err instanceof PolicyError && err.status === 'scope_unavailable')

    await assert.rejects(policyStore.accept(actor(bob), {
      requestId: randomUUID(),
      expectedContractualVersion: 'contract.stale',
      expectedBundleDigest: legalPolicyV1.contractual.bundleDigestSha256,
      market: syntheticMarketB,
      offerId: 'offer-pass-30d',
      sourceContext: 'checkout_gate',
    }, context()), (err) => err instanceof PolicyError && err.status === 'stale_policy')

    const reqId = randomUUID()
    const acceptBob1 = await policyStore.accept(actor(bob), {
      requestId: reqId,
      expectedContractualVersion: legalPolicyV1.contractual.version,
      expectedBundleDigest: legalPolicyV1.contractual.bundleDigestSha256,
      market: syntheticMarketB,
      offerId: 'offer-pass-30d',
      sourceContext: 'checkout_gate',
    }, context())
    const replayBob1 = await policyStore.accept(actor(bob), {
      requestId: reqId,
      expectedContractualVersion: legalPolicyV1.contractual.version,
      expectedBundleDigest: legalPolicyV1.contractual.bundleDigestSha256,
      market: syntheticMarketB,
      offerId: 'offer-pass-30d',
      sourceContext: 'checkout_gate',
    }, context())
    assert.equal(replayBob1.acceptanceId, acceptBob1.acceptanceId)

    await assert.rejects(policyStore.accept(actor(bob), {
      requestId: reqId,
      expectedContractualVersion: legalPolicyV1.contractual.version,
      expectedBundleDigest: legalPolicyV1.contractual.bundleDigestSha256,
      market: syntheticMarketA,
      offerId: 'offer-pass-30d',
      sourceContext: 'checkout_gate',
    }, context()), (err) => err instanceof PolicyError && err.status === 'idempotency_conflict')

    const mismatchView = await policyStore.read(actor(bob), context(), { market: syntheticMarketA, offerId: 'offer-pass-30d' })
    assert.equal(mismatchView.status, 'available')
    if (mismatchView.status === 'available') {
      assert.equal(mismatchView.acceptanceStatus, 'scope_mismatch')
      assert.equal(mismatchView.requestedScopeSupported, true)
    }

    const bobGlobal = await policyStore.accept(actor(bob), {
      requestId: randomUUID(),
      expectedContractualVersion: legalPolicyV1.contractual.version,
      expectedBundleDigest: legalPolicyV1.contractual.bundleDigestSha256,
      sourceContext: 'settings',
    }, context())
    assert.equal(bobGlobal.acceptedMarket, null)

    // Clarification + unlinked notice change preserves contractual acceptance & triggers appliesToClarification
    const baseDraft = legalDraftFixture()
    const draftClarify = {
      ...baseDraft,
      qualification: qualLegalClarifyId,
      notice: {
        ...baseDraft.notice,
        documentVersion: 'privacy-doc.2',
        bodyPlainText: 'Clarified independent privacy notice wording.',
        changeNotice: {
          ...baseDraft.notice.changeNotice,
          kind: 'clarification' as const,
          summaryPlainText: 'Clarified notice wording.',
        },
      },
      contractual: {
        ...baseDraft.contractual,
        acceptanceScope: legalPolicyV1.contractual.acceptanceScope,
        requiresPrivacyNoticeBinding: false,
        changeNotice: {
          ...baseDraft.contractual.changeNotice,
          kind: 'clarification' as const,
          summaryPlainText: 'Clarified formatting in terms of service.',
          reacceptanceRequired: false,
        },
        documents: {
          ...baseDraft.contractual.documents,
          'terms-of-service': {
            ...baseDraft.contractual.documents['terms-of-service'],
            version: 'tos.2',
            title: 'Synthetic Terms of Service',
            summary: 'Synthetic contractual terms summary.',
            bodyPlainText: 'Clarified formatting in terms of service.',
          },
          'refund-pass-terms': {
            version: 'refund.1',
            title: 'Synthetic Refund & Pass Terms',
            summary: 'Synthetic pass & cancellation summary.',
            bodyPlainText: 'Initial synthetic refund terms v1.',
          },
        },
      },
    }
    await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
      values ('test', ${deploymentId}, ${qualLegalClarifyId},
        ${JSON.stringify(legalQualForDraft(qualLegalClarifyId, draftClarify, { allowClarificationNoReacceptance: true }))}::jsonb)`)
    await gov.publishSettings(ownerActor(), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1,
        expectedActivePublication: await currentPub(),
        reason: 'Clarification + unlinked notice',
        changes: [{ section: 'legal', values: draftClarify }],
      },
    })
    await outbox.deliver(async (ev) => { await refresher.refresh(ev) })
    assert.equal(refresher.legalCache.read().projection.status, 'available')
    const bobClarify = await policyStore.read(actor(bob), context(), { market: syntheticMarketB, offerId: 'offer-pass-30d' })
    assert.equal(bobClarify.status, 'available')
    if (bobClarify.status === 'available') {
      assert.equal(bobClarify.acceptanceStatus, 'accepted_current')
      assert.equal(bobClarify.appliesToClarification, true)
    }

    // Material update invalidates previous contractual acceptance while preserving purchased terms
    const draftMaterial = {
      ...draftClarify,
      qualification: qualLegal2Id,
      contractual: {
        ...draftClarify.contractual,
        requiresPrivacyNoticeBinding: true,
        changeNotice: {
          ...draftClarify.contractual.changeNotice,
          kind: 'material' as const,
          summaryPlainText: 'Materially changed terms and refund rules.',
          reacceptanceRequired: true,
        },
        documents: {
          'terms-of-service': {
            ...draftClarify.contractual.documents['terms-of-service'],
            version: 'tos.3',
            bodyPlainText: 'Materially changed contractual obligations v3.',
          },
          'refund-pass-terms': {
            ...draftClarify.contractual.documents['refund-pass-terms'],
            version: 'refund.2',
            bodyPlainText: 'Materially changed refund terms v2.',
          },
        },
      },
    }
    await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
      values ('test', ${deploymentId}, ${qualLegal2Id},
        ${JSON.stringify(legalQualForDraft(qualLegal2Id, draftMaterial))}::jsonb)`)
    await gov.publishSettings(ownerActor(), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1,
        expectedActivePublication: await currentPub(),
        reason: 'Material update v3',
        changes: [{ section: 'legal', values: draftMaterial }],
      },
    })
    const bobStale = await policyStore.read(actor(bob), context(), { market: syntheticMarketB, offerId: 'offer-pass-30d' })
    assert.equal(bobStale.status, 'available')
    if (bobStale.status === 'available') {
      assert.equal(bobStale.acceptanceStatus, 'stale_version')
      assert.equal(bobStale.purchasedTermsPreserved, true)
    }
    const bobLinked = await policyStore.accept(actor(bob), {
      requestId: randomUUID(),
      expectedContractualVersion: bobStale.status === 'available' ? bobStale.policy.contractual.version : '',
      expectedBundleDigest: bobStale.status === 'available' ? bobStale.policy.contractual.bundleDigestSha256 : '',
      market: syntheticMarketB,
      offerId: 'offer-pass-30d',
      sourceContext: 'checkout_gate',
    }, context())
    assert.equal(bobLinked.noticeDocumentVersion, 'privacy-doc.2')
  })

  await t.test('rollback non-revival, unrelated presentation rollback preservation, qualification monotonicity & account triggers', async () => {
    const snapBeforeUnrelated = await pubStore.read()
    const pubBeforePresentation = await currentPub()

    await gov.publishSettings(ownerActor(), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1,
        expectedActivePublication: pubBeforePresentation,
        reason: 'Presentation tweak',
        changes: [{
          section: 'presentation',
          values: { ...snapBeforeUnrelated.presentation.brand, '--rs-brand-primary': '#112233' },
        }],
      },
    })
    const afterPres = await pubStore.read()
    assert.equal(afterPres.legal?.version, snapBeforeUnrelated.legal?.version)
    await gov.rollbackSettings(ownerActor(), {
      requestId: randomUUID(),
      target: pubBeforePresentation,
      expectedActivePublication: await currentPub(),
      reason: 'Rollback unrelated presentation',
    })
    const afterPresRollback = await pubStore.read()
    assert.equal(afterPresRollback.legal?.contractual.version, snapBeforeUnrelated.legal?.contractual.version)
    assert.equal(afterPresRollback.legal?.version, snapBeforeUnrelated.legal?.version)

    const snapV1Row = await setup.db.execute<{ id: string; version: number }>(sql`
      select id, version from config_publications where environment = 'test' and version = 1 limit 1
    `)
    await gov.rollbackSettings(ownerActor(), {
      requestId: randomUUID(),
      target: { kind: 'published', publication: snapV1Row.rows[0]! },
      expectedActivePublication: await currentPub(),
      reason: 'Legal emergency rollback',
    })
    const afterLegalRollback = await pubStore.read()
    assert.notEqual(afterLegalRollback.legal?.contractual.version, legalPolicyV1.contractual.version)
    assert.notEqual(afterLegalRollback.legal?.version, legalPolicyV1.version)
    const bobAfterRollback = await policyStore.read(actor(bob), context(), { market: syntheticMarketB })
    assert.equal(bobAfterRollback.status, 'available')
    if (bobAfterRollback.status === 'available') {
      assert.equal(bobAfterRollback.acceptanceStatus, 'stale_version')
    }

    const postRollbackAccept = await policyStore.accept(actor(bob), {
      requestId: randomUUID(),
      expectedContractualVersion: afterLegalRollback.legal!.contractual.version,
      expectedBundleDigest: afterLegalRollback.legal!.contractual.bundleDigestSha256,
      sourceContext: 'reacceptance_notice',
    }, context())
    assert.equal(postRollbackAccept.sourceContext, 'reacceptance_notice')

    await assert.rejects(setup.db.execute(sql`
      update identity_qualifications
      set evidence = jsonb_set(evidence, '{contractual,bundleDigestSha256}', ${JSON.stringify('0'.repeat(64))}::jsonb)
      where environment = 'test' and deployment_id = ${deploymentId} and id = ${qualLegal1Id}
    `), (err) => /monotonic|immutable/i.test(pgMessage(err)))
    await setup.db.execute(sql`
      update identity_qualifications
      set evidence = jsonb_set(evidence, '{status}', '"revoked"'::jsonb)
      where environment = 'test' and deployment_id = ${deploymentId} and id = ${qualLegal1Id}
    `)
    await assert.rejects(setup.db.execute(sql`
      update identity_qualifications
      set evidence = jsonb_set(evidence, '{status}', '"current"'::jsonb)
      where environment = 'test' and deployment_id = ${deploymentId} and id = ${qualLegal1Id}
    `), (err) => /monotonic/i.test(pgMessage(err)))

    const bobRevokedQual = await policyStore.read(actor(bob), context())
    assert.equal(bobRevokedQual.status, 'unavailable')

    const baseDraftV4 = legalDraftFixture()
    const draftV4 = {
      ...baseDraftV4,
      qualification: qualLegal3Id,
      notice: {
        ...baseDraftV4.notice,
        documentVersion: 'privacy-doc.4',
        bodyPlainText: 'Restored qualified privacy notice v4.',
        changeNotice: {
          ...baseDraftV4.notice.changeNotice,
          kind: 'material' as const,
          summaryPlainText: 'Restored qualified notice v4.',
        },
      },
      contractual: {
        ...baseDraftV4.contractual,
        acceptanceScope: legalPolicyV1.contractual.acceptanceScope,
        requiresPrivacyNoticeBinding: true,
        changeNotice: {
          ...baseDraftV4.contractual.changeNotice,
          kind: 'material' as const,
          summaryPlainText: 'Restored qualified terms v4.',
          reacceptanceRequired: true,
        },
        documents: {
          'terms-of-service': {
            ...baseDraftV4.contractual.documents['terms-of-service'],
            version: 'tos.4',
            bodyPlainText: 'Restored qualified terms v4.',
          },
          'refund-pass-terms': {
            ...baseDraftV4.contractual.documents['refund-pass-terms'],
            version: 'refund.4',
            bodyPlainText: 'Restored qualified refund v4.',
          },
        },
      },
    }
    await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
      values ('test', ${deploymentId}, ${qualLegal3Id},
        ${JSON.stringify(legalQualForDraft(qualLegal3Id, draftV4))}::jsonb)`)
    await gov.publishSettings(ownerActor(), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1,
        expectedActivePublication: await currentPub(),
        reason: 'Re-publish qualified v4',
        changes: [{ section: 'legal', values: draftV4 }],
      },
    })
    const v4Snap = await pubStore.read()
    await policyStore.accept(actor(bob), {
      requestId: randomUUID(),
      expectedContractualVersion: v4Snap.legal!.contractual.version,
      expectedBundleDigest: v4Snap.legal!.contractual.bundleDigestSha256,
      sourceContext: 'checkout_gate',
    }, context())

    await setup.db.execute(sql`update accounts set state = 'blocked' where id = ${bob.accountId}`)
    await assert.rejects(policyStore.read(actor(bob), context()),
      (err) => err instanceof PolicyError && err.status === 'access_denied')
    await setup.db.execute(sql`update accounts set state = 'active' where id = ${bob.accountId}`)
    const bobRestored = await policyStore.read(actor(bob), context())
    assert.equal(bobRestored.status, 'available')
    if (bobRestored.status === 'available') {
      assert.equal(bobRestored.acceptanceStatus, 'acceptance_required')
    }

    await policyStore.accept(actor(alice), {
      requestId: randomUUID(),
      expectedContractualVersion: v4Snap.legal!.contractual.version,
      expectedBundleDigest: v4Snap.legal!.contractual.bundleDigestSha256,
      sourceContext: 'checkout_gate',
    }, context())
    await setup.db.execute(sql`update auth_identities set revoked_at = now() where account_id = ${alice.accountId}`)
    const aliceEvents = await setup.db.execute<{ decision: string; origin: string }>(sql`
      select decision, origin from public.policy_acceptance_events
      where account_id = ${alice.accountId} order by account_revision desc limit 1
    `)
    assert.equal(aliceEvents.rows[0]?.decision, 'invalidated')
    assert.equal(aliceEvents.rows[0]?.origin, 'account-state')
  })

  await t.test('transactPolicy F-02 parity and atomic withPurchaseAdmission commit boundary hold', async () => {
    await assert.rejects(transactPolicy(polDb.db, context(), async (tx) => {
      await tx.execute(sql`insert into ${sql.identifier(probeTable)} (account_id, note) values (${bob.accountId}, 'should-rollback')`)
      throw new ProtectedDomainError('conflict', 'domain_rejected', 409)
    }), (err) => err instanceof ProtectedDomainError && err.status === 'domain_rejected')
    const { rows: afterDomainRollback } = await setup.db.execute<{ count: string }>(
      sql`select count(*)::text as count from ${sql.identifier(probeTable)}`,
    )
    assert.equal(afterDomainRollback[0]?.count, '0')

    await assert.rejects(transactPolicy(polDb.db, context(), async (tx) => {
      await tx.execute(sql`insert into ${sql.identifier(probeTable)} (account_id, note) values (${randomUUID()}, 'deferred-fk')`)
    }), (err) => err instanceof PolicyError && err.status === 'unavailable')

    const ac = new AbortController()
    ac.abort()
    await assert.rejects(transactPolicy(polDb.db, { deadline: Date.now() + 5_000, signal: ac.signal }, async () => 'ok'),
      (err) => err instanceof PolicyError && err.status === 'unavailable')

    const carol = await createPerson('carol')
    await eligStore.checkReadiness()
    const snapV4 = await pubStore.read()
    const eligMarketA = snapV4.eligibility!.markets.find((m) => m.code === syntheticMarketA)!
    await policyStore.accept(actor(carol), {
      requestId: randomUUID(),
      expectedContractualVersion: snapV4.legal!.contractual.version,
      expectedBundleDigest: snapV4.legal!.contractual.bundleDigestSha256,
      sourceContext: 'checkout_gate',
    }, context())
    await assert.rejects(
      policyStore.withPurchaseAdmission(actor(carol), context(), { market: syntheticMarketA, offerId: 'offer-pass-30d' }, async () => 'nope'),
      (err) => err instanceof PolicyError && err.status === 'eligibility_required',
    )

    await eligStore.attest(actor(carol), {
      action: 'attest',
      market: syntheticMarketA,
      expectedMarketPolicyVersion: eligMarketA.policyVersion,
      expectedStatementVersion: eligMarketA.statement.version,
      requestId: randomUUID(),
    }, context())
    const admitted = await policyStore.withPurchaseAdmission(
      actor(carol),
      context(),
      { market: syntheticMarketA, offerId: 'offer-pass-30d' },
      async (tx, admission) => {
        const rechecked = await admission.recheck()
        assert.equal(rechecked.contractualVersion, snapV4.legal!.contractual.version)
        await tx.execute(sql`insert into ${sql.identifier(probeTable)} (account_id, note) values (${carol.accountId}, 'admitted')`)
        return admission
      },
    )
    assert.equal(admitted.accountId, carol.accountId)
    assert.equal(admitted.legalQualificationId, qualLegal3Id)
    assert.equal(admitted.eligibilityQualificationId, qualAlpha1Id)

    const expMs = Date.now() + 450
    const baseDraftExp = legalDraftFixture()
    const draftExp = {
      ...baseDraftExp,
      qualification: qualLegalExpId,
      notice: {
        ...baseDraftExp.notice,
        documentVersion: 'privacy-doc.exp',
        bodyPlainText: 'Expiring qualification verification notice.',
        changeNotice: {
          ...baseDraftExp.notice.changeNotice,
          kind: 'material' as const,
          summaryPlainText: 'Expiring notice.',
        },
      },
      contractual: {
        ...baseDraftExp.contractual,
        acceptanceScope: {
          marketScope: { kind: 'explicit' as const, markets: [syntheticMarketA] },
          offerScope: { kind: 'explicit' as const, offerIds: ['offer-pass-30d'] },
        },
        requiresPrivacyNoticeBinding: false,
        changeNotice: {
          ...baseDraftExp.contractual.changeNotice,
          kind: 'material' as const,
          summaryPlainText: 'Expiring terms.',
          reacceptanceRequired: true,
        },
        documents: {
          'terms-of-service': {
            ...baseDraftExp.contractual.documents['terms-of-service'],
            version: 'tos.exp',
            bodyPlainText: 'Expiring qualification terms.',
          },
          'refund-pass-terms': {
            ...baseDraftExp.contractual.documents['refund-pass-terms'],
            version: 'refund.exp',
            bodyPlainText: 'Expiring qualification refund.',
          },
        },
      },
    }
    await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
      values ('test', ${deploymentId}, ${qualLegalExpId}, ${JSON.stringify(
        legalQualForDraft(qualLegalExpId, draftExp, { expiresAtMs: expMs }),
      )}::jsonb)`)
    await gov.publishSettings(ownerActor(), {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1,
        expectedActivePublication: await currentPub(),
        reason: 'Expiring qualification test',
        changes: [{ section: 'legal', values: draftExp }],
      },
    })
    const expSnap = await pubStore.read()
    await policyStore.accept(actor(carol), {
      requestId: randomUUID(),
      expectedContractualVersion: expSnap.legal!.contractual.version,
      expectedBundleDigest: expSnap.legal!.contractual.bundleDigestSha256,
      sourceContext: 'checkout_gate',
    }, context())
    await assert.rejects(
      policyStore.withPurchaseAdmission(
        actor(carol),
        context(),
        { market: syntheticMarketA, offerId: 'offer-pass-30d' },
        async (tx) => {
          await tx.execute(sql`insert into ${sql.identifier(probeTable)} (account_id, note) values (${carol.accountId}, 'should-expire-rollback')`)
          const waitMs = Math.max(20, expMs - Date.now() + 80)
          await new Promise((resolve) => setTimeout(resolve, waitMs))
          return 'should-fail-at-commit'
        },
      ),
      (err) => err instanceof PolicyError && err.status === 'policy_unavailable',
    )
    const { rows: rollbackProbe } = await setup.db.execute<{ count: string }>(
      sql`select count(*)::text as count from ${sql.identifier(probeTable)} where note = 'should-expire-rollback'`,
    )
    assert.equal(rollbackProbe[0]?.count, '0')
  })
})
