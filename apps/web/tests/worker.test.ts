import assert from 'node:assert/strict'
import { test } from 'node:test'
import worker from '../worker.ts'

const origin = 'http://localhost:8787'

test('serves an uncacheable workspace shell without exposing the local prototype', async () => {
  const seen: string[] = []
  const bindings = {
    APP_ENVIRONMENT: 'test',
    PUBLIC_ORIGIN: origin,
    ASSETS: {
      async fetch(request: Request) {
        const path = new URL(request.url).pathname
        seen.push(path)
        return new Response('Workspace unavailable', { headers: { 'Content-Type': 'text/html' } })
      },
    },
  }
  for (const path of ['/app', '/ops/settings']) {
    const result = await worker.fetch(new Request(origin + path), bindings)
    assert.equal(result.status, 503)
    assert.equal(result.headers.get('Cache-Control'), 'no-store')
    assert.equal(result.headers.get('X-Robots-Tag'), 'noindex, nofollow')
    assert.equal(await result.text(), 'Workspace unavailable')
  }

  const asset = await worker.fetch(new Request(`${origin}/app/assets/index.js`), bindings)
  assert.equal(asset.status, 200)
  assert.deepEqual(seen, ['/index.html', '/index.html', '/assets/index.js'])

  const wrongOrigin = await worker.fetch(new Request('https://different.example.test/app'), bindings)
  assert.equal(wrongOrigin.status, 404)
  const publicPath = await worker.fetch(new Request(`${origin}/application`), bindings)
  assert.equal(publicPath.status, 404)
  const protectedWrite = await worker.fetch(new Request(`${origin}/app`, { method: 'POST' }), bindings)
  assert.equal(protectedWrite.status, 405)

  const wrongBindings = await worker.fetch(new Request(`${origin}/app`), {
    ...bindings,
    APP_ENVIRONMENT: 'production',
  })
  assert.equal(wrongBindings.status, 503)
  assert.equal(seen.length, 3)
})

test('exposes only the public auth projection and preserves closed candidate and operations routes', async () => {
  const key = `pk_test_${btoa('verification.clerk.accounts.dev$').replace(/=+$/, '')}`
  const bindings = {
    APP_ENVIRONMENT: 'test', PUBLIC_ORIGIN: origin, AUTH_MODE: 'verification', CLERK_PUBLISHABLE_KEY: key,
    ASSETS: { fetch: async () => new Response('<main>shell</main>') },
  }
  const projection = await worker.fetch(new Request(origin + '/app/auth/config'), bindings)
  assert.deepEqual(await projection.json(), {
    version: 'auth-presentation.1', publishableKey: key,
    issuer: 'https://verification.clerk.accounts.dev', publicSignup: false,
    copy: { signIn: 'Sign in to Resume Studio', signupClosed: 'Signup is closed', existingAccount: 'Sign in to an existing account' },
  })
  const signIn = await worker.fetch(new Request(origin + '/app/sign-in'), bindings)
  assert.equal(signIn.status, 200)
  const csp = signIn.headers.get('Content-Security-Policy') ?? ''
  assert.match(csp, /verification\.clerk\.accounts\.dev/)
  assert.match(csp, /frame-src [^;]+challenges\.cloudflare\.com/)
  assert.doesNotMatch(csp, /script-src [^;]+unsafe-/)
  const signUp = await worker.fetch(new Request(origin + '/app/sign-up'), bindings)
  assert.doesNotMatch(signUp.headers.get('Content-Security-Policy') ?? '', /clerk\.com|clerk\.accounts\.dev/)
  // Topic 12.3 §6 (12.3.1): the canonical checkout-status shell is an enabled auth-shell
  // route, while still-unknown candidate routes stay closed.
  assert.equal((await worker.fetch(new Request(origin + '/app/checkout/status'), bindings)).status, 200)
  assert.equal((await worker.fetch(new Request(origin + '/app/checkout/unknown'), bindings)).status, 503)
  assert.equal((await worker.fetch(new Request(origin + '/ops/settings'), bindings)).status, 503)
  assert.equal((await worker.fetch(new Request('https://example.test/app'), {
    ...bindings, PUBLIC_ORIGIN: 'https://example.test', APP_ENVIRONMENT: 'production',
  })).status, 503)
})

test('checkout return destinations are navigation-only redirects to the account-status page', async () => {
  const bindings = {
    APP_ENVIRONMENT: 'test', PUBLIC_ORIGIN: origin,
    ASSETS: { fetch: async () => new Response('<main>shell</main>') },
  }
  const checkoutId = '7c37b090-6d94-4a5c-9d2b-39f4234c4d81'
  // Topic 12.3 §6 (12.3.1): success/cancel destinations discard the checkout UUID, the
  // callback outcome and any query data as authority — navigation only, zero writes.
  for (const outcome of ['success', 'cancel'] as const) {
    const result = await worker.fetch(new Request(
      `${origin}/app/checkout/${checkoutId}/${outcome}?reference=forged&status=paid`), bindings)
    assert.equal(result.status, 302)
    assert.equal(result.headers.get('location'), '/app/checkout/status')
    assert.equal(result.headers.get('Cache-Control'), 'no-store')
    assert.equal(result.headers.get('X-Robots-Tag'), 'noindex, nofollow')
  }
  // Malformed return identifiers never match the navigation-only destinations.
  assert.equal((await worker.fetch(new Request(`${origin}/app/checkout/not-a-uuid/success`), bindings)).status, 503)
  assert.equal((await worker.fetch(new Request(`${origin}/app/checkout/${checkoutId}/other`), bindings)).status, 503)
})

test('serves the scoped shared presentation while identity and operations remain closed', async () => {
  const bindings = {
    APP_ENVIRONMENT: 'test',
    PUBLIC_ORIGIN: origin,
    ASSETS: { fetch: async () => new Response('<main>shell</main>') },
  }
  const result = await worker.fetch(new Request(origin + '/app/presentation'), bindings)
  assert.equal(result.status, 200)
  assert.equal(result.headers.get('Cache-Control'), 'no-store')
  assert.deepEqual(await result.json(), {
    schemaVersion: 1,
    publicationVersion: 0,
    presentation: {
      schemaVersion: 1,
      version: 'presentation.1',
      brand: {
        '--rs-brand-canvas': '#FFFEFB',
        '--rs-brand-primary': '#002350',
        '--rs-brand-accent': '#DE3546',
        '--rs-brand-highlight': '#F2C65F',
      },
    },
  })
  const projection = await (await worker.fetch(new Request(origin + '/app/presentation'), bindings)).json()
  assert.deepEqual(Object.keys(projection).sort(), ['presentation', 'publicationVersion', 'schemaVersion'])
  assert.equal('offers' in projection || 'capabilities' in projection, false)
  assert.equal((await worker.fetch(new Request(origin + '/app/auth/config'), bindings)).status, 503)
})

test('gates /app/settings/privacy to GET and HEAD on valid deployments and keeps public privacy paths closed', async () => {
  const key = `pk_test_${btoa('verification.clerk.accounts.dev$').replace(/=+$/, '')}`
  const valid = {
    APP_ENVIRONMENT: 'test', PUBLIC_ORIGIN: origin, AUTH_MODE: 'verification', CLERK_PUBLISHABLE_KEY: key,
    ASSETS: { fetch: async () => new Response('<main>shell</main>') },
  }
  for (const method of ['GET', 'HEAD'] as const) {
    const response = await worker.fetch(new Request(origin + '/app/settings/privacy', { method }), valid)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('Cache-Control'), 'no-store')
    assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, nofollow')
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff')
    assert.match(response.headers.get('Content-Security-Policy') ?? '', /verification\.clerk\.accounts\.dev/)
  }
  assert.equal((await worker.fetch(new Request(origin + '/app/settings/privacy', { method: 'POST' }), valid)).status, 405)
  assert.equal((await worker.fetch(new Request(origin + '/app/settings/privacy'), {
    APP_ENVIRONMENT: 'test', PUBLIC_ORIGIN: origin,
    ASSETS: { fetch: async () => new Response('<main>shell</main>') },
  })).status, 503)
  for (const closed of ['/privacy', '/terms', '/help', '/app/settings/unknown']) {
    const expected = closed.startsWith('/app/') ? 503 : 404
    assert.equal((await worker.fetch(new Request(origin + closed), valid)).status, expected)
  }
})

test('serves /app workspace shell for eligibility gate while keeping public eligibility routes closed', async () => {
  const key = `pk_test_${btoa('verification.clerk.accounts.dev$').replace(/=+$/, '')}`
  const valid = {
    APP_ENVIRONMENT: 'test', PUBLIC_ORIGIN: origin, AUTH_MODE: 'verification', CLERK_PUBLISHABLE_KEY: key,
    ASSETS: { fetch: async () => new Response('<main>shell</main>') },
  }
  for (const method of ['GET', 'HEAD'] as const) {
    const response = await worker.fetch(new Request(origin + '/app', { method }), valid)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('Cache-Control'), 'no-store')
    assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, nofollow')
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff')
    assert.match(response.headers.get('Content-Security-Policy') ?? '', /verification\.clerk\.accounts\.dev/)
  }
  assert.equal((await worker.fetch(new Request(origin + '/app', { method: 'POST' }), valid)).status, 405)
  for (const closedPublic of ['/eligibility', '/eligibility/attestation', '/api/eligibility']) {
    assert.equal((await worker.fetch(new Request(origin + closedPublic), valid)).status, 404)
  }
  assert.equal((await worker.fetch(new Request(origin + '/app/eligibility'), valid)).status, 503)
})

test('serves /app/legal fail-closed seed and /app/settings/policy SPA shell with strict auth CSP', async () => {
  const key = `pk_test_${btoa('verification.clerk.accounts.dev$').replace(/=+$/, '')}`
  const valid = {
    APP_ENVIRONMENT: 'test', PUBLIC_ORIGIN: origin, AUTH_MODE: 'verification', CLERK_PUBLISHABLE_KEY: key,
    ASSETS: { fetch: async () => new Response('<main>shell</main>') },
  }
  const legalSeed = await worker.fetch(new Request(origin + '/app/legal'), valid)
  assert.equal(legalSeed.status, 200)
  assert.equal(legalSeed.headers.get('Cache-Control'), 'no-store')
  assert.equal(legalSeed.headers.get('X-Robots-Tag'), 'noindex, nofollow')
  assert.deepEqual(await legalSeed.json(), { schemaVersion: 1, publicationVersion: 0, status: 'unavailable' })

  for (const method of ['GET', 'HEAD'] as const) {
    const response = await worker.fetch(new Request(origin + '/app/settings/policy', { method }), valid)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('Cache-Control'), 'no-store')
    assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, nofollow')
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff')
    assert.match(response.headers.get('Content-Security-Policy') ?? '', /verification\.clerk\.accounts\.dev/)
  }
  assert.equal((await worker.fetch(new Request(origin + '/app/settings/policy', { method: 'POST' }), valid)).status, 405)
  assert.equal((await worker.fetch(new Request(origin + '/app/settings/policy'), {
    APP_ENVIRONMENT: 'test', PUBLIC_ORIGIN: origin,
    ASSETS: { fetch: async () => new Response('<main>shell</main>') },
  })).status, 503)
})
