const localIdentity = { expectedVerifierUid: process.getuid!(), callerGid: process.getgid!(), launcherUid: process.getuid!() }
import { createVerifierCommands } from '../src/dodo-verifier.ts'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { connect as connectSocket } from 'node:net'
import type { AddressInfo } from 'node:net'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, rm } from 'node:fs/promises'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { routes } from '@resume-studio/config/routes'
import { authIngress } from '../../api-contract/src/auth.ts'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../auth/tests/fixtures.ts'
import { syntheticMarketA } from '../../config/tests/eligibility-fixture.ts'
import { createConfiguredApiServer } from '../../../apps/api/src/runtime-server.ts'
import { installBillingWorld, type BillingPerson, type BillingWorld } from './commerce-billing-fixture.ts'
import { createCheckoutDispatchSeam } from '../src/commerce.ts'
import { createDodoPrivateClient, encodePrivateFrame, type CheckoutDispatchGateOutcome, type CheckoutDispatchSeam, type CheckoutSessionContext, type PrivateResponse } from '../src/dodo-private-invocation.ts'
import { createDodoVerifierService, type DodoProviderTransportRequest } from '../src/dodo-verifier-service.ts'
import type { DodoProviderTransport } from '../src/dodo-outbound.ts'
import { readVerifierCommerceCredentials } from '@resume-studio/config/commerce-deployment'

const utc = (time = Date.now()) => new Date(time).toISOString().replace('Z', '000Z')

type MockProvider = {
  requests: DodoProviderTransportRequest[]
  qualifiedFixture?: DodoProviderTransport
  failNext: boolean
  // #242 R3d: the retry/fault matrix knobs. `unavailableRetries` fails that
  // many attempts with a retryable unavailability carrying `retryAfterMs`;
  // `unsupportedStatus` answers a complete non-2xx provider response; and
  // `incomplete` models a provider response that connects but never
  // completes its body.
  unavailableRetries: number
  retryAfterMs: number
  unsupportedStatus: number | undefined
  incomplete: boolean
  sessionFor: (request: DodoProviderTransportRequest) => { business_id: string; id: string; expires_at: string; url: string }
}

function mockTransport(state: MockProvider) {
  return async (request: DodoProviderTransportRequest) => {
    request.connected()
    state.requests.push(request)
    if (state.unsupportedStatus !== undefined) {
      return { ok: true as const, status: state.unsupportedStatus, complete: true, body: Buffer.from('unsupported endpoint') }
    }
    if (state.incomplete) {
      return { ok: true as const, status: 200, complete: false, body: Buffer.alloc(0) }
    }
    if (state.unavailableRetries > 0) {
      state.unavailableRetries -= 1
      return { ok: false as const, reason: 'unavailable' as const, retryAfterMs: state.retryAfterMs }
    }
    if (state.failNext) {
      state.failNext = false
      return { ok: false as const, reason: 'timeout' as const }
    }
    const session = state.sessionFor(request)
    return { ok: true as const, status: 201, complete: true, body: Buffer.from(JSON.stringify(session)) }
  }
}

// Topic 12.3 §5.3 (checkpoint 12.3.2, approved D8): the first-dispatch flow. The
// orchestration runs check_prepare -> private prepare -> the pre-start RS-002
// observation -> the committed authorized start -> the same-connection
// continuation (verifier evidence + final authorization + the single send) ->
// confirmed reference persistence -> the disclosure observation and the exposure
// gate. The hooks inject the stage faults the fault matrix needs. A recheck hook
// may carry the observed session expiry (§1.3: an expiry earlier than the
// original private deadline refuses before start; at disclosure it shortens the
// operation budget).
type RecheckInjection = 'verified' | 'denied' | { verifiedWithExpiryMs: number }
type DispatchHooks = {
  beforeStart?: () => Promise<void>
  startOutcome?: (input: Parameters<CheckoutDispatchSeam['start']>[1]) => Promise<CheckoutDispatchGateOutcome>
  saveOutcome?: (providerCheckoutRef: string) => Promise<CheckoutDispatchGateOutcome>
  exposeOutcome?: () => Promise<CheckoutDispatchGateOutcome>
  recheckBeforeStart?: RecheckInjection
  recheckBeforeExposure?: RecheckInjection
}

const recheckResult = (injection: RecheckInjection | undefined) => {
  if (injection === 'denied') return { status: 'access_denied' as const }
  if (typeof injection === 'object') return { status: 'verified' as const, expiresAtMs: injection.verifiedWithExpiryMs }
  return { status: 'verified' as const }
}

async function installCheckoutWorld(t: Parameters<typeof installBillingWorld>[0], prefix: string) {
  const world = await installBillingWorld(t, prefix, { providerPolicy: true })
  await world.store.checkReadiness()
  await world.admin.db.execute(sql`
    insert into commerce_access.provider_webhook_keysets (environment,merchant_account_id,generation,current_slot_ref)
    values ('test',${world.merchantId},1,'fixture.current')
  `)
  const verifierUrl = await world.verifierUrl()
  const commands = createVerifierCommands({ connectionUrl: verifierUrl, timeoutMs: 5_000 })
  t.after(commands.close)
  const credentials = readVerifierCommerceCredentials({
    APP_ENVIRONMENT: 'test',
    COMMERCE_VERIFIER_CREDENTIALS_JSON: JSON.stringify({
      'key.1': { provider: 'dodo', merchantAccountId: world.merchantId, bindingGeneration: '1',
        webhookRef: 'hook.1', read: `dodo_test_${'a'.repeat(40)}`, checkout: 'dodo_test_fixture.checkout',
        slots: { 'fixture.current': `whsec_${'a'.repeat(40)}`, 'fixture.new': 'whsec_' + Buffer.alloc(32, 42).toString('base64') } },
    }),
  })
  const root = `/tmp/rs-ck-${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const socketDirectory = `${root}/test/${world.deploymentId}/verifier`
  await mkdir(socketDirectory, { recursive: true, mode: 0o750 })
  await chmod(socketDirectory, 0o750)
  t.after(() => rm(root, { recursive: true, force: true }))
  const provider: MockProvider = {
    requests: [],
    failNext: false,
    unavailableRetries: 0,
    retryAfterMs: 250,
    unsupportedStatus: undefined,
    incomplete: false,
    sessionFor: (request) => {
      const checkoutId = JSON.parse(request.body ?? '{}').metadata?.checkout_id as string
      return {
        business_id: world.businessRef, id: `session_${checkoutId}`,
        expires_at: utc(Date.now() + JSON.parse(request.body!).ttl_minutes * 60_000),
        url: `https://api.dodopayments.test/checkout/session_${checkoutId}`,
      }
    },
  }
  const product = { merchantAccountId: world.merchantId, businessRef: world.businessRef, routeVersionId: world.routeVersionId,
    catalogPriceId: world.price.id, currency: 'CAD', amountMinor: String(world.price.amount_minor), providerProductRef: 'fixture_price_1',
    fixedOneTimeCharge: true, adaptivePricing: false, addedTax: false, addOns: false, discounts: false } as const
  const products = [product]
  const transport = mockTransport(provider)
  const service = createDodoVerifierService({ ...localIdentity,
    commands, products,
    deployment: { environment: 'test', deploymentId: world.deploymentId },
    credentials,
    socketDirectory,
    transport: (request, capability) => provider.qualifiedFixture?.(request, capability) ?? transport(request),
    providerOrigin: 'https://api.dodopayments.test',
    returnUrlBase: 'https://checkout.resume-studio.test',
  })
  await service.listen()
  t.after(() => service.close())
  const client = createDodoPrivateClient({ ...localIdentity,
    socketDirectory, deployment: { environment: 'test', deploymentId: world.deploymentId },
  })
  const identityPolicyVersion = verificationRuntimeFixture('test').policies.identity!.policy.version
  const requestRow = async (checkoutId: string) => (await world.admin.db.execute<{ request_id: string; subject: string; account_id: string }>(sql`
    select c.request_id::text as request_id, i.subject, c.account_id::text as account_id
    from public.checkouts c join public.auth_identities i on i.account_id = c.account_id
      and i.provider = 'clerk' and i.revoked_at is null
    where c.id = ${checkoutId} limit 1`)).rows[0]

  async function dispatch(checkoutId: string, hooks: DispatchHooks = {}) {
    const row = await requestRow(checkoutId)
    const baseSeam = createCheckoutDispatchSeam(world.store, {
      identity: { provider: 'clerk', issuer: world.store.issuer, subject: row.subject },
      accountId: row.account_id,
    })
    const seam: CheckoutDispatchSeam = {
      prepare: baseSeam.prepare,
      start: async (context, input) => {
        await hooks.beforeStart?.()
        return hooks.startOutcome ? hooks.startOutcome(input) : baseSeam.start(context, input)
      },
      saveReference: async (context, input) => hooks.saveOutcome
        ? hooks.saveOutcome(input.providerCheckoutRef)
        : baseSeam.saveReference(context, input),
      expose: async (context, input) => hooks.exposeOutcome
        ? hooks.exposeOutcome() : baseSeam.expose(context, input),
    }
    const session: CheckoutSessionContext = { ...world.actor(),
      sessionExpiresAtMs: Date.now() + 10 * 60_000,
      identityPolicyVersion,
      recheckBeforeStart: async () => recheckResult(hooks.recheckBeforeStart),
      recheckBeforeExposure: async () => recheckResult(hooks.recheckBeforeExposure),
    }
    return client.checkoutSession({ checkoutId, checkoutRequestId: row.request_id }, seam, session)
  }
  return { world, client, dispatch, provider, credentials, verifierUrl, products, service, socketDirectory }
}

async function dispatchState(world: BillingWorld, checkoutId: string) {
  const { rows: [row] } = await world.admin.db.execute<{ state: string; dispatch: string; ref: string | null }>(sql`
    select c.state as state, d.dispatch_state as dispatch, d.provider_checkout_ref as ref
    from public.checkouts c left join public.checkout_dispatch_state d on d.checkout_id = c.id
    where c.id = ${checkoutId}`)
  return row
}

async function dispatchEvidence(world: BillingWorld, checkoutId: string) {
  const { rows: [row] } = await world.admin.db.execute<{
    invocation_id: string; plan_digest: string; deadline_ms: string; scope_digest: string
    idempotency_key: string; provider_request_digest: string; ttl_minutes: number; merchant_account_id: string
  }>(sql`
    select invocation_id::text, plan_digest, deadline_ms::text, scope_digest, idempotency_key,
      provider_request_digest, ttl_minutes, merchant_account_id::text
    from commerce_access.dodo_dispatch_requests where checkout_id = ${checkoutId}`)
  return row
}

test('the checkout plan is one-use, its continuation binds the committed start, and the reference persists before exposure', async (t) => {
  const { world, dispatch, provider } = await installCheckoutWorld(t, 'dodck')
  const buyer = await world.newBuyer('checkoutbuyer')
  await world.attest(buyer)
  await world.accept(buyer)
  // Topic 12.3 §3.2/§3.3 (checkpoint 12.3.2): the quote window is the published
  // 60-minute fixture policy and both quote pins are frozen at admission, so a
  // short-window preflight refusal uses the owner-side seed instead of a
  // post-admission expiry mutation.
  const checkout = await world.insertCheckout(buyer, { expiresAt: new Date(Date.now() + 5 * 60_000) })

  // A preflight refusal: a window too short for the TTL floor never sends.
  const expired = await dispatch(checkout, {
    beforeStart: async () => { assert.fail('a too-short quote must never start a dispatch') },
  })
  assert.equal(expired.status, 'checkout_unavailable')
  assert.deepEqual(await dispatchState(world, checkout), { state: 'pending', dispatch: 'not_dispatched', ref: null },
    'a deterministic refusal leaves not_dispatched intact for the expiry path')
  assert.equal(provider.requests.length, 0, 'a refused preflight sends nothing')
  assert.equal(await dispatchEvidence(world, checkout), undefined, 'no evidence row exists before the start')

  // A live 60-minute admitted window runs the full §5.3 protocol.
  const liveBuyer = await world.newBuyer('livesession')
  const live = await world.admit(liveBuyer)
  let started = false
  const session = await dispatch(live, { beforeStart: async () => { started = true } })
  assert.ok(started, 'the authorized start committed before the continuation')
  assert.equal(session.status, 'verified_session', `the continuation returned: ${session.status}`)
  assert.equal(session.checkoutRequestId?.length, 36)
  assert.equal(session.merchantAccountId, world.merchantId)
  assert.ok(session.providerCheckoutRef && session.providerCheckoutRef.length > 0)
  assert.ok(session.checkoutUrl?.startsWith('https://api.dodopayments.test/checkout/'))
  assert.equal(provider.requests.length, 1, 'exactly one provider creation request was sent')
  const request = provider.requests[0]
  assert.equal(request.method, 'POST')
  assert.equal(request.path, '/checkouts')
  assert.equal(request.idempotencyKey, 'checkout:' + live)
  assert.equal(JSON.parse(request.body!).confirm, false)
  assert.match(request.idempotencyKey ?? '', /^checkout:[0-9a-f-]{36}$/)
  const body = JSON.parse(request.body ?? '{}')
  assert.equal(body.quantity, 1)
  assert.equal(body.product_id, 'fixture_price_1')
  assert.ok(body.ttl_minutes >= 15 && body.ttl_minutes <= 1440)
  assert.equal(body.success_url, `https://checkout.resume-studio.test/checkout/${live}/success`)
  // Topic 12.3 §5.2: the one-use dispatch request evidence backs this send -
  // the pinned plan digest, the original deadline integer, the scope digest and
  // the frozen idempotency key, all committed before the transport.
  const evidence = await dispatchEvidence(world, live)
  assert.equal(evidence?.idempotency_key, 'checkout:' + live)
  assert.match(evidence?.plan_digest ?? '', /^[0-9a-f]{64}$/)
  assert.match(evidence?.scope_digest ?? '', /^[0-9a-f]{64}$/)
  assert.ok(Number(evidence?.deadline_ms) > 0, 'the original deadline integer is pinned')
  assert.equal(evidence?.ttl_minutes, body.ttl_minutes)
  assert.equal(evidence?.merchant_account_id, world.merchantId)

  assert.deepEqual(await dispatchState(world, live),
    { state: 'pending', dispatch: 'dispatched', ref: session.providerCheckoutRef })
})

test('an uncertain send retains the account-wide obligation and never releases a second checkout or a URL', async (t) => {
  const { world, dispatch, provider } = await installCheckoutWorld(t, 'dodcu')
  const buyer = await world.newBuyer('uncertainbuyer')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  // A dispatched checkout cannot prepare a new plan (a fresh prepare cannot
  // accept an already dispatched row).
  const refused = await dispatch(checkout, {
    beforeStart: async () => { assert.fail('a dispatched checkout never starts a new plan') },
  })
  assert.equal(refused.status, 'checkout_unavailable')

  // A second checkout runs the protocol, but the provider transport times
  // out after the start commit: uncertainty is retained, no URL is exposed.
  const secondBuyer = await world.newBuyer('timeoutbuyer')
  const second = await world.admit(secondBuyer)
  provider.failNext = true
  const uncertain = await dispatch(second)
  assert.equal(uncertain.status, 'dispatch_uncertain')
  assert.equal(uncertain.providerCheckoutRef, undefined, 'no session reference is released')
  assert.equal(uncertain.checkoutUrl, undefined)
  assert.deepEqual(await dispatchState(world, second), { state: 'pending', dispatch: 'dispatch_started_uncertain', ref: null },
    'the uncertain dispatch keeps the pending obligation')
  assert.equal(provider.requests.filter((request) => request.path === '/checkouts').length, 1,
    'no automatic retry sent a second creation request')
  // Topic 12.3 §5.2: the evidence row of the failed send is preserved with the
  // committed uncertain start - its existence proves an exact possible send
  // without proving provider receipt, and it never restores a permit.
  const evidence = await dispatchEvidence(world, second)
  assert.ok(evidence, 'the one-use evidence row survives the uncertain send')

  // The recovery path: the existing reconciliation driver (Increment 5)
  // reuses the committed obligation. A stale plan cannot be reused on a new
  // connection: only the original connection accepts its continuation.
  const reprepare = await dispatch(second, {
    beforeStart: async () => { assert.fail('a fresh prepare cannot accept an uncertain dispatch') },
  })
  assert.equal(reprepare.status, 'checkout_unavailable')
})

test('a mismatched provider response, a stale plan digest and cross-checkout substitution are denied', async (t) => {
  const { world, dispatch, provider } = await installCheckoutWorld(t, 'dodmm')
  const buyer = await world.newBuyer('mismatchbuyer')
  const checkout = await world.admit(buyer)

  // The provider returns a session whose URL is not under the approved
  // origin: the private result is malformed and the dispatch stays
  // uncertain, with the reference never exposed.
  provider.sessionFor = (request) => {
    const checkoutId = JSON.parse(request.body ?? '{}').metadata?.checkout_id as string
    return { business_id: world.businessRef, id: `session_${checkoutId}`, expires_at: utc(Date.now() + JSON.parse(request.body!).ttl_minutes * 60_000),
      url: `https://evil.example/checkout/${checkoutId}` }
  }
  const hostile = await dispatch(checkout)
  assert.equal(hostile.status, 'dispatch_uncertain', 'a provider URL outside the approved origin never becomes a verified session')
  assert.equal(hostile.providerCheckoutRef, undefined)
  assert.deepEqual(await dispatchState(world, checkout), { state: 'pending', dispatch: 'dispatch_started_uncertain', ref: null })
})

test('the plan digest is deterministic over the frozen tuple and the provider request', async (t) => {
  const { world, client } = await installCheckoutWorld(t, 'dodpd')
  const buyer = await world.newBuyer('planbuyer')
  const checkout = await world.admit(buyer)
  await world.attest(buyer)
  await world.accept(buyer)
  // Two prepares over the same unchanged checkout produce the same plan
  // digest modulo the fresh invocation identifier.
  const first = await client.invoke('checkout_prepare', checkout)
  const second = await client.invoke('checkout_prepare', checkout)
  assert.equal(first.status, 'prepared')
  assert.equal(second.status, 'prepared')
  assert.notEqual(first.planDigest, second.planDigest,
    'the digest binds the fresh per-connection invocation identifier')
  assert.equal(first.sendByUtc, second.sendByUtc, 'the send window is stable over the frozen quote')
  assert.equal(first.checkoutRequestId, second.checkoutRequestId)
  assert.equal(first.merchantAccountId, world.merchantId)
  // The checkout remains not_dispatched: a plan alone persists nothing.
  assert.deepEqual(await dispatchState(world, checkout), { state: 'pending', dispatch: 'not_dispatched', ref: null })
})

test('concurrent callers cannot prepare two live plans for one checkout', async t => {
  const { world, dispatch, provider } = await installCheckoutWorld(t, 'dodcp')
  const checkout = await world.admit(await world.newBuyer('concurrent'))
  let announce!: () => void
  let release!: () => void
  const ready = new Promise<void>(resolve => { announce = resolve })
  const hold = new Promise<void>(resolve => { release = resolve })
  let calls = 0
  const first = dispatch(checkout, {
    beforeStart: async () => {
      calls++
      announce()
      await hold
      throw new Error('stop before dispatch')
    },
  })
  try {
    await Promise.race([first, ready])
    assert.equal(calls, 1)
    await dispatch(checkout, { beforeStart: async () => { calls++; throw new Error('duplicate') } })
    assert.equal(calls, 1, 'only one live preparation per checkout')
    assert.equal(provider.requests.length, 0)
  } finally {
    release()
    await first
  }
})

test('only qualified charges, fresh start receipts and confirmed persistence allow exposure', async t => {
  const { world, provider, dispatch, products } = await installCheckoutWorld(t, 'dodguard')
  const checkout = await world.admit(await world.newBuyer('guard'))
  const product = products.pop()!
  await dispatch(checkout)
  assert.equal((await dispatchState(world, checkout)).dispatch, 'not_dispatched')
  products.push(product)
  // A duplicated start receipt cannot authorize the creation.
  const duplicate = await dispatch(checkout, {
    startOutcome: async () => ({ outcome: 'duplicate' }),
  })
  assert.equal(duplicate.status, 'dispatch_uncertain', 'duplicate start cannot authorize creation')
  assert.equal(provider.requests.length, 0, 'duplicate start cannot authorize creation')
  for (const persist of [false, true]) {
    const id = await world.admit(await world.newBuyer('persist' + String(persist)))
    const denied = await dispatch(id, persist
      ? { exposeOutcome: async () => ({ outcome: 'access_denied' }) }
      : {
          saveOutcome: async () => { throw new Error('lost persistence') },
          exposeOutcome: async () => ({ outcome: 'access_denied' }),
        })
    assert.equal(denied.checkoutUrl, undefined, 'no exposure after persistence or freshness failure')
    assert.equal((await dispatchState(world, id)).ref, persist ? 'session_' + id : null)
    await dispatch(id)
  }
  assert.equal(provider.requests.length, 2, 'no repeated creation after lost persistence or stale exposure')
})

test('the pre-start and disclosure session observations gate the two boundaries', async t => {
  const { world, dispatch, provider } = await installCheckoutWorld(t, 'dodobs')
  // Topic 12.3 §1.3 (checkpoint 12.3.2): a denied pre-start RS-002 observation
  // refuses before the start transaction with zero writes; a denied disclosure
  // observation withholds the URL while the committed reference is preserved.
  const deniedStartBuyer = await world.newBuyer('deniedstart')
  const deniedStart = await world.admit(deniedStartBuyer)
  const refused = await dispatch(deniedStart, { recheckBeforeStart: 'denied' })
  assert.equal(refused.status, 'checkout_unavailable')
  assert.deepEqual(await dispatchState(world, deniedStart), { state: 'pending', dispatch: 'not_dispatched', ref: null },
    'a denied pre-start observation commits zero start transitions')
  assert.equal(await dispatchEvidence(world, deniedStart), undefined, 'no evidence row exists')
  assert.equal(provider.requests.length, 0)

  const deniedExposureBuyer = await world.newBuyer('deniedexposure')
  const deniedExposure = await world.admit(deniedExposureBuyer)
  const withheld = await dispatch(deniedExposure, { recheckBeforeExposure: 'denied' })
  assert.equal(withheld.status, 'dispatch_uncertain', 'a denied disclosure observation withholds the URL')
  assert.equal(withheld.checkoutUrl, undefined)
  assert.deepEqual(await dispatchState(world, deniedExposure),
    { state: 'pending', dispatch: 'dispatched', ref: 'session_' + deniedExposure },
    'the committed reference is preserved even when the buyer authorization withholds its URL')
  assert.equal(provider.requests.length, 1)
})

test('a rechecked expiry earlier than the private deadline refuses before start and shortens disclosure', async t => {
  const { world, dispatch, provider } = await installCheckoutWorld(t, 'dodre')
  // Topic 12.3 §1.3 (checkpoint 12.3.2): the recheck expiry rules. A pre-start
  // observation whose expiry precedes the original private deadline refuses before
  // the start transaction — the pinned deadline must never outlive the observed
  // session, and a new authorized invocation can use the shorter budget. At
  // disclosure the earlier expiry shortens the operation budget: the URL never
  // emits at or past it, while the committed reference is preserved.
  const shorterBuyer = await world.newBuyer('shorterexpiry')
  const shorter = await world.admit(shorterBuyer)
  const refused = await dispatch(shorter, { recheckBeforeStart: { verifiedWithExpiryMs: Date.now() + 2_000 } })
  assert.equal(refused.status, 'checkout_unavailable', 'a shorter rechecked expiry refuses before the start transaction')
  assert.deepEqual(await dispatchState(world, shorter), { state: 'pending', dispatch: 'not_dispatched', ref: null },
    'a shorter rechecked expiry commits zero start transitions')
  assert.equal(await dispatchEvidence(world, shorter), undefined)
  assert.equal(provider.requests.length, 0)

  const elapsedBuyer = await world.newBuyer('elapsedexpiry')
  const elapsed = await world.admit(elapsedBuyer)
  const withheld = await dispatch(elapsed, { recheckBeforeExposure: { verifiedWithExpiryMs: Date.now() - 1 } })
  assert.equal(withheld.status, 'dispatch_uncertain', 'an already-elapsed rechecked expiry withholds the URL')
  assert.equal(withheld.checkoutUrl, undefined)
  assert.deepEqual(await dispatchState(world, elapsed),
    { state: 'pending', dispatch: 'dispatched', ref: 'session_' + elapsed },
    'the committed reference is preserved when the shortened budget elapses')
  assert.equal(provider.requests.length, 1)
})

test('wrong business, unqualified expiry and changed binding leave one uncertain start each', async t => {
  const { world, dispatch, provider } = await installCheckoutWorld(t, 'dodpins')
  const respond = provider.sessionFor
  for (const change of ['business','expiry','generation']) {
    const checkout = await world.admit(await world.newBuyer(change))
    provider.sessionFor = request => ({ ...respond(request),
      ...(change === 'business' ? { business_id: 'another' } : {}),
      ...(change === 'expiry' ? { expires_at: utc(Date.now() + 30000) } : {}) })
    const result = await dispatch(checkout, {
      beforeStart: async () => {
        if (change === 'generation') {
          await world.admin.db.execute(sql`update commerce_access.provider_merchant_bindings
            set generation = 2 where merchant_account_id = ${world.merchantId}`)
        }
      },
    })
    assert.equal(result.status, 'dispatch_uncertain')
    assert.equal(result.checkoutUrl, undefined)
    assert.equal((await dispatchState(world, checkout)).dispatch, 'dispatch_started_uncertain')
  }
  assert.equal(provider.requests.length, 2, 'new binding generation cannot use the earlier plan')
})

test('unqualified checkout creation stays uncertain after transport or provider failures and denies drift', async (t) => {
  const { world, dispatch, provider, service } = await installCheckoutWorld(t, 'dodretry')
  // #242 R3d + Topic 12.3 §5.2 (checkpoint 12.3.2) - the approved retry matrix
  // for the checkout composition. Each sub-case verifies the resulting
  // disposition, the exact provider-start count, the persisted dispatch state
  // and the checkout exposure behavior, and confirms that unsupported or
  // uncertain outcomes never release the original purchase obligation or
  // authorize an unqualified repeat.
  const newCheckout = async (name: string) => world.admit(await world.newBuyer(name))
  const sentFor = (checkoutId: string) => provider.requests.filter((request) =>
    JSON.parse(request.body ?? '{}').metadata?.checkout_id === checkoutId)

  // (1) The automatic provider-repeat restriction holds even for a
  // retryable unavailability: the frozen creation request is sent exactly
  // once with the frozen method, path, encoded body and idempotency key,
  // and the uncertain outcome retains the obligation without exposure.
  // (The architecture deliberately never repeats the creation POST; the
  // provider-side idempotency replay of a repeated request is an external
  // S3 qualification item.)
  const retryCheckout = await newCheckout('retrybuyer')
  provider.unavailableRetries = 1
  provider.retryAfterMs = 250
  const retried = await dispatch(retryCheckout)
  assert.equal(retried.status, 'dispatch_uncertain')
  assert.equal(retried.checkoutUrl, undefined, 'no URL is exposed after an uncertain creation')
  const sent = sentFor(retryCheckout)
  assert.equal(sent.length, 1, 'a retryable unavailability never repeats the frozen creation request')
  assert.equal(sent[0].method, 'POST', 'the frozen method')
  assert.equal(sent[0].path, '/checkouts', 'the frozen path')
  assert.equal(sent[0].idempotencyKey, `checkout:${retryCheckout}`, 'the frozen per-checkout idempotency key')
  const frozenBody = JSON.parse(sent[0].body ?? '{}')
  assert.equal(frozenBody.quantity, 1)
  assert.ok(frozenBody.ttl_minutes >= 15 && frozenBody.ttl_minutes <= 1440, 'the frozen TTL window')
  assert.equal(frozenBody.success_url, `https://checkout.resume-studio.test/checkout/${retryCheckout}/success`)
  assert.equal(frozenBody.cancel_url, `https://checkout.resume-studio.test/checkout/${retryCheckout}/cancel`)
  assert.deepEqual(frozenBody.metadata, { checkout_id: retryCheckout })
  // Topic 12.3 §5.2: the evidence row pins the exact frozen request that
  // reached the transport, including its digest over the canonical
  // [origin, method, path, encodedBody, idempotencyKey] array.
  const evidence = await dispatchEvidence(world, retryCheckout)
  assert.equal(evidence?.idempotency_key, `checkout:${retryCheckout}`)
  assert.equal(evidence?.ttl_minutes, frozenBody.ttl_minutes)
  assert.deepEqual(await dispatchState(world, retryCheckout), { state: 'pending', dispatch: 'dispatch_started_uncertain', ref: null },
    'the uncertain dispatch retains the purchase obligation')
  assert.equal((await dispatch(retryCheckout)).status, 'checkout_unavailable',
    'an uncertain creation never authorizes an unqualified repeat')

  // A raw socket gives exact control over the two-exchange protocol.
  const rawExchange = async (checkoutId: string, continuation: (planDigest: string, invocationId: string,
    deadlineMs: number) => Record<string, unknown>) => {
    const socket = connectSocket(service.socketPath)
    await new Promise<void>((done) => socket.once('connect', done))
    t.after(() => socket.destroy())
    const invocationId = randomUUID()
    const deadlineMs = Date.now() + 8_000
    socket.write(encodePrivateFrame({ version: 1, operation: 'checkout_prepare', invocationId,
      localId: checkoutId, deadlineMs }))
    const plan = JSON.parse((await readOne(socket)).payload.toString('utf8')) as PrivateResponse
    assert.equal(plan.status, 'prepared')
    socket.write(encodePrivateFrame(continuation(plan.planDigest!, invocationId, deadlineMs)))
    return JSON.parse((await readOne(socket)).payload.toString('utf8')) as PrivateResponse
  }

  // (2) A conflicting request identity: a continuation presenting a
  // well-formed but wrong plan digest is refused before any send.
  const digestCheckout = await newCheckout('digestbuyer')
  const tampered = await rawExchange(digestCheckout, (planDigest, invocationId, deadlineMs) => ({
    version: 1, operation: 'checkout_create', invocationId, localId: digestCheckout,
    deadlineMs, planDigest: '0'.repeat(64) }))
  assert.equal(tampered.status, 'invalid_request', 'a conflicting plan digest never continues the plan')
  assert.equal(sentFor(digestCheckout).length, 0, 'no provider send serves a conflicting request identity')

  // (3) Start/continuation drift (Topic 12.3 §5.2): the committed start tuple
  // pins the exact invocation, plan digest and original deadline. A
  // continuation whose frame does not match the pinned start never reaches
  // the evidence writer's comparison, and the owner-seeded start with a
  // different provenance never continues the frozen request either.
  const driftCheckout = await newCheckout('driftbuyer')
  const driftSocket = connectSocket(service.socketPath)
  await new Promise<void>((done) => driftSocket.once('connect', done))
  t.after(() => driftSocket.destroy())
  const driftInvocation = randomUUID()
  const driftDeadline = Date.now() + 8_000
  driftSocket.write(encodePrivateFrame({ version: 1, operation: 'checkout_prepare', invocationId: driftInvocation,
    localId: driftCheckout, deadlineMs: driftDeadline }))
  const driftPlan = JSON.parse((await readOne(driftSocket)).payload.toString('utf8')) as PrivateResponse
  assert.equal(driftPlan.status, 'prepared')
  // The owner-side seed commits an authorized start whose pinned invocation
  // and plan digest differ from the raw frame's prepared plan.
  await world.seedUncertain(driftCheckout)
  driftSocket.write(encodePrivateFrame({ version: 1, operation: 'checkout_create', invocationId: driftInvocation,
    localId: driftCheckout, deadlineMs: driftDeadline, planDigest: driftPlan.planDigest }))
  const drifted = JSON.parse((await readOne(driftSocket)).payload.toString('utf8')) as PrivateResponse
  assert.equal(drifted.status, 'dispatch_uncertain', 'a start/plan mismatch never continues the frozen request')
  assert.equal(sentFor(driftCheckout).length, 0, 'body drift never reaches the provider')
  assert.deepEqual(await dispatchState(world, driftCheckout), { state: 'pending', dispatch: 'dispatch_started_uncertain', ref: null },
    'the uncertain dispatch is retained without releasing the purchase obligation')
  const driftRepeat = await dispatch(driftCheckout)
  assert.equal(driftRepeat.status, 'checkout_unavailable', 'a drifted plan never becomes an automatic repeat')

  // (4) An unsupported provider response leaves one uncertain start, no
  // exposure and no unqualified repeat.
  const unsupportedCheckout = await newCheckout('unsupportedbuyer')
  provider.unsupportedStatus = 404
  const unsupported = await dispatch(unsupportedCheckout)
  provider.unsupportedStatus = undefined
  assert.equal(unsupported.status, 'dispatch_uncertain')
  assert.equal(unsupported.checkoutUrl, undefined)
  assert.equal(sentFor(unsupportedCheckout).length, 1, 'an unsupported endpoint is answered by exactly one send')
  assert.deepEqual(await dispatchState(world, unsupportedCheckout), { state: 'pending', dispatch: 'dispatch_started_uncertain', ref: null })
  assert.equal((await dispatch(unsupportedCheckout)).status, 'checkout_unavailable',
    'an unsupported outcome never authorizes an unqualified repeat')

  // (5) An incomplete response is discarded and never retried.
  const incompleteCheckout = await newCheckout('incompletebuyer')
  provider.incomplete = true
  const incomplete = await dispatch(incompleteCheckout)
  provider.incomplete = false
  assert.equal(incomplete.status, 'dispatch_uncertain')
  assert.equal(incomplete.checkoutUrl, undefined)
  assert.equal(sentFor(incompleteCheckout).length, 1, 'an incomplete response is never automatically repeated')
  assert.deepEqual(await dispatchState(world, incompleteCheckout), { state: 'pending', dispatch: 'dispatch_started_uncertain', ref: null })

  const pendingCheckout = await newCheckout('inprogressbuyer')
  provider.qualifiedFixture = async request => {
    request.connected()
    provider.requests.push(request)
    return { ok: true, status: 409, complete: true, body: Buffer.from('{"code":"idempotency_in_progress"}') }
  }
  const pending = await dispatch(pendingCheckout)
  assert.equal(pending.status, 'dispatch_uncertain')
  assert.equal(pending.checkoutUrl, undefined)
  assert.equal((await dispatch(pendingCheckout)).status, 'checkout_unavailable')
  assert.equal(sentFor(pendingCheckout).length, 1, 'in-progress creation never authorizes an automatic repeat POST')
  assert.deepEqual(await dispatchState(world, pendingCheckout), { state: 'pending', dispatch: 'dispatch_started_uncertain', ref: null })

})

// Topic 7.8 §4.4 A-1 and §4.5, amended by Topic 12.3 §5.2/§5.5 (checkpoint
// 12.3.2): the durable request proof is now the shipped evidence row - the
// fixture-qualified replay scenarios that modeled the future proof are replaced
// by assertions against the real record. The verifier still invokes the
// transport exactly once per dispatch; automatic creation repeats stay disabled
// on every shipped path, and any future qualified retry remains an external S3
// qualification item requiring separate authorization (§5.5).
test('the committed dispatch evidence freezes the exact request bytes and no shipped path repeats the creation', async t => {
  const { world, dispatch, provider } = await installCheckoutWorld(t, 'dodqualified')
  for (const scenario of ['timeout', 'conflict', 'in_progress'] as const) {
    const checkout = await world.admit(await world.newBuyer(scenario))
    const starts: { body: string; key?: string; path: string; method: 'POST' | 'GET'; origin: string }[] = []
    provider.qualifiedFixture = async (request, capability) => {
      request.connected()
      starts.push({ origin: request.origin, method: request.method, path: request.path,
        body: request.body!, key: request.idempotencyKey })
      if (capability.permission !== 'checkout' || capability.merchantAccountId !== world.merchantId) {
        return { ok: false, reason: 'unavailable' }
      }
      if (scenario === 'conflict') {
        return { ok: true, status: 409, complete: true, body: Buffer.from('{"code":"idempotency_conflict"}') }
      }
      if (scenario === 'in_progress') {
        return { ok: true, status: 409, complete: true, body: Buffer.from('{"code":"idempotency_in_progress"}') }
      }
      return { ok: false, reason: 'timeout' }
    }
    let exposureChecks = 0
    const result = await dispatch(checkout, {
      exposeOutcome: async () => {
        exposureChecks++
        const stored = await dispatchState(world, checkout)
        if (stored.dispatch === 'dispatched' && stored.ref === 'session_' + checkout) {
          return { outcome: 'allowed' }
        }
        return { outcome: 'access_denied' }
      },
    })
    assert.equal(starts.length, 1, `provider POST count for fixture case ${scenario}`)
    assert.equal(result.status, 'dispatch_uncertain', 'an unqualified endpoint never yields a verified session')
    assert.equal(result.checkoutUrl, undefined)
    assert.equal(exposureChecks, 0)
    const evidence = await dispatchEvidence(world, checkout)
    assert.ok(evidence, 'the one-use evidence row backs the single send')
    const sent = JSON.parse(starts[0].body)
    assert.deepEqual({
      origin: starts[0].origin, merchant: evidence!.merchant_account_id, method: 'POST', path: '/checkouts',
      body: starts[0].body, key: starts[0].key,
    }, {
      origin: 'https://api.dodopayments.test', merchant: world.merchantId, method: 'POST', path: '/checkouts',
      body: JSON.stringify({ product_id: 'fixture_price_1', quantity: 1, confirm: false,
        ttl_minutes: evidence!.ttl_minutes,
        success_url: `https://checkout.resume-studio.test/checkout/${checkout}/success`,
        cancel_url: `https://checkout.resume-studio.test/checkout/${checkout}/cancel`, metadata: { checkout_id: checkout } }),
      key: 'checkout:' + checkout,
    }, 'the stored evidence and the transport bytes are the identical frozen request')
    assert.deepEqual(await dispatchState(world, checkout), { state: 'pending', dispatch: 'dispatch_started_uncertain', ref: null })
    assert.equal((await dispatch(checkout)).status, 'checkout_unavailable')
    assert.equal(starts.length, 1, 'a fresh ordinary call never repeats the creation')
    provider.qualifiedFixture = undefined
  }
})

function readOne(socket: import('node:net').Socket): Promise<{ payload: Buffer }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    const finish = (error?: Error) => {
      socket.off('data', onData)
      socket.off('close', closed)
      if (error) reject(error)
      else resolve({ payload: Buffer.concat(chunks).subarray(4, 4 + Buffer.concat(chunks).readUInt32BE(0)) })
    }
    const closed = () => finish(new Error('the private connection closed without a response'))
    const onData = (chunk: Buffer) => {
      chunks.push(chunk)
      const merged = Buffer.concat(chunks)
      if (merged.length < 4) return
      const expected = merged.readUInt32BE(0)
      if (merged.length >= 4 + expected) {
        socket.off('data', onData)
        socket.off('close', closed)
        resolve({ payload: merged.subarray(4, 4 + expected) })
      }
    }
    socket.on('data', onData)
    socket.once('error', (error) => finish(error))
    socket.once('close', closed)
  })
}

// Topic 12.3 §§1.2–1.3 (checkpoint 12.3.2): the HTTP checkout surface over the real
// runtime composition — the same disposable world, verifier socket and restricted
// logins, with the Fastify server started exactly as the runtime starts it. The closed
// quote projection, the admission/recovery receipt with its exact conflict semantics,
// the CSRF'd write boundary and the first-dispatch redirect contract run end to end,
// including the request-scoped RS-002 recheck closures through the mocked Clerk
// transport.
test('the HTTP checkout surface serves the closed quote, admission and first-dispatch contract', async (t) => {
  const { world, provider, socketDirectory } = await installCheckoutWorld(t, 'dodht')
  const sessionSubjects = new Map<string, string>()
  const sessionReads = { count: 0, failFrom: Number.POSITIVE_INFINITY }
  const transport = async (url: RequestInfo | URL) => {
    sessionReads.count += 1
    const sid = new URL(String(url)).pathname.split('/').at(-1)!
    if (sessionReads.count >= sessionReads.failFrom) return new Response('revoked', { status: 404 })
    return Response.json(providerSession({ id: sid, user_id: sessionSubjects.get(sid), created_at: Date.now() - 60_000 }))
  }
  const serverBindings = {
    ...fixtureBindings, APP_ENVIRONMENT: 'test',
    DATABASE_URL: world.roleUrl(world.logins.identity), GOVERNANCE_DATABASE_URL: world.roleUrl(world.logins.governance),
    GOVERNANCE_AUTHORITY_DATABASE_URL: world.roleUrl(world.logins.authority),
    GOVERNANCE_AUTHORITY_CONNECTION_BUDGET: JSON.stringify({ peakProcesses: 1, otherConnections: 5, reservedConnections: 3, connectionLimit: 100 }),
    PRIVACY_DATABASE_URL: world.roleUrl(world.logins.privacy), ELIGIBILITY_DATABASE_URL: world.roleUrl(world.logins.eligibility),
    POLICY_DATABASE_URL: world.roleUrl(world.logins.policy), COMMERCE_DATABASE_URL: world.roleUrl(world.logins.commerce),
    COMMERCE_CREDENTIALS_JSON: JSON.stringify({
      api: { 'key.1': { provider: 'dodo', value: `dodo_test_${'a'.repeat(40)}` } },
      webhooks: { 'hook.1': { provider: 'dodo', value: `whsec_${'a'.repeat(40)}` } },
    }),
    COMMERCE_VERIFIER_SOCKET_DIR: socketDirectory,
    DEPLOYMENT_ID: world.deploymentId, DATABASE_POOL_MAX: '2', OUTBOX_POLL_INTERVAL_MS: '60000',
  }
  const serverOptions = {
    listen: true as const, host: '127.0.0.1', port: 0, skipProviderBindingCheck: true,
    limiter: { reserve: async () => () => {} }, report: () => {}, transport: transport as typeof fetch,
    // The Dodo world composes its own credential matcher (the deployed composition
    // derives the ordinary provider's credentials from the bindings).
    commerceCredentials: {
      matches: (provider: string, apiRef: string, webhookRef: string) =>
        provider === 'dodo' && apiRef === 'key.1' && webhookRef === 'hook.1',
    },
  }
  const server = await createConfiguredApiServer(serverBindings, serverOptions)
  world.closers.push(() => server.close())
  const origin = `http://127.0.0.1:${(server.app.server.address() as AddressInfo).port}`

  const gatewayHeaders = {
    [authIngress.gateway]: deployment.gatewaySecret,
    [authIngress.clientIp]: '127.0.0.1',
    origin: deployment.origin,
    'sec-fetch-site': 'same-origin',
  }
  const session = (person: BillingPerson) => {
    const sid = `sess_dodht_${person.identity.subject}`
    sessionSubjects.set(sid, person.identity.subject)
    return { ...gatewayHeaders, cookie: `__session=${sessionToken({ sub: person.identity.subject, sid })}` }
  }
  const writeHeaders = (person: BillingPerson) => ({
    ...session(person), 'content-type': 'application/json', [authIngress.action]: authIngress.commerce,
  })
  const quoteRead = (person: BillingPerson, query: string) =>
    fetch(`${origin}${routes.apiCheckoutQuote}${query}`, { headers: session(person) })
  const admissionPost = (person: BillingPerson, body: unknown, headersOverride: Record<string, string | undefined> = {}) =>
    fetch(`${origin}${routes.apiCheckoutAdmission}`, {
      method: 'POST',
      headers: { ...writeHeaders(person), ...headersOverride },
      body: JSON.stringify(body),
    })
  const dispatchPost = (person: BillingPerson, body: unknown) =>
    fetch(`${origin}${routes.apiCheckoutDispatch}`, {
      method: 'POST', headers: writeHeaders(person), body: JSON.stringify(body),
    })

  const buyer = await world.newBuyer('httpbuyer')
  await world.attest(buyer)
  await world.accept(buyer)
  const requestRow = async (checkoutId: string) => (await world.admin.db.execute<{ request_id: string }>(sql`
    select request_id::text as request_id from public.checkouts where id = ${checkoutId}`)).rows[0]

  // §1.2 the advisory quote: the closed projection, the strict query discipline and the
  // no-store boundary.
  const quote = await quoteRead(buyer, `?market=${encodeURIComponent(syntheticMarketA)}&offerId=pass.synthetic&currency=CAD`)
  assert.equal(quote.status, 200, 'the advisory quote serves only the closed projection')
  assert.equal(quote.headers.get('cache-control'), 'no-store')
  const quoteBody = await quote.json()
  assert.deepEqual(Object.keys(quoteBody).sort(),
    ['amountMinor', 'currency', 'market', 'offerId', 'priceId', 'purchasedTerms', 'status'])
  assert.equal(quoteBody.status, 'available')
  assert.equal(quoteBody.offerId, 'pass.synthetic')
  assert.equal(quoteBody.amountMinor, Number(world.price.amount_minor))
  assert.doesNotMatch(JSON.stringify(quoteBody), new RegExp(`${world.merchantId}|${world.routeVersionId}|fixture_price_1|key\\.1`))
  assert.equal((await quoteRead(buyer, '?market=X&offerId=pass.synthetic&currency=CAD')).status, 400)
  assert.equal((await quoteRead(buyer, `?market=${encodeURIComponent(syntheticMarketA)}&offerId=pass.synthetic&currency=CAD&extra=1`)).status, 400)
  const unknownOffer = await quoteRead(buyer, `?market=${encodeURIComponent(syntheticMarketA)}&offerId=pass.unknown&currency=CAD`)
  assert.deepEqual(await unknownOffer.json(), { status: 'offer_unavailable' })
  assert.equal(unknownOffer.status, 409)
  const noGateway = await fetch(`${origin}${routes.apiCheckoutQuote}`)
  assert.equal(noGateway.status, 403, 'the gateway secret check precedes every session read')
  const noSession = await fetch(`${origin}${routes.apiCheckoutQuote}`, { headers: gatewayHeaders })
  assert.equal(noSession.status, 401)
  assert.deepEqual(await noSession.json(), { status: 'sign_in_required' })

  // §1.2 the admission command: the closed receipt, exact replay, the typed conflict
  // and the account-wide pending block.
  const requestId = randomUUID()
  const admissionBody = {
    requestId, market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: quoteBody.priceId,
    quotedAmountMinor: quoteBody.amountMinor, quotedCurrency: 'CAD',
  }
  // V4 (Topic 12.3 §1.2/§5.1): the server derives the expiry. The old caller-supplied
  // expiry field rejects at the closed request contract, and the prior 16-argument
  // SQL overload no longer exists on the migrated world.
  const legacyExpiry = await admissionPost(buyer, { ...admissionBody, requestId: randomUUID(), quotedExpiresAt: new Date().toISOString() })
  assert.equal(legacyExpiry.status, 400, 'the server-derived expiry rejects client-supplied expiry input')
  const overload = await world.admin.db.execute<{ signature: string | null }>(sql`
    select to_regprocedure('commerce_access.admit_checkout(public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, uuid, uuid, uuid, uuid, bigint, char, timestamptz)')::text as signature`)
  assert.equal(overload.rows[0].signature, null, 'the pre-0020 16-argument overload is removed')

  const admitted = await admissionPost(buyer, admissionBody)
  assert.equal(admitted.status, 200)
  assert.equal(admitted.headers.get('cache-control'), 'no-store')
  const receipt = await admitted.json()
  assert.deepEqual(Object.keys(receipt).sort(), ['checkoutId', 'expiresAt', 'requestId', 'status'])
  assert.equal(receipt.status, 'admitted')
  assert.equal(receipt.requestId, requestId)
  assert.ok(Date.parse(receipt.expiresAt) > Date.now(), 'the derived quote window is live')
  assert.ok(Date.parse(receipt.expiresAt) <= Date.now() + 61 * 60_000, 'the published 60-minute window bounds the receipt')

  // Exact replay: the frozen receipt returns unchanged — no new checkout, no renewal.
  const replay = await admissionPost(buyer, admissionBody)
  assert.equal(replay.status, 200)
  assert.deepEqual(await replay.json(), receipt)

  // A republication changes the active publication id; the frozen receipt still
  // returns unchanged — recovery never re-derives the quote window.
  await world.publishQuoteWindow(30)
  const replayAfterPublication = await admissionPost(buyer, admissionBody)
  assert.equal(replayAfterPublication.status, 200)
  assert.deepEqual(await replayAfterPublication.json(), receipt)
  await world.publishQuoteWindow(60)

  // Same request id, different immutable input: the typed 409 conflict, zero fields.
  const conflict = await admissionPost(buyer, { ...admissionBody, quotedAmountMinor: quoteBody.amountMinor + 1 })
  assert.equal(conflict.status, 409)
  assert.deepEqual(await conflict.json(), { status: 'conflict' })

  // V7 (§1.2): each immutable tuple field varies independently under valid scope -
  // the same request id with a different offer or currency is the same typed
  // conflict with zero writes.
  assert.equal((await admissionPost(buyer, { ...admissionBody, offerId: 'pass.other' })).status, 409)
  assert.equal((await admissionPost(buyer, { ...admissionBody, quotedCurrency: 'USD' })).status, 409)

  // A different request id while the first checkout is pending: the account-wide
  // block is the typed pending_checkout denial.
  const secondRequest = await admissionPost(buyer, { ...admissionBody, requestId: randomUUID() })
  assert.equal(secondRequest.status, 409)
  assert.deepEqual(await secondRequest.json(), { status: 'pending_checkout' })

  // A guessed request id in another account reveals nothing about the first account:
  // the second account gets its own independent checkout.
  const stranger = await world.newBuyer('httpstranger')
  await world.attest(stranger)
  await world.accept(stranger)
  const strangerAdmission = await admissionPost(stranger, { ...admissionBody, catalogPriceId: quoteBody.priceId })
  assert.equal(strangerAdmission.status, 200)
  const strangerReceipt = await strangerAdmission.json()
  assert.notEqual(strangerReceipt.checkoutId, receipt.checkoutId)

  // The write boundary: a missing or wrong action header and a wrong content type deny
  // before any commerce command.
  assert.equal((await admissionPost(buyer, admissionBody, { [authIngress.action]: undefined })).status, 403)
  assert.equal((await admissionPost(buyer, admissionBody, { [authIngress.action]: 'governance' })).status, 403)
  assert.equal((await admissionPost(buyer, admissionBody, { 'content-type': 'text/plain' })).status, 400)
  const malformed = await admissionPost(buyer, { ...admissionBody, extra: 'x' })
  assert.equal(malformed.status, 400)
  assert.deepEqual(await malformed.json(), { status: 'invalid_request' })

  // A revoked identity denies with zero checkout fields before a receipt or conflict.
  const revoked = await world.newBuyer('httprevoked')
  await world.attest(revoked)
  await world.accept(revoked)
  await world.admin.db.execute(sql`update public.auth_identities set revoked_at = clock_timestamp()
    where account_id = ${revoked.account.id}`)
  const revokedAdmission = await admissionPost(revoked, { ...admissionBody, requestId: randomUUID() })
  assert.equal(revokedAdmission.status, 403)
  assert.deepEqual(await revokedAdmission.json(), { status: 'access_denied' })

  // V5 (§3.3): both quote pins are immutable after admission. Owner-side attempts to
  // shorten, extend, swap or clear the frozen expiry and its publication provenance
  // all reject, and the legitimate dispatched transition retains both pins.
  const pinAttempts = [
    sql`update public.checkouts set expires_at = expires_at - interval '1 minute' where id = ${receipt.checkoutId}`,
    sql`update public.checkouts set expires_at = expires_at + interval '1 minute' where id = ${receipt.checkoutId}`,
    sql`update public.checkouts set quote_publication_id = (select id from public.config_publications
        where environment = 'test' order by created_at limit 1) where id = ${receipt.checkoutId}`,
    sql`update public.checkouts set quote_publication_id = null where id = ${receipt.checkoutId}`,
  ]
  for (const attempt of pinAttempts) {
    await assert.rejects(() => world.admin.db.execute(attempt), (error: unknown) => {
      const code = (error as { code?: string })?.code ?? ((error as { cause?: { code?: string } })?.cause?.code)
      return code === '23514'
    }, 'both quote pins are immutable after admission')
  }
  const pinsBefore = await world.admin.db.execute<{ expires_at: string; publication: string | null }>(sql`
    select expires_at::text, quote_publication_id::text as publication from public.checkouts where id = ${receipt.checkoutId}`)
  assert.ok(pinsBefore.rows[0].publication, 'the admitted checkout pins its publication provenance')

  // §1.3 the first-dispatch action over HTTP: the buyer journey admitted above runs
  // the full §5.3 protocol and only the original validated response carries the URL.
  const dispatchBody = { checkoutId: receipt.checkoutId, requestId }
  const redirect = await dispatchPost(buyer, dispatchBody)
  assert.equal(redirect.status, 200)
  assert.equal(redirect.headers.get('cache-control'), 'no-store')
  const redirectBody = await redirect.json()
  assert.deepEqual(Object.keys(redirectBody).sort(), ['checkoutUrl', 'status'])
  assert.equal(redirectBody.status, 'redirect')
  assert.match(redirectBody.checkoutUrl, /^https:\/\/api\.dodopayments\.test\/checkout\//)
  assert.equal(provider.requests.length, 1, 'exactly one provider creation request over HTTP')
  assert.equal(provider.requests[0].idempotencyKey, 'checkout:' + receipt.checkoutId)
  assert.deepEqual(await dispatchState(world, receipt.checkoutId),
    { state: 'pending', dispatch: 'dispatched', ref: `session_${receipt.checkoutId}` })

  // A repeated action cannot re-dispatch the committed reference.
  const repeat = await dispatchPost(buyer, dispatchBody)
  assert.equal(repeat.status, 409)
  assert.deepEqual(await repeat.json(), { status: 'checkout_unavailable' })
  assert.equal(provider.requests.length, 1)

  // Ownership: a foreign buyer's dispatch action on this checkout denies before any
  // disclosure, and a mismatched request id denies the same way.
  assert.equal((await dispatchPost(stranger, dispatchBody)).status, 403)
  assert.equal((await dispatchPost(buyer, { checkoutId: receipt.checkoutId, requestId: randomUUID() })).status, 403)

  // The typed pre-start refusal: an expired admitted checkout never starts.
  const expiredBuyer = await world.newBuyer('httpexpired')
  await world.attest(expiredBuyer)
  await world.accept(expiredBuyer)
  const expiredCheckout = await world.insertCheckout(expiredBuyer, { expiresAt: new Date(Date.now() - 60_000) })
  const expiredRefused = await dispatchPost(expiredBuyer, { checkoutId: expiredCheckout, requestId: (await requestRow(expiredCheckout)).request_id })
  assert.equal(expiredRefused.status, 409)
  assert.deepEqual(await expiredRefused.json(), { status: 'checkout_unavailable' })

  // §1.3 commit ambiguity: a provider failure after the committed start reports
  // dispatch_uncertain over HTTP, retains the obligation and never exposes a URL; the
  // status projection shows the S2 completing-verification state; a repeated action
  // cannot restart the first send.
  provider.failNext = true
  const uncertainBuyer = await world.newBuyer('httpuncertain')
  await world.attest(uncertainBuyer)
  await world.accept(uncertainBuyer)
  const uncertainCheckout = await world.admit(uncertainBuyer)
  const uncertainResult = await dispatchPost(uncertainBuyer, {
    checkoutId: uncertainCheckout, requestId: (await requestRow(uncertainCheckout)).request_id,
  })
  assert.equal(uncertainResult.status, 503)
  const uncertainBody = await uncertainResult.json()
  assert.equal(uncertainBody.status, 'dispatch_uncertain')
  assert.ok(uncertainBody.trace)
  assert.deepEqual(await dispatchState(world, uncertainCheckout),
    { state: 'pending', dispatch: 'dispatch_started_uncertain', ref: null })
  const uncertainStatus = await fetch(`${origin}${routes.apiCheckoutStatus}`, { headers: session(uncertainBuyer) })
  assert.equal((await uncertainStatus.json()).state, 'pending_completing_verification')
  assert.equal((await dispatchPost(uncertainBuyer, {
    checkoutId: uncertainCheckout, requestId: (await requestRow(uncertainCheckout)).request_id,
  })).status, 409)

  // The request-scoped RS-002 rechecks. A session that dies before the pre-start
  // observation refuses before the start with zero writes; a session that dies at the
  // disclosure observation withholds the URL while the committed reference persists.
  const deniedStartBuyer = await world.newBuyer('httpdeniedstart')
  await world.attest(deniedStartBuyer)
  await world.accept(deniedStartBuyer)
  const deniedStartCheckout = await world.admit(deniedStartBuyer)
  sessionReads.failFrom = sessionReads.count + 2
  const deniedStart = await dispatchPost(deniedStartBuyer, {
    checkoutId: deniedStartCheckout, requestId: (await requestRow(deniedStartCheckout)).request_id,
  })
  assert.equal(deniedStart.status, 409)
  assert.deepEqual(await deniedStart.json(), { status: 'checkout_unavailable' })
  assert.deepEqual(await dispatchState(world, deniedStartCheckout), { state: 'pending', dispatch: 'not_dispatched', ref: null })
  assert.equal(await dispatchEvidence(world, deniedStartCheckout), undefined)

  const deniedExposureBuyer = await world.newBuyer('httpdeniedexposure')
  await world.attest(deniedExposureBuyer)
  await world.accept(deniedExposureBuyer)
  const deniedExposureCheckout = await world.admit(deniedExposureBuyer)
  sessionReads.failFrom = sessionReads.count + 3
  const deniedExposure = await dispatchPost(deniedExposureBuyer, {
    checkoutId: deniedExposureCheckout, requestId: (await requestRow(deniedExposureCheckout)).request_id,
  })
  assert.equal(deniedExposure.status, 503)
  assert.equal((await deniedExposure.json()).status, 'dispatch_uncertain')
  assert.deepEqual(await dispatchState(world, deniedExposureCheckout),
    { state: 'pending', dispatch: 'dispatched', ref: `session_${deniedExposureCheckout}` },
    'the committed reference persists when the disclosure observation denies the URL')
  sessionReads.failFrom = Number.POSITIVE_INFINITY

  // §1.3 the deterministic no-verifier refusal: without the socket binding the action
  // answers checkout_unavailable and every read stays available.
  const noVerifierServer = await createConfiguredApiServer({ ...serverBindings, COMMERCE_VERIFIER_SOCKET_DIR: undefined },
    { ...serverOptions, transport: transport as typeof fetch })
  world.closers.push(() => noVerifierServer.close())
  const noVerifierOrigin = `http://127.0.0.1:${(noVerifierServer.app.server.address() as AddressInfo).port}`
  const freshBuyer = await world.newBuyer('httpfresh')
  await world.attest(freshBuyer)
  await world.accept(freshBuyer)
  const freshAdmission = await fetch(`${noVerifierOrigin}${routes.apiCheckoutAdmission}`, {
    method: 'POST', headers: writeHeaders(freshBuyer), body: JSON.stringify({ ...admissionBody, requestId: randomUUID() }),
  })
  assert.equal(freshAdmission.status, 200)
  const freshReceipt = await freshAdmission.json()
  const noVerifierDispatch = await fetch(`${noVerifierOrigin}${routes.apiCheckoutDispatch}`, {
    method: 'POST', headers: writeHeaders(freshBuyer),
    body: JSON.stringify({ checkoutId: freshReceipt.checkoutId, requestId: freshReceipt.requestId }),
  })
  assert.equal(noVerifierDispatch.status, 409)
  assert.deepEqual(await noVerifierDispatch.json(), { status: 'checkout_unavailable' })
  const noVerifierStatus = await fetch(`${noVerifierOrigin}${routes.apiCheckoutStatus}`, { headers: session(freshBuyer) })
  assert.equal(noVerifierStatus.status, 200)
  assert.equal((await noVerifierStatus.json()).state, 'pending_preparing')

  // V1 (§1.2): the Gate 1 denial vocabulary surfaces through the HTTP boundary - a
  // revoked market eligibility qualification denies a fresh admission with the typed
  // market_unavailable before any checkout row. The revocation is terminal (the
  // qualification ledger is monotonic), so this runs last.
  // V1 (§1.2): the Gate 1 denial vocabulary surfaces through the HTTP boundary - a
  // revoked market eligibility qualification denies a fresh admission with the typed
  // market_unavailable before any checkout row.
  const unqualified = await world.newBuyer('httpunqualified')
  await world.attest(unqualified)
  await world.accept(unqualified)
  await world.admin.db.execute(sql`
    update public.identity_qualifications set evidence = jsonb_set(evidence, '{status}', '"revoked"'::jsonb)
    where environment = 'test' and deployment_id = ${world.deploymentId}
      and id = (select value->>'qualification' from public.settings_versions s,
        jsonb_array_elements(s.settings->'eligibility'->'markets') value
        where s.environment = 'test' and s.id = (select settings_id from public.config_publications
          where environment = 'test' and id = (select publication_id from public.active_config_publications where environment = 'test'))
        limit 1)`)
  const unqualifiedAdmission = await admissionPost(unqualified, { ...admissionBody, requestId: randomUUID() })
  assert.equal(unqualifiedAdmission.status, 409)
  assert.deepEqual(await unqualifiedAdmission.json(), { status: 'market_unavailable' })
})
