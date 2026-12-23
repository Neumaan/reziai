import assert from 'node:assert/strict'
import { test } from 'node:test'
import { authIngress } from '@resume-studio/api-contract/auth'
import { routes } from '@resume-studio/config/routes'
import { forwardAuth } from '../src/auth-gateway.ts'

const origin = 'http://localhost:8787'
const bindings = {
  APP_ENVIRONMENT: 'test', PUBLIC_ORIGIN: origin, AUTH_MODE: 'verification',
  AUTH_API_ORIGIN: 'http://localhost:10000', AUTH_GATEWAY_SECRET: 'a'.repeat(40),
}

test('forwards only the Clerk cookie, trusted ingress, and validated setup request', async () => {
  const incoming = new Request(origin + routes.authAccount + '?discard=private', {
    method: 'POST',
    headers: {
      'content-type': 'application/json', origin, 'sec-fetch-site': 'same-origin',
      'cf-connecting-ip': '192.0.2.4', 'x-forwarded-for': '203.0.113.99',
      cookie: '__session=aa.bb.cc; unrelated=private',
      [authIngress.gateway]: 'caller-value', [authIngress.clientIp]: 'caller-ip', [authIngress.action]: authIngress.setup,
    },
    body: '{}',
  })
  const result = await forwardAuth(incoming, bindings, async (target, init) => {
    assert.equal(String(target), bindings.AUTH_API_ORIGIN + routes.authAccount)
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('cookie'), '__session=aa.bb.cc')
    assert.equal(headers.get(authIngress.gateway), bindings.AUTH_GATEWAY_SECRET)
    assert.equal(headers.get(authIngress.clientIp), '192.0.2.4')
    assert.equal(headers.get('x-forwarded-for'), null)
    assert.equal(init?.redirect, 'error')
    assert.equal(init?.body, '{}')
    return Response.json({ status: 'verified', accountId: 'baa57201-9fa7-4a90-8a7d-f9778154d91c', policyVersion: 'verification.1' })
  })
  assert.equal(result.status, 200)
  assert.equal(result.headers.get('cache-control'), 'no-store')
})

test('blocks cross-site and guest requests without forwarding credentials', async () => {
  const transport = async () => { assert.fail('unexpected forward'); return new Response() }
  for (const [headers, status] of [
    [{ origin: 'https://other.invalid' }, 403],
    [{ cookie: '__session=aa.bb.cc; __session=cc.bb.aa' }, 401],
    [{}, 401],
  ] as const) {
    assert.equal((await forwardAuth(new Request(origin + routes.authSession, { headers }), bindings, transport)).status, status)
  }
})

test('forwards privacy reads and validated consent mutations while rejecting invalid or cross-site requests', async () => {
  const transport = async () => { assert.fail('unexpected forward'); return new Response() }
  assert.equal((await forwardAuth(new Request(origin + routes.privacy, { method: 'POST' }), bindings, transport)).status, 405)
  assert.equal((await forwardAuth(new Request(origin + routes.privacyConsent, { method: 'GET' }), bindings, transport)).status, 405)
  assert.equal((await forwardAuth(new Request(origin + routes.privacyConsent, {
    method: 'POST',
    headers: {
      origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
      cookie: '__session=aa.bb.cc', [authIngress.action]: authIngress.setup,
    },
    body: JSON.stringify({
      requestId: 'baa57201-9fa7-4a90-8a7d-f9778154d91c', purpose: 'optional-analytics', decision: 'withdrawn',
    }),
  }), bindings, transport)).status, 403)
  assert.equal((await forwardAuth(new Request(origin + routes.privacyConsent, {
    method: 'POST',
    headers: {
      origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
      cookie: '__session=aa.bb.cc', [authIngress.action]: authIngress.privacy,
    },
    body: JSON.stringify({
      requestId: 'baa57201-9fa7-4a90-8a7d-f9778154d91c', purpose: 'hosted-ai', decision: 'withdrawn',
    }),
  }), bindings, transport)).status, 400)

  const read = await forwardAuth(new Request(origin + routes.privacy, {
    headers: { origin, 'sec-fetch-site': 'same-origin', cookie: '__session=aa.bb.cc; other=secret' },
  }), bindings, async (target, init) => {
    assert.equal(String(target), bindings.AUTH_API_ORIGIN + routes.privacy)
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('cookie'), '__session=aa.bb.cc')
    assert.equal(headers.get(authIngress.gateway), bindings.AUTH_GATEWAY_SECRET)
    return Response.json({
      status: 'available',
      policy: {
        version: 'privacy.1',
        notice: { version: 'notice.1', text: 'SYNTHETIC NOTICE' },
        purposes: { 'optional-analytics': {
          consent: 'explicit-opt-in', defaultDecision: 'denied', withdrawal: 'immediate', noticeVersion: 'notice.1',
        } },
      },
      consent: { status: 'denied' },
    })
  })
  assert.equal(read.status, 200)
  assert.equal(read.headers.get('cache-control'), 'no-store')

  const stale = await forwardAuth(new Request(origin + routes.privacyConsent, {
    method: 'POST',
    headers: {
      origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
      cookie: '__session=aa.bb.cc', [authIngress.action]: authIngress.privacy,
    },
    body: JSON.stringify({
      requestId: 'baa57201-9fa7-4a90-8a7d-f9778154d91c',
      purpose: 'optional-analytics', decision: 'granted', expectedPolicyVersion: 'privacy.1',
    }),
  }), bindings, async (target, init) => {
    assert.equal(String(target), bindings.AUTH_API_ORIGIN + routes.privacyConsent)
    assert.equal(new Headers(init?.headers).get(authIngress.action), authIngress.privacy)
    return Response.json({ status: 'stale_policy' }, { status: 409 })
  })
  assert.equal(stale.status, 409)
  assert.deepEqual(await stale.json(), { status: 'stale_policy' })

  const rateLimited = await forwardAuth(new Request(origin + routes.privacy, {
    headers: { origin, 'sec-fetch-site': 'same-origin', cookie: '__session=aa.bb.cc' },
  }), bindings, async () => Response.json({ status: 'rate_limited' }, { status: 429, headers: { 'retry-after': '12' } }))
  assert.equal(rateLimited.status, 429)
  assert.equal(rateLimited.headers.get('retry-after'), '12')
})

test('forwards eligibility reads and validated attest/revoke mutations while blocking invalid or cross-site calls', async () => {
  const transport = async () => { assert.fail('unexpected forward'); return new Response() }
  assert.equal((await forwardAuth(new Request(origin + routes.eligibility, { method: 'POST' }), bindings, transport)).status, 405)
  assert.equal((await forwardAuth(new Request(origin + routes.eligibilityAttestation, { method: 'GET' }), bindings, transport)).status, 405)
  assert.equal((await forwardAuth(new Request(origin + routes.eligibilityAttestation, {
    method: 'POST',
    headers: {
      origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
      cookie: '__session=aa.bb.cc', [authIngress.action]: authIngress.privacy,
    },
    body: JSON.stringify({ requestId: 'baa57201-9fa7-4a90-8a7d-f9778154d91c', action: 'revoke' }),
  }), bindings, transport)).status, 403)
  assert.equal((await forwardAuth(new Request(origin + routes.eligibilityAttestation, {
    method: 'POST',
    headers: {
      origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
      cookie: '__session=aa.bb.cc', [authIngress.action]: authIngress.eligibility,
    },
    body: JSON.stringify({
      requestId: 'baa57201-9fa7-4a90-8a7d-f9778154d91c',
      action: 'attest',
      market: 'MKT-ALPHA',
      expectedMarketPolicyVersion: 'elig-mkt-alpha.1',
      expectedStatementVersion: 'synthetic-stmt-a.1',
      confirm: false,
    }),
  }), bindings, transport)).status, 400)

  const read = await forwardAuth(new Request(origin + routes.eligibility, {
    headers: { origin, 'sec-fetch-site': 'same-origin', cookie: '__session=aa.bb.cc; other=secret' },
  }), bindings, async (target, init) => {
    assert.equal(String(target), bindings.AUTH_API_ORIGIN + routes.eligibility)
    const hdrs = new Headers(init?.headers)
    assert.equal(hdrs.get('cookie'), '__session=aa.bb.cc')
    assert.equal(hdrs.get(authIngress.gateway), bindings.AUTH_GATEWAY_SECRET)
    return Response.json({ status: 'policy_unavailable' })
  })
  assert.equal(read.status, 200)
  assert.deepEqual(await read.json(), { status: 'policy_unavailable' })

  const revoke = await forwardAuth(new Request(origin + routes.eligibilityAttestation, {
    method: 'POST',
    headers: {
      origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
      cookie: '__session=aa.bb.cc', [authIngress.action]: authIngress.eligibility,
    },
    body: JSON.stringify({ requestId: 'baa57201-9fa7-4a90-8a7d-f9778154d91c', action: 'revoke' }),
  }), bindings, async (target, init) => {
    assert.equal(String(target), bindings.AUTH_API_ORIGIN + routes.eligibilityAttestation)
    assert.equal(new Headers(init?.headers).get(authIngress.action), authIngress.eligibility)
    return Response.json({ status: 'recorded', decision: 'revoked', recordedAt: '2026-12-21T10:05:00.000Z' })
  })
  assert.equal(revoke.status, 200)

  const marketDenied = await forwardAuth(new Request(origin + routes.eligibilityAttestation, {
    method: 'POST',
    headers: {
      origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
      cookie: '__session=aa.bb.cc', [authIngress.action]: authIngress.eligibility,
    },
    body: JSON.stringify({
      requestId: 'baa57201-9fa7-4a90-8a7d-f9778154d91c',
      action: 'attest',
      market: 'MKT-ALPHA',
      expectedMarketPolicyVersion: 'elig-mkt-alpha.1',
      expectedStatementVersion: 'synthetic-stmt-a.1',
      confirm: true,
    }),
  }), bindings, async () => Response.json({ status: 'market_unavailable' }, { status: 403 }))
  assert.equal(marketDenied.status, 403)
  assert.deepEqual(await marketDenied.json(), { status: 'market_unavailable' })

  const limited = await forwardAuth(new Request(origin + routes.eligibility, {
    headers: { origin, 'sec-fetch-site': 'same-origin', cookie: '__session=aa.bb.cc' },
  }), bindings, async () => Response.json({ status: 'rate_limited' }, { status: 429, headers: { 'retry-after': '15' } }))
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get('retry-after'), '15')
})

test('forwards validated policy reads/acceptances with whitelisted query params and fail-closed validation', async () => {
  const transport = async () => { assert.fail('unexpected forward'); return new Response() }
  assert.equal((await forwardAuth(new Request(origin + routes.policy, { method: 'POST' }), bindings, transport)).status, 405)
  assert.equal((await forwardAuth(new Request(origin + routes.policyAcceptance, { method: 'GET' }), bindings, transport)).status, 405)

  // Invalid, unexpected or duplicate query parameters fail closed before contacting API
  for (const qs of ['?unknown=1', '?market=us', '?market=SYNTH-AA&market=SYNTH-BB']) {
    const res = await forwardAuth(new Request(origin + routes.policy + qs, {
      headers: { origin, 'sec-fetch-site': 'same-origin', cookie: '__session=aa.bb.cc' },
    }), bindings, transport)
    assert.equal(res.status, 400, qs)
  }

  // Wrong action header or invalid body fails closed
  assert.equal((await forwardAuth(new Request(origin + routes.policyAcceptance, {
    method: 'POST',
    headers: {
      origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
      cookie: '__session=aa.bb.cc', [authIngress.action]: authIngress.eligibility,
    },
    body: '{}',
  }), bindings, transport)).status, 403)
  assert.equal((await forwardAuth(new Request(origin + routes.policyAcceptance, {
    method: 'POST',
    headers: {
      origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
      cookie: '__session=aa.bb.cc', [authIngress.action]: authIngress.policy,
    },
    body: JSON.stringify({ requestId: 'baa57201-9fa7-4a90-8a7d-f9778154d91c', extra: true }),
  }), bindings, transport)).status, 400)

  const digest = 'a'.repeat(64)
  const validRead = await forwardAuth(new Request(`${origin}${routes.policy}?market=SYNTH-AA&offerId=offer-pass-30d`, {
    headers: { origin, 'sec-fetch-site': 'same-origin', cookie: '__session=aa.bb.cc; other=secret' },
  }), bindings, async (target, init) => {
    assert.equal(String(target), `${bindings.AUTH_API_ORIGIN}${routes.policy}?market=SYNTH-AA&offerId=offer-pass-30d`)
    assert.equal(new Headers(init?.headers).get('cookie'), '__session=aa.bb.cc')
    return Response.json({ status: 'unavailable' })
  })
  assert.equal(validRead.status, 200)
  assert.equal(validRead.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await validRead.json(), { status: 'unavailable' })

  const acceptRes = await forwardAuth(new Request(origin + routes.policyAcceptance, {
    method: 'POST',
    headers: {
      origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
      cookie: '__session=aa.bb.cc', [authIngress.action]: authIngress.policy,
    },
    body: JSON.stringify({
      requestId: 'baa57201-9fa7-4a90-8a7d-f9778154d91c',
      expectedContractualVersion: 'contract.1',
      expectedBundleDigest: digest,
      market: 'SYNTH-AA',
      offerId: 'offer-pass-30d',
      sourceContext: 'checkout_gate',
    }),
  }), bindings, async (target, init) => {
    assert.equal(String(target), bindings.AUTH_API_ORIGIN + routes.policyAcceptance)
    assert.equal(new Headers(init?.headers).get(authIngress.action), authIngress.policy)
    return Response.json({ status: 'stale_policy' }, { status: 409 })
  })
  assert.equal(acceptRes.status, 409)
  assert.deepEqual(await acceptRes.json(), { status: 'stale_policy' })
})
