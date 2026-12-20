import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { authIngress } from '@resume-studio/api-contract/auth'
import { createClerkVerifier } from '@resume-studio/auth'
import { AuthRateLimited } from '@resume-studio/rate-limit'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { routes } from '@resume-studio/config/routes'
import { PrivacyError } from '@resume-studio/db/privacy'
import type { EffectiveConsent } from '@resume-studio/db/privacy'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../../packages/config/tests/privacy-fixture.ts'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../../packages/auth/tests/fixtures.ts'
import { createApi } from '../src/app.ts'

const baseFixture = verificationRuntimeFixture('test')
const privacyPolicy = privacyPolicyFixture('test')
const runtimeFixture = { ...baseFixture, policies: { ...baseFixture.policies, privacy: privacyPolicy } }
const runtimeContext = {
  ...verificationRuntimeContext(deployment),
  privacyQualifications: [privacyQualificationFixture('test')],
}
const accountId = 'baa57201-9fa7-4a90-8a7d-f9778154d91c'
const headers = {
  [authIngress.gateway]: deployment.gatewaySecret,
  [authIngress.clientIp]: '127.0.0.1',
  origin: deployment.origin,
  'sec-fetch-site': 'same-origin',
  cookie: `__session=${sessionToken()}`,
}
const consentHeaders = { ...headers, [authIngress.action]: authIngress.privacy, 'content-type': 'application/json' }

test('enforces privacy API auth, origin, CSRF, strict bodies, receipts, conflicts and redacted telemetry', async (t) => {
  let active = true
  let accountStatus: 'verified' | 'setup_required' | 'access_denied' = 'verified'
  let available = true
  let consent: EffectiveConsent = { status: 'denied' }
  const receipts = new Map<string, {
    digest: string
    receipt: { status: 'recorded'; purpose: 'optional-analytics'; decision: 'granted' | 'withdrawn'; policyVersion: string | null; recordedAt: string }
  }>()
  const reports: Array<{ outcome: string; elapsedMs: number; environment: string; policyVersion?: string; trace: string }> = []
  let readinessChecks = 0

  const clerk = createClerkVerifier(deployment, async (url) => {
    if (new URL(String(url)).pathname === '/v1/environment') {
      return Response.json({ user_settings: { sign_up: { mode: 'restricted' } } })
    }
    return Response.json(providerSession({ status: active ? 'active' : 'revoked' }))
  })

  const { app } = createApi(
    fixtureBindings,
    async () => {},
    {
      deployment,
      clerk,
      store: {
        resolve: async () => accountStatus === 'verified' ? { status: 'verified', accountId } : { status: accountStatus },
        provision: async () => { assert.fail('privacy routes must not provision') },
      },
      limiter: { reserve: async () => () => undefined },
      runtimeContext,
      currentRuntime: () => runtimeFixture,
      report: (event) => reports.push(event),
    },
    undefined,
    {
      environment: 'test',
      issuer: deployment.issuer,
      deploymentId: 'local-privacy.test',
      async checkReadiness() { readinessChecks++ },
      async read(actor) {
        assert.equal(actor.accountId, accountId)
        if (!available) return { status: 'unavailable' }
        return {
          status: 'available',
          policy: {
            version: privacyPolicy.version,
            notice: privacyPolicy.notice,
            purposes: privacyPolicy.purposes,
          },
          consent,
        }
      },
      async grant(actor, input) {
        assert.equal(actor.accountId, accountId)
        const digest = `grant:${input.expectedPolicyVersion}`
        const prior = receipts.get(input.requestId)
        if (prior) {
          if (prior.digest !== digest) throw new PrivacyError('idempotency_conflict')
          return prior.receipt
        }
        if (!available) throw new PrivacyError('unavailable')
        if (input.expectedPolicyVersion !== privacyPolicy.version) throw new PrivacyError('stale_policy')
        const recordedAt = '2026-12-20T10:00:00.000Z'
        consent = { status: 'granted', recordedAt }
        const receipt = {
          status: 'recorded' as const, purpose: 'optional-analytics' as const,
          decision: 'granted' as const, policyVersion: privacyPolicy.version, recordedAt,
        }
        receipts.set(input.requestId, { digest, receipt })
        return receipt
      },
      async withdraw(actor, input) {
        assert.equal(actor.accountId, accountId)
        const digest = 'withdrawn'
        const prior = receipts.get(input.requestId)
        if (prior) {
          if (prior.digest !== digest) throw new PrivacyError('idempotency_conflict')
          return prior.receipt
        }
        const recordedAt = '2026-12-20T10:01:00.000Z'
        consent = { status: 'withdrawn', recordedAt }
        const receipt = {
          status: 'recorded' as const, purpose: 'optional-analytics' as const,
          decision: 'withdrawn' as const, policyVersion: null, recordedAt,
        }
        receipts.set(input.requestId, { digest, receipt })
        return receipt
      },
      async admit() { return { admitted: false, reason: 'unavailable' } },
    },
  )
  t.after(() => app.close())
  await app.ready()
  assert.equal(readinessChecks, 1)

  const initial = await app.inject({ method: 'GET', url: routes.privacy, headers })
  assert.equal(initial.statusCode, 200)
  assert.equal(initial.headers['cache-control'], 'no-store')
  assert.equal(initial.headers['x-robots-tag'], 'noindex, nofollow')
  assert.equal(initial.headers['x-content-type-options'], 'nosniff')
  assert.match(initial.headers['content-security-policy'] as string, /frame-ancestors 'none'/)
  const initialBody = initial.json()
  assert.deepEqual(initialBody, {
    status: 'available',
    policy: {
      version: privacyPolicy.version,
      notice: privacyPolicy.notice,
      purposes: privacyPolicy.purposes,
    },
    consent: { status: 'denied' },
  })
  assert.equal('accountId' in initialBody, false)

  // Security & validation checks on GET and POST
  assert.equal((await app.inject({ method: 'GET', url: routes.privacy, headers: { ...headers, cookie: '' } })).statusCode, 401)
  assert.equal((await app.inject({ method: 'GET', url: routes.privacy, headers: { ...headers, origin: 'https://evil.invalid' } })).statusCode, 403)
  assert.equal((await app.inject({ method: 'GET', url: routes.privacy, headers: { ...headers, 'sec-fetch-site': 'cross-site' } })).statusCode, 403)
  assert.equal((await app.inject({ method: 'GET', url: routes.privacy, headers: { ...headers, [authIngress.gateway]: 'wrong' } })).statusCode, 403)

  const validGrant = { requestId: randomUUID(), purpose: 'optional-analytics', decision: 'granted', expectedPolicyVersion: privacyPolicy.version }
  assert.equal((await app.inject({ method: 'POST', url: routes.privacyConsent, headers: { ...consentHeaders, origin: 'https://evil.invalid' }, payload: validGrant })).statusCode, 403)
  assert.equal((await app.inject({ method: 'POST', url: routes.privacyConsent, headers: { ...consentHeaders, [authIngress.action]: authIngress.setup }, payload: validGrant })).statusCode, 403)
  assert.equal((await app.inject({ method: 'POST', url: routes.privacyConsent, headers: { ...consentHeaders, [authIngress.action]: authIngress.governance }, payload: validGrant })).statusCode, 403)
  assert.equal((await app.inject({ method: 'POST', url: routes.privacyConsent, headers: { ...consentHeaders, 'content-type': 'text/plain' }, payload: JSON.stringify(validGrant) })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url: routes.privacyConsent, headers: consentHeaders, payload: '{"broken' })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url: routes.privacyConsent, headers: consentHeaders, payload: { ...validGrant, purpose: 'hosted-ai' } })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url: routes.privacyConsent, headers: consentHeaders, payload: { ...validGrant, extra: true } })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url: routes.privacyConsent, headers: consentHeaders, payload: { requestId: validGrant.requestId, purpose: 'optional-analytics', decision: 'withdrawn', expectedPolicyVersion: privacyPolicy.version } })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url: routes.privacyConsent, headers: consentHeaders, payload: { ...validGrant, padding: 'x'.repeat(2000) } })).statusCode, 400)

  // Stale policy and grant + idempotent replay + conflict
  const stale = await app.inject({ method: 'POST', url: routes.privacyConsent, headers: consentHeaders, payload: { ...validGrant, expectedPolicyVersion: 'privacy.0' } })
  assert.equal(stale.statusCode, 409)
  assert.deepEqual(stale.json(), { status: 'stale_policy' })

  const granted = await app.inject({ method: 'POST', url: routes.privacyConsent, headers: consentHeaders, payload: validGrant })
  assert.equal(granted.statusCode, 200)
  assert.deepEqual(granted.json(), {
    status: 'recorded', purpose: 'optional-analytics', decision: 'granted',
    policyVersion: privacyPolicy.version, recordedAt: '2026-12-20T10:00:00.000Z',
  })
  const replay = await app.inject({ method: 'POST', url: routes.privacyConsent, headers: consentHeaders, payload: validGrant })
  assert.equal(replay.statusCode, 200)
  assert.deepEqual(replay.json(), granted.json())
  const conflict = await app.inject({ method: 'POST', url: routes.privacyConsent, headers: consentHeaders, payload: {
    requestId: validGrant.requestId, purpose: 'optional-analytics', decision: 'withdrawn',
  } })
  assert.equal(conflict.statusCode, 409)
  assert.deepEqual(conflict.json(), { status: 'idempotency_conflict' })

  // Unavailable policy blocks GET and grant, but withdrawal commits!
  available = false
  const unavailableView = await app.inject({ method: 'GET', url: routes.privacy, headers })
  assert.equal(unavailableView.statusCode, 503)
  assert.equal(unavailableView.json().status, 'unavailable')
  assert.match(unavailableView.json().trace, /^[a-f\d-]{36}$/)
  assert.equal((await app.inject({ method: 'GET', url: routes.authSession, headers })).statusCode, 200)

  const unavailableGrant = await app.inject({ method: 'POST', url: routes.privacyConsent, headers: consentHeaders, payload: {
    ...validGrant, requestId: randomUUID(),
  } })
  assert.equal(unavailableGrant.statusCode, 503)

  const withdrawWhileUnavailable = await app.inject({ method: 'POST', url: routes.privacyConsent, headers: consentHeaders, payload: {
    requestId: randomUUID(), purpose: 'optional-analytics', decision: 'withdrawn',
  } })
  assert.equal(withdrawWhileUnavailable.statusCode, 200)
  assert.deepEqual(withdrawWhileUnavailable.json(), {
    status: 'recorded', purpose: 'optional-analytics', decision: 'withdrawn',
    policyVersion: null, recordedAt: '2026-12-20T10:01:00.000Z',
  })

  // Revoked, blocked/erased and unprovisioned accounts fail closed
  available = true
  accountStatus = 'access_denied'
  assert.equal((await app.inject({ method: 'GET', url: routes.privacy, headers })).statusCode, 403)
  accountStatus = 'setup_required'
  assert.equal((await app.inject({ method: 'GET', url: routes.privacy, headers })).statusCode, 403)
  accountStatus = 'verified'
  active = false
  assert.equal((await app.inject({ method: 'GET', url: routes.privacy, headers })).statusCode, 401)

  // Redacted telemetry checks
  assert.ok(reports.length > 0)
  const serialized = JSON.stringify(reports)
  assert.doesNotMatch(serialized, new RegExp(accountId))
  assert.doesNotMatch(serialized, /SYNTHETIC|__session|127\.0\.0\.1|optional-analytics/)
})

test('handles privacy API rate limits, abort deadlines and store outages without driver leaks', async (t) => {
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
      limiter: { reserve: async () => {
        if (limited) throw new AuthRateLimited(7)
        return () => undefined
      } },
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
    {
      environment: 'test',
      issuer: deployment.issuer,
      deploymentId: 'local-privacy.test',
      async checkReadiness() {},
      async read(_actor, context) {
        if (stall) await sleep(700, undefined, { signal: context.signal })
        if (driverFailure) throw new Error('postgres connection password=secret_driver_detail')
        return { status: 'unavailable' }
      },
      async grant() { throw new Error('postgres connection password=secret_driver_detail') },
      async withdraw() { throw new PrivacyError('unavailable') },
      async admit() { return { admitted: false, reason: 'unavailable' } },
    },
  )
  t.after(() => app.close())

  limited = true
  const rate = await app.inject({ method: 'GET', url: routes.privacy, headers })
  assert.equal(rate.statusCode, 429)
  assert.equal(rate.headers['retry-after'], '7')
  assert.deepEqual(rate.json(), { status: 'rate_limited' })

  limited = false
  stall = true
  const timedOut = await app.inject({ method: 'GET', url: routes.privacy, headers })
  assert.equal(timedOut.statusCode, 503)
  assert.equal(timedOut.json().status, 'unavailable')
  assert.match(timedOut.json().trace, /^[a-f\d-]{36}$/)

  stall = false
  driverFailure = true
  const failedRead = await app.inject({ method: 'GET', url: routes.privacy, headers })
  assert.equal(failedRead.statusCode, 503)
  assert.doesNotMatch(failedRead.body, /secret_driver_detail|postgres/)

  const failedGrant = await app.inject({
    method: 'POST', url: routes.privacyConsent, headers: consentHeaders,
    payload: { requestId: randomUUID(), purpose: 'optional-analytics', decision: 'granted', expectedPolicyVersion: 'privacy.1' },
  })
  assert.equal(failedGrant.statusCode, 503)
  assert.doesNotMatch(failedGrant.body, /secret_driver_detail|postgres/)
})
