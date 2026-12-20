import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { authIngress } from '@resume-studio/api-contract/auth'
import { createClerkVerifier } from '@resume-studio/auth'
import { AuthRateLimited } from '@resume-studio/rate-limit'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { routes } from '@resume-studio/config/routes'
import { deployment, fixtureBindings, policy, providerSession, sessionToken } from '../../../packages/auth/tests/fixtures.ts'
import { createApi } from '../src/app.ts'

const fixture = verificationRuntimeFixture('test')
const runtimeContext = verificationRuntimeContext(deployment)

function runtimeWith(policyInput: unknown) {
  return { ...fixture, policies: { ...fixture.policies, identity: { ...fixture.policies.identity, policy: policyInput } } }
}

const accountId = 'baa57201-9fa7-4a90-8a7d-f9778154d91c'
const headers = {
  [authIngress.gateway]: deployment.gatewaySecret,
  [authIngress.clientIp]: '127.0.0.1',
  origin: deployment.origin,
  'sec-fetch-site': 'same-origin',
  cookie: `__session=${sessionToken()}`,
}
const setupHeaders = { ...headers, [authIngress.action]: authIngress.setup, 'content-type': 'application/json' }

test('performs read-only lookup and explicit setup, then verifies live revocation with the same token', async (t) => {
  let provisioned = false
  let active = true
  let inviteOnly = true
  let providerReads = 0
  let writes = 0
  const { app } = createApi(fixtureBindings, async () => {}, {
    deployment,
    clerk: createClerkVerifier(deployment, async (url) => {
      if (new URL(String(url)).pathname === '/v1/environment') {
        return Response.json({ user_settings: { sign_up: { mode: inviteOnly ? 'restricted' : 'public' } } })
      }
      providerReads++
      return Response.json(providerSession({ status: active ? 'active' : 'revoked' }))
    }),
    store: {
      resolve: async () => provisioned ? { status: 'verified', accountId } : { status: 'setup_required' },
      provision: async () => { writes++; provisioned = true; return { status: 'verified', accountId } },
    },
    limiter: { reserve: async () => () => undefined },
    runtimeContext, currentRuntime: () => fixture,
  })
  t.after(() => app.close())
  const session = () => app.inject({ method: 'GET', url: routes.authSession, headers })
  assert.deepEqual((await session()).json(), { status: 'setup_required', policyVersion: policy.version })
  assert.equal(writes, 0)
  const provision = (parameters: Record<string, string> = setupHeaders, payload = {}) => app.inject({
    method: 'POST', url: routes.authAccount, headers: parameters, payload,
  })
  assert.equal((await provision({ ...setupHeaders, origin: 'http://localhost:8788' })).statusCode, 403)
  assert.equal((await provision({ ...setupHeaders, [authIngress.action]: '' })).statusCode, 403)
  assert.equal((await provision(setupHeaders, { accountId })).statusCode, 400)
  assert.equal((await provision({ ...setupHeaders, [authIngress.gateway]: 'invalid' })).statusCode, 403)
  assert.equal(writes, 0)
  assert.equal(providerReads, 1)
  inviteOnly = false
  assert.equal((await provision()).json().status, 'enrollment_closed')
  assert.equal(writes, 0)
  inviteOnly = true
  assert.deepEqual((await provision()).json(), { status: 'verified', accountId, policyVersion: policy.version })
  assert.equal((await provision()).json().accountId, accountId)
  const verified = await session()
  assert.equal(verified.json().accountId, accountId)
  assert.equal(verified.headers['cache-control'], 'no-store')
  assert.equal(verified.headers['x-robots-tag'], 'noindex, nofollow')
  active = false
  const revoked = await session()
  assert.equal(revoked.statusCode, 401)
  assert.deepEqual(revoked.json(), { status: 'sign_in_required' })
  assert.equal(providerReads, 6)
})

test('fails closed for malformed current policy, rate exhaustion and provider timeouts', async (t) => {
  let current: unknown = { ...policy, secret: 'invalid' }
  let limited = false
  let providerCalls = 0
  const { app } = createApi(fixtureBindings, async () => {}, {
    deployment,
    clerk: createClerkVerifier(deployment, async (_url, { signal } = {}) => {
      providerCalls++
      await sleep(500, undefined, { signal: signal ?? undefined })
      return Response.json(providerSession())
    }),
    store: {
      resolve: async () => { throw new Error('must not read the account') },
      provision: async () => { throw new Error('must not create an account') },
    },
    limiter: { reserve: async () => {
      if (limited) throw new AuthRateLimited(4)
      return () => undefined
    } },
    runtimeContext, currentRuntime: () => runtimeWith(current),
  })
  t.after(() => app.close())
  const session = () => app.inject({ method: 'GET', url: routes.authSession, headers })
  assert.equal((await session()).statusCode, 503)
  current = undefined
  assert.equal((await session()).statusCode, 503)
  current = { ...policy, version: 'timeout-fixture', providerAttemptTimeoutMs: 250, authRequestDeadlineMs: 500 }
  limited = true
  const rate = await session()
  assert.equal(rate.statusCode, 429)
  assert.equal(rate.headers['retry-after'], '4')
  assert.equal(providerCalls, 0)
  limited = false
  const timedOut = await session()
  assert.equal(timedOut.statusCode, 503)
  assert.equal(providerCalls, 1)
  assert.match(timedOut.json().trace, /^[a-f\d-]{36}$/)
  assert.equal(timedOut.json().status, 'unavailable')
})

test('applies a changed validated policy to the same session and closes provisioning independent of sign-in', async (t) => {
  let current = policy
  const { app } = createApi(fixtureBindings, async () => {}, {
    deployment,
    clerk: createClerkVerifier(deployment, async () => Response.json(providerSession())),
    store: {
      resolve: async () => ({ status: 'verified', accountId }),
      provision: async () => { assert.fail('closed enrollment must not write'); return { status: 'setup_required' } },
    },
    limiter: { reserve: async () => () => undefined },
    runtimeContext, currentRuntime: () => runtimeWith(current),
  })
  t.after(() => app.close())
  const read = () => app.inject({ method: 'GET', url: routes.authSession, headers })
  assert.equal((await read()).json().policyVersion, policy.version)
  current = { ...policy, version: 'restricted-cap.2', maxSessionAgeMs: 60_000 }
  assert.equal((await read()).json().status, 'session_expired')
  current = { ...policy, version: 'enrollment-closed.3', enrollment: 'closed' }
  assert.equal((await read()).json().policyVersion, current.version)
  const attempt = await app.inject({ method: 'POST', url: routes.authAccount, headers: setupHeaders, payload: {} })
  assert.equal(attempt.statusCode, 403)
  assert.equal(attempt.json().status, 'enrollment_closed')
})

test('rejects exact expiry and lost configuration eligibility through the normal session route', async (t) => {
  let current: unknown = fixture
  let providerReads = 0
  const { app } = createApi(fixtureBindings, async () => {}, {
    deployment,
    clerk: createClerkVerifier(deployment, async () => {
      providerReads++
      return Response.json(providerSession())
    }),
    store: {
      resolve: async () => ({ status: 'verified', accountId }),
      provision: async () => { assert.fail('no setup expected') },
    },
    limiter: { reserve: async () => () => undefined },
    runtimeContext, currentRuntime: async () => current,
  })
  t.after(() => app.close())
  const now = Math.floor(Date.now() / 1000)
  const expired = await app.inject({ url: routes.authSession, headers: {
    ...headers, cookie: `__session=${sessionToken({ iat: now - 30, nbf: now - 30, exp: now })}`,
  } })
  assert.equal(expired.statusCode, 401)
  assert.equal(expired.json().status, 'session_expired')
  assert.equal(providerReads, 0)
  const session = () => app.inject({ url: routes.authSession, headers })
  assert.equal((await session()).statusCode, 200)
  current = { ...fixture, policies: { ...fixture.policies, identity: { ...fixture.policies.identity,
    qualification: 'unqualified-profile.2',
  } } }
  assert.equal((await session()).statusCode, 503)
  assert.equal(providerReads, 1)
  assert.equal((await app.inject({ method: 'POST', url: '/api/config/publish', headers: setupHeaders, payload: {} })).statusCode, 404)
})
