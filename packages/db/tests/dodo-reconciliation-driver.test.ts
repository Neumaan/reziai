const localIdentity = { expectedVerifierUid: process.getuid!(), callerGid: process.getgid!(), launcherUid: process.getuid!() }
import { createVerifierCommands } from '../src/dodo-verifier.ts'
import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { chmod, mkdir, rm } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { test } from 'node:test'
import timers from 'node:timers/promises'
import { sql } from 'drizzle-orm'
import { fixtureLatch } from './provider-fixture.ts'
import { installBillingWorld } from './commerce-billing-fixture.ts'
import { createBillingReconciliation, type BillingReconciliationStore } from '../src/billing-reconciliation.ts'
import { createBillingReconciliationPrivateClient, createDodoPrivateClient } from '../src/dodo-private-invocation.ts'
import { createDodoVerifierService, type DodoProviderTransportRequest } from '../src/dodo-verifier-service.ts'
import { createDodoWebhookIngress } from '../src/dodo-ingress.ts'
import { createLocalDodoIngressLimiter } from '../src/dodo-ingress-limiter.ts'
import { readVerifierCommerceCredentials } from '@resume-studio/config/commerce-deployment'

const utc = (time = Date.now()) => new Date(time).toISOString().replace('Z', '000Z')
const signingKey = () => Buffer.from('checkpoint 241 disposable webhook signing key')

type ProviderState = { beforePaymentRead?: () => Promise<void>; mode?: 'stall' | 'oversize' | 'truncated' | 'retry' | 'connectedStall' | 'lateOk'; retryAfterMs?: number; merchant: string; requests: string[]; sessions: Map<string, Record<string, unknown>>; nextFetchFails: boolean }
type Delivery = { id: string; timestamp: number; body: Uint8Array; headers: [string, string][] }

function mockTransport(state: ProviderState) {
  return async (request: DodoProviderTransportRequest, auth: { permission: string; apiKey: string; merchantAccountId: string }) => {
    if (state.mode === 'stall') {
      await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
      return { ok: false as const, reason: 'timeout' as const }
    }
    // #242 R5 — the injected cancellation probes. 'connectedStall' signals
    // its connection and then stalls until the attempt deadline aborts it;
    // its promise settles only after the cancellation cleanup. 'lateOk'
    // does the same but answers with a complete valid response after the
    // cancellation, which the outbound layer must discard.
    if (state.mode === 'connectedStall') {
      request.connected()
      await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
      return { ok: false as const, reason: 'timeout' as const }
    }
    if (state.mode === 'lateOk') {
      request.connected()
      await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
      const identifier = decodeURIComponent(request.path.split('/').pop() ?? '')
      const late = state.sessions.get(identifier)
      return { ok: true as const, status: 200, complete: true, body: Buffer.from(JSON.stringify(late ?? {})) }
    }
    request.connected()
    if (auth.permission !== 'read' || auth.merchantAccountId !== state.merchant ||
        auth.apiKey !== 'dodo_test_' + 'a'.repeat(40)) throw new Error('wrong read authority')
    state.requests.push(request.path)
    if (state.mode === 'oversize' || state.mode === 'truncated') {
      const bytes = Buffer.from(JSON.stringify(state.sessions.get(request.path.split('/').pop()!) ?? {}))
      return { ok: true as const, status: 200, complete: state.mode !== 'truncated',
        body: state.mode === 'oversize' ? Buffer.concat([bytes, Buffer.alloc(256 * 1024, 32)]) : bytes }
    }
    if (state.mode === 'retry') {
      state.mode = undefined
      return { ok: false as const, reason: 'unavailable' as const, retryAfterMs: state.retryAfterMs ?? 1 }
    }
    if (state.nextFetchFails) {
      state.nextFetchFails = false
      return { ok: false as const, reason: 'timeout' as const }
    }
    if (request.path.startsWith('/payments/')) await state.beforePaymentRead?.()
    const identifier = decodeURIComponent(request.path.split('/').pop() ?? '')
    const session = state.sessions.get(identifier)
    if (!session) return { ok: true as const, status: 404, complete: true, body: Buffer.alloc(0) }
    return { ok: true as const, status: 200, complete: true, body: Buffer.from(JSON.stringify(session)) }
  }
}

async function installDriverWorld(t: Parameters<typeof installBillingWorld>[0], prefix: string,
  options: { restartable?: boolean } = {}) {
  const world = await installBillingWorld(t, prefix, { providerPolicy: true })
  await world.store.checkReadiness()
  await world.admin.db.execute(sql`
    insert into commerce_access.provider_webhook_keysets (environment,merchant_account_id,generation,current_slot_ref)
    values ('test',${world.merchantId},1,'fixture.current')
  `)
  const credentialJson = JSON.stringify({
    'key.1': { provider: 'dodo', merchantAccountId: world.merchantId, bindingGeneration: '1',
      webhookRef: 'hook.1', read: `dodo_test_${'a'.repeat(40)}`, checkout: 'dodo_test_fixture.checkout',
      slots: { 'fixture.current': `whsec_${signingKey().toString('base64')}`, 'fixture.new': 'whsec_' + Buffer.alloc(32, 42).toString('base64') } },
  })
  const verifierUrl = await world.verifierUrl()
  const commands = createVerifierCommands({ connectionUrl: verifierUrl, timeoutMs: 5_000 })
  const credentials = readVerifierCommerceCredentials({
    APP_ENVIRONMENT: 'test',
    COMMERCE_VERIFIER_CREDENTIALS_JSON: credentialJson,
  })
  const root = `/tmp/rs-rc-${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const socketDirectory = `${root}/test/${world.deploymentId}/verifier`
  await mkdir(socketDirectory, { recursive: true, mode: 0o750 })
  await chmod(socketDirectory, 0o750)
  t.after(() => rm(root, { recursive: true, force: true }))
  const provider: ProviderState = { merchant: world.merchantId, requests: [], sessions: new Map(), nextFetchFails: false }
  const proof = { businessRef: world.businessRef, comparablePaymentVersion: true, taxInclusiveCharge: true,
    completeCumulativeRefund: true, comparableDisputeTransition: true }
  const buildService = (serviceCommands: ReturnType<typeof createVerifierCommands>) =>
    createDodoVerifierService({ ...localIdentity,
      commands: serviceCommands, financialProof: [proof],
      deployment: { environment: 'test', deploymentId: world.deploymentId },
      // #242 R3c: every restarted service resolves its own fresh credential
      // object, so recovery cannot depend on cached verifier state.
      credentials: readVerifierCommerceCredentials({
        APP_ENVIRONMENT: 'test', COMMERCE_VERIFIER_CREDENTIALS_JSON: credentialJson,
      }),
      socketDirectory,
      transport: mockTransport(provider),
      providerOrigin: 'https://api.dodopayments.test',
      returnUrlBase: 'https://checkout.resume-studio.test',
    })
  const service = buildService(commands)
  await service.listen()
  const client = createDodoPrivateClient({ ...localIdentity,
    socketDirectory, deployment: { environment: 'test', deploymentId: world.deploymentId },
  })
  // #242 R3c: the optional restart closes the current verifier service and
  // its database pool, then starts a distinct service under a FRESH restricted
  // verifier login with fresh in-memory state (a new credential object, a new
  // outbound quota map, no held plans, no cached signing candidates). The
  // mock provider object deliberately persists across the restart: the
  // provider is external state the recovery must work against.
  let current = { service, commands }
  t.after(async () => {
    await current.service.close()
    await current.commands.close()
  })
  const restartVerifier = async () => {
    await current.service.close()
    await current.commands.close()
    const url = await world.verifierUrl()
    const nextCommands = createVerifierCommands({ connectionUrl: url, timeoutMs: 5_000 })
    const next = buildService(nextCommands)
    await next.listen()
    current = { service: next, commands: nextCommands }
  }

  // §3.4: the composition supplies exactly the authorized reads and the
  // settlement re-drive — the owner-only recorder is deliberately absent from
  // this store dependency, so this object literal cannot typecheck against a
  // contract that still requires recordVerifiedEvent.
  const { environment, readBillingObligations, readLedgerComparison, settleVerifiedEvent } = world.workerStore
  const driverStore: BillingReconciliationStore = { environment, readBillingObligations, readLedgerComparison, settleVerifiedEvent }
  const driver = createBillingReconciliation(driverStore, undefined, createBillingReconciliationPrivateClient(client))

  // A succeeded provider session, exactly as the authenticated known-ID
  // lookups return it: served under both the checkout session reference and
  // the payment reference.
  const succeededSession = (checkoutId: string, transactionRef: string, changes: Record<string, unknown> = {}) => {
    const ref = world.dispatchRef(checkoutId)
    const body = {
      business_id: world.businessRef, checkout_session_id: ref, payment_id: transactionRef,
      status: 'succeeded', total_amount: 1000, tax: 0, currency: 'CAD',
      updated_at: utc(), created_at: utc(), ...changes,
    }
    provider.sessions.set(ref, { business_id: world.businessRef, checkout_session_id: ref, payment_id: transactionRef })
    provider.sessions.set(transactionRef, body)
    return transactionRef
  }

  const ingress = createDodoWebhookIngress({
    commands,
    deployment: { environment: 'test', deploymentId: world.deploymentId },
    credentials,
    limiter: createLocalDodoIngressLimiter(),
    qualifications: [{ businessRef: world.businessRef, comparablePaymentVersion: true, taxInclusiveCharge: true }],
  })
  const sign = (raw: Uint8Array, timestamp = Math.floor(Date.now() / 1000), secret = signingKey(), id = `evt_${randomUUID()}`): Delivery => {
    const signature = createHmac('sha256', secret).update(`${id}.${timestamp}.`).update(raw).digest('base64')
    return { id, timestamp, body: raw,
      headers: [['webhook-id', id], ['webhook-timestamp', String(timestamp)], ['webhook-signature', `v1,${signature}`]] }
  }
  const webhookPayment = (checkoutId: string, transactionRef: string) => {
    const version = utc()
    return Buffer.from(JSON.stringify({
      type: 'payment.succeeded', business_id: world.businessRef, timestamp: version,
      data: { payload_type: 'Payment', payment_id: transactionRef, status: 'succeeded', total_amount: 1000, tax: 0,
        currency: 'CAD', checkout_session_id: world.dispatchRef(checkoutId), created_at: version, updated_at: version },
    }))
  }
  const deliver = async (delivery: Delivery) => ingress.handle({
    method: 'POST', headers: delivery.headers, body: delivery.body, source: '127.0.0.1',
    now: Date.now(), deadlineMs: Date.now() + 8_000,
  })

  const counts = {
    webhookEvents: async () => (await world.admin.db.execute(sql`select count(*)::int as count from public.webhook_events`)).rows[0].count,
    observations: async () => (await world.admin.db.execute(sql`select count(*)::int as count
      from commerce_access.provider_ingress_observations`)).rows[0].count,
  }
  const expireQuote = (checkoutId: string) => world.admin.db.execute(sql`
    update public.checkouts set expires_at = clock_timestamp() - interval '1 minute' where id = ${checkoutId}`)

  return { world, proof, client, driver, driverStore, provider, succeededSession, ingress, sign, webhookPayment, deliver, counts, expireQuote,
    ...(options.restartable ? { restartVerifier } : {}) }
}

test('a committed dispatched checkout recovers from its obligation with zero webhook receipts', async (t) => {
  const { world, driver, succeededSession, counts } = await installDriverWorld(t, 'dodrc')
  const buyer = await world.newBuyer('recoverbuyer')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  const transactionRef = succeededSession(checkout, `pay_${randomUUID()}`)
  await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() - interval '1 minute'
    where id = ${checkout}`)
  assert.equal(await counts.webhookEvents(), 0, 'zero webhook receipts exist')

  // The obligation pass: a dispatched expired checkout is resolved from its
  // local checkout UUID through the isolated verifier.
  const pass = await driver.reconcileObligations(world.actor(), 20)
  assert.equal(pass.status, 'ok')
  assert.equal(pass.handled.length, 1)
  assert.equal(pass.handled[0].obligation.kind, 'checkout')
  assert.equal(pass.handled[0].obligation.recordId, checkout)
  assert.equal(pass.handled[0].status, 'recorded', 'the authenticated fetch recorded a fresh receipt')
  assert.ok(pass.handled[0].eventId)

  // Repeated reconciliation before settlement is an exact replay: the same
  // provider state returns the committed disposition, never a second receipt.
  const repeated = await driver.reconcileObligations(world.actor(), 20)
  assert.equal(repeated.status, 'ok')
  assert.deepEqual(repeated.handled.map((entry) => entry.status), ['duplicate'],
    'the same provider state replays as a duplicate')
  assert.equal(repeated.handled[0].eventId, pass.handled[0].eventId)

  // The comparison pass maps the still-unprocessed receipt row through
  // reconcile_receipt and converges on the same reconciliation identity.
  const comparison = await driver.reconcileComparison(world.actor(), new Date(Date.now() - 60_000))
  assert.equal(comparison.status, 'ok')
  assert.equal(comparison.handled.length, 1)
  assert.equal(comparison.handled[0].obligation.kind, 'receipt')
  assert.equal(comparison.handled[0].obligation.recordId, pass.handled[0].eventId)
  assert.equal(comparison.handled[0].status, 'duplicate', 'a receipt target replays the same evidence identity')

  // The unchanged 6.6 worker settles the recovered receipt exactly once.
  assert.equal((await world.worker.processBatch()).results[0]?.reason, 'settled')
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
    { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
  assert.deepEqual(await world.claim(), [])
  // A resolved checkout surfaces no further checkout obligation.
  const settled = await driver.reconcileObligations(world.actor(), 20)
  assert.equal(settled.status, 'ok')
  assert.deepEqual(settled.handled, [])
})

test('an uncommitted uncertain target is denied, a lost fetch retains the obligation, and the retry recovers', async (t) => {
  const { world, driver, provider, succeededSession, counts } = await installDriverWorld(t, 'dodru')
  // The uncertain checkout never persisted a provider session reference, so
  // the restricted read denies it: it cannot be resolved by a known-ID lookup.
  const uncertainBuyer = await world.newBuyer('uncertainbuyer')
  const uncertain = await world.admit(uncertainBuyer)
  await world.ownerStore.recordDispatchTransition(world.actor(), {
    checkoutId: uncertain, targetState: 'dispatch_started_uncertain', providerCheckoutRef: null,
  })
  // The dispatched checkout lost its provider response: the obligation stays
  // and nothing is recorded.
  const buyer = await world.newBuyer('lostfetchbuyer')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  succeededSession(checkout, `pay_${randomUUID()}`)
  await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() - interval '1 minute'
    where id = ${checkout}`)
  provider.nextFetchFails = true

  const failed = await driver.reconcileObligations(world.actor(), 20)
  assert.equal(failed.status, 'ok')
  const denied = failed.handled.find((entry) => entry.obligation.recordId === uncertain)
  const lost = failed.handled.find((entry) => entry.obligation.recordId === checkout)
  assert.equal(denied?.status, 'access_denied', 'an uncertain target is denied without protected fields')
  assert.equal(lost?.status, 'provider_unavailable', 'a lost provider response records nothing')
  assert.equal(await counts.webhookEvents(), 0)
  assert.equal(await counts.observations(), 0)
  // Both obligations remain available for a later correct reconciliation.
  const obligations = await driver.readObligations(world.actor(), 20)
  assert.ok(obligations.some((obligation) => obligation.kind === 'checkout' && obligation.recordId === uncertain))
  assert.ok(obligations.some((obligation) => obligation.kind === 'checkout' && obligation.recordId === checkout))

  // The retry from the same stored hint recovers the verified state.
  const recovered = await driver.reconcileObligations(world.actor(), 20)
  const retry = recovered.handled.find((entry) => entry.obligation.recordId === checkout)
  assert.equal(retry?.status, 'recorded')
  assert.equal((await world.worker.processBatch()).results[0]?.reason, 'settled')
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
    { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
})

test('cross-checkout substitution and foreign evidence are denied without recording', async (t) => {
  const { world, driver, provider, counts } = await installDriverWorld(t, 'dodrx')
  const buyer = await world.newBuyer('substitutionbuyer')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() - interval '1 minute'
    where id = ${checkout}`)

  // The provider answers under the stored session reference for a different
  // session: the mismatched ref never records.
  provider.sessions.set(world.dispatchRef(checkout), {
    business_id: world.businessRef, checkout_session_id: `session_${randomUUID()}`,
    payment_id: `pay_${randomUUID()}`, status: 'succeeded', total_amount: 1000, tax: 0, currency: 'CAD',
    updated_at: utc(), created_at: utc(),
  })
  const substituted = await driver.reconcileObligations(world.actor(), 20)
  assert.equal(substituted.handled[0].status, 'binding_conflict', 'a mismatched session ref never records')

  // A foreign business answer is denied the same way.
  provider.sessions.set(world.dispatchRef(checkout), {
    business_id: 'foreign-business', checkout_session_id: world.dispatchRef(checkout),
    payment_id: `pay_${randomUUID()}`, status: 'succeeded', total_amount: 1000, tax: 0, currency: 'CAD',
    updated_at: utc(), created_at: utc(),
  })
  const foreign = await driver.reconcileObligations(world.actor(), 20)
  assert.equal(foreign.handled[0].status, 'binding_conflict')
  assert.equal(await counts.webhookEvents(), 0, 'no receipt exists for a denied reconciliation')
  assert.equal(await counts.observations(), 0)
  // The obligation stays available for a later correct reconciliation.
  const obligations = await driver.readObligations(world.actor(), 20)
  assert.ok(obligations.some((obligation) => obligation.kind === 'checkout' && obligation.recordId === checkout))
})

test('incomplete provider facts keep an evidence-only observation and never settle', async (t) => {
  const { world, driver, succeededSession, counts } = await installDriverWorld(t, 'dodri')
  const buyer = await world.newBuyer('incompletebuyer')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() - interval '1 minute'
    where id = ${checkout}`)
  // The provider state omits the tax fact: the bounded observation records,
  // and no settlement authority is created.
  const transactionRef = succeededSession(checkout, `pay_${randomUUID()}`, { tax: undefined })

  const pass = await driver.reconcileObligations(world.actor(), 20)
  assert.equal(pass.handled[0].status, 'evidence_only')
  const observationId = pass.handled[0].observationId
  assert.ok(observationId)
  assert.equal(await counts.webhookEvents(), 0)
  assert.deepEqual(await world.claim(), [], 'an observation never enqueues work')
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
    { state: 'pending', payments: 0, grants: 0, ledger: 0 })

  // The comparison pass re-resolves the stored observation through its own
  // reconciliation identity without promoting it to a receipt: the identical
  // incomplete state replays the same observation.
  const compared = await driver.reconcileComparison(world.actor(), new Date(Date.now() - 60_000))
  assert.equal(compared.status, 'ok')
  assert.equal(compared.handled.length, 1)
  assert.equal(compared.handled[0].obligation.kind, 'observation')
  assert.equal(compared.handled[0].obligation.recordId, observationId)
  assert.equal(compared.handled[0].status, 'evidence_only', 'the identical incomplete state replays exactly')
  assert.equal(compared.handled[0].observationId, observationId)
  assert.equal(await counts.observations(), 1)

  // A later complete provider state records its own fresh ready receipt:
  // distinct identity, one payment, one grant.
  succeededSession(checkout, transactionRef)
  const recovered = await driver.reconcileObligations(world.actor(), 20)
  assert.equal(recovered.handled[0].status, 'recorded')
  assert.equal((await world.worker.processBatch()).results[0]?.reason, 'settled')
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
    { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
  assert.equal(await counts.observations(), 1, 'the immutable observation is retained alongside the receipt')
})

test('webhook and reconciliation receipts converge in both commit orders with one settlement', async (t) => {
  const { world, driver, succeededSession, sign, webhookPayment, deliver } = await installDriverWorld(t, 'dodrd')

  // Order A: the signed webhook receipt commits first, then the obligation
  // pass records its own reconciliation receipt before any settlement.
  const firstBuyer = await world.newBuyer('webhookfirst')
  const first = await world.admit(firstBuyer)
  await world.dispatch(first)
  const firstRef = succeededSession(first, `pay_${randomUUID()}`)
  await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() - interval '1 minute'
    where id = ${first}`)
  const early = await deliver(sign(webhookPayment(first, firstRef)))
  assert.equal(early.status, 200)
  const lateDriver = await driver.reconcileObligations(world.actor(), 20)
  assert.equal(lateDriver.handled.find((entry) => entry.obligation.recordId === first)?.status, 'recorded')
  await verifyConvergence(first, firstRef)

  // Order B: the reconciliation receipt commits first, then the signed
  // webhook delivery records under its own source identity.
  const secondBuyer = await world.newBuyer('driverfirst')
  const second = await world.admit(secondBuyer)
  await world.dispatch(second)
  const secondRef = succeededSession(second, `pay_${randomUUID()}`)
  await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() - interval '1 minute'
    where id = ${second}`)
  const earlyDriver = await driver.reconcileObligations(world.actor(), 20)
  assert.equal(earlyDriver.handled.find((entry) => entry.obligation.recordId === second)?.status, 'recorded')
  const lateWebhook = await deliver(sign(webhookPayment(second, secondRef)))
  assert.equal(lateWebhook.status, 200)
  await verifyConvergence(second, secondRef)

  // Both orders leave exactly two receipts with distinct source identities,
  // and the unchanged worker binds one canonical payment and grant.
  async function verifyConvergence(checkout: string, ref: string) {
    const receipts = (await world.admin.db.execute<{ provider_event_id: string; processing_state: string }>(sql`
      select provider_event_id, processing_state from public.webhook_events where provider_transaction_ref = ${ref}`)).rows
    assert.equal(receipts.length, 2, 'one webhook and one reconciliation receipt exist')
    assert.deepEqual(receipts.map((row) => row.provider_event_id.slice(0, 7)).sort(), ['dodo:r:', 'dodo:w:'],
      'the receipts keep their independent source identities')
    const batch = await world.worker.processBatch()
    assert.deepEqual(batch.results.map((result) => result.reason).sort(), ['ignored', 'settled'],
      'exactly one actionable settlement and one idempotent replay in both orders')
    const accountId = (await world.admin.db.execute<{ account_id: string }>(sql`
      select account_id from public.checkouts where id = ${checkout}`)).rows[0].account_id
    assert.deepEqual(await world.storedCounts(checkout, accountId),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
    assert.deepEqual(await world.claim(), [])
    assert.deepEqual((await world.admin.db.execute(sql`select processing_state from public.webhook_events
      where provider_transaction_ref = ${ref}`)).rows.map((row) => (row as { processing_state: string }).processing_state).sort(),
      ['ignored', 'processed'])
  }
})

test('an unconfigured verifier keeps the ordinary reads and fails closed', async (t) => {
  const { world, driverStore } = await installDriverWorld(t, 'dodro')
  const buyer = await world.newBuyer('unconfiguredbuyer')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() - interval '1 minute'
    where id = ${checkout}`)

  // Without a private client, both passes fail closed and record nothing.
  const unconfigured = createBillingReconciliation(driverStore)
  assert.equal((await unconfigured.reconcileObligations(world.actor(), 20)).status, 'provider_unavailable')
  assert.equal((await unconfigured.reconcileComparison(world.actor(), new Date(Date.now() - 60_000))).status, 'provider_unavailable')
  // The 6.6 fetchAndRecord seam is unavailable to a store that dropped the
  // owner-only recorder: the §3.4 composition cannot record evidence itself,
  // and the provider is never consulted.
  const offeredRecording = createBillingReconciliation(driverStore, {
    fetchVerifiedEvent: async () => {
      throw new Error('a composition without the owner-only recorder must never fetch')
    },
  })
  assert.deepEqual(await offeredRecording.fetchAndRecord(world.actor(), {
    merchantAccountId: world.merchantId, providerCheckoutRef: world.dispatchRef(checkout),
  }), { status: 'provider_unavailable' })
  // The ordinary reads and the authorized re-drive stay available.
  const obligations = await unconfigured.readObligations(world.actor(), 20)
  assert.ok(obligations.some((obligation) => obligation.kind === 'checkout' && obligation.recordId === checkout))
  assert.equal(await (await world.admin.db.execute(sql`select count(*)::int as count from public.webhook_events`)).rows[0].count, 0)
})

test('same-version changed economics retain distinct immutable observations', async t => {
  const { world, driver, succeededSession, counts, expireQuote } = await installDriverWorld(t, 'dodchg')
  const checkout = await world.admit(await world.newBuyer('changed'))
  await world.dispatch(checkout)
  await expireQuote(checkout)
  const transaction = randomUUID()
  const version = utc()
  async function observe(total: number) {
    succeededSession(checkout, transaction, { tax: undefined, total_amount: total, updated_at: version })
    const result = (await driver.reconcileObligations(world.actor(), 20)).handled[0]
    assert.equal(result.status, 'evidence_only')
    return result.observationId
  }
  const original = await observe(999)
  assert.notEqual(await observe(1000), original, 'reported economics participate in observation identity')
  const identities = await world.admin.db.execute(sql`select count(distinct provider_event_id)::int as n
    from commerce_access.provider_ingress_observations where transaction_ref = ${transaction}`)
  assert.equal(identities.rows[0].n, 2, 'reported economics participate in observation identity')
  assert.equal(await observe(999), original, 'the original observation remains exactly replayable')
  assert.equal(await counts.observations(), 2)
  assert.equal(await counts.webhookEvents(), 0)
})

test('independent payment lookup requires identity and affirmative financial proof', async t => {
  const { world, client, succeededSession, provider, proof, counts } = await installDriverWorld(t, 'dodproof')
  const checkout = await world.admit(await world.newBuyer('proof'))
  await world.dispatch(checkout)
  const txn = succeededSession(checkout, randomUUID())
  const payment = provider.sessions.get(txn)!
  const invoke = () => client.invoke('reconcile_checkout', checkout)
  for (const key of ['payment_id','business_id','checkout_session_id']) {
    const saved = payment[key]
    delete payment[key]
    assert.equal((await invoke()).status, 'binding_conflict', 'missing payment identity never borrows a local pin')
    payment[key] = saved
  }
  assert.equal(provider.requests.filter(p => p === '/payments/' + txn).length, 3)
  proof.taxInclusiveCharge = false
  assert.equal((await invoke()).status, 'evidence_only', 'numeric zero without tax proof remains observational')
  proof.taxInclusiveCharge = true
  proof.comparablePaymentVersion = false
  assert.equal((await invoke()).status, 'evidence_only', 'unqualified version remains observational')
  assert.equal(await counts.webhookEvents(), 0)
})

test('authenticated cumulative refunds and dispute transitions use the canonical worker and case reservation', async t => {
  const { world, client, succeededSession, provider, proof } = await installDriverWorld(t, 'dodadj')
  const buyer = await world.newBuyer('case')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  const txn = succeededSession(checkout, randomUUID())
  const payment = provider.sessions.get(txn)!
  const receipt = await client.invoke('reconcile_checkout', checkout)
  assert.equal(receipt.status, 'recorded')
  assert.equal((await world.worker.processBatch()).results[0].reason, 'settled')
  const invoke = () => client.invoke('reconcile_receipt', receipt.eventId!)
  const detail = { business_id: world.businessRef, payment_id: txn, case_id: randomUUID(), currency: 'CAD',
    amount: 50, cumulative_amount: 200, updated_at: utc(), status: 'succeeded' }
  payment.refund = detail
  proof.completeCumulativeRefund = false
  assert.equal((await invoke()).status, 'evidence_only')
  proof.completeCumulativeRefund = true
  const refund = await invoke()
  assert.equal(refund.status, 'recorded')
  assert.equal((await invoke()).eventId, refund.eventId)
  const row = (await world.admin.db.execute(sql`select event_fields from public.billing_event_facts where webhook_event_id = ${refund.eventId}`)).rows[0]
  assert.equal(String((row.event_fields as Record<string, unknown>).refund_amount_minor), '200', 'cumulative authority excludes individual amount')
  delete payment.refund
  const dispute = { ...detail, case_id: randomUUID(), updated_at: utc(), stage: 'dispute', status: 'lost' }
  payment.dispute = dispute
  assert.equal((await invoke()).status, 'evidence_only')
  dispute.amount = 1000
  assert.equal((await invoke()).status, 'recorded')
  dispute.status = 'won'
  const opposite = await invoke()
  assert.equal(opposite.status, 'evidence_only')
  const conflict = (await world.admin.db.execute(sql`select reason from commerce_access.provider_ingress_observations
    where id = ${opposite.observationId}`)).rows[0]
  assert.equal(conflict.reason, 'dispute_version_conflict')
  assert.equal((await world.storedCounts(checkout, buyer.account.id)).grants, 1)
})

test('current outbound limits count starts across publication and rollback and bound incomplete responses', async t => {
  const { providerOperationCeilings } = await import('@resume-studio/config/provider-operations')
  const { world, provider, client, succeededSession, counts } = await installDriverWorld(t, 'dodlim')
  const checkout = await world.admit(await world.newBuyer('limits'))
  await world.dispatch(checkout)
  succeededSession(checkout, randomUUID())
  const lookup = () => client.invoke('reconcile_checkout', checkout)
  for (const mode of ['oversize', 'truncated'] as const) {
    provider.mode = mode
    assert.equal((await lookup()).status, 'provider_unavailable')
  }
  assert.equal(await counts.webhookEvents(), 0)
  const before = await world.currentPublication()
  await world.publishCommercePrice(1000, { ...providerOperationCeilings, providerStartsPerMinute: 2 })
  provider.mode = undefined
  assert.equal((await lookup()).status, 'provider_unavailable', 'stricter merchant budget retains earlier starts')
  assert.equal(provider.requests.length, 2, 'stricter merchant budget retains earlier starts')
  await world.rollbackPublication(before)
  provider.mode = 'retry'
  const start = performance.now()
  assert.equal((await lookup()).status, 'recorded')
  assert.ok(performance.now() - start >= 250)
  assert.equal(provider.requests.length, 5)
  await world.publishCommercePrice(1001, { ...providerOperationCeilings, providerConnectMs: 40 })
  provider.mode = 'stall'
  const stalled = performance.now()
  assert.equal((await lookup()).status, 'provider_unavailable')
  assert.ok(performance.now() - stalled < 2000, 'live connect deadline cancels a stalled transport')

  // #242 R5 — cancellation after connection: the transport signals its
  // connection and then stalls; the attempt deadline aborts it, the
  // quota is retained until the cancellation cleanup settles the
  // transport promise, and a subsequent lookup still sends (the quota
  // was released by that cleanup).
  await world.publishCommercePrice(1002, { ...providerOperationCeilings, providerAttemptMs: 300 })
  provider.mode = 'connectedStall'
  const connectedStall = performance.now()
  assert.equal((await lookup()).status, 'provider_unavailable')
  assert.ok(performance.now() - connectedStall < 2000, 'the attempt deadline cancels a connected stalled transport')
  provider.mode = undefined
  assert.equal((await lookup()).status, 'duplicate', 'the transport quota is released by the cancellation cleanup')
  provider.mode = 'lateOk'
  assert.equal((await lookup()).status, 'provider_unavailable', 'a late complete response after cancellation is discarded')
  provider.mode = undefined

  // #242 R3d — the qualified read retry replays the exact frozen request:
  // both authenticated attempts carry the identical method and path (reads
  // carry no body or idempotency key), and the retry lands within the
  // published provider deadline.
  provider.mode = 'retry'
  provider.retryAfterMs = 250
  const beforeRetry = provider.requests.length
  assert.equal((await lookup()).status, 'duplicate', 'the already-recorded reconciliation replays its receipt')
  const pair = provider.requests.slice(beforeRetry)
  assert.equal(pair.length, 3, 'one retried session read plus the payment read')
  assert.deepEqual(pair[0], pair[1], 'the retry replays the exact frozen read request')
  assert.ok(pair[0].startsWith('/checkouts/') && pair[2].startsWith('/payments/'))

  // Retry expiry: when the published provider deadline cannot fit the
  // retry backoff, exactly one authenticated read is sent and the operation
  // fails closed without waiting the backoff out.
  await world.publishCommercePrice(1003, { ...providerOperationCeilings, providerDeadlineMs: 300 })
  provider.mode = 'retry'
  provider.retryAfterMs = 5_000
  const beforeExpiryRequests = provider.requests.length
  const expiryStart = performance.now()
  assert.equal((await lookup()).status, 'provider_unavailable', 'a retry past the provider deadline fails closed')
  assert.ok(performance.now() - expiryStart < 1_500, 'the expired backoff is not waited out')
  assert.equal(provider.requests.length - beforeExpiryRequests, 1,
    'exactly one read is sent when the retry backoff exceeds the deadline')

})

test('caller disconnect cancels the entered verifier retry backoff', async t => {
  const { world, provider, client, succeededSession, counts } = await installDriverWorld(t, 'dodbackoff')
  const checkout = await world.admit(await world.newBuyer('backoff'))
  await world.dispatch(checkout)
  succeededSession(checkout, randomUUID())
  provider.mode = 'retry'
  provider.retryAfterMs = 2_000

  const entered = fixtureLatch<void>()
  const ended = fixtureLatch<'aborted' | 'elapsed' | 'failed'>()
  const delay = timers.setTimeout
  // Observe the real timers/promises call made on the verifier side. Losing
  // the caller's signal lets this timer finish even if the client is gone.
  const timer = t.mock.method(timers, 'setTimeout', <T>(...args: Parameters<typeof delay<T>>) => {
    const waiting = delay(...args)
    if (args[0] === provider.retryAfterMs) {
      entered.resolve()
      void waiting.then(() => ended.resolve('elapsed'),
        (error: Error) => ended.resolve(error.name === 'AbortError' ? 'aborted' : 'failed'))
    }
    return waiting
  })
  syncBuiltinESMExports()
  const controller = new AbortController()
  try {
    const lookup = client.invoke('reconcile_checkout', checkout, {
      context: { deadline: Date.now() + 10_000, signal: controller.signal },
    })
    assert.equal(await Promise.race([entered.promise.then(() => 'entered'), lookup.then(result => result.status)]),
      'entered', 'the verifier enters the retry wait before cancellation')
    assert.deepEqual(provider.requests, ['/checkouts/' + world.dispatchRef(checkout)])
    controller.abort()
    assert.equal((await lookup).status, 'provider_unavailable')
    assert.equal(await ended.promise, 'aborted', 'the verifier aborts its active retry timer on disconnect')
    assert.equal(provider.requests.length, 1, 'cancellation does not start another provider read')
    assert.equal(await counts.webhookEvents(), 0)
    assert.equal((await client.invoke('reconcile_checkout', checkout)).status, 'recorded',
      'a fresh operation progresses after the cancelled wait is cleaned up')
  } finally {
    controller.abort()
    timer.mock.restore()
    syncBuiltinESMExports()
  }
})

test('payment proof preserves unrounded wire tokens and rejects ambiguous totals and tax', async () => {
  const { paymentProof } = await import('../src/dodo-payment-proof.ts')
  const { parseStrictJson, jsonObject } = await import('../src/dodo-webhook.ts')
  const observe = (total: string, tax: string) => {
    const parsed = parseStrictJson(Buffer.from(`{"business_id":"b","payment_id":"p","checkout_session_id":"c","status":"succeeded","total_amount":${total},"tax":${tax},"currency":"CAD","updated_at":"2026-01-01T00:00:00.123456Z"}`))
    assert.ok(jsonObject(parsed))
    return paymentProof(parsed, { businessRef: 'b', comparablePaymentVersion: true, taxInclusiveCharge: true,
      comparableDisputeTransition: false, completeCumulativeRefund: false })
  }
  const large = observe('9223372036854775807', '2')
  assert.ok(large?.disposition === 'ready')
  assert.equal(large.event_fields.subtotal_minor, '9223372036854775805')
  assert.equal(large.occurred_at, '2026-01-01T00:00:00.123456Z')
  for (const token of ['"0"', '0.0', '0e0', '-0', '9223372036854775808']) {
    assert.equal(observe('100', token)?.disposition, 'observed')
    assert.equal(observe(token, '0')?.disposition, 'observed')
  }
})

test('comparison reconciliation requires the canonical checkout session before recording or replay', async t => {
  const { world, client, succeededSession, provider, proof, counts } = await installDriverWorld(t, 'dodcmp')
  const buyer = await world.newBuyer('comparison')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  const transaction = succeededSession(checkout, randomUUID())
  const payment = provider.sessions.get(transaction)!
  const capture = await client.invoke('reconcile_checkout', checkout)
  assert.equal(capture.status, 'recorded')
  assert.equal((await world.worker.processBatch()).results[0].reason, 'settled')
  const receipt = () => client.invoke('reconcile_receipt', capture.eventId!)
  payment.refund = { business_id: world.businessRef, payment_id: transaction, case_id: randomUUID(), currency: 'CAD',
    amount: 50, cumulative_amount: 200, updated_at: utc(), status: 'succeeded' }
  proof.completeCumulativeRefund = false
  const observed = await receipt()
  assert.equal(observed.status, 'evidence_only')
  const observation = () => client.invoke('reconcile_observation', observed.observationId!)
  proof.completeCumulativeRefund = true

  const session = payment.checkout_session_id
  payment.checkout_session_id = 'other-session'
  for (const compare of [receipt, observation]) {
    const result = await compare()
    if (result.status === 'recorded') await world.worker.processBatch()
    assert.deepEqual([result.status, (await world.paymentRow(checkout))?.refund_minor], ['binding_conflict', '0'],
      'conflicting comparison session denies evidence and refund')
  }
  assert.equal(await counts.webhookEvents(), 1)
  assert.equal(await counts.observations(), 1)
  assert.deepEqual(await world.claim(), [])

  payment.checkout_session_id = session
  const refund = await observation()
  assert.equal(refund.status, 'recorded')
  const replay = await receipt()
  assert.equal(replay.status, 'duplicate')
  assert.equal(replay.eventId, refund.eventId)
  await world.worker.processBatch()
  assert.equal((await world.paymentRow(checkout))?.refund_minor, '200')
  assert.equal((await observation()).eventId, refund.eventId)
  assert.equal(await counts.webhookEvents(), 2)
  assert.deepEqual(await world.claim(), [])
})

test('comparison rechecks a session pinned by settlement during provider I/O', async t => {
  const { world, client, succeededSession, provider, counts, deliver, sign, webhookPayment } = await installDriverWorld(t, 'dodpinrace')
  const buyer = await world.newBuyer('during-fetch')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  const transaction = succeededSession(checkout, randomUUID())
  const payment = provider.sessions.get(transaction)!
  assert.equal((await deliver(sign(webhookPayment(checkout, transaction)))).status, 200)
  const capture = (await world.admin.db.execute<{ id: string }>(sql`
    select id from public.webhook_events where provider_transaction_ref = ${transaction}`)).rows[0]
  payment.checkout_session_id = 'other-session'
  delete payment.tax
  let workerResult: string | undefined
  provider.beforePaymentRead = async () => {
    workerResult = (await world.worker.processBatch()).results[0]?.reason
  }

  const denied = await client.invoke('reconcile_receipt', capture.id)
  assert.equal(workerResult, 'settled')
  assert.equal(denied.status, 'binding_conflict', 'commit-time comparison rejects a newly pinned conflicting session')
  assert.equal(await counts.observations(), 0)
  assert.equal(await counts.webhookEvents(), 1)
  assert.equal((await world.paymentRow(checkout))?.refund_minor, '0')
  assert.deepEqual(await world.claim(), [])

  provider.beforePaymentRead = undefined
  payment.checkout_session_id = world.dispatchRef(checkout)
  const accepted = await client.invoke('reconcile_receipt', capture.id)
  assert.equal(accepted.status, 'evidence_only')
  assert.ok(accepted.observationId)
  assert.equal((await client.invoke('reconcile_observation', accepted.observationId)).observationId, accepted.observationId)
})

test('observation saturation beyond the obligation limit leaves the unresolved-checkout and payment window identical', async (t) => {
  const { world, driver, ingress, sign, counts, expireQuote } = await installDriverWorld(t, 'dodsat')
  // #242 R1 — the saturation regression seeds BOTH obligation kinds before
  // the baseline, exercises the reader at its actual 100-row cap, and keeps
  // every provider start inside the published ceilings: the obligations are
  // created through the fixture's store-level dispatch and owner-only
  // capture seams (no provider call at all), and the observations are seeded
  // through the signed ingress with an ambiguous tax token (an evidence-only
  // delivery — no receipt, no outbox work, no provider call). Nothing in the
  // seeding depends on wall-clock pacing.
  const checkouts: string[] = []
  for (const name of ['saturationa', 'saturationb', 'saturationc']) {
    const buyer = await world.newBuyer(name)
    const checkout = await world.admit(buyer)
    await world.dispatch(checkout)
    await expireQuote(checkout)
    checkouts.push(checkout)
  }
  // Three requires_resolution payment obligations (the deferred-activation
  // path), committed while the outbox holds nothing else, so the paused batch
  // claims exactly these captures.
  const payments: string[] = []
  for (const name of ['saturationpaya', 'saturationpayb', 'saturationpayc']) {
    const buyer = await world.newBuyer(name)
    const checkout = await world.admit(buyer)
    await world.dispatch(checkout)
    const receipt = await world.ingressCapture(`saturation-pay-${name}`, checkout, 0, {}, undefined, `txn-saturation-${name}`)
    assert.equal(receipt.status, 'recorded')
    await world.setPause('paused')
    try {
      const batch = await world.worker.processBatch()
      assert.equal(batch.results.filter((result) => result.reason === 'requires_resolution').length, 1,
        `the deferred settlement leaves one payment obligation for ${name}`)
    } finally {
      await world.setPause('running')
    }
    const payment = await world.paymentRow(checkout)
    assert.ok(payment && payment.status === 'requires_resolution')
    payments.push(payment.id)
  }
  // Enough unprocessed receipt obligations to bring the window close to the
  // actual 100-row cap. Their queue rows are scheduled a day out (the
  // established owner-side queue-guard fixture discipline) so later paused
  // batches never claim them; their obligation visibility is unaffected — a
  // received receipt is an obligation regardless of queue scheduling.
  const overflow: string[] = []
  for (let index = 0; index < 82; index++) {
    const receipt = await world.ingressCapture(`saturation-row-${index}`,
      checkouts[index % checkouts.length], 0, {}, undefined, `txn-saturation-row-${index % checkouts.length}`)
    assert.equal(receipt.status, 'recorded')
    overflow.push(receipt.eventId!)
  }
  await world.withQueueGuard((tx) => tx.execute(sql`update public.billing_outbox_events
    set available_at = clock_timestamp() + interval '1 day' where state = 'pending'`))

  // The baseline window carries both required obligation kinds and every
  // receipt row, read through the actual restricted reader at its real cap.
  const before = await driver.readObligations(world.actor(), 100)
  assert.equal(before.filter((row) => row.kind === 'checkout').length, checkouts.length,
    'the baseline window contains every unresolved-checkout obligation')
  assert.equal(before.filter((row) => row.kind === 'payment').length, payments.length,
    'the baseline window contains every requires_resolution payment obligation')
  assert.equal(before.filter((row) => row.kind === 'receipt').length, overflow.length,
    'the baseline window contains every unprocessed receipt obligation')
  assert.equal(before.length, checkouts.length + payments.length + overflow.length,
    'the complete baseline window is returned at the 100-row cap')
  assert.ok(!before.some((row) => (row.kind as string) === 'observation'), 'no observation occupies an obligation row')

  // Seed strictly more distinct observation-only records than the 100-row
  // obligation cap: each delivery carries a distinct opaque webhook id and
  // payment identity with an ambiguous tax token, so it stages exactly one
  // evidence-only observation and never a receipt. The deliveries spread
  // deterministically over three client sources so each stays inside the
  // published per-source admission budget.
  const seeded = 105
  for (let index = 0; index < seeded; index++) {
    const transactionRef = `pay_saturation_${index}`
    const version = utc()
    const raw = Buffer.from(JSON.stringify({
      type: 'payment.succeeded', business_id: world.businessRef, timestamp: version,
      data: { payload_type: 'Payment', payment_id: transactionRef, status: 'succeeded', total_amount: 1000,
        tax: '0', currency: 'CAD', checkout_session_id: world.dispatchRef(checkouts[index % checkouts.length]),
        created_at: version, updated_at: version },
    }))
    assert.equal((await ingress.handle({ method: 'POST', headers: sign(raw).headers, body: raw,
      source: `127.0.0.${(index % 3) + 1}`, now: Date.now(), deadlineMs: Date.now() + 8_000 })).status, 200,
      `the ambiguous-tax delivery ${index} is accepted as evidence-only`)
  }
  const observationRows = (await world.admin.db.execute<{ id: string; reason: string }>(sql`
    select id, reason from commerce_access.provider_ingress_observations`)).rows
  assert.equal(observationRows.length, seeded, `exactly ${seeded} observations exist, more than the 100-row obligation cap`)
  assert.equal(new Set(observationRows.map((row) => row.id)).size, seeded, 'every observation identity is distinct')
  assert.equal(await counts.webhookEvents(), overflow.length + payments.length,
    'no observation becomes a receipt or enqueues work')

  // The complete ordered obligation window after saturation is identical:
  // the seeded observations displace no checkout, payment or receipt row.
  const afterSaturation = await driver.readObligations(world.actor(), 100)
  assert.deepEqual(afterSaturation, before,
    'seeding more observations than the obligation cap leaves the complete window identical')
  assert.ok(afterSaturation.some((row) => row.kind === 'checkout' && checkouts.includes(row.recordId)),
    'the unresolved-checkout obligations survive saturation')
  assert.ok(afterSaturation.some((row) => row.kind === 'payment' && payments.includes(row.recordId)),
    'the requires_resolution payment obligations survive saturation')

  // New actionable obligations still enter the window after saturation.
  const lateBuyer = await world.newBuyer('saturationlate')
  const late = await world.admit(lateBuyer)
  await world.dispatch(late)
  await expireQuote(late)
  const lateReceipt = await world.ingressCapture(`saturation-capture-${late}`, late)
  assert.equal(lateReceipt.status, 'recorded')
  await world.setPause('paused')
  try {
    const batch = await world.worker.processBatch()
    assert.equal(batch.results.filter((result) => result.reason === 'requires_resolution').length, 1,
      'the deferred settlement leaves a fresh payment obligation')
  } finally {
    await world.setPause('running')
  }
  const latePayment = await world.paymentRow(late)
  assert.ok(latePayment && latePayment.status === 'requires_resolution')
  const afterLate = await driver.readObligations(world.actor(), 100)
  assert.ok(afterLate.some((row) => row.kind === 'checkout' && row.recordId === late),
    'the unresolved-checkout window still admits new checkouts after observation saturation')
  assert.ok(afterLate.some((row) => row.kind === 'payment' && row.recordId === latePayment.id),
    'the unresolved-payment window still admits new payments after observation saturation')
  assert.deepEqual(afterLate.slice(0, before.length), before,
    'the pre-existing window is an identical prefix after saturation and new obligations')

  // The actual 100-row cap truncates once the obligation count exceeds it:
  // fifteen further receipts push the real obligations past one hundred, and
  // the reader returns exactly the one hundred oldest rows — every checkout
  // and payment obligation survives inside the window while the five newest
  // receipts are the only rows displaced, and the one hundred five seeded
  // observations still occupy no row of it.
  const capped: string[] = []
  for (let index = 0; index < 15; index++) {
    const receipt = await world.ingressCapture(`saturation-cap-${index}`,
      checkouts[index % checkouts.length], 0, {}, undefined, `txn-saturation-cap-${index % checkouts.length}`)
    assert.equal(receipt.status, 'recorded')
    capped.push(receipt.eventId!)
  }
  const cappedWindow = await driver.readObligations(world.actor(), 100)
  assert.equal(cappedWindow.length, 100, 'the reader returns exactly its 100-row cap when obligations exceed it')
  const excluded = new Set(capped.slice(-5))
  assert.ok(!cappedWindow.some((row) => excluded.has(row.recordId)),
    'only the five newest receipt obligations fall outside the truncated window')
  assert.equal(cappedWindow.filter((row) => row.kind === 'checkout' &&
    (row.recordId === late || checkouts.includes(row.recordId))).length, checkouts.length + 1,
    'no checkout obligation is displaced by saturation or truncation')
  assert.equal(cappedWindow.filter((row) => row.kind === 'payment' &&
    [...payments, latePayment.id].includes(row.recordId)).length, payments.length + 1,
    'no payment obligation is displaced by saturation or truncation')
  assert.ok(!cappedWindow.some((row) => (row.kind as string) === 'observation'),
    'no observation ever occupies an obligation row, even beyond the cap')
  assert.equal((await world.admin.db.execute<{ n: number }>(sql`select count(*)::int as n
    from public.billing_outbox_events`)).rows[0].n, overflow.length + payments.length + 1 + capped.length,
    'every recorded receipt keeps exactly one work item')
})

test('a verifier restart between the recording and its replay recovers through persisted state only', async (t) => {
  const { world, driver, succeededSession, counts, expireQuote, restartVerifier } =
    await installDriverWorld(t, 'dodrs', { restartable: true })
  assert.ok(restartVerifier, 'the restartable driver world exposes the verifier restart')
  const buyer = await world.newBuyer('restartbuyer')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  const transactionRef = succeededSession(checkout, `pay_restart_${randomUUID()}`)
  await expireQuote(checkout)

  // #242 R3c — the restart happens at the meaningful recovery boundary: the
  // FIRST reconciliation records durable evidence through the original
  // verifier, the durable state is verified before shutdown, and only then
  // is the original service (with its database pool, credential object and
  // all in-memory state) terminated and a distinct service started under a
  // fresh restricted verifier login. The replay must then recover through
  // the persisted state alone.
  const first = await driver.reconcileObligations(world.actor(), 20)
  assert.equal(first.status, 'ok')
  assert.equal(first.handled[0].obligation.kind, 'checkout')
  assert.equal(first.handled[0].obligation.recordId, checkout)
  assert.equal(first.handled[0].status, 'recorded', 'the original verifier records the first reconciliation')
  const eventId = first.handled[0].eventId
  assert.ok(eventId, 'the recorded receipt identity is durable')
  assert.equal(await counts.webhookEvents(), 1, 'durable state exists before the shutdown: the receipt')
  assert.equal((await world.admin.db.execute(sql`select count(*)::int as n from public.billing_event_facts
    where webhook_event_id = ${eventId}`)).rows[0].n, 1, 'durable state exists before the shutdown: the facts')
  assert.equal((await world.admin.db.execute(sql`select count(*)::int as n from public.billing_outbox_events
    where webhook_event_id = ${eventId}`)).rows[0].n, 1, 'durable state exists before the shutdown: the outbox row')

  // Terminate the original verifier and start a distinct one.
  await restartVerifier()

  // The replay through the restarted verifier is a duplicate resolved from
  // persisted state — no in-memory request tracking, cached credentials or
  // original process identity can serve it.
  const replay = await driver.reconcileObligations(world.actor(), 20)
  assert.equal(replay.status, 'ok')
  assert.equal(replay.handled[0].obligation.kind, 'checkout')
  assert.equal(replay.handled[0].obligation.recordId, checkout)
  assert.equal(replay.handled[0].status, 'duplicate', 'the restarted verifier replays the persisted receipt identity')
  assert.equal(replay.handled[0].eventId, eventId, 'the replay retains the original receipt identity')
  assert.equal(await counts.webhookEvents(), 1, 'the replay creates no second receipt')
  assert.equal(await counts.observations(), 0, 'the replay stages no observation')

  // The unchanged 6.6 worker settles the recovered receipt exactly once.
  assert.equal((await world.worker.processBatch()).results[0]?.reason, 'settled')
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
    { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
  assert.deepEqual(await world.claim(), [])
})
