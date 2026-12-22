import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import { readServerAuthDeployment } from '@resume-studio/config/deployment'
import { AuthRateLimited, createAuthLimiter } from '../src/upstash.ts'

const deployment = readServerAuthDeployment({
  APP_ENVIRONMENT: 'test',
  PUBLIC_ORIGIN: 'http://localhost:8787',
  AUTH_MODE: 'verification',
  CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from('verification.clerk.accounts.dev$').toString('base64url')}`,
  CLERK_SECRET_KEY: 'sk_test_' + 'a'.repeat(35),
  CLERK_JWT_KEYS: '-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA\n-----END PUBLIC KEY-----',
  CLERK_TOKEN_LIFETIME_MS: '60000',
  CLERK_MAX_SESSION_AGE_MS: '3600000',
  AUTH_GATEWAY_SECRET: 'b'.repeat(35),
  UPSTASH_REDIS_REST_URL: 'http://localhost:55453',
  UPSTASH_REDIS_REST_TOKEN: 'c'.repeat(35),
})!

const rate = { windowMs: 60_000, limit: 20, concurrency: 4 }

test('R-4 createAuthLimiter sends HMAC-scoped EVAL and bounded ZREM release without leaking keys', async () => {
  const calls: Array<{ body: unknown[]; signal?: AbortSignal | null }> = []
  let zremRejected = false
  const limiter = createAuthLimiter(deployment, async (_input, init) => {
    const parsed = JSON.parse(String(init?.body)) as unknown[]
    calls.push({ body: parsed, signal: init?.signal })
    if (parsed[0] === 'ZREM') {
      zremRejected = true
      return new Response('down', { status: 503 })
    }
    return Response.json({ result: 0 })
  })

  const release = await limiter.reserve('ingress', '203.0.113.10', rate, 300_000, AbortSignal.timeout(5000))
  assert.equal(calls.length, 1)
  const evalCall = calls[0]!.body
  assert.equal(evalCall[0], 'EVAL')
  assert.equal(evalCall[2], 2)
  const expectedDigest = createHmac('sha256', deployment.gatewaySecret)
    .update(JSON.stringify([deployment.environment, deployment.issuer, 'ingress', '203.0.113.10']))
    .digest('hex')
  assert.equal(evalCall[3], `identity:{${expectedDigest}}:requests`)
  assert.equal(evalCall[4], `identity:{${expectedDigest}}:leases`)
  assert.doesNotMatch(JSON.stringify(evalCall), /203\.0\.113\.10/)
  assert.equal(evalCall[5], 60_000)
  assert.equal(evalCall[6], 20)
  assert.equal(evalCall[7], 4)
  assert.equal(evalCall[8], 300_000)
  const requestId = evalCall[9]

  // Release fires ZREM cleanly and suppresses failed release transport errors
  release()
  await new Promise((done) => setTimeout(done, 25))
  assert.equal(zremRejected, true)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1]!.body, ['ZREM', `identity:{${expectedDigest}}:leases`, requestId])
  assert.ok(calls[1]!.signal instanceof AbortSignal)
})

test('R-4 createAuthLimiter throws AuthRateLimited with Retry-After seconds and fails closed on errors', async () => {
  const throttled = createAuthLimiter(deployment, async () => Response.json({ result: 4200 }))
  await assert.rejects(
    () => throttled.reserve('ingress', '198.51.100.1', rate, 5000, AbortSignal.timeout(1000)),
    (err: unknown) => err instanceof AuthRateLimited && err.retryAfterSeconds === 5,
  )

  const unavailable = createAuthLimiter(deployment, async () => new Response('err', { status: 500 }))
  await assert.rejects(
    () => unavailable.reserve('ingress', '198.51.100.1', rate, 5000, AbortSignal.timeout(1000)),
    /Identity limiter unavailable/,
  )

  const malformed = createAuthLimiter(deployment, async () => Response.json({ result: -1 }))
  await assert.rejects(
    () => malformed.reserve('ingress', '198.51.100.1', rate, 5000, AbortSignal.timeout(1000)),
  )

  const aborted = new AbortController()
  aborted.abort()
  const abortLimiter = createAuthLimiter(deployment, async (_u, init) => {
    init?.signal?.throwIfAborted()
    return Response.json({ result: 0 })
  })
  await assert.rejects(
    () => abortLimiter.reserve('ingress', '198.51.100.1', rate, 5000, aborted.signal),
  )
})
