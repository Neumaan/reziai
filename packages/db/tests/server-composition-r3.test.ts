import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { authIngress } from '../../api-contract/src/auth.ts'
import { foundationPresentation } from '@resume-studio/config/presentation'
import { routes } from '@resume-studio/config/routes'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { DeploymentConfigError } from '@resume-studio/config/deployment'
import {
  eligibilityQualificationRecordFixture,
  syntheticMarketA,
  syntheticStatementTextA,
} from '../../config/tests/eligibility-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../config/tests/privacy-fixture.ts'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../auth/tests/fixtures.ts'
import { createConfiguredApiServer } from '../../../apps/api/src/runtime-server.ts'
import { forwardAuth } from '../../../apps/marketing/src/auth-gateway.ts'
import { loadMarketingPresentation } from '../../../apps/marketing/src/presentation.ts'
import { createWorkspaceWorker } from '../../../apps/web/worker.ts'
import { connectDatabase } from '../src/client.ts'
import { createPublicationGovernance } from '../src/governance.ts'
import { provisionGovernanceCommands } from './governance-command-fixture.ts'
import { migrateDatabase } from '../src/migrate.ts'
import { accounts, authIdentities } from '../src/schema.ts'
import { settings } from './settings.ts'

const context = (timeoutMs = 5_000) => ({ deadline: Date.now() + timeoutMs, signal: AbortSignal.timeout(timeoutMs) })

test('R-3 boots standalone multi-pool API server, Worker, and Gateway against isolated PostgreSQL 16 roles', async (t) => {
  await migrateDatabase(settings)
  const setup = connectDatabase(settings)
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const deploymentId = `local-srv-r3.${suffix}`
  const identityRole = `tr3_id_${suffix}`
  const governanceRole = `tr3_gov_${suffix}`
  const bootstrapRole = `tr3_boot_${suffix}`
  const privacyRole = `tr3_priv_${suffix}`
  const eligibilityRole = `tr3_elig_${suffix}`
  const policyRole = `tr3_pol_${suffix}`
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

  t.after(async () => {
    await Promise.allSettled(extraClosers.map((fn) => fn()))
    try {
      if (accountIds.length) {
        const ids = sql.join(accountIds.map((id) => sql`${id}::uuid`), sql`, `)
        await setup.db.execute(sql`delete from config_bootstrap_approvals where deployment_id = ${deploymentId}`)
        await setup.db.transaction(async (tx) => {
          await tx.execute(sql`alter table public.eligibility_events disable trigger eligibility_events_no_update_delete`)
          await tx.execute(sql`alter table public.consent_events disable trigger privacy_consent_no_update_delete`)
          try {
            await tx.execute(sql`delete from public.eligibility_events where account_id in (${ids})`)
            await tx.execute(sql`delete from public.consent_events where account_id in (${ids})`)
          } finally {
            await tx.execute(sql`alter table public.eligibility_events enable trigger eligibility_events_no_update_delete`)
            await tx.execute(sql`alter table public.consent_events enable trigger privacy_consent_no_update_delete`)
          }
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
      await setup.db.execute(sql`drop role if exists
        ${sql.identifier(policyRole)},
        ${sql.identifier(eligibilityRole)},
        ${sql.identifier(privacyRole)},
        ${sql.identifier(bootstrapRole)},
        ${sql.identifier(governanceRole)},
        ${sql.identifier(identityRole)}`)
    } finally {
      await setup.close()
    }
  })

  async function person(name: string) {
    const [account] = await setup.db.insert(accounts).values({}).returning({ id: accounts.id })
    const subject = `user_r3_${name}_${suffix}`
    await setup.db.insert(authIdentities).values({
      accountId: account.id, provider: 'clerk', issuer: deployment.issuer, subject,
    })
    accountIds.push(account.id)
    return {
      accountId: account.id,
      identity: { provider: 'clerk' as const, issuer: deployment.issuer, subject },
      sessionId: `sess_r3_${name}_${suffix}`,
    }
  }

  const [owner, alice] = await Promise.all([person('owner'), person('alice')])
  const usersBySession = new Map([owner, alice].map((u) => [u.sessionId, u]))
  const tokens = new Map([owner, alice].map((u) => [u.sessionId, sessionToken({ sub: u.identity.subject, sid: u.sessionId })]))

  const baseBindings = {
    ...fixtureBindings,
    DATABASE_URL: roleUrl(identityRole),
    GOVERNANCE_DATABASE_URL: roleUrl(governanceRole),
    ...commands.bindings,
    PRIVACY_DATABASE_URL: roleUrl(privacyRole),
    ELIGIBILITY_DATABASE_URL: roleUrl(eligibilityRole),
    POLICY_DATABASE_URL: roleUrl(policyRole),
    DEPLOYMENT_ID: deploymentId,
    DATABASE_POOL_MAX: '3',
    OUTBOX_POLL_INTERVAL_MS: '100',
  }

  // 1. Negative startup wiring checks: shared role username & missing governance URL fail closed without credential leak
  await assert.rejects(
    () => createConfiguredApiServer({
      ...baseBindings,
      GOVERNANCE_DATABASE_URL: roleUrl(identityRole),
    }, { listen: false, skipProviderBindingCheck: true }),
    (err: unknown) => err instanceof DeploymentConfigError && !err.message.includes('fixture-runtime'),
  )
  await assert.rejects(
    () => createConfiguredApiServer({
      ...baseBindings,
      GOVERNANCE_DATABASE_URL: undefined,
    }, { listen: false, skipProviderBindingCheck: true }),
    (err: unknown) => err instanceof DeploymentConfigError && err.message.includes('GOVERNANCE_DATABASE_URL'),
  )

  // 2. Boot real listening standalone server with 4 isolated PG pools
  let providerCalls = 0
  const server = await createConfiguredApiServer(baseBindings, {
    host: '127.0.0.1',
    port: 0,
    listen: true,
    skipProviderBindingCheck: true,
    limiter: { reserve: async () => () => {} },
    report: () => {},
    transport: async (url: RequestInfo | URL) => {
      providerCalls++
      const id = new URL(String(url)).pathname.split('/').at(-1)!
      return Response.json(providerSession({ id, user_id: usersBySession.get(id)?.identity.subject, created_at: Date.now() - 60_000 }))
    },
  })
  let closed = false
  extraClosers.push(async () => { if (!closed) await server.close() })

  const { port } = server.app.server.address() as AddressInfo
  const apiOrigin = `http://127.0.0.1:${port}`

  // Readyz passes across all 4 isolated roles before bootstrap
  const readyBefore = await fetch(`${apiOrigin}/readyz`)
  assert.equal(readyBefore.status, 200)
  assert.deepEqual(await readyBefore.json(), { status: 'ready' })

  // Before bootstrap, authenticated session request MUST fail closed (503, no fallback to static fixture)
  const preBootstrapSession = await fetch(`${apiOrigin}${routes.authSession}`, {
    headers: {
      [authIngress.gateway]: deployment.gatewaySecret,
      [authIngress.clientIp]: '127.0.0.1',
      origin: deployment.origin,
      'sec-fetch-site': 'same-origin',
      cookie: `__session=${tokens.get(alice.sessionId)}`,
    },
  })
  assert.equal(preBootstrapSession.status, 503)

  // Forged JWT rejected locally BEFORE Clerk API or account lookup
  const validToken = tokens.get(alice.sessionId)!
  const forged = `${validToken.split('.')[0]}.${validToken.split('.')[1]}.forged`
  const forgedRes = await fetch(`${apiOrigin}${routes.authSession}`, {
    headers: {
      [authIngress.gateway]: deployment.gatewaySecret,
      [authIngress.clientIp]: '127.0.0.1',
      origin: deployment.origin,
      'sec-fetch-site': 'same-origin',
      cookie: `__session=${forged}`,
    },
  })
  assert.equal(forgedRes.status, 401)
  assert.equal(providerCalls, 0)

  // Before bootstrap, Worker + Marketing SSR read seed projection safely from live API /api/presentation
  const worker = createWorkspaceWorker(fetch)
  const workerEnv = {
    APP_ENVIRONMENT: 'test',
    PUBLIC_ORIGIN: deployment.origin,
    AUTH_MODE: 'verification',
    CLERK_PUBLISHABLE_KEY: deployment.publishableKey,
    PRESENTATION_API_ORIGIN: apiOrigin,
    ASSETS: { fetch: async () => new Response('ok', { status: 200 }) },
  }
  const initialWorkerPres = await (await worker.fetch(new Request(`${deployment.origin}${routes.workspacePresentation}`), workerEnv)).json()
  assert.equal(initialWorkerPres.publicationVersion, 0)

  // 3. Explicit one-time bootstrap via dedicated bootstrap role + live publication via /api/ops
  const baseSnapshot = verificationRuntimeFixture('test')
  const runtimeContext = verificationRuntimeContext(deployment)
  const sections = ['identity', 'presentation', 'privacy', 'eligibility'] as const
  const governancePolicy = {
    schemaVersion: 1 as const,
    version: 'governance.r3.1',
    environment: 'test' as const,
    ownerRoles: ['founder'],
    roles: [{
      id: 'founder',
      kind: 'founder' as const,
      permissions: [
        { action: 'governance.policy.change' as const },
        { action: 'governance.history.read' as const },
        ...sections.flatMap((section) => ([
          { action: 'settings.validate' as const, section },
          { action: 'settings.publish' as const, section },
          { action: 'settings.rollback' as const, section },
          { action: 'settings.history.read' as const, section },
        ])),
      ],
    }],
  }
  const qualAlphaId = 'qual-alpha.r3'
  const qualAlpha = eligibilityQualificationRecordFixture({
    id: qualAlphaId,
    source: 'local-publication',
    markets: [{ code: syntheticMarketA, minimumAgeYears: 18, statementVersion: 'synthetic-stmt-a.1', statementText: syntheticStatementTextA }],
  })
  await setup.db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence) values
    ('test', ${deploymentId}, ${baseSnapshot.policies.identity.qualification},
      ${JSON.stringify({ ...runtimeContext.qualifications![0], source: 'local-publication' })}::jsonb),
    ('test', ${deploymentId}, 'privacy-controls.1', ${JSON.stringify({ ...privacyQualificationFixture('test'), source: 'local-publication' })}::jsonb),
    ('test', ${deploymentId}, ${qualAlphaId}, ${JSON.stringify(qualAlpha)}::jsonb)`)
  const founderRef = `founder-r3-${suffix}`
  await setup.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
    values ('test', ${deploymentId}, ${owner.accountId}, ${founderRef})`)

  const bootstrapPlan = {
    environment: 'test' as const,
    deploymentId,
    expectedActivePublication: null,
    requestId: randomUUID(),
    reason: 'R-3 standalone server composition bootstrap',
    ownerId: owner.accountId,
    runtime: {
      ...baseSnapshot,
      policies: { ...baseSnapshot.policies, governance: governancePolicy, privacy: privacyPolicyFixture('test') },
    },
    grants: [{ accountId: owner.accountId, roleId: 'founder', founderEvidence: founderRef }],
  }
  await setup.db.execute(sql`insert into config_bootstrap_approvals
    (environment, deployment_id, request_id, reference, approver_id, executor, expires_at, plan)
    values ('test', ${deploymentId}, ${bootstrapPlan.requestId}, ${bootstrapPlan.requestId}, ${owner.accountId},
      'local-deploy.1', now() + interval '10 minutes', ${JSON.stringify(bootstrapPlan)}::jsonb)`)

  const bootPool = connectDatabase({ connectionUrl: roleUrl(bootstrapRole), timeoutMs: 5000 })
  try {
    const admin = createPublicationGovernance(bootPool.db, {
      environment: 'test', issuer: deployment.issuer, deploymentId, runtimeContext,
    })
    await admin.bootstrap(context(), bootstrapPlan)
  } finally {
    await bootPool.close()
  }

  const { rows: pubRows } = await setup.db.execute<{ id: string; version: number }>(sql`
    select p.id, p.version from active_config_publications a
    join config_publications p on p.environment = 'test' and p.id = a.publication_id
    where a.environment = 'test'
  `)

  // Publish custom presentation highlight & eligibility through real HTTP API
  const publishRes = await fetch(`${apiOrigin}/api/ops/settings/publish`, {
    method: 'POST',
    headers: {
      [authIngress.gateway]: deployment.gatewaySecret,
      [authIngress.clientIp]: '127.0.0.1',
      origin: deployment.origin,
      'sec-fetch-site': 'same-origin',
      cookie: `__session=${tokens.get(owner.sessionId)}`,
      [authIngress.action]: authIngress.governance,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1,
        expectedActivePublication: { kind: 'published', publication: pubRows[0]! },
        reason: 'R-3 publish presentation + eligibility through standalone server',
        changes: [
          { section: 'presentation', values: { ...foundationPresentation.brand, '--rs-brand-highlight': '#FFDF94' } },
          {
            section: 'eligibility',
            values: {
              evidenceClass: 'self-attestation',
              defaultDecision: 'denied',
              markets: [{
                code: syntheticMarketA,
                minimumAgeYears: 18,
                statement: { version: 'synthetic-stmt-a.1', text: syntheticStatementTextA },
                qualification: qualAlphaId,
              }],
            },
          },
        ],
      },
    }),
  })
  assert.equal(publishRes.status, 200, await publishRes.text())

  // Drain outbox -> live API /api/presentation -> Worker /app/presentation & Marketing SSR
  await server.drainOutbox?.()
  const updatedWorkerPres = await (await worker.fetch(new Request(`${deployment.origin}${routes.workspacePresentation}`), workerEnv)).json()
  assert.ok(updatedWorkerPres.publicationVersion >= 2)
  assert.equal(updatedWorkerPres.presentation.brand['--rs-brand-highlight'], '#FFDF94')
  assert.equal('eligibility' in updatedWorkerPres, false)

  const marketingPres = await loadMarketingPresentation({
    APP_ENVIRONMENT: 'test',
    PUBLIC_ORIGIN: deployment.origin,
    PRESENTATION_API_ORIGIN: apiOrigin,
  }, fetch)
  assert.equal(marketingPres.publicationVersion, updatedWorkerPres.publicationVersion)
  assert.equal(marketingPres.presentation.brand['--rs-brand-highlight'], '#FFDF94')

  // 4. End-to-end Gateway -> Standalone Multi-Pool API -> Privacy + Eligibility + Session
  const gatewayBindings = {
    APP_ENVIRONMENT: 'test',
    PUBLIC_ORIGIN: deployment.origin,
    AUTH_MODE: 'verification',
    AUTH_API_ORIGIN: apiOrigin,
    AUTH_GATEWAY_SECRET: deployment.gatewaySecret,
  }
  const gw = (personObj: typeof alice, path: string, init: { method?: string; action?: string; body?: unknown } = {}) =>
    forwardAuth(
      new Request(`${deployment.origin}${path}`, {
        method: init.method ?? 'GET',
        headers: {
          origin: deployment.origin,
          'sec-fetch-site': 'same-origin',
          cookie: `__session=${tokens.get(personObj.sessionId)}`,
          ...(init.action ? { 'content-type': 'application/json', [authIngress.action]: init.action } : {}),
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      }),
      gatewayBindings,
      fetch,
    )

  const sessRes = await gw(alice, routes.authSession)
  assert.equal(sessRes.status, 200)
  assert.equal((await sessRes.json()).accountId, alice.accountId)

  const consentRes = await gw(alice, routes.privacyConsent, {
    method: 'POST',
    action: authIngress.privacy,
    body: {
      requestId: randomUUID(),
      purpose: 'optional-analytics',
      decision: 'granted',
      expectedPolicyVersion: privacyPolicyFixture('test').version,
    },
  })
  assert.equal(consentRes.status, 200)
  assert.equal((await consentRes.json()).decision, 'granted')

  const eligBefore = await (await gw(alice, routes.eligibility)).json()
  assert.equal(eligBefore.status, 'attestation_required')
  const marketA = eligBefore.markets[0]!

  const attestRes = await gw(alice, routes.eligibilityAttestation, {
    method: 'POST',
    action: authIngress.eligibility,
    body: {
      requestId: randomUUID(),
      action: 'attest',
      market: syntheticMarketA,
      expectedMarketPolicyVersion: marketA.marketPolicyVersion,
      expectedStatementVersion: marketA.statement.version,
      confirm: true,
    },
  })
  assert.equal(attestRes.status, 200)
  assert.equal((await attestRes.json()).decision, 'attested')

  const eligAfter = await (await gw(alice, routes.eligibility)).json()
  assert.equal(eligAfter.status, 'eligible')

  // 5. Revoking eligibility or policy role immediately degrades /readyz -> 503; restoring returns 200
  await setup.db.execute(sql`revoke resume_eligibility_runtime from ${sql.identifier(eligibilityRole)}`)
  assert.equal((await fetch(`${apiOrigin}/readyz`)).status, 503)
  await setup.db.execute(sql`grant resume_eligibility_runtime to ${sql.identifier(eligibilityRole)}`)
  assert.equal((await fetch(`${apiOrigin}/readyz`)).status, 200)

  await setup.db.execute(sql`revoke resume_policy_runtime from ${sql.identifier(policyRole)}`)
  assert.equal((await fetch(`${apiOrigin}/readyz`)).status, 503)
  await setup.db.execute(sql`grant resume_policy_runtime to ${sql.identifier(policyRole)}`)
  assert.equal((await fetch(`${apiOrigin}/readyz`)).status, 200)

  await setup.db.execute(sql`revoke usage on schema policy_access from resume_policy_runtime`)
  try {
    assert.equal((await fetch(`${apiOrigin}/readyz`)).status, 503)
  } finally {
    await setup.db.execute(sql`grant usage on schema policy_access to resume_policy_runtime`)
  }
  assert.equal((await fetch(`${apiOrigin}/readyz`)).status, 200)

  await setup.db.execute(sql`revoke execute on function policy_access.active_legal_snapshot(public.governance_environment, text) from resume_policy_runtime`)
  try {
    assert.equal((await fetch(`${apiOrigin}/readyz`)).status, 503)
  } finally {
    await setup.db.execute(sql`grant execute on function policy_access.active_legal_snapshot(public.governance_environment, text) to resume_policy_runtime`)
  }
  assert.equal((await fetch(`${apiOrigin}/readyz`)).status, 200)

  // Public /api/legal and protected /api/policy fail closed when no legal section is published yet
  const legalSeedRes = await fetch(`${apiOrigin}${routes.apiPublicLegal}`)
  assert.equal(legalSeedRes.status, 200)
  assert.equal(legalSeedRes.headers.get('cache-control'), 'no-store')
  assert.equal((await legalSeedRes.json()).projection.status, 'unavailable')
  const polUnavail = await gw(alice, `${routes.policy}?market=${syntheticMarketA}`)
  assert.equal(polUnavail.status, 200)
  assert.deepEqual(await polUnavail.json(), { status: 'unavailable' })

  // 6. Clean restart hydrates active presentation projection from active_config_publications immediately
  await server.close()
  closed = true

  const restarted = await createConfiguredApiServer(baseBindings, {
    host: '127.0.0.1',
    port: 0,
    listen: false,
    skipProviderBindingCheck: true,
    limiter: { reserve: async () => () => {} },
    report: () => {},
  })
  extraClosers.push(() => restarted.close())
  const snapRes = await restarted.app.inject({ method: 'GET', url: routes.apiPresentation })
  assert.equal(snapRes.statusCode, 200)
  assert.equal(snapRes.json().publicationVersion, updatedWorkerPres.publicationVersion)
  assert.equal(snapRes.json().projection.presentation.brand['--rs-brand-highlight'], '#FFDF94')
  const restartedLegal = await restarted.app.inject({ method: 'GET', url: routes.apiPublicLegal })
  assert.equal(restartedLegal.statusCode, 200)
  assert.equal(restartedLegal.json().projection.status, 'unavailable')
})
