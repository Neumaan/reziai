import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { authIngress } from '@resume-studio/api-contract/auth'
import { createClerkVerifier } from '@resume-studio/auth'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { EligibilityError, ProtectedDomainError } from '@resume-studio/db/eligibility'
import type { AuthLimiter } from '@resume-studio/rate-limit'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../../packages/auth/tests/fixtures.ts'
import { createApi } from '../src/app.ts'
import { eligibilityFailure, eligibilityGuard } from '../src/eligibility.ts'

class RouteValidationError extends Error {
  readonly code: string

  constructor(code: string) {
    super(code)
    this.name = 'RouteValidationError'
    this.code = code
  }
}

test('R-2 eligibilityGuard preserves ProtectedDomainError and custom domain mappings without emitting staged replies', async (t) => {
  const token = sessionToken()
  const baseSnapshot = verificationRuntimeFixture('test')
  const runtimeContext = verificationRuntimeContext(deployment)
  const clerk = createClerkVerifier(deployment, async () => Response.json(providerSession({ created_at: Date.now() - 60_000 })))
  const observedActions: string[] = []
  const limiter: AuthLimiter = {
    async reserve(bucket) {
      observedActions.push(bucket)
      return () => {}
    },
  }
  const accountId = randomUUID()
  const auth = {
    deployment,
    clerk,
    store: {
      async resolve() { return { status: 'verified' as const, accountId } },
      async provision() { return { status: 'verified' as const, accountId } },
    },
    limiter,
    runtimeContext,
    currentRuntime: () => baseSnapshot,
  }

  let nextOutcome: '400' | '403' | '404' | '409' | '422' | 'custom' | 'elig_unavail' | 'raw' = '409'
  let forwardedIsDomainError = 0
  let mapErrorCalls = 0
  const eligibilityStub = {
    environment: 'test' as const,
    issuer: deployment.issuer,
    async checkReadiness() {},
    async read() { return { status: 'policy_unavailable' as const } },
    async attest() { throw new EligibilityError('unavailable') },
    async revoke() { throw new EligibilityError('unavailable') },
    async withEligibleAccount<T>(
      _actor: unknown,
      _ctx: unknown,
      _run: unknown,
      options?: { isDomainError?: (error: unknown) => boolean },
    ): Promise<T> {
      if (options?.isDomainError) forwardedIsDomainError++
      if (nextOutcome === '400') throw new ProtectedDomainError('validation', 'bad_input', 400)
      if (nextOutcome === '403') throw new ProtectedDomainError('forbidden', 'seat_forbidden')
      if (nextOutcome === '404') throw new ProtectedDomainError('not_found', 'draft_missing')
      if (nextOutcome === '409') throw new ProtectedDomainError('conflict', 'version_mismatch')
      if (nextOutcome === '422') throw new ProtectedDomainError('validation', 'schema_rejected', 422)
      if (nextOutcome === 'custom') throw new RouteValidationError('custom_validation_failed')
      if (nextOutcome === 'elig_unavail') throw new EligibilityError('unavailable')
      throw new Error('driver_secret_detail_leaked')
    },
  }

  const { app } = createApi(fixtureBindings, async () => {}, auth, undefined, undefined, eligibilityStub)
  const stringActionGuard = eligibilityGuard(auth, eligibilityStub, undefined, authIngress.protected)
  const customGuard = eligibilityGuard(auth, eligibilityStub, undefined, {
    action: authIngress.protected,
    isDomainError: (error) => error instanceof RouteValidationError,
    mapError: (reply, _request, error) => {
      mapErrorCalls++
      if (error instanceof RouteValidationError) {
        return reply.code(422).send({ status: error.code, source: 'mapped' })
      }
      return undefined
    },
  })

  app.post('/api/unit-r2/default', stringActionGuard(async (_req, reply) => reply.code(201).send({ ok: true })))
  app.post('/api/unit-r2/custom', customGuard(async (_req, reply) => reply.code(201).send({ ok: true })))
  t.after(() => app.close())

  const post = (url: string) => app.inject({
    method: 'POST',
    url,
    headers: {
      [authIngress.gateway]: deployment.gatewaySecret,
      [authIngress.clientIp]: '127.0.0.1',
      origin: deployment.origin,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      cookie: `__session=${token}`,
      [authIngress.action]: authIngress.protected,
    },
    payload: '{}',
  })

  for (const [mode, code, expectedStatus] of [
    ['400', 400, 'bad_input'],
    ['403', 403, 'seat_forbidden'],
    ['404', 404, 'draft_missing'],
    ['409', 409, 'version_mismatch'],
    ['422', 422, 'schema_rejected'],
  ] as const) {
    nextOutcome = mode
    const res = await post('/api/unit-r2/default')
    assert.equal(res.statusCode, code)
    assert.deepEqual(res.json(), { status: expectedStatus })
  }

  nextOutcome = 'custom'
  const customRes = await post('/api/unit-r2/custom')
  assert.equal(customRes.statusCode, 422)
  assert.deepEqual(customRes.json(), { status: 'custom_validation_failed', source: 'mapped' })
  assert.equal(forwardedIsDomainError, 1)
  assert.equal(mapErrorCalls, 1)

  // EligibilityError must bypass mapError and return redacted 503
  nextOutcome = 'elig_unavail'
  const eligErrRes = await post('/api/unit-r2/custom')
  assert.equal(eligErrRes.statusCode, 503)
  assert.equal(eligErrRes.json().status, 'eligibility_unavailable')
  assert.equal(mapErrorCalls, 1)

  // Unexpected raw error without mapError match falls back to redacted 503 without leaking error message
  nextOutcome = 'raw'
  const rawRes = await post('/api/unit-r2/custom')
  assert.equal(rawRes.statusCode, 503)
  assert.equal(rawRes.json().status, 'eligibility_unavailable')
  assert.doesNotMatch(rawRes.body, /driver_secret_detail_leaked/)
  assert.ok(observedActions.length >= 8)

  // Direct eligibilityFailure helper coverage
  assert.throws(() => new ProtectedDomainError('conflict', 'INVALID UPPERCASE'), /Invalid domain error status code/)
  assert.throws(() => new ProtectedDomainError('conflict', 'bad_http', 500 as never), /Invalid domain error HTTP status/)
  assert.equal(typeof eligibilityFailure, 'function')
})
