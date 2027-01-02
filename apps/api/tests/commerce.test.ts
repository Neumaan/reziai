import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { authIngress } from '@resume-studio/api-contract/auth'
import { publicOffersView } from '@resume-studio/api-contract/commerce'
import { createClerkVerifier } from '@resume-studio/auth'
import { AuthRateLimited } from '@resume-studio/rate-limit'
import { routes } from '@resume-studio/config/routes'
import type { PublicOffersProjection } from '@resume-studio/config/commerce-offers'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { CommerceError } from '@resume-studio/db/commerce'
import { ProtectedDomainError } from '@resume-studio/db/identity'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../../packages/auth/tests/fixtures.ts'
import { createApi } from '../src/app.ts'

const runtimeContext = verificationRuntimeContext(deployment)
const accountId = 'baa57201-9fa7-4a90-8a7d-f9778154d91c'
const otherAccountId = '3f9d8c22-1a4b-4c0e-9a2d-6c3b7e5f8a11'
const tokenA = sessionToken()
const tokenB = sessionToken({ sub: 'user_candidateB', sid: 'sess_fixtureB' })
const headers = {
  [authIngress.gateway]: deployment.gatewaySecret,
  [authIngress.clientIp]: '127.0.0.1',
  origin: deployment.origin,
  'sec-fetch-site': 'same-origin',
  cookie: `__session=${tokenA}`,
}

const purchasedTerms = {
  durationDays: 30,
  allowances: {
    allowancesSchemaVersion: 1,
    units: [
      { unit: 'ai.completions.budget', definitionVersion: 1, included: 4 },
      { unit: 'assessments.runs', definitionVersion: 1, included: 3 },
      { unit: 'exports.document.credits', definitionVersion: 1, included: 2 },
    ],
  },
  refundTermsRef: 'refund.1',
  expiryTermsRef: 'refund.1',
}

test('public offers endpoint projects the allowlisted publication or nothing, with no caller input', async (t) => {
  let projected: PublicOffersProjection | undefined
  let fail = false
  const { app } = createApi(
    fixtureBindings,
    async () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    {
      readPublicOffers: async () => {
        if (fail) throw new Error('driver detail must not leak')
        return projected
      },
    },
  )
  await app.ready()
  t.after(() => app.close())

  // Nothing published: the public content stays safe and checkout stays closed (§2.3).
  const empty = await app.inject({ method: 'GET', url: routes.apiPublicOffers })
  assert.equal(empty.statusCode, 200)
  assert.equal(empty.headers['cache-control'], 'no-store')
  assert.deepEqual(empty.json(), { status: 'unavailable' })

  projected = {
    version: 'offers.c14a',
    offers: [{
      offerId: 'pass.synthetic', market: 'SYNTH-AA', currency: 'CAD', amountMinor: 1000,
      durationDays: 30, refundTermsRef: 'refund.1', expiryTermsSummary: 'Pass terms summary',
      sellerDisclosureLabel: 'Verification Merchant of Record',
    }],
  }
  const available = await app.inject({ method: 'GET', url: routes.apiPublicOffers })
  assert.equal(available.statusCode, 200)
  assert.equal(available.headers['cache-control'], 'no-store')
  const view = publicOffersView.parse(available.json())
  assert.equal(view.status, 'available')
  assert.equal(view.offers.length, 1)
  // Allowlist: exactly the §2.3 public fields, nothing internal.
  assert.deepEqual(Object.keys(view.offers[0]).sort(), ['amountMinor', 'currency', 'durationDays', 'expiryTermsSummary',
    'market', 'offerId', 'refundTermsRef', 'sellerDisclosureLabel'])

  // Query strings cannot steer the projection: no caller-controlled publication context.
  const queried = await app.inject({ method: 'GET', url: `${routes.apiPublicOffers}?version=other&market=SYNTH-BB` })
  assert.deepEqual(queried.json(), available.json())

  // A projection failure fails closed to the safe public shape with no internal detail.
  fail = true
  const failed = await app.inject({ method: 'GET', url: routes.apiPublicOffers })
  assert.equal(failed.statusCode, 200)
  assert.deepEqual(failed.json(), { status: 'unavailable' })

  // Unsupported methods never reach the projection.
  assert.equal((await app.inject({ method: 'POST', url: routes.apiPublicOffers })).statusCode, 404)
  assert.equal((await app.inject({ method: 'PUT', url: routes.apiPublicOffers })).statusCode, 404)
})

test('account pass-status read serves the approved shape with typed denials and redaction', async (t) => {
  let pass: Awaited<ReturnType<import('../src/commerce.ts').CommerceStoreApi['readPassStatus']>> =
    { status: 'no_effective_pass', pendingCheckout: false }
  let failWith: 'none' | 'access_denied' | 'commerce_unavailable' | 'invalid_request' | 'domain' | 'domain_denied' | 'domain_mismatch' = 'none'
  let resolvedActor: { accountId: string, subject: string } | undefined
  let readinessChecks = 0
  const reports: Array<{ outcome: string, environment: string, trace: string }> = []

  const clerk = createClerkVerifier(deployment, async (url) => {
    const id = new URL(String(url)).pathname.split('/').at(-1)!
    return Response.json(providerSession({
      id,
      user_id: id === 'sess_fixtureB' ? 'user_candidateB' : 'user_candidateA',
    }))
  })
  const authDeps = {
    deployment,
    clerk,
    store: {
      resolve: async (identity: { subject: string }) => ({
        status: 'verified' as const,
        accountId: identity.subject === 'user_candidateB' ? otherAccountId : accountId,
      }),
      provision: async () => { assert.fail('commerce routes must not provision') },
    },
    limiter: {
      reserve: async () => () => undefined,
    },
    runtimeContext,
    currentRuntime: () => verificationRuntimeFixture('test'),
    report: (event: (typeof reports)[number]) => reports.push(event),
  }

  const commerce = {
    environment: 'test' as const,
    issuer: deployment.issuer,
    async checkReadiness() { readinessChecks++ },
    async readPassStatus(actor: { accountId: string, identity: { subject: string } }) {
      resolvedActor = { accountId: actor.accountId, subject: actor.identity.subject }
      if (failWith === 'access_denied') throw new CommerceError('access_denied')
      if (failWith === 'commerce_unavailable') throw new CommerceError('commerce_unavailable')
      if (failWith === 'invalid_request') throw new CommerceError('invalid_request')
      if (failWith === 'domain') throw new ProtectedDomainError('conflict', 'checkout_conflict', 409)
      if (failWith === 'domain_denied') throw new ProtectedDomainError('forbidden', 'access_denied')
      if (failWith === 'domain_mismatch') throw new ProtectedDomainError('conflict', 'access_denied')
      // Mirrors commerce_access.read_pass_status: the covering grant belongs to one account.
      return actor.accountId === accountId ? pass : { status: 'no_effective_pass' as const, pendingCheckout: false }
    },
    async readCheckoutStatus() { assert.fail('not under test') },
    async readPublicRoutes() { return { status: 'unavailable' as const } },
  }

  const { app } = createApi(
    fixtureBindings,
    async () => {},
    authDeps,
    undefined,
    undefined,
    undefined,
    { commerce },
  )
  await app.ready()
  t.after(() => app.close())
  assert.equal(readinessChecks, 1)

  const read = (token = tokenA, url: string = routes.apiPassStatus) =>
    app.inject({ method: 'GET', url, headers: { ...headers, cookie: `__session=${token}` } })

  // No effective pass yet: exactly the approved coverage state.
  const none = await read()
  assert.equal(none.statusCode, 200)
  assert.deepEqual(none.json(), { status: 'no_effective_pass', pendingCheckout: false })

  // Effective pass: the Journey 1.3 expiry-display window with the pinned purchased terms.
  const grantId = randomUUID()
  pass = {
    status: 'effective', pendingCheckout: true, accountId, grantId,
    startsAt: '2026-12-26T12:00:00.000Z', endsAt: '2027-01-25T12:00:00.000Z',
    purchasedTerms,
  }
  const effective = await read()
  assert.equal(effective.statusCode, 200)
  assert.deepEqual(effective.json(), pass)
  assert.equal(effective.headers['cache-control'], 'no-store')
  assert.equal(effective.headers['x-robots-tag'], 'noindex, nofollow')
  assert.ok(effective.headers['content-security-policy'])
  // The read is claims-resolved: the actor the store received is the authenticated account.
  assert.deepEqual(resolvedActor, { accountId, subject: 'user_candidateA' })

  // Cross-account isolation: a different authenticated account resolves its own read only.
  const other = await read(tokenB)
  assert.equal(other.statusCode, 200)
  assert.deepEqual(other.json(), { status: 'no_effective_pass', pendingCheckout: false })
  assert.deepEqual(resolvedActor, { accountId: otherAccountId, subject: 'user_candidateB' })
  assert.equal(Object.keys(other.json()).length, 2)

  // Ownership denial: typed access_denied with zero pass fields (§1.4.9).
  failWith = 'access_denied'
  const denied = await read()
  assert.equal(denied.statusCode, 403)
  assert.deepEqual(denied.json(), { status: 'access_denied' })

  // Infrastructure failure: commerce_unavailable redacted to the request trace (F-02).
  failWith = 'commerce_unavailable'
  const unavailable = await read()
  assert.equal(unavailable.statusCode, 503)
  assert.equal(unavailable.json().status, 'commerce_unavailable')
  assert.ok(unavailable.json().trace)

  failWith = 'invalid_request'
  assert.equal((await read()).statusCode, 400)
  failWith = 'domain_denied'
  const domainDenied = await read()
  assert.equal(domainDenied.statusCode, 403)
  assert.deepEqual(domainDenied.json(), { status: 'access_denied' })
  for (const failure of ['domain', 'domain_mismatch'] as const) {
    failWith = failure
    const unexpected = await read()
    assert.equal(unexpected.statusCode, 503)
    assert.equal(unexpected.json().status, 'unavailable')
    assert.ok(unexpected.json().trace)
    assert.deepEqual(Object.keys(unexpected.json()).sort(), ['status', 'trace'])
  }
  failWith = 'none'

  // Strict input discipline: the read accepts no query parameters at all.
  assert.equal((await read(tokenA, `${routes.apiPassStatus}?market=SYNTH-AA`)).statusCode, 400)
  assert.equal((await read(tokenA, `${routes.apiPassStatus}?unknown=1`)).statusCode, 400)

  // Gateway classification: the pass-status route is auth-gated (401 without a session,
  // 403 without the trusted gateway) and rejects unsupported methods (404) — no mutation surface.
  const { cookie: _session, ...gatewayHeaders } = headers
  assert.equal((await app.inject({ method: 'GET', url: routes.apiPassStatus, headers: gatewayHeaders })).statusCode, 401)
  assert.equal((await app.inject({
    method: 'GET', url: routes.apiPassStatus,
    headers: { ...headers, [authIngress.gateway]: 'forged' },
  })).statusCode, 403)
  assert.equal((await app.inject({ method: 'POST', url: routes.apiPassStatus, headers })).statusCode, 404)
  assert.equal((await app.inject({ method: 'DELETE', url: routes.apiPassStatus, headers })).statusCode, 404)

  // Rate limiting maps to the shared 429 envelope.
  ;(authDeps.limiter as { reserve: unknown }).reserve = async () => { throw new AuthRateLimited(30) }
  const limited = await read()
  assert.equal(limited.statusCode, 429)
  assert.equal(limited.headers['retry-after'], '30')
  ;(authDeps.limiter as { reserve: unknown }).reserve = async () => () => undefined

  // Telemetry carries outcomes only — no account, grant, market or subject identifiers.
  assert.ok(reports.length > 0)
  const serialized = JSON.stringify(reports)
  assert.doesNotMatch(serialized, /baa57201|3f9d8c22|SYNTH-AA|user_|pass\.synthetic/)
})

test('account checkout-status read projects the closed S1–S7 buyer vocabulary with polling and typed denials', async (t) => {
  type SelectedView = Extract<import('@resume-studio/db/commerce').AccountCheckoutStatusView, { status: 'selected' }>
  let view: import('@resume-studio/db/commerce').AccountCheckoutStatusView = { status: 'no_checkout' }
  let failWith: 'none' | 'access_denied' | 'commerce_unavailable' | 'invalid_request' | 'domain' = 'none'
  let resolvedActor: { accountId: string, subject: string } | undefined
  let readinessChecks = 0
  const reports: Array<{ outcome: string, environment: string, trace: string }> = []

  const clerk = createClerkVerifier(deployment, async (url) => {
    const id = new URL(String(url)).pathname.split('/').at(-1)!
    return Response.json(providerSession({
      id,
      user_id: id === 'sess_fixtureB' ? 'user_candidateB' : 'user_candidateA',
    }))
  })
  const authDeps = {
    deployment,
    clerk,
    store: {
      resolve: async (identity: { subject: string }) => ({
        status: 'verified' as const,
        accountId: identity.subject === 'user_candidateB' ? otherAccountId : accountId,
      }),
      provision: async () => { assert.fail('commerce routes must not provision') },
    },
    limiter: {
      reserve: async () => () => undefined,
    },
    runtimeContext,
    currentRuntime: () => verificationRuntimeFixture('test'),
    report: (event: (typeof reports)[number]) => reports.push(event),
  }

  const selected = (fields: Partial<SelectedView>): SelectedView => ({
    status: 'selected',
    selection: 'unresolved',
    checkoutState: 'pending',
    dispatchState: 'not_dispatched',
    paymentStatus: null,
    expiresAt: '2027-01-01T12:00:00.000Z',
    purchasedTerms,
    pendingCheckout: true,
    effectivePassForSelectedCheckout: false,
    polling: null,
    ...fields,
  })

  const commerce = {
    environment: 'test' as const,
    issuer: deployment.issuer,
    async checkReadiness() { readinessChecks++ },
    async readCheckoutStatus(actor: { accountId: string, identity: { subject: string } }) {
      resolvedActor = { accountId: actor.accountId, subject: actor.identity.subject }
      if (failWith === 'access_denied') throw new CommerceError('access_denied')
      if (failWith === 'commerce_unavailable') throw new CommerceError('commerce_unavailable')
      if (failWith === 'invalid_request') throw new CommerceError('invalid_request')
      if (failWith === 'domain') throw new ProtectedDomainError('conflict', 'checkout_conflict', 409)
      return actor.accountId === accountId ? view : { status: 'no_checkout' as const }
    },
    async readPassStatus() { assert.fail('not under test') },
    async readPublicRoutes() { return { status: 'unavailable' as const } },
  }

  const { app } = createApi(
    fixtureBindings,
    async () => {},
    authDeps,
    undefined,
    undefined,
    undefined,
    { commerce },
  )
  await app.ready()
  t.after(() => app.close())
  assert.equal(readinessChecks, 1)

  const read = (token = tokenA, url: string = routes.apiCheckoutStatus) =>
    app.inject({ method: 'GET', url, headers: { ...headers, cookie: `__session=${token}` } })

  // No checkout: the account read with nothing to report.
  const none = await read()
  assert.equal(none.statusCode, 200)
  assert.deepEqual(none.json(), { status: 'no_checkout' })
  assert.equal(none.headers['cache-control'], 'no-store')
  assert.equal(none.headers['x-robots-tag'], 'noindex, nofollow')
  assert.ok(none.headers['content-security-policy'])

  // The closed S1–S7/S5′ projection from the durable fields (§1.1 mapping rules):
  // S1 preparing, S2 completing verification, S3 awaiting confirmation, S4 payment
  // received, S5 completed, S5′ active, S6 refunded, S7 timed out. A disputed purchase
  // reports the durable disposition without asserting dispute semantics.
  const cases: Array<[Partial<SelectedView>, import('@resume-studio/api-contract/commerce').CheckoutStatusState]> = [
    [{ dispatchState: 'not_dispatched' }, 'pending_preparing'],
    [{ dispatchState: 'dispatch_started_uncertain' }, 'pending_completing_verification'],
    [{ dispatchState: 'dispatched' }, 'pending_awaiting_confirmation'],
    [{ dispatchState: 'dispatched', paymentStatus: 'requires_resolution' }, 'pending_payment_received'],
    [{ checkoutState: 'resolved', dispatchState: 'dispatched', paymentStatus: 'settled', selection: 'latest_closed', pendingCheckout: false }, 'completed'],
    [{ checkoutState: 'resolved', dispatchState: 'dispatched', paymentStatus: 'settled', selection: 'latest_closed', pendingCheckout: false, effectivePassForSelectedCheckout: true }, 'active'],
    [{ checkoutState: 'resolved', dispatchState: 'dispatched', paymentStatus: 'refunded', selection: 'latest_closed', pendingCheckout: false }, 'refunded'],
    [{ checkoutState: 'unfulfilled', selection: 'latest_closed', pendingCheckout: false }, 'timed_out'],
    [{ checkoutState: 'resolved', dispatchState: 'dispatched', paymentStatus: 'disputed', selection: 'latest_closed', pendingCheckout: false }, 'completed'],
  ]
  for (const [{ ...fields }, state] of cases) {
    view = selected(fields)
    const response = await read()
    assert.equal(response.statusCode, 200, state)
    assert.equal(response.json().status, 'selected')
    assert.equal(response.json().state, state, JSON.stringify(response.json()))
    assert.deepEqual(Object.keys(response.json()).sort(), ['checkoutLifecycle', 'dispatchPhase', 'effectivePassForSelectedCheckout',
      'expiresAt', 'paymentDisposition', 'pendingCheckout', 'purchasedTerms', 'selection', 'state', 'status'])
  }

  // The optional polling projection is present only when the validated policy supplied it.
  view = selected({ polling: { initialMs: 1000, maxDelayMs: 30000, maxDurationMs: 120000 } })
  const polling = (await read()).json()
  assert.deepEqual(polling.polling, { initialMs: 1000, maxDelayMs: 30000, maxDurationMs: 120000 })

  // §3.6 cross-field ordering at the API boundary: a malformed polling combination
  // (initial above the delay cap) is rejected by the contract parse and fails closed
  // with the typed denial — none of the malformed projection's fields leak.
  view = selected({ polling: { initialMs: 30000, maxDelayMs: 1000, maxDurationMs: 120000 } })
  const crossField = await read()
  assert.equal(crossField.statusCode, 503)
  assert.deepEqual(Object.keys(crossField.json()), ['status', 'trace'])
  assert.equal((crossField.json() as { status: string }).status, 'commerce_unavailable')
  view = selected({ polling: { initialMs: 2000, maxDelayMs: 30000, maxDurationMs: 1000 } })
  const crossFieldDuration = await read()
  assert.equal(crossFieldDuration.statusCode, 503)
  assert.equal((crossFieldDuration.json() as { status: string }).status, 'commerce_unavailable')

  // Cross-account isolation: a different authenticated account resolves its own read.
  const other = await read(tokenB)
  assert.equal(other.statusCode, 200)
  assert.deepEqual(other.json(), { status: 'no_checkout' })
  assert.deepEqual(resolvedActor, { accountId: otherAccountId, subject: 'user_candidateB' })

  // Ownership denial: typed access_denied with zero status fields.
  failWith = 'access_denied'
  const denied = await read()
  assert.equal(denied.statusCode, 403)
  assert.deepEqual(denied.json(), { status: 'access_denied' })

  // Infrastructure failure: commerce_unavailable redacted to the request trace (F-02).
  failWith = 'commerce_unavailable'
  const unavailable = await read()
  assert.equal(unavailable.statusCode, 503)
  assert.equal(unavailable.json().status, 'commerce_unavailable')
  assert.ok(unavailable.json().trace)

  failWith = 'invalid_request'
  assert.equal((await read()).statusCode, 400)
  failWith = 'domain'
  const unexpected = await read()
  assert.equal(unexpected.statusCode, 503)
  assert.equal(unexpected.json().status, 'unavailable')
  assert.ok(unexpected.json().trace)
  failWith = 'none'

  // Strict input discipline: the read accepts no parameters at all (§6).
  assert.equal((await read(tokenA, `${routes.apiCheckoutStatus}?checkout=${randomUUID()}`)).statusCode, 400)
  assert.equal((await read(tokenA, `${routes.apiCheckoutStatus}?outcome=success`)).statusCode, 400)
  assert.equal((await read(tokenA, `${routes.apiCheckoutStatus}?unknown=1`)).statusCode, 400)

  // Gateway classification: auth-gated, no mutation surface (§6).
  const { cookie: _session, ...gatewayHeaders } = headers
  assert.equal((await app.inject({ method: 'GET', url: routes.apiCheckoutStatus, headers: gatewayHeaders })).statusCode, 401)
  assert.equal((await app.inject({
    method: 'GET', url: routes.apiCheckoutStatus,
    headers: { ...headers, [authIngress.gateway]: 'forged' },
  })).statusCode, 403)
  assert.equal((await app.inject({ method: 'POST', url: routes.apiCheckoutStatus, headers })).statusCode, 404)
  assert.equal((await app.inject({ method: 'DELETE', url: routes.apiCheckoutStatus, headers })).statusCode, 404)

  // Telemetry carries outcomes only — no account, checkout, provider or subject identifiers.
  assert.ok(reports.length > 0)
  const serialized = JSON.stringify(reports)
  assert.doesNotMatch(serialized, /baa57201|3f9d8c22|user_|pass\.synthetic/)
})

test('commerce HTTP composition fails closed on deployment mismatch and missing identity', async () => {
  const clerk = createClerkVerifier(deployment, async () => Response.json(providerSession()))
  const authDeps = {
    deployment,
    clerk,
    store: {
      resolve: async () => ({ status: 'verified' as const, accountId }),
      provision: async () => { assert.fail('commerce routes must not provision') },
    },
    limiter: { reserve: async () => () => undefined },
    runtimeContext,
    currentRuntime: () => verificationRuntimeFixture('test'),
    report: () => {},
  }
  const commerce = {
    environment: 'test' as const,
    issuer: 'https://foreign.example',
    checkReadiness: async () => {},
    readPassStatus: async () => assert.fail('must not be reached'),
    readCheckoutStatus: async () => assert.fail('must not be reached'),
    readPublicRoutes: async () => ({ status: 'unavailable' as const }),
  }
  assert.throws(() => createApi(fixtureBindings, async () => {}, authDeps, undefined, undefined, undefined, { commerce }),
    /Commerce HTTP requires matching identity deployment/)

  // Without the commerce store the pass-status route never exists: no bypass surface.
  const bare = createApi(fixtureBindings, async () => {})
  await bare.app.ready()
  assert.equal((await bare.app.inject({ method: 'GET', url: routes.apiPassStatus, headers })).statusCode, 404)
  assert.equal((await bare.app.inject({ method: 'GET', url: routes.apiCheckoutStatus, headers })).statusCode, 404)
  await bare.app.close()
})
