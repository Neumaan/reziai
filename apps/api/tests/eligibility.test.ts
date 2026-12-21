import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { authIngress } from '@resume-studio/api-contract/auth'
import { createClerkVerifier } from '@resume-studio/auth'
import { AuthRateLimited } from '@resume-studio/rate-limit'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { routes } from '@resume-studio/config/routes'
import { EligibilityError } from '@resume-studio/db/eligibility'
import type { EligibilityView, EligibleAccountGrant } from '@resume-studio/db/eligibility'
import { PrivacyError } from '@resume-studio/db/privacy'
import type { EffectiveConsent } from '@resume-studio/db/privacy'
import {
  eligibilityPolicyFixture, eligibilityQualificationsFixture, syntheticMarketA, syntheticMarketB, syntheticStatementTextA,
  syntheticStatementTextB,
} from '../../../packages/config/tests/eligibility-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../../packages/config/tests/privacy-fixture.ts'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../../packages/auth/tests/fixtures.ts'
import { createApi } from '../src/app.ts'
import { eligibilityGuard } from '../src/eligibility.ts'

const baseFixture = verificationRuntimeFixture('test')
const privacyPolicy = privacyPolicyFixture('test')
const eligibilityPolicy = eligibilityPolicyFixture('test')
const runtimeFixture = {
  ...baseFixture,
  policies: { ...baseFixture.policies, privacy: privacyPolicy, eligibility: eligibilityPolicy },
}
const runtimeContext = {
  ...verificationRuntimeContext(deployment),
  privacyQualifications: [privacyQualificationFixture('test')],
  eligibilityQualifications: eligibilityQualificationsFixture('test'),
}
const accountId = 'baa57201-9fa7-4a90-8a7d-f9778154d91c'
const headers = {
  [authIngress.gateway]: deployment.gatewaySecret,
  [authIngress.clientIp]: '127.0.0.1',
  origin: deployment.origin,
  'sec-fetch-site': 'same-origin',
  cookie: `__session=${sessionToken()}`,
}
const eligibilityHeaders = { ...headers, [authIngress.action]: authIngress.eligibility, 'content-type': 'application/json' }
const consentHeaders = { ...headers, [authIngress.action]: authIngress.privacy, 'content-type': 'application/json' }

const marketA = eligibilityPolicy.markets[0]
const marketB = eligibilityPolicy.markets[1]

test('enforces eligibility API security, operation matrix, provenance, independent revoke, guard and telemetry', async (t) => {
  let active = true
  let accountStatus: 'verified' | 'setup_required' | 'access_denied' = 'verified'
  let policyState: 'available' | 'absent' | 'outage' | 'durable_invalid' | 'market_a_removed' = 'available'
  let consent: EffectiveConsent = { status: 'denied' }
  let attested: {
    market: string
    marketPolicyVersion: string
    statementVersion: string
    qualificationId: string
    publicationId: string
    attestedAt: string
  } | null = null
  const receipts = new Map<string, {
    digest: string
    receipt:
      | {
          status: 'recorded'
          decision: 'attested'
          market: string
          evidenceClass: 'self-attestation'
          marketPolicyVersion: string
          statementVersion: string
          recordedAt: string
        }
      | { status: 'recorded'; decision: 'revoked'; recordedAt: string }
  }>()
  const reports: Array<{
    outcome: string
    elapsedMs: number
    environment: string
    policyVersion?: string
    marketPolicyVersion?: string
    trace: string
  }> = []
  const reservedBuckets: string[] = []
  let readinessChecks = 0
  let protectedExecutions = 0

  const clerk = createClerkVerifier(deployment, async (url) => {
    if (new URL(String(url)).pathname === '/v1/environment') {
      return Response.json({ user_settings: { sign_up: { mode: 'restricted' } } })
    }
    return Response.json(providerSession({ status: active ? 'active' : 'revoked' }))
  })

  const projectedMarkets = () => {
    const activeList = policyState === 'market_a_removed' ? [marketB] : [marketA, marketB]
    return activeList.map((entry) => ({
      code: entry.code,
      marketPolicyVersion: entry.policyVersion,
      minimumAgeYears: entry.minimumAgeYears,
      statement: entry.statement,
    }))
  }

  const eligibilityStore = {
    environment: 'test' as const,
    issuer: deployment.issuer,
    deploymentId: 'local-eligibility.test',
    async checkReadiness() { readinessChecks++ },
    async read(actor: { accountId: string }): Promise<EligibilityView> {
      assert.equal(actor.accountId, accountId)
      if (policyState === 'absent' || policyState === 'durable_invalid') return { status: 'policy_unavailable' }
      if (policyState === 'outage') throw new EligibilityError('unavailable')
      const markets = projectedMarkets()
      if (!attested) return { status: 'attestation_required', markets }
      const match = markets.find(({ code }) => code === attested!.market)
      if (!match) return { status: 'market_unavailable', markets }
      if (match.marketPolicyVersion !== attested.marketPolicyVersion || match.statement.version !== attested.statementVersion) {
        return { status: 'attestation_required', markets }
      }
      return {
        status: 'eligible',
        market: attested.market,
        marketPolicyVersion: attested.marketPolicyVersion,
        evidenceClass: 'self-attestation',
        statementVersion: attested.statementVersion,
        attestedAt: attested.attestedAt,
      }
    },
    async attest(
      actor: { accountId: string },
      input: {
        requestId: string
        action: 'attest'
        market: string
        expectedMarketPolicyVersion: string
        expectedStatementVersion: string
      },
    ) {
      assert.equal(actor.accountId, accountId)
      const digest = `attest:${input.market}:${input.expectedMarketPolicyVersion}:${input.expectedStatementVersion}`
      const prior = receipts.get(input.requestId)
      if (prior) {
        if (prior.digest !== digest) throw new EligibilityError('idempotency_conflict')
        return prior.receipt
      }
      if (policyState === 'absent' || policyState === 'durable_invalid' || policyState === 'outage') {
        throw new EligibilityError('unavailable')
      }
      const match = projectedMarkets().find(({ code }) => code === input.market)
      if (!match) throw new EligibilityError('market_unavailable')
      if (match.marketPolicyVersion !== input.expectedMarketPolicyVersion ||
          match.statement.version !== input.expectedStatementVersion) {
        throw new EligibilityError('stale_policy')
      }
      const recordedAt = '2026-12-21T10:00:00.000Z'
      attested = {
        market: match.code,
        marketPolicyVersion: match.marketPolicyVersion,
        statementVersion: match.statement.version,
        qualificationId: match.code === marketA.code ? marketA.qualification : marketB.qualification,
        publicationId: randomUUID(),
        attestedAt: recordedAt,
      }
      const receipt = {
        status: 'recorded' as const,
        decision: 'attested' as const,
        market: match.code,
        evidenceClass: 'self-attestation' as const,
        marketPolicyVersion: match.marketPolicyVersion,
        statementVersion: match.statement.version,
        recordedAt,
      }
      receipts.set(input.requestId, { digest, receipt })
      return receipt
    },
    async revoke(actor: { accountId: string }, input: { requestId: string; action: 'revoke' }) {
      assert.equal(actor.accountId, accountId)
      const digest = 'revoke'
      const prior = receipts.get(input.requestId)
      if (prior) {
        if (prior.digest !== digest) throw new EligibilityError('idempotency_conflict')
        return prior.receipt
      }
      attested = null
      const receipt = { status: 'recorded' as const, decision: 'revoked' as const, recordedAt: '2026-12-21T10:05:00.000Z' }
      receipts.set(input.requestId, { digest, receipt })
      return receipt
    },
    async withEligibleAccount<T>(
      actor: { accountId: string },
      _ctx: unknown,
      run: (tx: never, grant: EligibleAccountGrant & { recheck: () => Promise<EligibleAccountGrant> }) => Promise<T>,
    ): Promise<T> {
      assert.equal(actor.accountId, accountId)
      if (policyState === 'outage' || policyState === 'absent') throw new EligibilityError('unavailable')
      if (policyState === 'durable_invalid') throw new EligibilityError('market_unavailable')
      if (!attested) throw new EligibilityError('eligibility_required')
      const markets = projectedMarkets()
      const match = markets.find(({ code }) => code === attested!.market)
      if (!match) throw new EligibilityError('market_unavailable')
      const grant: EligibleAccountGrant = {
        accountId,
        market: attested.market,
        marketPolicyVersion: attested.marketPolicyVersion,
        evidenceClass: 'self-attestation',
        statementVersion: attested.statementVersion,
        qualificationId: attested.qualificationId,
        publicationId: attested.publicationId,
        attestedAt: attested.attestedAt,
      }
      return run(undefined as never, { ...grant, recheck: async () => grant })
    },
  }

  const authDeps = {
    deployment,
    clerk,
    store: {
      resolve: async () => accountStatus === 'verified' ? { status: 'verified' as const, accountId } : { status: accountStatus },
      provision: async () => { assert.fail('eligibility routes must not provision') },
    },
    limiter: {
      reserve: async (bucket: string) => {
        reservedBuckets.push(bucket)
        return () => undefined
      },
    },
    runtimeContext,
    currentRuntime: () => runtimeFixture,
    report: (event: (typeof reports)[number]) => reports.push(event),
  }

  const { app } = createApi(
    fixtureBindings,
    async () => {},
    authDeps,
    undefined,
    {
      environment: 'test',
      issuer: deployment.issuer,
      deploymentId: 'local-privacy.test',
      async checkReadiness() {},
      async read() {
        return {
          status: 'available',
          policy: { version: privacyPolicy.version, notice: privacyPolicy.notice, purposes: privacyPolicy.purposes },
          consent,
        }
      },
      async grant() { throw new PrivacyError('unavailable') },
      async withdraw(_actor, input) {
        const recordedAt = '2026-12-21T10:02:00.000Z'
        consent = { status: 'withdrawn', recordedAt }
        return { status: 'recorded' as const, purpose: input.purpose, decision: 'withdrawn' as const, policyVersion: null, recordedAt }
      },
      async admit() { return { admitted: false, reason: 'unavailable' } },
    },
    eligibilityStore,
  )

  // Mount test-only probe using exported reusable server guard without modifying default app routes
  const ownResourceId = '11111111-1111-4111-8111-111111111111'
  const guard = eligibilityGuard(authDeps, eligibilityStore)
  app.get('/api/test-protected/:id', { exposeHeadRoute: false }, guard(async (request, reply, { grant }) => {
    protectedExecutions++
    const { id } = request.params as { id: string }
    if (id !== ownResourceId) return reply.code(404).send({ status: 'not_found' })
    return reply.send({ ok: true, market: grant.market, evidenceClass: grant.evidenceClass })
  }))
  app.post('/api/test-protected/:id', guard(async (request, reply, { grant }) => {
    protectedExecutions++
    const { id } = request.params as { id: string }
    if (id !== ownResourceId) return reply.code(404).send({ status: 'not_found' })
    const body = (request.body ?? {}) as { note?: string }
    return reply.send({ ok: true, note: body.note ?? null, market: grant.market })
  }))

  t.after(() => app.close())
  await app.ready()
  assert.equal(readinessChecks, 1)

  // Initial unattested state: protected probe closes with 403 eligibility_required; zero handler execution
  const deniedProbe = await app.inject({ method: 'GET', url: `/api/test-protected/${ownResourceId}`, headers })
  assert.equal(deniedProbe.statusCode, 403)
  assert.deepEqual(deniedProbe.json(), { status: 'eligibility_required' })
  assert.equal(protectedExecutions, 0)

  // GET /api/eligibility returns safe market projection without accountId/qualificationId/publicationId
  const initial = await app.inject({ method: 'GET', url: routes.eligibility, headers })
  assert.equal(initial.statusCode, 200)
  assert.equal(initial.headers['cache-control'], 'no-store')
  assert.equal(initial.headers['x-robots-tag'], 'noindex, nofollow')
  assert.equal(initial.headers['x-content-type-options'], 'nosniff')
  assert.match(initial.headers['content-security-policy'] as string, /frame-ancestors 'none'/)
  const initialBody = initial.json()
  assert.deepEqual(initialBody, {
    status: 'attestation_required',
    markets: [
      { code: marketA.code, marketPolicyVersion: marketA.policyVersion, minimumAgeYears: marketA.minimumAgeYears, statement: marketA.statement },
      { code: marketB.code, marketPolicyVersion: marketB.policyVersion, minimumAgeYears: marketB.minimumAgeYears, statement: marketB.statement },
    ],
  })
  assert.equal('accountId' in initialBody, false)
  assert.equal('publicationId' in initialBody, false)
  assert.ok(reservedBuckets.includes('eligibility.ingress'))
  assert.ok(reservedBuckets.includes('eligibility.account'))
  assert.equal(reservedBuckets.includes('provisioning'), false)

  // Method, CSRF, origin, gateway, content-type, body-size and strict body checks
  const validAttest = {
    requestId: randomUUID(),
    action: 'attest' as const,
    market: syntheticMarketA,
    expectedMarketPolicyVersion: marketA.policyVersion,
    expectedStatementVersion: marketA.statement.version,
    confirm: true as const,
  }
  assert.equal((await app.inject({ method: 'GET', url: routes.eligibility, headers: { ...headers, cookie: '' } })).statusCode, 401)
  assert.equal((await app.inject({ method: 'GET', url: routes.eligibility, headers: { ...headers, origin: 'https://evil.invalid' } })).statusCode, 403)
  assert.equal((await app.inject({ method: 'GET', url: routes.eligibility, headers: { ...headers, 'sec-fetch-site': 'cross-site' } })).statusCode, 403)
  assert.equal((await app.inject({ method: 'GET', url: routes.eligibility, headers: { ...headers, [authIngress.gateway]: 'wrong' } })).statusCode, 403)
  assert.equal((await app.inject({ method: 'POST', url: routes.eligibility, headers: eligibilityHeaders, payload: validAttest })).statusCode, 404)
  assert.equal((await app.inject({ method: 'GET', url: routes.eligibilityAttestation, headers })).statusCode, 404)
  assert.equal((await app.inject({ method: 'POST', url: '/api/checkout', headers: eligibilityHeaders, payload: {} })).statusCode, 404)
  assert.equal((await app.inject({ method: 'POST', url: routes.eligibilityAttestation, headers: { ...eligibilityHeaders, origin: 'https://evil.invalid' }, payload: validAttest })).statusCode, 403)
  assert.equal((await app.inject({ method: 'POST', url: routes.eligibilityAttestation, headers: { ...eligibilityHeaders, [authIngress.action]: authIngress.setup }, payload: validAttest })).statusCode, 403)
  assert.equal((await app.inject({ method: 'POST', url: routes.eligibilityAttestation, headers: { ...eligibilityHeaders, [authIngress.action]: authIngress.privacy }, payload: validAttest })).statusCode, 403)
  assert.equal((await app.inject({ method: 'POST', url: routes.eligibilityAttestation, headers: { ...eligibilityHeaders, 'content-type': 'text/plain' }, payload: JSON.stringify(validAttest) })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url: routes.eligibilityAttestation, headers: eligibilityHeaders, payload: '{"broken' })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url: routes.eligibilityAttestation, headers: eligibilityHeaders, payload: { ...validAttest, confirm: false } })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url: routes.eligibilityAttestation, headers: eligibilityHeaders, payload: { ...validAttest, evidenceClass: 'independently-verified' } })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url: routes.eligibilityAttestation, headers: eligibilityHeaders, payload: { ...validAttest, dob: '1990-01-01' } })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url: routes.eligibilityAttestation, headers: eligibilityHeaders, payload: { ...validAttest, accountId } })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url: routes.eligibilityAttestation, headers: eligibilityHeaders, payload: { ...validAttest, padding: 'x'.repeat(2000) } })).statusCode, 400)

  // Stale policy, unknown market, successful attest, idempotent replay, idempotency conflict
  const stale = await app.inject({
    method: 'POST', url: routes.eligibilityAttestation, headers: eligibilityHeaders,
    payload: { ...validAttest, expectedMarketPolicyVersion: 'elig-mkt-alpha.0' },
  })
  assert.equal(stale.statusCode, 409)
  assert.deepEqual(stale.json(), { status: 'stale_policy' })

  const unknownMarket = await app.inject({
    method: 'POST', url: routes.eligibilityAttestation, headers: eligibilityHeaders,
    payload: { ...validAttest, market: 'ZZ-UNKNOWN' },
  })
  assert.equal(unknownMarket.statusCode, 403)
  assert.deepEqual(unknownMarket.json(), { status: 'market_unavailable' })

  const okAttest = await app.inject({
    method: 'POST', url: routes.eligibilityAttestation, headers: eligibilityHeaders, payload: validAttest,
  })
  assert.equal(okAttest.statusCode, 200)
  assert.deepEqual(okAttest.json(), {
    status: 'recorded',
    decision: 'attested',
    market: syntheticMarketA,
    evidenceClass: 'self-attestation',
    marketPolicyVersion: marketA.policyVersion,
    statementVersion: marketA.statement.version,
    recordedAt: '2026-12-21T10:00:00.000Z',
  })

  const replay = await app.inject({
    method: 'POST', url: routes.eligibilityAttestation, headers: eligibilityHeaders, payload: validAttest,
  })
  assert.equal(replay.statusCode, 200)
  assert.deepEqual(replay.json(), okAttest.json())

  const conflict = await app.inject({
    method: 'POST', url: routes.eligibilityAttestation, headers: eligibilityHeaders,
    payload: { requestId: validAttest.requestId, action: 'revoke' },
  })
  assert.equal(conflict.statusCode, 409)
  assert.deepEqual(conflict.json(), { status: 'idempotency_conflict' })

  // Eligible protected probe succeeds and keeps foreign IDs 404
  const eligibleView = await app.inject({ method: 'GET', url: routes.eligibility, headers })
  assert.equal(eligibleView.statusCode, 200)
  assert.equal(eligibleView.json().status, 'eligible')

  const okProbe = await app.inject({ method: 'GET', url: `/api/test-protected/${ownResourceId}`, headers })
  assert.equal(okProbe.statusCode, 200)
  assert.deepEqual(okProbe.json(), { ok: true, market: syntheticMarketA, evidenceClass: 'self-attestation' })
  assert.equal((await app.inject({ method: 'GET', url: `/api/test-protected/${randomUUID()}`, headers })).statusCode, 404)

  // Protected mutation accepts custom domain JSON with authIngress.protected, rejects wrong CSRF action, and isolates rate buckets
  const bucketsBeforePost = reservedBuckets.length
  assert.equal((await app.inject({
    method: 'POST', url: `/api/test-protected/${ownResourceId}`, headers: eligibilityHeaders, payload: { note: 'wrong-action' },
  })).statusCode, 403)
  const okPostProbe = await app.inject({
    method: 'POST',
    url: `/api/test-protected/${ownResourceId}`,
    headers: { ...headers, [authIngress.action]: authIngress.protected, 'content-type': 'application/json' },
    payload: { note: 'domain-payload' },
  })
  assert.equal(okPostProbe.statusCode, 200)
  assert.deepEqual(okPostProbe.json(), { ok: true, note: 'domain-payload', market: syntheticMarketA })
  const bucketsForPost = reservedBuckets.slice(bucketsBeforePost)
  assert.ok(bucketsForPost.includes('ingress'))
  assert.ok(bucketsForPost.includes('account'))
  assert.equal(bucketsForPost.includes('eligibility.ingress'), false)
  assert.equal(bucketsForPost.includes('eligibility.account'), false)

  // Market removal vs outage vs durable qualification invalidation
  policyState = 'market_a_removed'
  const removedProbe = await app.inject({ method: 'GET', url: `/api/test-protected/${ownResourceId}`, headers })
  assert.equal(removedProbe.statusCode, 403)
  assert.deepEqual(removedProbe.json(), { status: 'market_unavailable' })

  policyState = 'durable_invalid'
  const durableProbe = await app.inject({ method: 'GET', url: `/api/test-protected/${ownResourceId}`, headers })
  assert.equal(durableProbe.statusCode, 403)
  assert.deepEqual(durableProbe.json(), { status: 'market_unavailable' })

  policyState = 'outage'
  const outageView = await app.inject({ method: 'GET', url: routes.eligibility, headers })
  assert.equal(outageView.statusCode, 503)
  assert.equal(outageView.json().status, 'eligibility_unavailable')
  assert.match(outageView.json().trace, /^[a-f\d-]{36}$/)

  const outageProbe = await app.inject({ method: 'GET', url: `/api/test-protected/${ownResourceId}`, headers })
  assert.equal(outageProbe.statusCode, 503)
  assert.equal(outageProbe.json().status, 'eligibility_unavailable')

  // Policy absent returns 200 policy_unavailable and still keeps session, privacy withdrawal and candidate revoke operable!
  policyState = 'absent'
  assert.equal((await app.inject({ method: 'GET', url: routes.eligibility, headers })).statusCode, 200)
  assert.deepEqual((await app.inject({ method: 'GET', url: routes.eligibility, headers })).json(), { status: 'policy_unavailable' })
  assert.equal((await app.inject({ method: 'GET', url: routes.authSession, headers })).statusCode, 200)
  assert.equal((await app.inject({
    method: 'POST', url: routes.privacyConsent, headers: consentHeaders,
    payload: { requestId: randomUUID(), purpose: 'optional-analytics', decision: 'withdrawn' },
  })).statusCode, 200)

  const revokeDuringUnavailable = await app.inject({
    method: 'POST', url: routes.eligibilityAttestation, headers: eligibilityHeaders,
    payload: { requestId: randomUUID(), action: 'revoke' },
  })
  assert.equal(revokeDuringUnavailable.statusCode, 200)
  assert.deepEqual(revokeDuringUnavailable.json(), {
    status: 'recorded', decision: 'revoked', recordedAt: '2026-12-21T10:05:00.000Z',
  })

  // Inactive / revoked accounts deny cleanly
  policyState = 'available'
  accountStatus = 'access_denied'
  assert.equal((await app.inject({ method: 'GET', url: routes.eligibility, headers })).statusCode, 403)
  accountStatus = 'setup_required'
  assert.equal((await app.inject({ method: 'GET', url: routes.eligibility, headers })).statusCode, 403)
  accountStatus = 'verified'
  active = false
  assert.equal((await app.inject({ method: 'GET', url: routes.eligibility, headers })).statusCode, 401)

  // Redacted telemetry checks: never log accountId, cookies, tokens, IPs, market codes or statement text
  assert.ok(reports.some((entry) => entry.marketPolicyVersion === marketA.policyVersion))
  const serialized = JSON.stringify(reports)
  assert.doesNotMatch(serialized, new RegExp(accountId))
  assert.doesNotMatch(serialized, new RegExp(`${syntheticMarketA}|${syntheticMarketB}|SYNTHETIC|__session|127\\.0\\.0\\.1`))
})

test('handles eligibility rate limits, abort deadlines and store outages without leaking driver strings', async (t) => {
  let limited = false
  let stall = false
  let driverFailure = false
  const clerk = createClerkVerifier(deployment, async () => Response.json(providerSession()))
  const { app } = createApi(
    fixtureBindings,
    async () => {},
    {
      deployment,
      clerk,
      store: {
        resolve: async () => ({ status: 'verified', accountId }),
        provision: async () => ({ status: 'verified', accountId }),
      },
      limiter: {
        reserve: async () => {
          if (limited) throw new AuthRateLimited(9)
          return () => undefined
        },
      },
      runtimeContext,
      currentRuntime: () => ({
        ...runtimeFixture,
        policies: {
          ...runtimeFixture.policies,
          identity: {
            ...runtimeFixture.policies.identity,
            policy: {
              ...runtimeFixture.policies.identity.policy,
              providerAttemptTimeoutMs: 250,
              authRequestDeadlineMs: 500,
            },
          },
        },
      }),
    },
    undefined,
    undefined,
    {
      environment: 'test',
      issuer: deployment.issuer,
      async checkReadiness() {},
      async read(_actor, context) {
        if (stall) await sleep(700, undefined, { signal: context.signal })
        if (driverFailure) throw new Error('postgres connection password=secret_driver_detail')
        return { status: 'policy_unavailable' }
      },
      async attest() { throw new Error('postgres connection password=secret_driver_detail') },
      async revoke() { throw new EligibilityError('unavailable') },
    },
  )
  t.after(() => app.close())

  limited = true
  const rate = await app.inject({ method: 'GET', url: routes.eligibility, headers })
  assert.equal(rate.statusCode, 429)
  assert.equal(rate.headers['retry-after'], '9')
  assert.deepEqual(rate.json(), { status: 'rate_limited' })

  limited = false
  stall = true
  const timedOut = await app.inject({ method: 'GET', url: routes.eligibility, headers })
  assert.equal(timedOut.statusCode, 503)
  assert.equal(timedOut.json().status, 'eligibility_unavailable')
  assert.match(timedOut.json().trace, /^[a-f\d-]{36}$/)

  stall = false
  driverFailure = true
  const failedRead = await app.inject({ method: 'GET', url: routes.eligibility, headers })
  assert.equal(failedRead.statusCode, 503)
  assert.doesNotMatch(failedRead.body, /secret_driver_detail|postgres/)

  const failedAttest = await app.inject({
    method: 'POST', url: routes.eligibilityAttestation, headers: eligibilityHeaders,
    payload: {
      requestId: randomUUID(),
      action: 'attest',
      market: syntheticMarketB,
      expectedMarketPolicyVersion: marketB.policyVersion,
      expectedStatementVersion: marketB.statement.version,
      confirm: true,
    },
  })
  assert.equal(failedAttest.statusCode, 503)
  assert.doesNotMatch(failedAttest.body, /secret_driver_detail|postgres/)
  assert.doesNotMatch(syntheticStatementTextA + syntheticStatementTextB, /<script/)
})
