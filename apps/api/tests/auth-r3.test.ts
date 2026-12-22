import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { authIngress } from '@resume-studio/api-contract/auth'
import { createClerkVerifier } from '@resume-studio/auth'
import { routes } from '@resume-studio/config/routes'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { AuthRateLimited } from '@resume-studio/rate-limit'
import type { AuthLimiter } from '@resume-studio/rate-limit'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../../packages/auth/tests/fixtures.ts'
import { createApi } from '../src/app.ts'

test('R-3 auth handler blocks forged/expired tokens and ingress floods before reading published runtime DB', async (t) => {
  const baseSnapshot = verificationRuntimeFixture('test')
  const runtimeContext = verificationRuntimeContext(deployment)
  let publishedReads = 0
  let providerCalls = 0
  let preAuthLimited = false
  const observedBuckets: string[] = []

  const clerk = createClerkVerifier(deployment, async () => {
    providerCalls++
    return Response.json(providerSession({ created_at: Date.now() - 60_000 }))
  })
  const limiter: AuthLimiter = {
    async reserve(bucket) {
      observedBuckets.push(bucket)
      if (preAuthLimited && bucket.startsWith('preauth.')) throw new AuthRateLimited(6)
      return () => {}
    },
  }
  const accountId = randomUUID()
  const { app } = createApi(
    fixtureBindings,
    async () => {},
    {
      deployment,
      clerk,
      store: {
        async resolve() { return { status: 'verified' as const, accountId } },
        async provision() { return { status: 'verified' as const, accountId } },
      },
      limiter,
      runtimeContext,
      currentRuntime: () => { throw new Error('must use publishedRuntime') },
    },
    undefined,
    undefined,
    undefined,
    {
      publishedRuntime: async () => {
        publishedReads++
        return {
          presentation: baseSnapshot.policies.presentation,
          identity: {
            policy: { ...baseSnapshot.policies.identity.policy, clockSkewMs: 0 },
            restrictedEnrollment: true,
          },
        }
      },
    },
  )
  t.after(() => app.close())

  const callWithCookie = (cookieValue: string) => app.inject({
    method: 'GET',
    url: routes.authSession,
    headers: {
      [authIngress.gateway]: deployment.gatewaySecret,
      [authIngress.clientIp]: '127.0.0.1',
      origin: deployment.origin,
      'sec-fetch-site': 'same-origin',
      cookie: cookieValue,
    },
  })

  // 1. Missing cookie -> 401 with zero DB, limiter, or Clerk calls
  assert.equal((await callWithCookie('')).statusCode, 401)
  assert.equal(publishedReads, 0)
  assert.equal(providerCalls, 0)
  assert.equal(observedBuckets.length, 0)

  // 2. Forged signature -> preAuth runs, local RSA verify rejects BEFORE DB or Clerk lookup
  const valid = sessionToken()
  const parts = valid.split('.')
  const tampered = `${parts[0]}.${parts[1]}.${'A'.repeat(parts[2]!.length)}`
  const forgedRes = await callWithCookie(`__session=${tampered}`)
  assert.equal(forgedRes.statusCode, 401)
  assert.deepEqual(forgedRes.json(), { status: 'sign_in_required' })
  assert.equal(publishedReads, 0)
  assert.equal(providerCalls, 0)

  // 3. Template token (wrong header.cat) -> rejected BEFORE DB or Clerk lookup
  const templateJwt = sessionToken({}, { cat: 'template' })
  const templateRes = await callWithCookie(`__session=${templateJwt}`)
  assert.equal(templateRes.statusCode, 401)
  assert.equal(publishedReads, 0)
  assert.equal(providerCalls, 0)

  // 4. Token expired well past 5s max clock skew -> rejected BEFORE DB or Clerk lookup
  const nowSec = Math.floor(Date.now() / 1000)
  const staleJwt = sessionToken({ iat: nowSec - 120, nbf: nowSec - 120, exp: nowSec - 61 })
  const staleRes = await callWithCookie(`__session=${staleJwt}`)
  assert.equal(staleRes.statusCode, 401)
  assert.deepEqual(staleRes.json(), { status: 'session_expired' })
  assert.equal(publishedReads, 0)
  assert.equal(providerCalls, 0)

  // 5. Pre-auth IP rate limit rejects BEFORE local crypto, DB read, or Clerk API call
  preAuthLimited = true
  const rateRes = await callWithCookie(`__session=${valid}`)
  assert.equal(rateRes.statusCode, 429)
  assert.equal(rateRes.headers['retry-after'], '6')
  assert.equal(publishedReads, 0)
  assert.equal(providerCalls, 0)
  preAuthLimited = false

  // 6. Valid token within 5s grace window hits publishedRuntime and respects strict clockSkewMs: 0 -> 401 session_expired
  const justExpired = sessionToken({ iat: nowSec - 30, nbf: nowSec - 30, exp: nowSec - 2 })
  const boundaryRes = await callWithCookie(`__session=${justExpired}`)
  assert.equal(boundaryRes.statusCode, 401)
  assert.deepEqual(boundaryRes.json(), { status: 'session_expired' })
  assert.equal(publishedReads, 1)

  // 7. Genuine active session proceeds end-to-end
  const okRes = await callWithCookie(`__session=${valid}`)
  assert.equal(okRes.statusCode, 200)
  assert.equal(okRes.json().accountId, accountId)
  assert.equal(publishedReads, 2)
  assert.equal(providerCalls, 1)
  assert.ok(observedBuckets.includes('preauth.ingress'))
  assert.ok(observedBuckets.includes('ingress'))
})
