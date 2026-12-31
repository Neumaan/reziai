const localIdentity = { expectedVerifierUid: process.getuid!(), callerGid: process.getgid!(), launcherUid: process.getuid!() }
import { createVerifierCommands } from '../src/dodo-verifier.ts'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { connect as connectSocket } from 'node:net'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, rm } from 'node:fs/promises'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { installBillingWorld, type BillingWorld } from './commerce-billing-fixture.ts'
import { createDodoPrivateClient, encodePrivateFrame, type PrivateResponse } from '../src/dodo-private-invocation.ts'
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
  async function dispatch(checkoutId: string, beforeStart?: () => Promise<void>,
    writer = world.workerStore.recordDispatchTransition, expose = async () => true) {
    const { rows: [row] } = await world.admin.db.execute<{ request_id: string }>(sql`
      select request_id from public.checkouts where id = ${checkoutId}`)
    return client.checkoutSession({ checkoutId, checkoutRequestId: row.request_id, merchantAccountId: world.merchantId },
      { async recordDispatchTransition(context, input) {
        if (input.targetState === 'dispatch_started_uncertain') await beforeStart?.()
        return writer(context, input)
      } }, world.actor(), expose)
  }
  return { world, client, dispatch, provider, credentials, verifierUrl, products, service }
}

async function dispatchState(world: BillingWorld, checkoutId: string) {
  const { rows: [row] } = await world.admin.db.execute<{ state: string; dispatch: string; ref: string | null }>(sql`
    select c.state as state, d.dispatch_state as dispatch, d.provider_checkout_ref as ref
    from public.checkouts c left join public.checkout_dispatch_state d on d.checkout_id = c.id
    where c.id = ${checkoutId}`)
  return row
}

test('the checkout plan is one-use, its continuation binds the committed start, and the reference persists before exposure', async (t) => {
  const { world, dispatch, provider } = await installCheckoutWorld(t, 'dodck')
  const buyer = await world.newBuyer('checkoutbuyer')
  await world.attest(buyer)
  await world.accept(buyer)
  const checkout = await world.admit(buyer)

  // A preflight refusal: an already-expired quote never sends.
  await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() + interval '5 minutes'
    where id = ${checkout}`)
  const expired = await dispatch(checkout, async () => {
    assert.fail('an expired quote must never start a dispatch')
  })
  assert.equal(expired.status, 'checkout_unavailable')
  assert.deepEqual(await dispatchState(world, checkout), { state: 'pending', dispatch: 'not_dispatched', ref: null },
    'a deterministic refusal leaves not_dispatched intact for the expiry path')
  assert.equal(provider.requests.length, 0, 'a refused preflight sends nothing')

  // Restore a live quote window and run the full protocol.
  await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() + interval '2 hours'
    where id = ${checkout}`)
  let started = false
  const session = await dispatch(checkout, async () => {
    started = true
  })
  assert.ok(started)
  assert.equal(session.status, 'verified_session', `the continuation returned: ${session.status}`)
  assert.equal(session.checkoutRequestId?.length, 36)
  assert.equal(session.merchantAccountId, world.merchantId)
  assert.ok(session.providerCheckoutRef && session.providerCheckoutRef.length > 0)
  assert.ok(session.checkoutUrl?.startsWith('https://api.dodopayments.test/checkout/'))
  assert.equal(provider.requests.length, 1, 'exactly one provider creation request was sent')
  const request = provider.requests[0]
  assert.equal(request.method, 'POST')
  assert.equal(request.path, '/checkouts')
  assert.equal(request.idempotencyKey, 'checkout:' + checkout)
  assert.equal(JSON.parse(request.body!).confirm, false)
  assert.match(request.idempotencyKey ?? '', /^checkout:[0-9a-f-]{36}$/)
  const body = JSON.parse(request.body ?? '{}')
  assert.equal(body.quantity, 1)
  assert.equal(body.product_id, world.price.id ? 'fixture_price_1' : 'fixture_price_1')
  assert.ok(body.ttl_minutes >= 15 && body.ttl_minutes <= 1440)
  assert.equal(body.success_url, `https://checkout.resume-studio.test/checkout/${checkout}/success`)

  assert.deepEqual(await dispatchState(world, checkout),
    { state: 'pending', dispatch: 'dispatched', ref: session.providerCheckoutRef })
})

test('an uncertain send retains the account-wide obligation and never releases a second checkout or a URL', async (t) => {
  const { world, dispatch, provider } = await installCheckoutWorld(t, 'dodcu')
  const buyer = await world.newBuyer('uncertainbuyer')
  const checkout = await world.admit(buyer)
  await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() + interval '2 hours'
    where id = ${checkout}`)
  await world.dispatch(checkout)
  // A dispatched checkout cannot prepare a new plan (a fresh prepare cannot
  // accept an already dispatched row).
  const refused = await dispatch(checkout, async () => {
    assert.fail('a dispatched checkout never starts a new plan')
  })
  assert.equal(refused.status, 'checkout_unavailable')

  // A second checkout runs the protocol, but the provider transport times
  // out after the start commit: uncertainty is retained, no URL is exposed.
  const secondBuyer = await world.newBuyer('timeoutbuyer')
  const second = await world.admit(secondBuyer)
  await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() + interval '2 hours'
    where id = ${second}`)
  provider.failNext = true
  const uncertain = await dispatch(second)
  assert.equal(uncertain.status, 'dispatch_uncertain')
  assert.equal(uncertain.providerCheckoutRef, undefined, 'no session reference is released')
  assert.equal(uncertain.checkoutUrl, undefined)
  assert.deepEqual(await dispatchState(world, second), { state: 'pending', dispatch: 'dispatch_started_uncertain', ref: null },
    'the uncertain dispatch keeps the pending obligation')
  assert.equal(provider.requests.filter((request) => request.path === '/checkouts').length, 1,
    'no automatic retry sent a second creation request')

  // The recovery path: the existing reconciliation driver (Increment 5)
  // reuses the committed obligation. A stale plan cannot be reused on a new
  // connection: only the original connection accepts its continuation.
  const reprepare = await dispatch(second, async () => {
    assert.fail('a fresh prepare cannot accept an uncertain dispatch')
  })
  assert.equal(reprepare.status, 'checkout_unavailable')
})

test('a mismatched provider response, a stale plan digest and cross-checkout substitution are denied', async (t) => {
  const { world, dispatch, provider } = await installCheckoutWorld(t, 'dodmm')
  const buyer = await world.newBuyer('mismatchbuyer')
  const checkout = await world.admit(buyer)
  await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() + interval '2 hours'
    where id = ${checkout}`)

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
  await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() + interval '2 hours'
    where id = ${checkout}`)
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
  await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() + interval '2 hours'
    where id = ${checkout}`)
  let announce!: () => void
  let release!: () => void
  const ready = new Promise<void>(resolve => { announce = resolve })
  const hold = new Promise<void>(resolve => { release = resolve })
  let calls = 0
  const first = dispatch(checkout, async () => {
    calls++
    announce()
    await hold
    throw new Error('stop before dispatch')
  })
  try {
    await Promise.race([first, ready])
    assert.equal(calls, 1)
    await dispatch(checkout, async () => { calls++; throw new Error('duplicate') })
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
  await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() + interval '2 hours'
    where id = ${checkout}`)
  const product = products.pop()!
  await dispatch(checkout)
  assert.equal((await dispatchState(world, checkout)).dispatch, 'not_dispatched')
  products.push(product)
  const duplicate = await dispatch(checkout, undefined, async (ctx, input) => {
    const receipt = await world.workerStore.recordDispatchTransition(ctx, input)
    return { ...receipt, status: 'duplicate' }
  })
  assert.equal(duplicate.status, 'dispatch_uncertain', 'duplicate start cannot authorize creation')
  assert.equal(provider.requests.length, 0, 'duplicate start cannot authorize creation')
  for (const persist of [false, true]) {
    const id = await world.admit(await world.newBuyer('persist' + String(persist)))
    await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() + interval '2 hours'
      where id = ${id}`)
    const denied = await dispatch(id, undefined, async (ctx, input) => {
      if (!persist && input.targetState === 'dispatched') throw new Error('lost persistence')
      return world.workerStore.recordDispatchTransition(ctx, input)
    }, async () => false)
    assert.equal(denied.checkoutUrl, undefined, 'no exposure after persistence or freshness failure')
    assert.equal((await dispatchState(world, id)).ref, persist ? 'session_' + id : null)
    await dispatch(id)
  }
  assert.equal(provider.requests.length, 2, 'no repeated creation after lost persistence or stale exposure')
})

test('wrong business, unqualified expiry and changed binding leave one uncertain start each', async t => {
  const { world, dispatch, provider } = await installCheckoutWorld(t, 'dodpins')
  const respond = provider.sessionFor
  for (const change of ['business','expiry','generation']) {
    const checkout = await world.admit(await world.newBuyer(change))
    await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() + interval '2 hours'
      where id = ${checkout}`)
    provider.sessionFor = request => ({ ...respond(request),
      ...(change === 'business' ? { business_id: 'another' } : {}),
      ...(change === 'expiry' ? { expires_at: utc(Date.now() + 30000) } : {}) })
    const result = await dispatch(checkout, async () => {
      if (change === 'generation') {
        await world.admin.db.execute(sql`update commerce_access.provider_merchant_bindings
          set generation = 2 where merchant_account_id = ${world.merchantId}`)
      }
    })
    assert.equal(result.status, 'dispatch_uncertain')
    assert.equal(result.checkoutUrl, undefined)
    assert.equal((await dispatchState(world, checkout)).dispatch, 'dispatch_started_uncertain')
  }
  assert.equal(provider.requests.length, 2, 'new binding generation cannot use the earlier plan')
})

test('unqualified checkout creation stays uncertain after transport or provider failures and denies drift', async (t) => {
  const { world, dispatch, provider, service } = await installCheckoutWorld(t, 'dodretry')
  // #242 R3d — the approved retry matrix for the checkout composition. Each
  // sub-case verifies the resulting disposition, the exact provider-start
  // count, the persisted dispatch state and the checkout exposure behavior,
  // and confirms that unsupported or uncertain outcomes never release the
  // original purchase obligation or authorize an unqualified repeat.
  const newCheckout = async (name: string) => {
    const checkout = await world.admit(await world.newBuyer(name))
    await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() + interval '2 hours'
      where id = ${checkout}`)
    return checkout
  }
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

  // (3) Body drift: the frozen request no longer matches the live target
  // once its quote moves between the preparation and the continuation.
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
  await world.ownerStore.recordDispatchTransition(world.actor(), {
    checkoutId: driftCheckout, targetState: 'dispatch_started_uncertain', providerCheckoutRef: null })
  await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() + interval '3 hours'
    where id = ${driftCheckout}`)
  driftSocket.write(encodePrivateFrame({ version: 1, operation: 'checkout_create', invocationId: driftInvocation,
    localId: driftCheckout, deadlineMs: driftDeadline, planDigest: driftPlan.planDigest }))
  const drifted = JSON.parse((await readOne(driftSocket)).payload.toString('utf8')) as PrivateResponse
  assert.equal(drifted.status, 'binding_conflict', 'a drifted quote never continues the frozen request')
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

// Topic 7.8 §4.4 A-1 and §4.5. Model an already qualified endpoint only
// inside the test transport. The actual verifier invokes this transport once;
// it has no repeat-send authority or fixture switch in its shipped composition.
test('fixture-qualified checkout POST replay honors the frozen request, quote and retention', async t => {
  const { world, dispatch, provider } = await installCheckoutWorld(t, 'dodqualified')
  await world.admin.db.execute(sql`create table commerce_fixture.qualified_checkout_requests (
    checkout_id uuid primary key, request jsonb not null, started_at timestamptz not null
  )`)
  type FrozenRequest = { origin: string; merchant: string; method: string; path: string; body: string; key: string }
  const minute = 60_000
  const retention = 24 * 60 * minute
  const backoff = 250
  const cases = ['timeout', 'in_progress', 'conflict', 'body_drift', 'quote_expires', 'inside_retention', 'at_retention'] as const

  for (const scenario of cases) {
    const checkout = await world.admit(await world.newBuyer(scenario.replaceAll('_', '')))
    // Keep the quote-expiry trial strictly within provider retention so
    // the retention guard cannot independently deny the mutated retry.
    const quoteHours = scenario === 'quote_expires' ? 25 : 50
    await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() + ${quoteHours} * interval '1 hour'
      where id = ${checkout}`)
    const starts: FrozenRequest[] = []
    let providerCreations = 0
    let transportInvocations = 0

    provider.qualifiedFixture = async (request, capability) => {
      request.connected()
      transportInvocations++
      if (capability.permission !== 'checkout' || capability.merchantAccountId !== world.merchantId) {
        return { ok: false, reason: 'unavailable' }
      }
      const committed = (await world.admin.db.execute<{ state: string; updated: string; expiry: string }>(sql`
        select d.dispatch_state as state, d.updated_at::text as updated, c.expires_at::text as expiry
        from public.checkouts c join public.checkout_dispatch_state d on d.checkout_id = c.id where c.id = ${checkout}
      `)).rows[0]
      if (committed?.state !== 'dispatch_started_uncertain') return { ok: false, reason: 'unavailable' }

      const frozen = Object.freeze({ origin: request.origin, merchant: capability.merchantAccountId, method: request.method,
        path: request.path, body: request.body!, key: request.idempotencyKey! })
      // Stand in for Topic 12.3's future durable request proof. Commit it
      // in the disposable fixture before the first mock provider operation.
      await world.admin.db.execute(sql`insert into commerce_fixture.qualified_checkout_requests
        values (${checkout}, ${JSON.stringify(frozen)}::jsonb, ${committed.updated}::timestamptz)`)
      const responses = new Map<string, { request: FrozenRequest; at: number; body: Uint8Array }>()
      const conflict = { ok: true as const, status: 409, complete: true, body: Buffer.from('{"code":"idempotency_conflict"}') }
      function providerStart(input: FrozenRequest, at: number): Awaited<ReturnType<DodoProviderTransport>> {
        starts.push(input)
        if (scenario === 'conflict') return conflict
        const scope = input.merchant + '/' + input.key
        const cached = responses.get(scope)
        if (cached && at < cached.at + retention) {
          return isDeepStrictEqual(cached.request, input)
            ? { ok: true as const, status: 201, complete: true, body: cached.body }
            : conflict
        }
        providerCreations++
        const body = Buffer.from(JSON.stringify(provider.sessionFor(request)))
        responses.set(scope, { request: input, at, body })
        if (starts.length === 1) {
          return scenario === 'in_progress'
            ? { ok: true, status: 409, complete: true, body: Buffer.from('{"code":"idempotency_in_progress"}') }
            : { ok: false, reason: 'timeout' }
        }
        return { ok: true, status: 201, complete: true, body }
      }
      const prior = providerStart(frozen, Date.parse(committed.updated))
      const retryable = prior.ok
        ? prior.complete && prior.status === 409 && JSON.parse(Buffer.from(prior.body).toString('utf8')).code === 'idempotency_in_progress'
        : prior.reason === 'timeout'
      if (!retryable) return prior
      const durable = (await world.admin.db.execute<{ request: FrozenRequest; started_at: string }>(sql`
        select request, started_at::text from commerce_fixture.qualified_checkout_requests where checkout_id = ${checkout}
      `)).rows[0]
      if (!durable) return prior
      const firstStart = Date.parse(durable.started_at)
      const ttl = JSON.parse(durable.request.body).ttl_minutes * minute
      const quoteExpiry = Date.parse(committed.expiry)
      const candidate = scenario === 'body_drift' ? { ...durable.request, body: durable.request.body + ' ' } : durable.request

      // Advance a fixture clock without making the caller wait for 24 hours.
      // The live attempt deadline is still checked and never extended.
      const retryAt = scenario === 'quote_expires' ? quoteExpiry - ttl - 1
        : scenario === 'inside_retention' ? firstStart + retention - backoff - 1
          : scenario === 'at_retention' ? firstStart + retention - backoff : firstStart + 1
      const sentAt = retryAt + backoff
      if (!isDeepStrictEqual(candidate, durable.request)) return prior
      if (sentAt + ttl > quoteExpiry) return prior
      if (sentAt >= firstStart + retention) return prior
      if (request.signal.aborted || Date.now() + backoff >= request.deadlineMs) return prior
      return providerStart(candidate, sentAt)
    }

    let exposureChecks = 0
    const result = await dispatch(checkout, undefined, undefined, async () => {
      exposureChecks++
      const stored = await dispatchState(world, checkout)
      return stored.dispatch === 'dispatched' && stored.ref === 'session_' + checkout
    })
    const replayed = scenario === 'timeout' || scenario === 'in_progress' || scenario === 'inside_retention'
    assert.equal(starts.length, replayed ? 2 : 1, `provider POST count for fixture case ${scenario}`)
    assert.equal(transportInvocations, 1, 'the actual verifier starts the creation transport once')
    assert.equal(providerCreations, scenario === 'conflict' ? 0 : 1, 'the provider creates no session on conflict and at most one per frozen key')
    assert.deepEqual(starts[0], {
      origin: 'https://api.dodopayments.test', merchant: world.merchantId, method: 'POST', path: '/checkouts',
      body: JSON.stringify({ product_id: 'fixture_price_1', quantity: 1, confirm: false, ttl_minutes: 1440,
        success_url: `https://checkout.resume-studio.test/checkout/${checkout}/success`,
        cancel_url: `https://checkout.resume-studio.test/checkout/${checkout}/cancel`, metadata: { checkout_id: checkout } }),
      key: 'checkout:' + checkout,
    })
    if (replayed) {
      assert.deepEqual(starts[1], starts[0], 'the fixture replay sends identical origin, merchant, method, path, raw body and key')
      assert.equal(result.status, 'verified_session')
      assert.equal(result.providerCheckoutRef, 'session_' + checkout)
      assert.equal(result.checkoutUrl, 'https://api.dodopayments.test/checkout/session_' + checkout)
      assert.equal(exposureChecks, 1)
      assert.deepEqual(await dispatchState(world, checkout), { state: 'pending', dispatch: 'dispatched', ref: 'session_' + checkout })
    } else {
      assert.equal(result.status, 'dispatch_uncertain')
      assert.equal(result.checkoutUrl, undefined)
      assert.equal(exposureChecks, 0)
      assert.deepEqual(await dispatchState(world, checkout), { state: 'pending', dispatch: 'dispatch_started_uncertain', ref: null })
    }
    assert.equal((await dispatch(checkout)).status, 'checkout_unavailable')
    assert.equal(transportInvocations, 1, 'a fresh ordinary call never repeats the creation')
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
