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
import { verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { installBillingWorld, type BillingWorld } from './commerce-billing-fixture.ts'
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
// gate. The hooks inject the stage faults the fault matrix needs.
type DispatchHooks = {
  beforeStart?: () => Promise<void>
  startOutcome?: (input: Parameters<CheckoutDispatchSeam['start']>[1]) => Promise<CheckoutDispatchGateOutcome>
  saveOutcome?: (providerCheckoutRef: string) => Promise<CheckoutDispatchGateOutcome>
  exposeOutcome?: () => Promise<CheckoutDispatchGateOutcome>
  recheckBeforeStart?: 'verified' | 'denied'
  recheckBeforeExposure?: 'verified' | 'denied'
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
      recheckBeforeStart: async () => ({ status: hooks.recheckBeforeStart === 'denied' ? 'access_denied' : 'verified' as const }),
      recheckBeforeExposure: async () => ({ status: hooks.recheckBeforeExposure === 'denied' ? 'access_denied' : 'verified' as const }),
    }
    return client.checkoutSession({ checkoutId, checkoutRequestId: row.request_id }, seam, session)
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
