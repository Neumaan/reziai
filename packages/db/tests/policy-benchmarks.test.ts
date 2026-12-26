import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { authIngress } from '../../api-contract/src/auth.ts'
import { createClerkVerifier } from '../../auth/src/clerk.ts'
import { legalContractualBundleDigest, legalDocumentDigest, legalNoticeDigest } from '@resume-studio/config/legal-policy'
import type { LegalDraftValues } from '@resume-studio/config/legal-policy'
import { routes } from '@resume-studio/config/routes'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import {
  eligibilityQualificationRecordFixture, syntheticMarketA, syntheticStatementTextA,
} from '../../config/tests/eligibility-fixture.ts'
import { legalDraftFixture, legalQualificationFixture } from '../../config/tests/legal-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../config/tests/privacy-fixture.ts'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../auth/tests/fixtures.ts'
import { createApi } from '../../../apps/api/src/app.ts'
import { purchaseAdmissionGuard } from '../../../apps/api/src/policy.ts'
import { createConfiguredApiServer } from '../../../apps/api/src/runtime-server.ts'
import { connectDatabase } from '../src/client.ts'
import { createEligibilityStore } from '../src/eligibility.ts'
import { createPublicationGovernance } from '../src/governance.ts'
import { createIdentityStore } from '../src/identity.ts'
import { provisionGovernanceCommands } from './governance-command-fixture.ts'
import { migrateDatabase } from '../src/migrate.ts'
import { createPolicyStore } from '../src/policy.ts'
import { accounts, authIdentities } from '../src/schema.ts'
import { settings } from './settings.ts'

const context = (timeoutMs = 5_000) => ({ deadline: Date.now() + timeoutMs, signal: AbortSignal.timeout(timeoutMs) })

// Threshold-free reproducible Topic 3.2 PG16 + Fastify loopback latency & 5-pool contention benchmarks.
test('Topic 3.2 PostgreSQL ledger, atomic purchase admission & Fastify loopback contention benchmarks', async (t) => {
  await migrateDatabase(settings)
  const setup = connectDatabase(settings)
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const deploymentId = `local-pbench-${suffix}`
  const identityRole = `pbn_id_${suffix}`
  const governanceRole = `pbn_gov_${suffix}`
  const bootstrapRole = `pbn_boot_${suffix}`
  const privacyRole = `pbn_priv_${suffix}`
  const eligibilityRole = `pbn_elig_${suffix}`
  const policyRole = `pbn_pol_${suffix}`
  const runtimeRole = `pbn_rt_${suffix}`
  const probeTable = `pbn_probe_${suffix}`
  const accountIds: string[] = []
  const extraClosers: Array<() => Promise<unknown>> = []

  function roleUrl(login: string) {
    const url = new URL(settings.connectionUrl)
    url.username = login
    url.password = 'fixture-runtime'
    return url.href
  }

  await setup.db.execute(sql`create role ${sql.identifier(identityRole)} login password 'fixture-runtime' in role resume_identity_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(governanceRole)} login password 'fixture-runtime' in role resume_governance_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(bootstrapRole)} login password 'fixture-runtime' in role resume_governance_bootstrap`)
  const commands = await provisionGovernanceCommands(t, setup.db, settings.connectionUrl, bootstrapRole, {
    environment: 'test', deploymentId, issuer: deployment.issuer,
  }, governanceRole)
  await setup.db.execute(sql`create role ${sql.identifier(privacyRole)} login password 'fixture-runtime' in role resume_privacy_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(eligibilityRole)} login password 'fixture-runtime' in role resume_eligibility_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(policyRole)} login password 'fixture-runtime' in role resume_policy_runtime`)
  await setup.db.execute(sql`create role ${sql.identifier(runtimeRole)} login password 'fixture-runtime' in role resume_governance_runtime, resume_identity_runtime`)
  await setup.db.execute(sql`create table ${sql.identifier(probeTable)} (id uuid primary key default gen_random_uuid(), account_id uuid not null)`)
  await setup.db.execute(sql`grant insert on ${sql.identifier(probeTable)} to ${sql.identifier(policyRole)}`)

  t.after(async () => {
    await Promise.allSettled(extraClosers.map((fn) => fn()))
    try {
      await setup.db.execute(sql`drop table if exists ${sql.identifier(probeTable)}`)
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

  async function person(name: string) {
    const [account] = await setup.db.insert(accounts).values({}).returning({ id: accounts.id })
    const subject = `user_pbn_${name}_${suffix}`
    await setup.db.insert(authIdentities).values({
      accountId: account!.id, provider: 'clerk', issuer: deployment.issuer, subject,
    })
    accountIds.push(account!.id)
    return {
      accountId: account!.id,
      identity: { provider: 'clerk' as const, issuer: deployment.issuer, subject },
      sessionId: `sess_pbn_${name}_${suffix}`,
    }
  }

  const [owner, alice] = await Promise.all([person('owner'), person('alice')])
  const usersBySession = new Map([owner, alice].map((u) => [u.sessionId, u]))
  const tokens = new Map([owner, alice].map((u) => [u.sessionId, sessionToken({ sub: u.identity.subject, sid: u.sessionId })]))

  const baseFixture = verificationRuntimeFixture('test')
  const runtimeContext = verificationRuntimeContext(deployment)
  const governancePolicy = {
    schemaVersion: 1 as const,
    version: 'governance.pbn.1',
    environment: 'test' as const,
    ownerRoles: ['founder'],
    roles: [{
      id: 'founder',
      kind: 'founder' as const,
      permissions: [
        { action: 'governance.policy.change' as const },
        ...(['eligibility', 'legal'] as const).flatMap((section) => ([
          { action: 'settings.validate' as const, section },
          { action: 'settings.publish' as const, section },
        ])),
      ],
    }],
  }

  const qualAlpha = 'qual-pbn-alpha.1'
  await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence) values
    ('test', ${deploymentId}, ${baseFixture.policies.identity.qualification},
      ${JSON.stringify({ ...runtimeContext.qualifications![0], source: 'local-publication' })}::jsonb),
    ('test', ${deploymentId}, 'privacy-controls.1',
      ${JSON.stringify({ ...privacyQualificationFixture('test'), source: 'local-publication' })}::jsonb),
    ('test', ${deploymentId}, ${qualAlpha}, ${JSON.stringify(eligibilityQualificationRecordFixture({
      id: qualAlpha,
      source: 'local-publication',
      markets: [{ code: syntheticMarketA, minimumAgeYears: 18, statementVersion: 'synthetic-stmt-a.1', statementText: syntheticStatementTextA }],
    }))}::jsonb)`)

  const baseDraft = legalDraftFixture()
  const legalDraft: LegalDraftValues = {
    qualification: 'legal-policy-pbn.1',
    notice: baseDraft.notice,
    contractual: {
      ...baseDraft.contractual,
      acceptanceScope: {
        marketScope: { kind: 'explicit', markets: [syntheticMarketA] },
        offerScope: { kind: 'explicit', offerIds: ['offer-pass-30d'] },
      },
      documents: {
        'terms-of-service': { ...baseDraft.contractual.documents['terms-of-service'], version: 'pbn-tos.1' },
        'refund-pass-terms': { ...baseDraft.contractual.documents['refund-pass-terms'], version: 'pbn-refund.1' },
      },
    },
  }
  const legalQualRecord = {
    ...legalQualificationFixture('test'),
    id: 'legal-policy-pbn.1',
    source: 'local-publication' as const,
    contractual: {
      bundleDigestSha256: legalContractualBundleDigest({
        acceptanceScope: legalDraft.contractual.acceptanceScope,
        linkedPrivacyNotice: null,
        documents: {
          'terms-of-service': {
            version: legalDraft.contractual.documents['terms-of-service'].version,
            digestSha256: legalDocumentDigest(legalDraft.contractual.documents['terms-of-service']),
          },
          'refund-pass-terms': {
            version: legalDraft.contractual.documents['refund-pass-terms'].version,
            digestSha256: legalDocumentDigest(legalDraft.contractual.documents['refund-pass-terms']),
          },
        },
      }),
      marketScope: legalDraft.contractual.acceptanceScope.marketScope,
      offerScope: legalDraft.contractual.acceptanceScope.offerScope,
      allowClarificationNoReacceptance: false,
      requiresPrivacyNoticeBinding: false,
    },
    notice: { digestSha256: legalNoticeDigest(legalDraft.notice) },
  }
  await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence) values
    ('test', ${deploymentId}, 'legal-policy-pbn.1', ${JSON.stringify(legalQualRecord)}::jsonb)`)

  const founderRef = `founder-pbn-${suffix}`
  await setup.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
    values ('test', ${deploymentId}, ${owner.accountId}, ${founderRef})`)

  const bootstrapPlan = {
    environment: 'test' as const,
    deploymentId,
    expectedActivePublication: null,
    requestId: randomUUID(),
    reason: 'Topic 3.2 benchmark bootstrap',
    ownerId: owner.accountId,
    runtime: {
      ...baseFixture,
      policies: {
        ...baseFixture.policies,
        governance: governancePolicy,
        privacy: privacyPolicyFixture('test'),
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
    const admin = createPublicationGovernance(bootPool.db, {
      environment: 'test', issuer: deployment.issuer, deploymentId, runtimeContext,
    })
    await admin.bootstrap(context(), bootstrapPlan)
  } finally {
    await bootPool.close()
  }

  const baseBindings = {
    ...fixtureBindings,
    DATABASE_URL: roleUrl(identityRole),
    GOVERNANCE_DATABASE_URL: roleUrl(governanceRole),
    ...commands.bindings,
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

  const headersFor = (p: typeof owner, action?: string) => ({
    [authIngress.gateway]: deployment.gatewaySecret,
    [authIngress.clientIp]: '127.0.0.1',
    origin: deployment.origin,
    'sec-fetch-site': 'same-origin',
    cookie: `__session=${tokens.get(p.sessionId)}`,
    ...(action ? { 'content-type': 'application/json', [authIngress.action]: action } : {}),
  })

  const { rows: pubRows } = await setup.db.execute<{ id: string; version: number }>(sql`
    select p.id, p.version from active_config_publications a
    join config_publications p on p.environment = 'test' and p.id = a.publication_id
    where a.environment = 'test'
  `)
  const pubRes = await fetch(`${apiOrigin}/api/ops/settings/publish`, {
    method: 'POST',
    headers: headersFor(owner, authIngress.governance),
    body: JSON.stringify({
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1,
        expectedActivePublication: { kind: 'published', publication: pubRows[0]! },
        reason: 'Benchmark legal + eligibility',
        changes: [
          {
            section: 'eligibility',
            values: {
              evidenceClass: 'self-attestation',
              defaultDecision: 'denied',
              markets: [{ code: syntheticMarketA, minimumAgeYears: 18, statement: { version: 'synthetic-stmt-a.1', text: syntheticStatementTextA }, qualification: qualAlpha }],
            },
          },
          { section: 'legal', values: legalDraft },
        ],
      },
    }),
  })
  assert.equal(pubRes.status, 200)
  await server.drainOutbox?.()

  const eligView = await (await fetch(`${apiOrigin}${routes.eligibility}`, { headers: headersFor(alice) })).json()
  assert.equal((await fetch(`${apiOrigin}${routes.eligibilityAttestation}`, {
    method: 'POST',
    headers: headersFor(alice, authIngress.eligibility),
    body: JSON.stringify({
      requestId: randomUUID(),
      action: 'attest',
      market: syntheticMarketA,
      expectedMarketPolicyVersion: eligView.markets[0].marketPolicyVersion,
      expectedStatementVersion: eligView.markets[0].statement.version,
      confirm: true,
    }),
  })).status, 200)

  const polView = await (await fetch(`${apiOrigin}${routes.policy}?market=${syntheticMarketA}&offerId=offer-pass-30d`, {
    headers: headersFor(alice),
  })).json()
  assert.equal(polView.status, 'available')
  assert.equal((await fetch(`${apiOrigin}${routes.policyAcceptance}`, {
    method: 'POST',
    headers: headersFor(alice, authIngress.policy),
    body: JSON.stringify({
      requestId: randomUUID(),
      expectedContractualVersion: polView.policy.contractual.version,
      expectedBundleDigest: polView.policy.contractual.bundleDigestSha256,
      market: syntheticMarketA,
      offerId: 'offer-pass-30d',
      sourceContext: 'checkout_gate',
    }),
  })).status, 200)

  const polPool = connectDatabase({ connectionUrl: roleUrl(policyRole), timeoutMs: 5_000 })
  const idPool = connectDatabase({ connectionUrl: roleUrl(identityRole), timeoutMs: 5_000 })
  const rtPool = connectDatabase({ connectionUrl: roleUrl(runtimeRole), timeoutMs: 5_000 })
  const eligPool = connectDatabase({ connectionUrl: roleUrl(eligibilityRole), timeoutMs: 5_000 })
  extraClosers.push(() => polPool.close(), () => idPool.close(), () => rtPool.close(), () => eligPool.close())

  const storeCfg = { environment: 'test' as const, issuer: deployment.issuer, deploymentId, runtimeContext }
  const policyStore = createPolicyStore(polPool.db, storeCfg)
  const govService = createPublicationGovernance(commands.publisher.db, storeCfg, commands.authority)
  const eligStore = createEligibilityStore(eligPool.db, storeCfg)
  const clerk = createClerkVerifier(deployment, transport)
  const authDeps = {
    deployment,
    clerk,
    store: createIdentityStore(idPool.db),
    limiter: { reserve: async () => () => {} },
    runtimeContext,
    currentRuntime: () => { throw new Error('Published runtime authoritative') },
    report: () => {},
  }
  const { app: guardApp } = createApi(
    fixtureBindings, async () => {}, authDeps, govService, undefined, eligStore,
    { publishedRuntime: govService.readPublishedRuntime, readLegalSnapshot: server.readLegalSnapshot, policy: policyStore },
  )
  const guard = purchaseAdmissionGuard(authDeps, policyStore, govService.readPublishedRuntime)
  guardApp.post('/api/bench-checkout', guard(async (_req, reply, { tx, admission }) => {
    await tx.execute(sql`insert into ${sql.identifier(probeTable)} (account_id) values (${admission.accountId})`)
    return reply.code(200).send({ ok: true })
  }))
  await guardApp.listen({ host: '127.0.0.1', port: 0 })
  extraClosers.push(() => guardApp.close())
  const guardOrigin = `http://127.0.0.1:${(guardApp.server.address() as AddressInfo).port}`

  async function measure(label: string, count: number, concurrency: number, run: (i: number) => Promise<void>) {
    const durations: number[] = []
    for (let i = 0; i < count; i += concurrency) {
      await Promise.all(Array.from({ length: Math.min(concurrency, count - i) }, async (_, idx) => {
        const start = performance.now()
        await run(i + idx)
        durations.push(performance.now() - start)
      }))
    }
    durations.sort((a, b) => a - b)
    const p = (f: number) => Number(durations[Math.ceil(count * f) - 1]!.toFixed(2))
    t.diagnostic(JSON.stringify({ label, count, concurrency, p50: p(0.5), p95: p(0.95), p99: p(0.99), max: p(1), unit: 'ms' }))
  }

  const actor = { accountId: alice.accountId, identity: alice.identity }
  await measure('PostgreSQL policyStore.read', 100, 1, async () => {
    const view = await policyStore.read({ ...actor, ...context() }, context(), { market: syntheticMarketA, offerId: 'offer-pass-30d' })
    assert.equal(view.status, 'available')
  })
  await measure('PostgreSQL policyStore.accept', 40, 1, async () => {
    await policyStore.accept({ ...actor, ...context() }, {
      requestId: randomUUID(),
      expectedContractualVersion: polView.policy.contractual.version,
      expectedBundleDigest: polView.policy.contractual.bundleDigestSha256,
      market: syntheticMarketA,
      offerId: 'offer-pass-30d',
      sourceContext: 'checkout_gate',
    }, context())
  })
  await measure('PostgreSQL single-tx withPurchaseAdmission', 50, 1, async () => {
    await policyStore.withPurchaseAdmission(
      { ...actor, ...context() }, context(), { market: syntheticMarketA, offerId: 'offer-pass-30d' },
      async (tx, admission) => {
        await tx.execute(sql`insert into ${sql.identifier(probeTable)} (account_id) values (${admission.accountId})`)
      },
    )
  })
  await measure('Topic 3.2 5-pool /readyz', 50, 8, async () => {
    assert.equal((await fetch(`${apiOrigin}/readyz`)).status, 200)
  })
  await measure('Fastify loopback GET /api/legal', 50, 1, async () => {
    assert.equal((await fetch(`${apiOrigin}${routes.apiPublicLegal}`)).status, 200)
  })
  await measure('Fastify loopback GET /api/policy', 50, 1, async () => {
    assert.equal((await fetch(`${apiOrigin}${routes.policy}?market=${syntheticMarketA}`, { headers: headersFor(alice) })).status, 200)
  })
  await measure('Fastify loopback POST /api/policy/acceptance', 30, 1, async () => {
    assert.equal((await fetch(`${apiOrigin}${routes.policyAcceptance}`, {
      method: 'POST',
      headers: headersFor(alice, authIngress.policy),
      body: JSON.stringify({
        requestId: randomUUID(),
        expectedContractualVersion: polView.policy.contractual.version,
        expectedBundleDigest: polView.policy.contractual.bundleDigestSha256,
        market: syntheticMarketA,
        offerId: 'offer-pass-30d',
        sourceContext: 'checkout_gate',
      }),
    })).status, 200)
  })
  await measure('Fastify loopback purchaseAdmissionGuard', 40, 1, async () => {
    assert.equal((await fetch(`${guardOrigin}/api/bench-checkout`, {
      method: 'POST',
      headers: headersFor(alice, authIngress.protected),
      body: JSON.stringify({ market: syntheticMarketA, offerId: 'offer-pass-30d' }),
    })).status, 200)
  })
  await measure('Topic 3.2 5-pool mixed /api/policy, /api/legal & purchaseAdmissionGuard contention', 64, 16, async (i) => {
    if (i % 4 === 0) {
      assert.equal((await fetch(`${apiOrigin}${routes.apiPublicLegal}`)).status, 200)
    } else if (i % 2 === 0) {
      assert.equal((await fetch(`${apiOrigin}${routes.policy}?market=${syntheticMarketA}`, { headers: headersFor(alice) })).status, 200)
    } else {
      assert.equal((await fetch(`${guardOrigin}/api/bench-checkout`, {
        method: 'POST',
        headers: headersFor(alice, authIngress.protected),
        body: JSON.stringify({ market: syntheticMarketA, offerId: 'offer-pass-30d' }),
      })).status, 200)
    }
  })
})
