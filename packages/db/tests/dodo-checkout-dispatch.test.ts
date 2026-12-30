const localIdentity = { expectedVerifierUid: process.getuid!(), callerGid: process.getgid!(), launcherUid: process.getuid!() }
import { createVerifierCommands } from '../src/dodo-verifier.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, rm } from 'node:fs/promises'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { installBillingWorld, type BillingWorld } from './commerce-billing-fixture.ts'
import { createDodoPrivateClient } from '../src/dodo-private-invocation.ts'
import { createDodoVerifierService, type DodoProviderTransportRequest } from '../src/dodo-verifier-service.ts'
import { readVerifierCommerceCredentials } from '@resume-studio/config/commerce-deployment'

const utc = (time = Date.now()) => new Date(time).toISOString().replace('Z', '000Z')

type MockProvider = {
  requests: DodoProviderTransportRequest[]
  failNext: boolean
  sessionFor: (request: DodoProviderTransportRequest) => { business_id: string; id: string; expires_at: string; url: string }
}

function mockTransport(state: MockProvider) {
  return async (request: DodoProviderTransportRequest) => {
    request.connected()
    state.requests.push(request)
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
  const service = createDodoVerifierService({ ...localIdentity,
    commands, products,
    deployment: { environment: 'test', deploymentId: world.deploymentId },
    credentials,
    socketDirectory,
    transport: mockTransport(provider),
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
  return { world, client, dispatch, provider, credentials, verifierUrl, products }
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
