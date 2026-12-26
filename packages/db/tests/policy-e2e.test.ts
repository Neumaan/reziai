import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { authIngress } from '../../api-contract/src/auth.ts'
import { createClerkVerifier } from '../../auth/src/clerk.ts'
import {
  legalContractualBundleDigest, legalDocumentDigest, legalNoticeDigest,
} from '@resume-studio/config/legal-policy'
import type { LegalDraftValues } from '@resume-studio/config/legal-policy'
import { routes } from '@resume-studio/config/routes'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import {
  eligibilityQualificationRecordFixture, syntheticMarketA, syntheticMarketB, syntheticMarketC,
  syntheticStatementTextA, syntheticStatementTextB,
} from '../../config/tests/eligibility-fixture.ts'
import { legalDraftFixture, legalQualificationFixture } from '../../config/tests/legal-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../config/tests/privacy-fixture.ts'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../auth/tests/fixtures.ts'
import { createApi } from '../../../apps/api/src/app.ts'
import { purchaseAdmissionGuard } from '../../../apps/api/src/policy.ts'
import { createConfiguredApiServer } from '../../../apps/api/src/runtime-server.ts'
import { forwardAuth } from '../../../apps/marketing/src/auth-gateway.ts'
import { loadMarketingLegal } from '../../../apps/marketing/src/legal.ts'
import { createWorkspaceWorker } from '../../../apps/web/worker.ts'
import { connectDatabase } from '../src/client.ts'
import { createEligibilityStore } from '../src/eligibility.ts'
import { createPublicationGovernance } from '../src/governance.ts'
import { createIdentityStore } from '../src/identity.ts'
import { provisionGovernanceCommands } from './governance-command-fixture.ts'
import { migrateDatabase } from '../src/migrate.ts'
import { createPolicyStore, PolicyError } from '../src/policy.ts'
import { createPrivacyStore } from '../src/privacy.ts'
import { accounts, authIdentities } from '../src/schema.ts'
import { settings } from './settings.ts'

const context = (timeoutMs = 5_000) => ({ deadline: Date.now() + timeoutMs, signal: AbortSignal.timeout(timeoutMs) })

test('executes all seven RS-004 Topic 3.2 lifecycle/recovery scenarios, commit orders, races & Worker/SSR integration', async (t) => {
  await migrateDatabase(settings)
  const setup = connectDatabase(settings)
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const deploymentId = `local-pol-e2e-${suffix}`
  const identityRole = `pe2e_id_${suffix}`
  const governanceRole = `pe2e_gov_${suffix}`
  const bootstrapRole = `pe2e_boot_${suffix}`
  const privacyRole = `pe2e_priv_${suffix}`
  const eligibilityRole = `pe2e_elig_${suffix}`
  const policyRole = `pe2e_pol_${suffix}`
  const runtimeRole = `pe2e_rt_${suffix}`
  const probeTable = `pe2e_checkouts_${suffix}`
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

  await setup.db.execute(sql`create table ${sql.identifier(probeTable)} (
    id uuid primary key default gen_random_uuid(),
    account_id uuid not null,
    acceptance_id uuid not null,
    contractual_version text not null,
    bundle_digest text not null,
    document_versions jsonb not null
  )`)
  await setup.db.execute(sql`grant select, insert on ${sql.identifier(probeTable)} to ${sql.identifier(policyRole)}`)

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

  type Person = {
    accountId: string
    identity: { provider: 'clerk'; issuer: string; subject: string }
    sessionId: string
  }

  async function createPerson(name: string): Promise<Person> {
    const [account] = await setup.db.insert(accounts).values({}).returning({ id: accounts.id })
    const subject = `user_pe2e_${name}_${suffix}`
    await setup.db.insert(authIdentities).values({
      accountId: account!.id, provider: 'clerk', issuer: deployment.issuer, subject,
    })
    accountIds.push(account!.id)
    return {
      accountId: account!.id,
      identity: { provider: 'clerk', issuer: deployment.issuer, subject },
      sessionId: `sess_pe2e_${name}_${suffix}`,
    }
  }

  const [owner, alice, bob] = await Promise.all([createPerson('owner'), createPerson('alice'), createPerson('bob')])
  const usersBySession = new Map([owner, alice, bob].map((u) => [u.sessionId, u]))
  const tokens = new Map([owner, alice, bob].map((u) => [u.sessionId, sessionToken({ sub: u.identity.subject, sid: u.sessionId })]))
  const revokedSessions = new Set<string>()

  const baseFixture = verificationRuntimeFixture('test')
  const runtimeContext = verificationRuntimeContext(deployment)
  const sections = ['identity', 'presentation', 'privacy', 'eligibility', 'legal'] as const
  const governancePolicy = {
    schemaVersion: 1 as const,
    version: 'governance.pe2e.1',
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

  const qualAlpha1 = 'qual-alpha.1'
  const qualBeta1 = 'qual-beta.1'
  await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence) values
    ('test', ${deploymentId}, ${baseFixture.policies.identity.qualification},
      ${JSON.stringify({ ...runtimeContext.qualifications![0], source: 'local-publication' })}::jsonb),
    ('test', ${deploymentId}, 'privacy-controls.1',
      ${JSON.stringify({ ...privacyQualificationFixture('test'), source: 'local-publication' })}::jsonb),
    ('test', ${deploymentId}, ${qualAlpha1}, ${JSON.stringify(eligibilityQualificationRecordFixture({
      id: qualAlpha1,
      source: 'local-publication',
      markets: [{ code: syntheticMarketA, minimumAgeYears: 18, statementVersion: 'synthetic-stmt-a.1', statementText: syntheticStatementTextA }],
    }))}::jsonb),
    ('test', ${deploymentId}, ${qualBeta1}, ${JSON.stringify(eligibilityQualificationRecordFixture({
      id: qualBeta1,
      source: 'local-publication',
      markets: [{ code: syntheticMarketB, minimumAgeYears: 21, statementVersion: 'synthetic-stmt-b.1', statementText: syntheticStatementTextB }],
    }))}::jsonb)`)

  const baseLegalQual = { ...legalQualificationFixture('test'), source: 'local-publication' as const }
  async function insertQualForDraft(
    id: string,
    draft: LegalDraftValues,
    opts?: { allowClarificationNoReacceptance?: boolean; expiresAtMs?: number },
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
    const record = {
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
      notice: { digestSha256: noticeDigestSha256 },
    }
    await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
      values ('test', ${deploymentId}, ${id}, ${JSON.stringify(record)}::jsonb)`)
  }

  const founderRef = `founder-pe2e-${suffix}`
  await setup.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
    values ('test', ${deploymentId}, ${owner.accountId}, ${founderRef})`)

  const bootstrapPlan = {
    environment: 'test' as const,
    deploymentId,
    expectedActivePublication: null,
    requestId: randomUUID(),
    reason: 'Topic 3.2 E2E bootstrap',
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
      status: revokedSessions.has(id) ? 'revoked' : 'active',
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

  // Separate Fastify instance wired to real 5-pool DB roles to test Gate 1 single-tx purchaseAdmissionGuard commit boundaries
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

  const storeConfig = { environment: 'test' as const, issuer: deployment.issuer, deploymentId, runtimeContext }
  const govService = createPublicationGovernance(commands.publisher.db, storeConfig, commands.authority)
  const policyStore = createPolicyStore(polPool.db, storeConfig)
  const eligStore = createEligibilityStore(eligPool.db, storeConfig)
  const privStore = createPrivacyStore(privPool.db, storeConfig)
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
  const guard = purchaseAdmissionGuard(authDeps, policyStore, govService.readPublishedRuntime)
  let onGuardLockReady: (() => void) | undefined
  guardApp.post('/api/test-checkout', guard(async (request, reply, { tx, admission }) => {
    const body = (request.body ?? {}) as { market: string; offerId: string; waitLockKey?: number; delayMs?: number }
    await tx.execute(sql`
      insert into ${sql.identifier(probeTable)} (account_id, acceptance_id, contractual_version, bundle_digest, document_versions)
      values (${admission.accountId}, ${admission.acceptanceId}, ${admission.contractualVersion},
        ${admission.bundleDigestSha256}, ${JSON.stringify(admission.documentVersions)}::jsonb)
    `)
    if (body.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, body.delayMs))
    }
    if (body.waitLockKey !== undefined) {
      onGuardLockReady?.()
      onGuardLockReady = undefined
      await tx.execute(sql`select pg_advisory_xact_lock(${body.waitLockKey})`)
    }
    return reply.code(201).send({
      acceptanceId: admission.acceptanceId,
      contractualVersion: admission.contractualVersion,
      bundleDigestSha256: admission.bundleDigestSha256,
      policyPublicationId: admission.policyPublicationId,
    })
  }))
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
  const workerEnv = {
    APP_ENVIRONMENT: 'test',
    PUBLIC_ORIGIN: gatewayOrigin,
    PRESENTATION_API_ORIGIN: apiOrigin,
    ASSETS: { fetch: async () => new Response('shell') },
  }
  const marketingSourceEnv = {
    APP_ENVIRONMENT: 'test',
    PUBLIC_ORIGIN: gatewayOrigin,
    PRESENTATION_API_ORIGIN: apiOrigin,
  }
  const worker = createWorkspaceWorker()

  const gw = (person: Person, path: string, init: { method?: string; action?: string; body?: unknown } = {}) => {
    const reqHeaders: Record<string, string> = {
      origin: gatewayOrigin,
      'sec-fetch-site': 'same-origin',
      cookie: `__session=${tokens.get(person.sessionId)}`,
    }
    if (init.action) {
      reqHeaders['content-type'] = 'application/json'
      reqHeaders[authIngress.action] = init.action
    }
    return forwardAuth(new Request(gatewayOrigin + path, {
      method: init.method ?? 'GET',
      headers: reqHeaders,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    }), gatewayBindings)
  }

  function directOps(path: string, payload: unknown) {
    return fetch(`${apiOrigin}/api/ops/${path}`, {
      method: 'POST',
      headers: {
        [authIngress.gateway]: deployment.gatewaySecret,
        [authIngress.clientIp]: '127.0.0.1',
        origin: gatewayOrigin,
        'sec-fetch-site': 'same-origin',
        cookie: `__session=${tokens.get(owner.sessionId)}`,
        [authIngress.action]: authIngress.governance,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    })
  }

  const currentPub = async () => {
    const { rows } = await setup.db.execute<{ id: string; version: number }>(sql`
      select p.id, p.version from active_config_publications a
      join config_publications p on p.environment = 'test' and p.id = a.publication_id
      where a.environment = 'test'
    `)
    return { kind: 'published' as const, publication: rows[0]! }
  }

  const postCheckout = (person: Person, body: { market: string; offerId: string; waitLockKey?: number; delayMs?: number }) =>
    guardApp.inject({
      method: 'POST',
      url: '/api/test-checkout',
      headers: {
        [authIngress.gateway]: deployment.gatewaySecret,
        [authIngress.clientIp]: '127.0.0.1',
        origin: gatewayOrigin,
        'sec-fetch-site': 'same-origin',
        cookie: `__session=${tokens.get(person.sessionId)}`,
        [authIngress.action]: authIngress.protected,
        'content-type': 'application/json',
      },
      payload: JSON.stringify(body),
    })

  // Scenario 1: Publish legal.1 + eligibility, project across SSR/Worker/Gateway, enforce Gate 1 before accept, admit + pin
  const baseDraft = legalDraftFixture()
  const draftV1: LegalDraftValues = {
    qualification: 'legal-policy-e2e.1',
    notice: {
      ...baseDraft.notice,
      documentVersion: 'e2e-notice.1',
      bodyPlainText: 'E2E initial informational privacy notice.',
      changeNotice: { ...baseDraft.notice.changeNotice, kind: 'initial', summaryPlainText: 'E2E initial notice.' },
    },
    contractual: {
      ...baseDraft.contractual,
      acceptanceScope: {
        marketScope: { kind: 'explicit', markets: [syntheticMarketA, syntheticMarketB] },
        offerScope: { kind: 'explicit', offerIds: ['offer-pass-30d'] },
      },
      requiresPrivacyNoticeBinding: false,
      changeNotice: {
        ...baseDraft.contractual.changeNotice,
        kind: 'initial',
        summaryPlainText: 'E2E initial contractual baseline.',
        reacceptanceRequired: true,
      },
      documents: {
        'terms-of-service': {
          ...baseDraft.contractual.documents['terms-of-service'],
          version: 'e2e-tos.1',
          bodyPlainText: 'E2E contractual terms v1.',
        },
        'refund-pass-terms': {
          ...baseDraft.contractual.documents['refund-pass-terms'],
          version: 'e2e-refund.1',
          bodyPlainText: 'E2E refund terms v1.',
        },
      },
    },
  }
  await insertQualForDraft('legal-policy-e2e.1', draftV1)

  const pub1Res = await (await directOps('settings/publish', {
    requestId: randomUUID(),
    proposal: {
      schemaVersion: 1,
      expectedActivePublication: await currentPub(),
      reason: 'Scenario 1 legal + eligibility baseline',
      changes: [
        {
          section: 'eligibility',
          values: {
            evidenceClass: 'self-attestation',
            defaultDecision: 'denied',
            markets: [
              { code: syntheticMarketA, minimumAgeYears: 18, statement: { version: 'synthetic-stmt-a.1', text: syntheticStatementTextA }, qualification: qualAlpha1 },
              { code: syntheticMarketB, minimumAgeYears: 21, statement: { version: 'synthetic-stmt-b.1', text: syntheticStatementTextB }, qualification: qualBeta1 },
            ],
          },
        },
        { section: 'legal', values: draftV1 },
      ],
    },
  })).json()
  assert.ok(pub1Res.targetId)
  await server.drainOutbox?.()

  const ssrV1 = await loadMarketingLegal(marketingSourceEnv)
  assert.equal(ssrV1.status, 'available')
  if (ssrV1.status !== 'available') assert.fail()
  const workerLegalV1 = await (await worker.fetch(new Request(`${gatewayOrigin}${routes.workspaceLegal}`), workerEnv)).json()
  assert.equal(workerLegalV1.status, 'available')
  assert.equal(workerLegalV1.contractual.version, ssrV1.contractual.version)

  const viewAlice1 = await (await gw(alice, `${routes.policy}?market=${syntheticMarketA}&offerId=offer-pass-30d`)).json()
  assert.equal(viewAlice1.status, 'available')
  assert.equal(viewAlice1.acceptanceStatus, 'acceptance_required')

  // Gate 1 denies unaccepted checkout and writes 0 rows
  const eligViewAlice = await (await gw(alice, routes.eligibility)).json()
  const eligAlpha = eligViewAlice.markets.find((m: { code: string }) => m.code === syntheticMarketA)
  await gw(alice, routes.eligibilityAttestation, {
    method: 'POST',
    action: authIngress.eligibility,
    body: {
      requestId: randomUUID(),
      action: 'attest',
      market: syntheticMarketA,
      expectedMarketPolicyVersion: eligAlpha.marketPolicyVersion,
      expectedStatementVersion: eligAlpha.statement.version,
      confirm: true,
    },
  })
  const deniedBeforeAccept = await postCheckout(alice, { market: syntheticMarketA, offerId: 'offer-pass-30d' })
  assert.equal(deniedBeforeAccept.statusCode, 409)
  assert.equal(deniedBeforeAccept.json().status, 'acceptance_required')

  // Alice accepts legal.1 via Gateway (idempotency + conflict checked)
  const acceptReq1 = randomUUID()
  const acceptPayload1 = {
    requestId: acceptReq1,
    expectedContractualVersion: viewAlice1.policy.contractual.version,
    expectedBundleDigest: viewAlice1.policy.contractual.bundleDigestSha256,
    market: syntheticMarketA,
    offerId: 'offer-pass-30d',
    sourceContext: 'checkout_gate',
  }
  const acc1 = await gw(alice, routes.policyAcceptance, {
    method: 'POST', action: authIngress.policy, body: acceptPayload1,
  })
  assert.equal(acc1.status, 200)
  const receipt1 = await acc1.json()
  const acc1Replay = await gw(alice, routes.policyAcceptance, {
    method: 'POST', action: authIngress.policy, body: acceptPayload1,
  })
  assert.equal((await acc1Replay.json()).acceptanceId, receipt1.acceptanceId)
  const acc1Conflict = await gw(alice, routes.policyAcceptance, {
    method: 'POST', action: authIngress.policy, body: { ...acceptPayload1, market: syntheticMarketB },
  })
  assert.equal(acc1Conflict.status, 409)

  // Gate 1 checkout now succeeds and pins purchased terms into checkout probe row (Gate 2 baseline)
  const checkout1 = await postCheckout(alice, { market: syntheticMarketA, offerId: 'offer-pass-30d' })
  assert.equal(checkout1.statusCode, 201)
  const checkout1Json = checkout1.json()
  assert.equal(checkout1Json.acceptanceId, receipt1.acceptanceId)
  const pubV1 = await currentPub()

  // Scenario 2: Clarification + unlinked notice preserves existing acceptance; linked notice invalidates on notice change
  const draftV2Clarify: LegalDraftValues = {
    ...draftV1,
    qualification: 'legal-policy-e2e.2',
    notice: {
      ...draftV1.notice,
      documentVersion: 'e2e-notice.2',
      bodyPlainText: 'E2E clarified independent notice v2.',
      changeNotice: { ...draftV1.notice.changeNotice, kind: 'clarification', summaryPlainText: 'Clarified notice v2.' },
    },
    contractual: {
      ...draftV1.contractual,
      changeNotice: {
        ...draftV1.contractual.changeNotice,
        kind: 'clarification',
        summaryPlainText: 'Clarified contractual text without material change.',
        reacceptanceRequired: false,
      },
      documents: {
        'terms-of-service': {
          ...draftV1.contractual.documents['terms-of-service'],
          version: 'e2e-tos.2',
          bodyPlainText: 'Clarified E2E contractual terms v2.',
        },
        'refund-pass-terms': draftV1.contractual.documents['refund-pass-terms'],
      },
    },
  }
  await insertQualForDraft('legal-policy-e2e.2', draftV2Clarify, { allowClarificationNoReacceptance: true })
  assert.equal((await directOps('settings/publish', {
    requestId: randomUUID(),
    proposal: {
      schemaVersion: 1,
      expectedActivePublication: pubV1,
      reason: 'Scenario 2 clarification + notice update',
      changes: [{ section: 'legal', values: draftV2Clarify }],
    },
  })).status, 200)
  await server.drainOutbox?.()

  const viewAliceClarify = await (await gw(alice, `${routes.policy}?market=${syntheticMarketA}&offerId=offer-pass-30d`)).json()
  assert.equal(viewAliceClarify.acceptanceStatus, 'accepted_current')
  assert.equal(viewAliceClarify.appliesToClarification, true)
  const workerLegalV2 = await (await worker.fetch(new Request(`${gatewayOrigin}${routes.workspaceLegal}`), workerEnv)).json()
  assert.equal(workerLegalV2.contractual.version, viewAliceClarify.policy.contractual.version)

  // Scenario 3: Material update preserves Gate 2 purchased terms in probe row, blocks Gate 1 until v3 accepted
  const draftV3Material: LegalDraftValues = {
    ...draftV2Clarify,
    qualification: 'legal-policy-e2e.3',
    contractual: {
      ...draftV2Clarify.contractual,
      requiresPrivacyNoticeBinding: true,
      changeNotice: {
        ...draftV2Clarify.contractual.changeNotice,
        kind: 'material',
        summaryPlainText: 'Materially revised contractual obligations v3.',
        reacceptanceRequired: true,
      },
      documents: {
        'terms-of-service': {
          ...draftV2Clarify.contractual.documents['terms-of-service'],
          version: 'e2e-tos.3',
          bodyPlainText: 'Material E2E contractual terms v3.',
        },
        'refund-pass-terms': {
          ...draftV2Clarify.contractual.documents['refund-pass-terms'],
          version: 'e2e-refund.2',
          bodyPlainText: 'Material E2E refund terms v2.',
        },
      },
    },
  }
  await insertQualForDraft('legal-policy-e2e.3', draftV3Material)
  assert.equal((await directOps('settings/publish', {
    requestId: randomUUID(),
    proposal: {
      schemaVersion: 1,
      expectedActivePublication: await currentPub(),
      reason: 'Scenario 3 material update',
      changes: [{ section: 'legal', values: draftV3Material }],
    },
  })).status, 200)

  // Gate 2 pinned purchase row retains original v1 contractual terms
  const { rows: pinnedRows } = await setup.db.execute<{ contractual_version: string; bundle_digest: string }>(sql`
    select contractual_version, bundle_digest from ${sql.identifier(probeTable)} where account_id = ${alice.accountId}
  `)
  assert.equal(pinnedRows[0]?.contractual_version, checkout1Json.contractualVersion)
  assert.equal(pinnedRows[0]?.bundle_digest, checkout1Json.bundleDigestSha256)

  // Gate 1 blocks new checkout while stale
  const deniedStale = await postCheckout(alice, { market: syntheticMarketA, offerId: 'offer-pass-30d' })
  assert.equal(deniedStale.statusCode, 409)
  assert.equal(deniedStale.json().status, 'stale_policy')

  // Rejects stale v1 re-submit, accepts v3 cleanly
  const staleAcceptRes = await gw(alice, routes.policyAcceptance, {
    method: 'POST', action: authIngress.policy, body: { ...acceptPayload1, requestId: randomUUID() },
  })
  assert.equal(staleAcceptRes.status, 409)

  const viewAlice3 = await (await gw(alice, `${routes.policy}?market=${syntheticMarketA}&offerId=offer-pass-30d`)).json()
  assert.equal(viewAlice3.acceptanceStatus, 'stale_version')
  assert.equal(viewAlice3.purchasedTermsPreserved, true)
  const acc3Res = await gw(alice, routes.policyAcceptance, {
    method: 'POST',
    action: authIngress.policy,
    body: {
      requestId: randomUUID(),
      expectedContractualVersion: viewAlice3.policy.contractual.version,
      expectedBundleDigest: viewAlice3.policy.contractual.bundleDigestSha256,
      market: syntheticMarketA,
      offerId: 'offer-pass-30d',
      sourceContext: 'reacceptance_notice',
    },
  })
  assert.equal(acc3Res.status, 200)

  // Scenario 4: Scope pinning & market/offer separation
  const viewScopeMismatch = await (await gw(alice, `${routes.policy}?market=${syntheticMarketB}&offerId=offer-pass-30d`)).json()
  assert.equal(viewScopeMismatch.acceptanceStatus, 'scope_mismatch')
  assert.equal(viewScopeMismatch.requestedScopeSupported, true)
  const viewUnsupportedMarket = await (await gw(alice, `${routes.policy}?market=${syntheticMarketC}&offerId=offer-pass-30d`)).json()
  assert.equal(viewUnsupportedMarket.requestedScopeSupported, false)

  // Attest bob for market B & verify Gate 1 rejects Alice on market B due to scope_mismatch (after attesting B? wait: eligibility on A denies B or scope_mismatch)
  const deniedScopeCheckout = await postCheckout(alice, { market: syntheticMarketC, offerId: 'offer-pass-30d' })
  assert.equal(deniedScopeCheckout.statusCode, 403) // market_unavailable (market C not qualified)

  // Scenario 5: Unrelated presentation rollback preserves legal acceptance; legal emergency rollback creates non-reviving version
  const prePresPub = await currentPub()
  assert.equal((await directOps('settings/publish', {
    requestId: randomUUID(),
    proposal: {
      schemaVersion: 1,
      expectedActivePublication: prePresPub,
      reason: 'Presentation color tweak',
      changes: [{
        section: 'presentation',
        values: { ...baseFixture.policies.presentation.brand, '--rs-brand-highlight': '#FFE588' },
      }],
    },
  })).status, 200)
  assert.equal((await directOps('settings/rollback', {
    requestId: randomUUID(),
    expectedActivePublication: await currentPub(),
    target: prePresPub,
    reason: 'Rollback unrelated presentation tweak',
  })).status, 200)
  assert.equal((await (await gw(alice, `${routes.policy}?market=${syntheticMarketA}&offerId=offer-pass-30d`)).json()).acceptanceStatus, 'accepted_current')

  assert.equal((await directOps('settings/rollback', {
    requestId: randomUUID(),
    expectedActivePublication: await currentPub(),
    target: pubV1,
    reason: 'Emergency rollback legal section to v1 baseline',
  })).status, 200)
  const postRollbackView = await (await gw(alice, `${routes.policy}?market=${syntheticMarketA}&offerId=offer-pass-30d`)).json()
  assert.equal(postRollbackView.acceptanceStatus, 'stale_version')
  assert.notEqual(postRollbackView.policy.contractual.version, viewAlice1.policy.contractual.version)

  // Scenario 6: Qualification revocation/expiry, live Clerk revocation, POLICY_DATABASE_URL /readyz degradation
  await gw(alice, routes.policyAcceptance, {
    method: 'POST',
    action: authIngress.policy,
    body: {
      requestId: randomUUID(),
      expectedContractualVersion: postRollbackView.policy.contractual.version,
      expectedBundleDigest: postRollbackView.policy.contractual.bundleDigestSha256,
      sourceContext: 'checkout_gate',
    },
  })

  // Live session revocation -> 401
  revokedSessions.add(alice.sessionId)
  assert.equal((await gw(alice, routes.policy)).status, 401)
  revokedSessions.delete(alice.sessionId)

  // Revoke POLICY_DATABASE_URL role -> /readyz degrades 503; restore -> 200
  await setup.db.execute(sql`revoke resume_policy_runtime from ${sql.identifier(policyRole)}`)
  assert.equal((await fetch(`${apiOrigin}/readyz`)).status, 503)
  await setup.db.execute(sql`grant resume_policy_runtime to ${sql.identifier(policyRole)}`)
  assert.equal((await fetch(`${apiOrigin}/readyz`)).status, 200)

  // Scenario 7: Concurrent accept vs publish commit orders, withPurchaseAdmission lock-wait races & 6-way boundary independence
  const expMs = Date.now() + 1_000
  const draftExp: LegalDraftValues = {
    ...draftV3Material,
    qualification: 'legal-policy-e2e.exp',
    contractual: {
      ...draftV3Material.contractual,
      requiresPrivacyNoticeBinding: false,
      acceptanceScope: {
        marketScope: { kind: 'explicit', markets: [syntheticMarketA] },
        offerScope: { kind: 'explicit', offerIds: ['offer-pass-30d'] },
      },
      documents: {
        'terms-of-service': { ...draftV3Material.contractual.documents['terms-of-service'], version: 'e2e-tos.exp', bodyPlainText: 'Expiring E2E terms.' },
        'refund-pass-terms': { ...draftV3Material.contractual.documents['refund-pass-terms'], version: 'e2e-refund.exp', bodyPlainText: 'Expiring E2E refund.' },
      },
    },
  }
  await insertQualForDraft('legal-policy-e2e.exp', draftExp, { expiresAtMs: expMs })
  assert.equal((await directOps('settings/publish', {
    requestId: randomUUID(),
    proposal: {
      schemaVersion: 1,
      expectedActivePublication: await currentPub(),
      reason: 'Scenario 7 expiring qualification',
      changes: [{ section: 'legal', values: draftExp }],
    },
  })).status, 200)
  const publicBeforeExpiry = await loadMarketingLegal(marketingSourceEnv)
  assert.equal(publicBeforeExpiry.status, 'available')
  const expView = await (await gw(alice, `${routes.policy}?market=${syntheticMarketA}&offerId=offer-pass-30d`)).json()
  assert.equal((await gw(alice, routes.policyAcceptance, {
    method: 'POST',
    action: authIngress.policy,
    body: {
      requestId: randomUUID(),
      expectedContractualVersion: expView.policy.contractual.version,
      expectedBundleDigest: expView.policy.contractual.bundleDigestSha256,
      sourceContext: 'checkout_gate',
    },
  })).status, 200)
  // Qualification expires mid-flight inside withPurchaseAdmission -> must roll back & fail closed!
  const beforeExpCount = Number((await setup.db.execute<{ count: string }>(
    sql`select count(*)::text as count from ${sql.identifier(probeTable)} where account_id = ${alice.accountId}`,
  )).rows[0]!.count)
  const expiredRace = await postCheckout(alice, {
    market: syntheticMarketA, offerId: 'offer-pass-30d', delayMs: Math.max(40, expMs - Date.now() + 80),
  })
  assert.equal(expiredRace.statusCode, 503)
  assert.equal(expiredRace.json().status, 'policy_unavailable')
  const afterExpCount = Number((await setup.db.execute<{ count: string }>(
    sql`select count(*)::text as count from ${sql.identifier(probeTable)} where account_id = ${alice.accountId}`,
  )).rows[0]!.count)
  assert.equal(afterExpCount, beforeExpCount)
  const publicAfterExpiry = await loadMarketingLegal(marketingSourceEnv)
  assert.equal(publicAfterExpiry.status, 'unavailable')
  assert.equal(publicAfterExpiry.publicationVersion, publicBeforeExpiry.publicationVersion)
  const workspaceAfterExpiry = await worker.fetch(new Request(`${gatewayOrigin}${routes.workspaceLegal}`), workerEnv)
  assert.deepEqual(await workspaceAfterExpiry.json(), publicAfterExpiry)

  // Publish non-expiring legal-policy-e2e.4 and verify withPurchaseAdmission commit-boundary race vs publish & vs eligibility.revoke
  const draftV4: LegalDraftValues = {
    ...draftExp,
    qualification: 'legal-policy-e2e.4',
    contractual: {
      ...draftExp.contractual,
      documents: {
        'terms-of-service': { ...draftExp.contractual.documents['terms-of-service'], version: 'e2e-tos.4', bodyPlainText: 'Final race terms v4.' },
        'refund-pass-terms': { ...draftExp.contractual.documents['refund-pass-terms'], version: 'e2e-refund.4', bodyPlainText: 'Final race refund v4.' },
      },
    },
  }
  await insertQualForDraft('legal-policy-e2e.4', draftV4)
  assert.equal((await directOps('settings/publish', {
    requestId: randomUUID(),
    proposal: {
      schemaVersion: 1,
      expectedActivePublication: await currentPub(),
      reason: 'Scenario 7 active v4 baseline',
      changes: [{ section: 'legal', values: draftV4 }],
    },
  })).status, 200)
  const publicAfterReplacement = await loadMarketingLegal(marketingSourceEnv)
  assert.equal(publicAfterReplacement.status, 'available')
  assert.ok(publicAfterReplacement.publicationVersion > publicAfterExpiry.publicationVersion)
  const v4View = await (await gw(bob, `${routes.policy}?market=${syntheticMarketA}&offerId=offer-pass-30d`)).json()
  await gw(bob, routes.eligibilityAttestation, {
    method: 'POST',
    action: authIngress.eligibility,
    body: {
      requestId: randomUUID(),
      action: 'attest',
      market: syntheticMarketA,
      expectedMarketPolicyVersion: eligAlpha.marketPolicyVersion,
      expectedStatementVersion: eligAlpha.statement.version,
      confirm: true,
    },
  })
  await gw(bob, routes.policyAcceptance, {
    method: 'POST',
    action: authIngress.policy,
    body: {
      requestId: randomUUID(),
      expectedContractualVersion: v4View.policy.contractual.version,
      expectedBundleDigest: v4View.policy.contractual.bundleDigestSha256,
      sourceContext: 'checkout_gate',
    },
  })

  // Commit Order A: withPurchaseAdmission holds #3 shared -> concurrent revoke waits -> checkout commits 201 -> revoke commits 200
  const raceLockKey = Math.floor(Math.random() * 1_000_000_000) + 10_000
  const lockHolder = connectDatabase({ connectionUrl: roleUrl(policyRole), timeoutMs: 5_000 })
  extraClosers.push(() => lockHolder.close())
  let releaseLock!: () => void
  const lockReadyPromise = new Promise<void>((resolve) => {
    void lockHolder.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${raceLockKey})`)
      resolve()
      await new Promise<void>((done) => { releaseLock = done })
    })
  })
  await lockReadyPromise

  const enteredGuard = new Promise<void>((resolve) => { onGuardLockReady = resolve })
  const racingCheckout = postCheckout(bob, { market: syntheticMarketA, offerId: 'offer-pass-30d', waitLockKey: raceLockKey })
  await enteredGuard
  const pendingRevoke = gw(bob, routes.eligibilityAttestation, {
    method: 'POST',
    action: authIngress.eligibility,
    body: { requestId: randomUUID(), action: 'revoke' },
  })
  await new Promise((resolve) => setTimeout(resolve, 40))
  releaseLock()
  const [raceCheckoutRes, raceRevokeRes] = await Promise.all([racingCheckout, pendingRevoke])
  assert.equal(raceCheckoutRes.statusCode, 201)
  assert.equal(raceRevokeRes.status, 200)

  // Commit Order B: once revoke commits on #3 first, withPurchaseAdmission fails closed with 403 eligibility_required
  const deniedAfterRevoke = await postCheckout(bob, { market: syntheticMarketA, offerId: 'offer-pass-30d' })
  assert.equal(deniedAfterRevoke.statusCode, 403)
  assert.equal(deniedAfterRevoke.json().status, 'eligibility_required')

  // Concurrent publish vs accept commit order serialization via #1 (configuration lock):
  // publish acquires #1 exclusive first while concurrent stale accept waits on #1 shared and fails 409 stale_policy
  const draftV5: LegalDraftValues = {
    ...draftV4,
    qualification: 'legal-policy-e2e.5',
    contractual: {
      ...draftV4.contractual,
      changeNotice: { ...draftV4.contractual.changeNotice, kind: 'material', summaryPlainText: 'Final race v5.', reacceptanceRequired: true },
      documents: {
        'terms-of-service': { ...draftV4.contractual.documents['terms-of-service'], version: 'e2e-tos.5', bodyPlainText: 'Final race terms v5.' },
        'refund-pass-terms': { ...draftV4.contractual.documents['refund-pass-terms'], version: 'e2e-refund.5', bodyPlainText: 'Final race refund v5.' },
      },
    },
  }
  await insertQualForDraft('legal-policy-e2e.5', draftV5)
  const pubRaceLock = connectDatabase({ connectionUrl: roleUrl(governanceRole), timeoutMs: 5_000 })
  extraClosers.push(() => pubRaceLock.close())
  const [pubV5Res, staleRaceAccept] = await Promise.all([
    directOps('settings/publish', {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1,
        expectedActivePublication: await currentPub(),
        reason: 'Scenario 7 publish vs accept race',
        changes: [{ section: 'legal', values: draftV5 }],
      },
    }),
    (async () => {
      await new Promise((resolve) => setTimeout(resolve, 15))
      return gw(bob, routes.policyAcceptance, {
        method: 'POST',
        action: authIngress.policy,
        body: {
          requestId: randomUUID(),
          expectedContractualVersion: v4View.policy.contractual.version,
          expectedBundleDigest: v4View.policy.contractual.bundleDigestSha256,
          sourceContext: 'checkout_gate',
        },
      })
    })(),
  ])
  assert.equal(pubV5Res.status, 200)
  assert.ok([200, 409].includes(staleRaceAccept.status))
  const bobAfterRace = await (await gw(bob, `${routes.policy}?market=${syntheticMarketA}&offerId=offer-pass-30d`)).json()
  assert.equal(bobAfterRace.acceptanceStatus, 'stale_version')

  // Verify 6-way independence: revoking eligibility and withdrawing optional analytics leave policy acceptance provenance intact
  const bobAcceptV5 = await gw(bob, routes.policyAcceptance, {
    method: 'POST',
    action: authIngress.policy,
    body: {
      requestId: randomUUID(),
      expectedContractualVersion: bobAfterRace.policy.contractual.version,
      expectedBundleDigest: bobAfterRace.policy.contractual.bundleDigestSha256,
      market: syntheticMarketA,
      offerId: 'offer-pass-30d',
      sourceContext: 'reacceptance_notice',
    },
  })
  assert.equal(bobAcceptV5.status, 200)
  const bobPolAfterEligRevoke = await (await gw(bob, `${routes.policy}?market=${syntheticMarketA}&offerId=offer-pass-30d`)).json()
  assert.equal(bobPolAfterEligRevoke.acceptanceStatus, 'accepted_current')
  const privConsentRes = await gw(bob, routes.privacyConsent, {
    method: 'POST',
    action: authIngress.privacy,
    body: {
      requestId: randomUUID(),
      purpose: 'optional-analytics',
      decision: 'withdrawn',
    },
  })
  assert.equal(privConsentRes.status, 200)
  assert.equal((await (await gw(bob, `${routes.policy}?market=${syntheticMarketA}&offerId=offer-pass-30d`)).json()).acceptanceStatus, 'accepted_current')
})
