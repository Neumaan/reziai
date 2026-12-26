import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { authIngress } from '../../api-contract/src/auth.ts'
import { foundationPresentation } from '@resume-studio/config/presentation'
import { routes } from '@resume-studio/config/routes'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import {
  eligibilityQualificationRecordFixture,
  syntheticMarketA,
  syntheticStatementTextA,
} from '../../config/tests/eligibility-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../config/tests/privacy-fixture.ts'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../auth/tests/fixtures.ts'
import { createConfiguredApiServer } from '../../../apps/api/src/runtime-server.ts'
import { connectDatabase } from '../src/client.ts'
import { createPublicationGovernance } from '../src/governance.ts'
import { provisionGovernanceCommands } from './governance-command-fixture.ts'
import { migrateDatabase } from '../src/migrate.ts'
import { accounts, authIdentities } from '../src/schema.ts'
import { settings } from './settings.ts'

const context = (timeoutMs = 5_000) => ({ deadline: Date.now() + timeoutMs, signal: AbortSignal.timeout(timeoutMs) })

// Post-remediation reproducible local benchmark. It records p50/p95/p99 diagnostics for isolated
// per-role pools, boot hydration/outbox drainage and protected authenticated requests against
// PostgreSQL 16. It defines no acceptance thresholds; hosted capacity/latency stays open.
test('R-1..R-4 local pool, hydration, outbox and protected-request benchmarks', async (t) => {
  await migrateDatabase(settings)
  const setup = connectDatabase(settings)
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const deploymentId = `local-bench-${suffix}`
  const identityRole = `tbn_id_${suffix}`
  const governanceRole = `tbn_gov_${suffix}`
  const bootstrapRole = `tbn_boot_${suffix}`
  const privacyRole = `tbn_priv_${suffix}`
  const eligibilityRole = `tbn_elig_${suffix}`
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

  t.after(async () => {
    await Promise.allSettled(extraClosers.map((fn) => fn()))
    try {
      if (accountIds.length) {
        const ids = sql.join(accountIds.map((id) => sql`${id}::uuid`), sql`, `)
        await setup.db.execute(sql`delete from config_bootstrap_approvals where deployment_id = ${deploymentId}`)
        await setup.db.transaction(async (tx) => {
          await tx.execute(sql`alter table public.consent_events disable trigger privacy_consent_no_update_delete`)
          await tx.execute(sql`alter table public.eligibility_events disable trigger eligibility_events_no_update_delete`)
          try {
            await tx.execute(sql`delete from public.eligibility_events where account_id in (${ids})`)
            await tx.execute(sql`delete from public.consent_events where account_id in (${ids})`)
          } finally {
            await tx.execute(sql`alter table public.consent_events enable trigger privacy_consent_no_update_delete`)
            await tx.execute(sql`alter table public.eligibility_events enable trigger eligibility_events_no_update_delete`)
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
    const subject = `user_bench_${name}_${suffix}`
    await setup.db.insert(authIdentities).values({
      accountId: account.id, provider: 'clerk', issuer: deployment.issuer, subject,
    })
    accountIds.push(account.id)
    return {
      accountId: account.id,
      identity: { provider: 'clerk' as const, issuer: deployment.issuer, subject },
      sessionId: `sess_bench_${name}_${suffix}`,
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
    DEPLOYMENT_ID: deploymentId,
    DATABASE_POOL_MAX: '3',
    OUTBOX_POLL_INTERVAL_MS: '60000',
  }

  const baseSnapshot = verificationRuntimeFixture('test')
  const runtimeContext = verificationRuntimeContext(deployment)
  const qualAlphaId = 'qual-alpha.bench'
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
  const founderRef = `founder-bench-${suffix}`
  await setup.db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
    values ('test', ${deploymentId}, ${owner.accountId}, ${founderRef})`)

  const governancePolicy = {
    schemaVersion: 1 as const,
    version: 'governance.bench.1',
    environment: 'test' as const,
    ownerRoles: ['founder'],
    roles: [{
      id: 'founder',
      kind: 'founder' as const,
      permissions: [
        { action: 'governance.policy.change' as const },
        { action: 'governance.history.read' as const },
        ...(['identity', 'presentation', 'privacy', 'eligibility'] as const).flatMap((section) => ([
          { action: 'settings.validate' as const, section },
          { action: 'settings.publish' as const, section },
          { action: 'settings.rollback' as const, section },
          { action: 'settings.history.read' as const, section },
        ])),
      ],
    }],
  }
  const bootstrapPlan = {
    environment: 'test' as const,
    deploymentId,
    expectedActivePublication: null,
    requestId: randomUUID(),
    reason: 'Local benchmark bootstrap',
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
      return Response.json(providerSession({
        id,
        user_id: usersBySession.get(id)?.identity.subject,
        created_at: Date.now() - 60_000,
      }))
    },
  })
  let closed = false
  extraClosers.push(async () => { if (!closed) await server.close() })
  const { port } = server.app.server.address() as AddressInfo
  const apiOrigin = `http://127.0.0.1:${port}`

  function headersFor(person: typeof owner, mutation?: { action: string }) {
    const headers: Record<string, string> = {
      [authIngress.gateway]: deployment.gatewaySecret,
      [authIngress.clientIp]: '127.0.0.1',
      origin: deployment.origin,
      'sec-fetch-site': 'same-origin',
      cookie: `__session=${tokens.get(person.sessionId)}`,
    }
    if (mutation) {
      headers['content-type'] = 'application/json'
      headers[authIngress.action] = mutation.action
    }
    return headers
  }

  async function api(person: typeof owner, path: string, init: { method?: string; action?: string; body?: unknown } = {}) {
    return fetch(`${apiOrigin}${path}`, {
      method: init.method ?? 'GET',
      headers: headersFor(person, init.action ? { action: init.action } : undefined),
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    })
  }

  async function activePublication() {
    const { rows } = await setup.db.execute<{ id: string; version: number }>(sql`
      select p.id, p.version from active_config_publications a
      join config_publications p on p.environment = 'test' and p.id = a.publication_id
      where a.environment = 'test'
    `)
    return rows[0]!
  }

  // Seed a published eligibility policy through the real governance HTTP surface.
  const seeded = await activePublication()
  const publishRes = await api(owner, '/api/ops/settings/publish', {
    method: 'POST',
    action: authIngress.governance,
    body: {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1,
        expectedActivePublication: { kind: 'published', publication: seeded },
        reason: 'Benchmark publish eligibility policy',
        changes: [{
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
        }],
      },
    },
  })
  assert.equal(publishRes.status, 200, await publishRes.text())

  // Attest the candidate once so protected reads/writes exercise eligible state.
  const before = await api(alice, routes.eligibility)
  assert.equal(before.status, 200)
  const awaiting = await before.json()
  assert.equal(awaiting.status, 'attestation_required')
  const market = awaiting.markets[0]!
  const initialAttest = await api(alice, routes.eligibilityAttestation, {
    method: 'POST',
    action: authIngress.eligibility,
    body: {
      requestId: randomUUID(),
      action: 'attest',
      market: syntheticMarketA,
      expectedMarketPolicyVersion: market.marketPolicyVersion,
      expectedStatementVersion: market.statement.version,
      confirm: true,
    },
  })
  if (initialAttest.status !== 200) assert.fail(`attestation failed: ${initialAttest.status} ${await initialAttest.text()}`)
  assert.equal((await initialAttest.json()).decision, 'attested')
  assert.equal((await (await api(alice, routes.eligibility)).json()).status, 'eligible')

  async function measure(label: string, count: number, concurrency: number, run: (index: number) => Promise<void>) {
    const durations: number[] = []
    for (let i = 0; i < count; i += concurrency) {
      await Promise.all(Array.from({ length: Math.min(concurrency, count - i) }, async (_, index) => {
        const start = performance.now()
        await run(i + index)
        durations.push(performance.now() - start)
      }))
    }
    durations.sort((a, b) => a - b)
    const percentile = (fraction: number) => Number(durations[Math.ceil(count * fraction) - 1].toFixed(2))
    t.diagnostic(JSON.stringify({
      label, count, concurrency,
      p50: percentile(0.50), p95: percentile(0.95), p99: percentile(0.99), max: percentile(1), unit: 'ms',
    }))
  }

  // 1. Multi-role readiness through the standalone runtime's four isolated pools.
  await measure('R-3 standalone /readyz across 4 isolated role pools', 50, 8, async () => {
    const res = await fetch(`${apiOrigin}/readyz`)
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { status: 'ready' })
  })

  // 2. Publish a presentation change and exercise single-flight concurrent outbox drainage.
  const beforePublish = await activePublication()
  const presPublish = await api(owner, '/api/ops/settings/publish', {
    method: 'POST',
    action: authIngress.governance,
    body: {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1,
        expectedActivePublication: { kind: 'published', publication: beforePublish },
        reason: 'Benchmark presentation refresh and single-flight drain',
        changes: [{ section: 'presentation', values: { ...foundationPresentation.brand, '--rs-brand-highlight': '#FFDF94' } }],
      },
    },
  })
  assert.equal(presPublish.status, 200, await presPublish.text())
  const published = await activePublication()
  assert.ok(published.version > beforePublish.version)

  await measure('R-3 single-flight 8 concurrent outbox drains after publication', 8, 8, async () => {
    await server.drainOutbox?.()
    assert.equal(server.readPresentationSnapshot?.()?.publicationVersion, published.version)
  })
  const { rows: outboxRows } = await setup.db.execute<{ state: string; attempts: number }>(sql`
    select state, attempts from outbox_events
    where environment = 'test' and aggregate_id = ${published.id}
  `)
  assert.equal(outboxRows.length, 1)
  assert.equal(outboxRows[0]!.state, 'delivered')
  assert.equal(Number(outboxRows[0]!.attempts), 1)
  const livePresentation = await (await fetch(`${apiOrigin}${routes.apiPresentation}`)).json()
  assert.equal(livePresentation.publicationVersion, published.version)

  // 3. Cold boot of the standalone 4-pool composition hydrates the published projection.
  await measure('R-3 standalone 4-pool boot hydration + initial drain', 5, 1, async () => {
    const booted = await createConfiguredApiServer(baseBindings, {
      listen: false,
      skipProviderBindingCheck: true,
      limiter: { reserve: async () => () => {} },
      report: () => {},
    })
    try {
      const snapshot = booted.readPresentationSnapshot?.()
      assert.ok(snapshot)
      assert.equal(snapshot.publicationVersion, published.version)
      assert.equal(snapshot.projection.presentation.brand['--rs-brand-highlight'], '#FFDF94')
    } finally {
      await booted.close()
    }
  })
  await measure('R-3 single-flight outbox drain with no pending events', 50, 1, async () => {
    await server.drainOutbox?.()
  })

  // 4. Protected authenticated requests through Fastify, isolated per-role pools and the pinned verifier.
  await measure('Protected GET /api/eligibility (eligible)', 100, 1, async () => {
    const res = await api(alice, routes.eligibility)
    assert.equal(res.status, 200)
    assert.equal((await res.json()).status, 'eligible')
  })
  await measure('Protected GET /api/eligibility contention', 64, 16, async () => {
    const res = await api(alice, routes.eligibility)
    assert.equal(res.status, 200)
    assert.equal((await res.json()).status, 'eligible')
  })
  await measure('Protected POST /api/eligibility/attestation revoke/attest cycle', 20, 1, async () => {
    const revoked = await api(alice, routes.eligibilityAttestation, {
      method: 'POST',
      action: authIngress.eligibility,
      body: { requestId: randomUUID(), action: 'revoke' },
    })
    assert.equal(revoked.status, 200)
    assert.equal((await revoked.json()).decision, 'revoked')
    const attested = await api(alice, routes.eligibilityAttestation, {
      method: 'POST',
      action: authIngress.eligibility,
      body: {
        requestId: randomUUID(),
        action: 'attest',
        market: syntheticMarketA,
        expectedMarketPolicyVersion: market.marketPolicyVersion,
        expectedStatementVersion: market.statement.version,
        confirm: true,
      },
    })
    assert.equal(attested.status, 200)
    assert.equal((await attested.json()).decision, 'attested')
  })
  await measure('Protected GET /api/privacy', 50, 1, async () => {
    const res = await api(alice, routes.privacy)
    assert.equal(res.status, 200)
  })
  await measure('Protected POST /api/privacy/consent grant/withdraw cycle', 20, 1, async () => {
    const granted = await api(alice, routes.privacyConsent, {
      method: 'POST',
      action: authIngress.privacy,
      body: {
        requestId: randomUUID(),
        purpose: 'optional-analytics',
        decision: 'granted',
        expectedPolicyVersion: privacyPolicyFixture('test').version,
      },
    })
    assert.equal(granted.status, 200)
    assert.equal((await granted.json()).decision, 'granted')
    const withdrawn = await api(alice, routes.privacyConsent, {
      method: 'POST',
      action: authIngress.privacy,
      body: { requestId: randomUUID(), purpose: 'optional-analytics', decision: 'withdrawn' },
    })
    assert.equal(withdrawn.status, 200)
    assert.equal((await withdrawn.json()).decision, 'withdrawn')
  })
  const providerCallsBeforeSession = providerCalls
  await measure('Protected GET /api/auth/session (identity pool + verified provider)', 50, 1, async () => {
    const res = await api(alice, routes.authSession)
    assert.equal(res.status, 200)
    assert.equal((await res.json()).accountId, alice.accountId)
  })
  assert.ok(providerCalls > providerCallsBeforeSession, 'session reads must verify provider state')
  await measure('Mixed protected requests across isolated pools contention', 48, 16, async (index) => {
    const res = index % 3 === 0
      ? await api(alice, routes.eligibility)
      : index % 3 === 1
        ? await api(alice, routes.privacy)
        : await api(alice, routes.authSession)
    assert.equal(res.status, 200)
  })

  await server.close()
  closed = true
})
