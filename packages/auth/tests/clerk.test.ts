import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createClerkClient, verifyToken } from '@clerk/backend'
import { readServerAuthDeployment } from '@resume-studio/config/deployment'
import { createClerkVerifier } from '../src/clerk.ts'
import { deployment, fixtureBindings, fixtureJwk, policy, providerSession, sessionToken } from './fixtures.ts'

const attempt = new AbortController().signal
const inline = <T>(get: (signal: AbortSignal) => Promise<T>) => get(attempt)

test('uses the pinned Clerk verifier and rejects template tokens and expiration within SDK grace', async () => {
  let calls = 0
  const clerk = createClerkVerifier(deployment, async () => {
    calls++
    return Response.json(providerSession())
  })
  const template = sessionToken({}, { cat: 'cl_B7d4PD222AAA' })
  const options = {
    jwtKey: [...deployment.jwtKeys], clockSkewInMs: policy.clockSkewMs,
    issuer: deployment.issuer, authorizedParties: [deployment.origin], audience: deployment.audience,
  }
  const now = Math.floor(Date.now() / 1000)
  const outsideSkew = now + Math.ceil(policy.clockSkewMs / 1000) + 15
  const expired = sessionToken({ exp: now - 1, iat: now - 61, nbf: now - 61 })
  assert.ok((await verifyToken(template, options)).sub)
  assert.ok((await verifyToken(expired, options)).sub)
  assert.deepEqual(await clerk.verify(template, policy, attempt, inline), { status: 'sign_in_required' })
  assert.deepEqual(await clerk.verify(expired, policy, attempt, inline), { status: 'session_expired' })
  for (const token of [
    sessionToken({ iss: 'https://other.clerk.accounts.dev' }),
    sessionToken({ aud: 'wrong' }),
    sessionToken({ azp: 'http://localhost:8788' }),
    sessionToken({ azp: undefined }),
    sessionToken({ sid: undefined }),
    sessionToken({ nbf: undefined }),
    sessionToken({ sts: 'pending' }),
    sessionToken({ act: { sub: 'user_other' } }),
    sessionToken({ nbf: outsideSkew, exp: now + 50 }),
    sessionToken({ exp: now + 180 }),
    sessionToken({}, { typ: 'at+jwt', cat: undefined }),
    sessionToken({}, { cat: undefined }),
    sessionToken().replace(/\.[^.]+$/, '.AAAA'),
  ]) {
    assert.equal((await clerk.verify(token, policy, attempt, inline)).status, 'sign_in_required')
  }
  assert.equal(calls, 0)
  assert.equal((await clerk.verify(sessionToken(), policy, attempt, inline)).status, 'verified')
  assert.equal(calls, 1)
})

test('fetches live status on each request and applies tighter absolute and idle caps to existing sessions', async () => {
  let session = providerSession()
  const calls: string[] = []
  const clerk = createClerkVerifier(deployment, async (url, options) => {
    assert.equal(String(url), 'https://api.clerk.com/v1/sessions/sess_fixtureA')
    assert.equal(options?.cache, 'no-store')
    calls.push(String(url))
    return Response.json(session)
  })
  const token = sessionToken()
  assert.equal((await clerk.verify(token, policy, attempt, inline)).status, 'verified')
  assert.equal((await clerk.verify(token, { ...policy, maxSessionAgeMs: 60_000 }, attempt, inline)).status, 'session_expired')
  assert.equal((await clerk.verify(token, { ...policy, maxProviderIdleMs: 10_000 }, attempt, inline)).status, 'session_expired')
  for (const value of [
    { status: 'revoked' }, { status: 'pending' }, { user_id: 'user_other' }, { id: 'sess_other' },
  ]) {
    session = providerSession(value)
    assert.equal((await clerk.verify(token, policy, attempt, inline)).status, 'sign_in_required')
  }
  session = providerSession({ abandon_at: Date.now() - 1 })
  assert.equal((await clerk.verify(token, policy, attempt, inline)).status, 'session_expired')
  assert.equal(calls.length, 8)

  session = providerSession({ created_at: 1234 })
  await assert.rejects(clerk.verify(token, policy, attempt, inline), /unavailable/)
})

test('compares pinned signing keys against both provider endpoints and requires invite-only enrollment', async () => {
  const seen: string[] = []
  const clerk = createClerkVerifier(deployment, async (url, init) => {
    seen.push(String(url))
    if (String(url).startsWith('https://api.clerk.com')) {
      assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${deployment.secretKey}`)
    } else {
      assert.equal(new Headers(init?.headers).has('Authorization'), false)
    }
    return new URL(String(url)).pathname === '/v1/environment' ?
      Response.json({ user_settings: { sign_up: { mode: 'restricted' } } }) :
      Response.json({ keys: [fixtureJwk] })
  })
  await clerk.verifyBinding(policy)
  assert.deepEqual(seen, [
    'https://verification.clerk.accounts.dev/.well-known/jwks.json', 'https://api.clerk.com/v1/jwks',
    'https://verification.clerk.accounts.dev/v1/environment',
  ])
  const mismatched = createClerkVerifier(deployment, async () => Response.json({ keys: [] }))
  await assert.rejects(mismatched.verifyBinding(policy), /could not be verified/)
  const open = createClerkVerifier(deployment, async (url) => new URL(String(url)).pathname === '/v1/environment' ?
    Response.json({ user_settings: { sign_up: { mode: 'public' } } }) : Response.json({ keys: [fixtureJwk] }))
  await assert.rejects(open.verifyBinding(policy), /invite-only enrollment/)
})

test('uses one explicitly allowed retry only for transient provider failure', async () => {
  let status = 502
  let calls = 0
  const clerk = createClerkVerifier(deployment, async () => {
    calls++
    return status === 200 ? Response.json(providerSession()) : new Response(null, { status })
  })
  const token = sessionToken()
  await assert.rejects(clerk.verify(token, policy, attempt, inline), /unavailable/)
  assert.equal(calls, 1)
  const retry = { ...policy, retry: { maxRetries: 1, backoffMs: 1 } }
  await assert.rejects(clerk.verify(token, retry, attempt, inline), /unavailable/)
  assert.equal(calls, 3)
  status = 429
  await assert.rejects(clerk.verify(token, retry, attempt, inline), /unavailable/)
  assert.equal(calls, 4)
  status = 200
  assert.equal((await clerk.verify(token, policy, attempt, inline)).status, 'verified')
})

test('matches the pinned SDK session resource and preserves the provider transport boundary', async (t) => {
  const record = providerSession()
  const provider = createServer((request, response) => {
    assert.equal(request.url, '/v1/sessions/sess_fixtureA')
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(record))
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  t.after(() => provider.close())
  const address = provider.address()
  if (!address || typeof address === 'string') assert.fail('loopback provider address')
  const client = createClerkClient({
    apiUrl: `http://127.0.0.1:${address.port}`, secretKey: deployment.secretKey, telemetry: { disabled: true },
  })
  const session = await client.sessions.getSession('sess_fixtureA')
  assert.equal(session.userId, record.user_id)
  assert.equal(session.status, record.status)
  assert.equal(session.expireAt, record.expire_at)
  assert.equal(session.abandonAt, record.abandon_at)
  assert.equal(session.lastActiveAt, record.last_active_at)
})

test('uses an injected clock for exact token, session and idle boundaries without wall-clock waits', async () => {
  const wallSec = Math.floor(Date.now() / 1000)
  const baseSec = wallSec - 1
  const expSec = baseSec + 58
  const expMs = expSec * 1000
  const token = sessionToken({ iat: baseSec - 2, nbf: baseSec - 2, exp: expSec })
  let now = baseSec * 1000 + 500
  let session = providerSession({
    created_at: now - 10_000, last_active_at: now - 5_000,
    expire_at: expMs + 60_000, abandon_at: expMs + 60_000,
  })
  let providerCalls = 0
  const clerk = createClerkVerifier(deployment, async () => {
    providerCalls++
    return Response.json(session)
  }, { now: () => now })

  now = expMs - 1
  assert.equal((await clerk.verify(token, policy, attempt, inline)).status, 'verified')
  now = expMs
  assert.deepEqual(await clerk.verify(token, policy, attempt, inline), { status: 'session_expired' })

  now = baseSec * 1000 + 500
  const capped = { ...policy, maxSessionAgeMs: 30_000, maxProviderIdleMs: 12_000 }
  const created = now - 10_000
  session = providerSession({
    created_at: created, last_active_at: created + 29_000,
    expire_at: expMs + 60_000, abandon_at: expMs + 60_000,
  })
  const absoluteExpiry = created + capped.maxSessionAgeMs
  now = absoluteExpiry - 1
  assert.equal((await clerk.verify(token, capped, attempt, inline)).status, 'verified')
  now = absoluteExpiry
  assert.deepEqual(await clerk.verify(token, capped, attempt, inline), { status: 'session_expired' })
  const activeAt = created + 15_000
  session = providerSession({
    created_at: created, last_active_at: activeAt,
    expire_at: expMs + 60_000, abandon_at: expMs + 60_000,
  })
  const idleExpiry = activeAt + capped.maxProviderIdleMs!
  assert.ok(idleExpiry < absoluteExpiry)
  now = idleExpiry - 1
  assert.equal((await clerk.verify(token, capped, attempt, inline)).status, 'verified')
  now = idleExpiry
  assert.deepEqual(await clerk.verify(token, capped, attempt, inline), { status: 'session_expired' })

  now = baseSec * 1000 + 500
  session = providerSession({
    created_at: now - 10_000, last_active_at: now + policy.clockSkewMs,
    expire_at: expMs + 60_000, abandon_at: expMs + 60_000,
  })
  assert.equal((await clerk.verify(token, policy, attempt, inline)).status, 'verified')
  session = providerSession({
    created_at: now - 10_000, last_active_at: now + policy.clockSkewMs + 1,
    expire_at: expMs + 60_000, abandon_at: expMs + 60_000,
  })
  assert.deepEqual(await clerk.verify(token, policy, attempt, inline), { status: 'sign_in_required' })
  assert.equal(providerCalls, 7)
})

test('stops the single allowed retry when the injected clock passes exact token expiry', async () => {
  const wallSec = Math.floor(Date.now() / 1000)
  const baseSec = wallSec - 1
  const expSec = baseSec + 58
  const token = sessionToken({ iat: baseSec - 2, nbf: baseSec - 2, exp: expSec })
  let now = baseSec * 1000 + 500
  let calls = 0
  let waits = 0
  const clerk = createClerkVerifier(deployment, async () => {
    calls++
    return new Response(null, { status: 503 })
  }, {
    now: () => now,
    wait: async (milliseconds) => {
      waits++
      assert.equal(milliseconds, 100)
      now = expSec * 1000
    },
  })
  const retry = { ...policy, retry: { maxRetries: 1, backoffMs: 100 } }
  assert.deepEqual(await clerk.verify(token, retry, attempt, inline), { status: 'session_expired' })
  assert.equal(calls, 1)
  assert.equal(waits, 1)
})

test('rejects cross-environment, missing and invalid startup bindings without exposing values', () => {
  for (const binding of [
    { APP_ENVIRONMENT: 'production', PUBLIC_ORIGIN: 'https://resume.example' },
    { APP_ENVIRONMENT: 'staging', PUBLIC_ORIGIN: 'https://staging.example', UPSTASH_REDIS_REST_URL: 'http://localhost:8787' },
    { CLERK_SECRET_KEY: 'sk_live_different' },
    { CLERK_PUBLISHABLE_KEY: 'pk_test_invalid' },
    { AUTH_GATEWAY_SECRET: undefined },
    { CLERK_MAX_SESSION_AGE_MS: '-1' },
  ]) {
    assert.throws(() => readServerAuthDeployment({ ...fixtureBindings, ...binding }),
      (error: unknown) => error instanceof Error && error.name === 'DeploymentConfigError' &&
        !error.message.includes('sk_live_different'))
  }
  assert.equal(readServerAuthDeployment({ ...fixtureBindings, AUTH_MODE: undefined }), undefined)
})
