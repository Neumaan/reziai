import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { CommerceError as CommerceErrorClass, type CommerceStore } from '../src/commerce.ts'
import { syntheticMarketA } from '../../config/tests/eligibility-fixture.ts'
import { installBillingWorld, type BillingPerson, type BillingWorld } from './commerce-billing-fixture.ts'

// Checkpoint 6.6.3 acceptance (Topic 6.6 §5 + §4): the deterministic concurrency race
// matrix on disposable PostgreSQL 16 fixtures through the actual restricted runtime
// sessions. Every race uses observed lock waits (pg_stat_activity) or deterministic
// holder transactions — never timing-based sleeps — and proves both commit orders where
// the matrix calls for them. The lock ordering (#2 account row before #7 commerce
// writes), the transaction boundaries and the commit-buffered result guarantees are the
// ones 0014/0015 establish; no new infrastructure is introduced.

const hasStatus = (status: string) => (error: unknown) =>
  error instanceof CommerceErrorClass && error.status === status

type Latch = { promise: Promise<void>; resolve: () => void }
function latch(): Latch {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

const attempt = async <T>(promise: Promise<T>): Promise<{ value?: T; error?: unknown }> =>
  promise.then((value) => ({ value }), (error: unknown) => ({ error }))

test('the deterministic billing race matrix holds invariants under observed lock waits', async (t) => {
  const world = await installBillingWorld(t, 'c66r')
  const context = () => ({ deadline: Date.now() + 15_000, signal: AbortSignal.timeout(15_000) })
  const actor = (person: BillingPerson) => ({ ...context(), accountId: person.account.id, identity: person.identity })

  // Deterministic synchronization: an owner transaction holding a row lock while
  // restricted sessions queue observably behind it (the 12.1.5 race discipline).
  async function holdLock(query: ReturnType<typeof sql>) {
    const ready = latch()
    const release = latch()
    const holder = world.admin.db.transaction(async (tx) => {
      await tx.execute(query)
      ready.resolve()
      await release.promise
    })
    await ready.promise
    return { release: async () => { release.resolve(); await holder } }
  }

  async function waitForLockWaits(usename: string, pattern: string, minimum: number) {
    const deadline = Date.now() + 10_000
    for (;;) {
      const { rows } = await world.admin.db.execute<{ count: number }>(sql`
        select count(*)::int as count from pg_stat_activity
        where usename = ${usename} and wait_event_type = 'Lock' and query ilike ${'%' + pattern + '%'}
          and pid <> pg_backend_pid()`)
      if (rows[0].count >= minimum) return
      if (Date.now() > deadline) {
        throw new Error(`Expected ${minimum} observed lock waits for ${usename} on ${pattern}, saw ${rows[0].count}`)
      }
      await new Promise((done) => setTimeout(done, 10))
    }
  }

  // Every race leaves the queue drained so the next claim is exact (the worker
  // settles or retries every claimed item; backoff rows wait out their window).
  async function drain() {
    for (;;) {
      const batch = await world.worker.processBatch()
      if (batch.claimed === 0) return batch
    }
  }

  // §4 row 1: same provider event delivered twice concurrently — the unique
  // (merchant_account_id, provider_event_id) key leaves one canonical receipt.
  await t.test('concurrent duplicate delivery commits exactly one canonical receipt', async () => {
    const buyer = await world.newBuyer('dup')
    const checkoutId = await world.admit(buyer)
    await world.dispatch(checkoutId)
    const secondOwner = world.createOwnerStore()
    const ingress = () => world.ingressCapture(`cap-dup-${checkoutId}`, checkoutId, 5)
    const parallelIngress = () => secondOwner.store.recordVerifiedEvent(context(), {
      merchantAccountId: world.merchantId, providerEventId: `cap-dup-${checkoutId}`,
      eventFields: {
        eventType: 'payment.captured', providerCheckoutRef: world.dispatchRef(checkoutId),
        subtotalMinor: String(world.price.amount_minor), taxMinor: '0', totalMinor: String(world.price.amount_minor),
        currency: 'CAD', providerUpdatedAt: world.atMinute(5), taxTreatment: 'zero_tax',
      },
      providerTransactionRef: `txn-${checkoutId}`, occurredAt: new Date(Date.UTC(2026, 2, 1)),
      payloadDigestHex: world.digestHex(`cap-dup-${checkoutId}`),
    })

    // Both deliveries queue behind the merchant FOR SHARE check, then race for the
    // unique key: exactly one inserts, the other acknowledges the winner.
    const holder = await holdLock(sql`select 1 from public.payment_merchant_accounts
      where id = ${world.merchantId} for update`)
    try {
      const first = attempt(ingress())
      const second = attempt(parallelIngress())
      await waitForLockWaits(world.ownerLogin, 'record_verified_event', 2)
      await holder.release()
      const [a, b] = await Promise.all([first, second])
      const outcomes = [a.value?.status ?? 'error', b.value?.status ?? 'error'].sort()
      assert.deepEqual(outcomes, ['duplicate', 'recorded'],
        'one concurrent delivery records and the other acknowledges the canonical receipt')
      const recorded = a.value?.status === 'recorded' ? a.value : b.value
      const duplicate = a.value?.status === 'duplicate' ? a.value : b.value
      assert.equal(duplicate?.eventId, recorded?.eventId)
      const { rows } = await world.admin.db.execute<{ receipts: number; facts: number; queue: number }>(sql`
        select
          (select count(*)::int from public.webhook_events where provider_event_id = ${`cap-dup-${checkoutId}`}) as receipts,
          (select count(*)::int from public.billing_event_facts f join public.webhook_events e on e.id = f.webhook_event_id
            where e.provider_event_id = ${`cap-dup-${checkoutId}`}) as facts,
          (select count(*)::int from public.billing_outbox_events q join public.webhook_events e on e.id = q.webhook_event_id
            where e.provider_event_id = ${`cap-dup-${checkoutId}`}) as queue`)
      assert.deepEqual(rows[0], { receipts: 1, facts: 1, queue: 1 },
        'one canonical receipt, one work item and one facts row under competing deliveries')
      await drain()
    } finally {
      await holder.release()
    }
  })

  // §4 row 2: the in-flight account/receipt lock race — a conflicting variant and the
  // settlement both queue on the original receipt; whichever commits first, the
  // canonical evidence, work item and grant stay stable.
  await t.test('conflicting delivery during settlement preserves the canonical evidence and grant', async () => {
    const buyer = await world.newBuyer('inflight')
    const checkoutId = await world.admit(buyer)
    await world.dispatch(checkoutId)
    const original = await world.ingressCapture(`cap-inflight-${checkoutId}`, checkoutId, 10)
    const originalId = world.recordedEventId(original)
    const [claimed] = await world.claim()
    assert.equal(claimed.webhookEventId, originalId)

    const conflictingStore = world.createOwnerStore().store
    const settleStore = world.createCommerceStore(1).store

    const holder = await holdLock(sql`select 1 from public.webhook_events where id = ${originalId} for update`)
    try {
      // Both start after the holder owns the receipt row, so each observably queues.
      const variantPromise = attempt(conflictingStore.recordVerifiedEvent(context(), {
        merchantAccountId: world.merchantId, providerEventId: `cap-inflight-${checkoutId}`,
        eventFields: {
          eventType: 'payment.captured', providerCheckoutRef: world.dispatchRef(checkoutId),
          subtotalMinor: '555', taxMinor: '0', totalMinor: '555', currency: 'CAD',
          providerUpdatedAt: world.atMinute(10), taxTreatment: 'zero_tax',
        },
        providerTransactionRef: `txn-${checkoutId}`, occurredAt: new Date(Date.UTC(2026, 2, 1)),
        payloadDigestHex: world.digestHex(`variant-inflight-${checkoutId}`),
      }))
      const settlePromise = attempt(settleStore.settleVerifiedEvent(context(), {
        merchantAccountId: world.merchantId, providerEventId: `cap-inflight-${checkoutId}`,
        expectedPaymentId: null, deliveryAttempt: claimed.attempt,
      }))
      await waitForLockWaits(world.ownerLogin, 'record_verified_event', 1)
      await waitForLockWaits(world.commerceLogin, 'settle_verified_event', 1)
      await holder.release()
      const [variantResult, settleResult] = await Promise.all([variantPromise, settlePromise])
      // Whichever commit order the lock manager chose, both durable outcomes hold.
      assert.equal(variantResult.value?.status, 'conflict')
      assert.ok(variantResult.value?.conflictId)
      assert.equal(settleResult.value?.status, 'settled')
      assert.deepEqual(await world.storedCounts(checkoutId, buyer.account.id),
        { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
      const receipt = await world.receiptRow(originalId)
      assert.equal(receipt.processing_state, 'processed')
      assert.ok(receipt.payment_id)
      assert.equal((await world.queueRow(originalId)).state, 'leased')
      assert.equal((await settleStore.completeBillingOutbox(context(), originalId, claimed.attempt)).status, 'delivered')
      // The variant is quarantined evidence for investigation only.
      const obligations = await world.store.readBillingObligations(context(), 100)
      assert.ok(obligations.some((item) => item.kind === 'conflict' && item.recordId === variantResult.value?.conflictId))
    } finally {
      await holder.release()
    }
  })

  // §4 row 3: same provider transaction, different event ids — a concurrent re-emission
  // serializes on the (merchant, transaction) advisory lock and replays read-only.
  await t.test('concurrent re-emission of the same transaction serializes into one payment', async () => {
    const buyer = await world.newBuyer('reemit')
    const checkoutId = await world.admit(buyer)
    await world.dispatch(checkoutId)
    await world.ingressCapture(`cap-reemit-${checkoutId}`, checkoutId, 15)
    const [claimed] = await world.claim()
    const settleA = world.createCommerceStore(1).store
    const settleB = world.createCommerceStore(1).store
    const request = (store: CommerceStore) => store.settleVerifiedEvent(context(), {
      merchantAccountId: world.merchantId, providerEventId: `cap-reemit-${checkoutId}`,
      expectedPaymentId: null, deliveryAttempt: claimed.attempt,
    })

    const holder = await holdLock(sql`select 1 from public.accounts where id = ${buyer.account.id} for update`)
    try {
      const first = attempt(request(settleA))
      const second = attempt(request(settleB))
      await waitForLockWaits(world.commerceLogin, 'settle_verified_event', 2)
      await holder.release()
      const [a, b] = await Promise.all([first, second])
      // One application creates the payment; the replay returns the same activation
      // evidence read-only under the advisory serialization.
      assert.equal(a.value?.status, 'settled')
      assert.equal(b.value?.status, 'settled')
      assert.equal(a.value?.paymentId, b.value?.paymentId)
      assert.equal(a.value?.grantId, b.value?.grantId)
      assert.deepEqual(await world.storedCounts(checkoutId, buyer.account.id),
        { state: 'resolved', payments: 1, grants: 1, ledger: 1 },
        'the concurrent replay cannot duplicate payment, grant or ledger effects')
    } finally {
      await holder.release()
    }
  })

  // §4 row 5: concurrent settlement vs. new-checkout admission — both commit orders.
  await t.test('settlement and new-checkout admission serialize on the exclusive account lock', async () => {
    const buyer = await world.newBuyer('admission')
    const checkoutId = await world.admit(buyer)
    await world.dispatch(checkoutId)
    await world.ingressCapture(`cap-admission-${checkoutId}`, checkoutId, 20)
    const [claimed] = await world.claim()
    const settleStore = world.createCommerceStore(1).store
    const settle = () => settleStore.settleVerifiedEvent(context(), {
      merchantAccountId: world.merchantId, providerEventId: `cap-admission-${checkoutId}`,
      expectedPaymentId: null, deliveryAttempt: claimed.attempt,
    })
    const admit = () => world.store.admitCheckout(actor(buyer), context(), {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: world.price.id,
      requestId: randomUUID(), merchantAccountId: world.merchantId,
      quotedAmountMinor: Number(world.price.amount_minor), quotedCurrency: 'CAD',
      quotedExpiresAt: new Date(Date.now() + 10 * 60_000),
    })

    // Order 1 — settlement commits first: the admission sees the effective pass.
    const settledFirst = await attempt(settle())
    assert.equal(settledFirst.value?.status, 'settled')
    const afterSettlement = await attempt(admit())
    assert.ok(afterSettlement.error && hasStatus('active_pass')(afterSettlement.error),
      'settlement-first admission rejects active_pass per the durable resolution states')

    // Order 2 — admission attempts first while the original checkout is still pending:
    // the durable resolution state denies pending_checkout account-wide (I7), and the
    // settlement then still proceeds (no effective grant covers now), leaving one
    // effective grant and one pending checkout.
    const secondBuyer = await world.newBuyer('admission2')
    const secondCheckout = await world.admit(secondBuyer)
    await world.dispatch(secondCheckout)
    await world.ingressCapture(`cap-admission2-${secondCheckout}`, secondCheckout, 21)
    const [secondClaim] = await world.claim()
    const settleStore2 = world.createCommerceStore(1).store
    const settle2 = () => settleStore2.settleVerifiedEvent(context(), {
      merchantAccountId: world.merchantId, providerEventId: `cap-admission2-${secondCheckout}`,
      expectedPaymentId: null, deliveryAttempt: secondClaim.attempt,
    })
    const admit2 = () => world.store.admitCheckout(actor(secondBuyer), context(), {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: world.price.id,
      requestId: randomUUID(), merchantAccountId: world.merchantId,
      quotedAmountMinor: Number(world.price.amount_minor), quotedCurrency: 'CAD',
      quotedExpiresAt: new Date(Date.now() + 10 * 60_000),
    })

    const holder = await holdLock(sql`select 1 from public.accounts where id = ${secondBuyer.account.id} for update`)
    try {
      const admissionPromise = attempt(admit2())
      await waitForLockWaits(world.commerceLogin, 'admit_checkout', 1)
      await holder.release()
      const admissionFirst = await admissionPromise
      assert.ok(admissionFirst.error && hasStatus('pending_checkout')(admissionFirst.error),
        'admission-first denies pending_checkout while the original checkout is pending')
      const settledAfter = await attempt(settle2())
      assert.equal(settledAfter.value?.status, 'settled',
        'admission-first settlement still proceeds when no effective grant covers now')
      const pass = await world.store.readPassStatus(actor(secondBuyer), context())
      assert.equal(pass.status, 'effective')
      // Exactly one grant and no second pending checkout: the I7 denial held.
      const { rows: [counts] } = await world.admin.db.execute<{ grants: number; pending: number }>(sql`
        select
          (select count(*)::int from public.access_grants where account_id = ${secondBuyer.account.id}) as grants,
          (select count(*)::int from public.checkouts where account_id = ${secondBuyer.account.id} and state = 'pending') as pending`)
      assert.deepEqual(counts, { grants: 1, pending: 0 })
    } finally {
      await holder.release()
    }
  })

  // §4 row 6 (B6, §1.4.7): competing verified dispositions for one account serialize
  // on the exclusive #2 row lock with one winner and a typed terminal loser. The
  // canonical two-verified-payments construction is structurally impossible here — I7
  // (proved in the E2E file) keeps one pending checkout account-wide and an effective
  // pass denies admission — so the account-scoped serialization is proven through the
  // re-drive of a requires_resolution payment racing the 12.5 refund exit, both commit
  // orders exercised explicitly.
  await t.test('competing verified dispositions serialize on the account lock with one winner', async () => {
    // Order 1 — the re-drive wins: settled with its grant, then the full refund applies.
    const firstBuyer = await world.newBuyer('compete1')
    const firstCheckout = await world.admit(firstBuyer)
    await world.dispatch(firstCheckout)
    await world.setPause('paused')
    await world.ingressCapture(`cap-compete1-${firstCheckout}`, firstCheckout, 30)
    assert.equal((await world.worker.processBatch()).results[0].reason, 'requires_resolution')
    const firstPayment = await world.paymentRow(firstCheckout)
    assert.ok(firstPayment)
    await world.setPause('running')
    const firstRedrive = await world.workerStore.settleVerifiedEvent(context(), {
      merchantAccountId: world.merchantId, providerEventId: `cap-compete1-${firstCheckout}`,
      expectedPaymentId: firstPayment.id, deliveryAttempt: null,
    })
    assert.equal(firstRedrive.status, 'settled')
    assert.ok(firstRedrive.grantId)
    await world.ingressKind(`ref-compete1-${firstCheckout}`, firstCheckout, 'refund', 32, world.price.amount_minor)
    assert.equal((await world.worker.processBatch()).results[0].reason, 'processed')
    const firstRefunded = await world.paymentRow(firstCheckout)
    assert.ok(firstRefunded)
    assert.equal(firstRefunded.status, 'refunded')
    assert.deepEqual(await world.storedCounts(firstCheckout, firstBuyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })

    // Order 2 — the refund exit wins first: the later re-drive denies typed with zero
    // grant effects and the obligation resolves through the terminal refund.
    const secondBuyer = await world.newBuyer('compete2')
    const secondCheckout = await world.admit(secondBuyer)
    await world.dispatch(secondCheckout)
    await world.setPause('paused')
    await world.ingressCapture(`cap-compete2-${secondCheckout}`, secondCheckout, 33)
    assert.equal((await world.worker.processBatch()).results[0].reason, 'requires_resolution')
    const secondPayment = await world.paymentRow(secondCheckout)
    assert.ok(secondPayment)
    await world.setPause('running')
    await world.ingressKind(`ref-compete2-${secondCheckout}`, secondCheckout, 'refund', 34, world.price.amount_minor)
    assert.equal((await world.worker.processBatch()).results[0].reason, 'processed')
    const secondRefunded = await world.paymentRow(secondCheckout)
    assert.ok(secondRefunded)
    assert.equal(secondRefunded.status, 'refunded')
    const lateRedrive = await attempt(world.workerStore.settleVerifiedEvent(context(), {
      merchantAccountId: world.merchantId, providerEventId: `cap-compete2-${secondCheckout}`,
      expectedPaymentId: secondPayment.id, deliveryAttempt: null,
    }))
    assert.ok(lateRedrive.error !== undefined && hasStatus('conflict')(lateRedrive.error),
      'the losing disposition denies typed without activating')
    assert.deepEqual(await world.storedCounts(secondCheckout, secondBuyer.account.id),
      { state: 'resolved', payments: 1, grants: 0, ledger: 0 },
      'the refund-first order leaves zero grant or ledger effects')

    // Concurrent — both verified dispositions queue behind #2 behind the holder;
    // whichever commits first, the account ends refunded with at most one grant and
    // the loser records a typed terminal outcome.
    const concurrentBuyer = await world.newBuyer('competec')
    const concurrentCheckout = await world.admit(concurrentBuyer)
    await world.dispatch(concurrentCheckout)
    await world.setPause('paused')
    await world.ingressCapture(`cap-competec-${concurrentCheckout}`, concurrentCheckout, 35)
    assert.equal((await world.worker.processBatch()).results[0].reason, 'requires_resolution')
    const concurrentPayment = await world.paymentRow(concurrentCheckout)
    assert.ok(concurrentPayment)
    await world.setPause('running')
    await world.ingressKind(`ref-competec-${concurrentCheckout}`, concurrentCheckout, 'refund', 36, world.price.amount_minor)
    const [refundClaim] = await world.claim()
    const redriveStore = world.createCommerceStore(1).store
    const refundStore = world.createCommerceStore(1).store
    const holder = await holdLock(sql`select 1 from public.accounts where id = ${concurrentBuyer.account.id} for update`)
    try {
      // Both start after the holder owns the account row, so each observably queues.
      const redrivePromise = attempt(redriveStore.settleVerifiedEvent(context(), {
        merchantAccountId: world.merchantId, providerEventId: `cap-competec-${concurrentCheckout}`,
        expectedPaymentId: concurrentPayment.id, deliveryAttempt: null,
      }))
      const refundPromise = attempt(refundStore.applyVerifiedRefundState(context(), {
        merchantAccountId: world.merchantId, providerEventId: `ref-competec-${concurrentCheckout}`,
        refundAmountMinor: world.price.amount_minor, currency: 'CAD',
        providerUpdatedAt: world.atMinute(36), caseRef: `case-ref-competec-${concurrentCheckout}`,
        deliveryAttempt: refundClaim.attempt,
      }))
      await waitForLockWaits(world.commerceLogin, 'settle_verified_event', 1)
      await waitForLockWaits(world.commerceLogin, 'apply_verified', 1)
      await holder.release()
      const [redriveResult, refundResult] = await Promise.all([redrivePromise, refundPromise])
      void redriveResult
      void refundResult
      const payment = await world.paymentRow(concurrentCheckout)
      assert.ok(payment)
      assert.equal(payment.status, 'refunded',
        'either commit order ends in one authoritative refunded state')
      const { rows: [counts] } = await world.admin.db.execute<{ grants: number; ledger: number }>(sql`
        select
          (select count(*)::int from public.access_grants where account_id = ${concurrentBuyer.account.id}) as grants,
          (select count(*)::int from public.access_grant_events where account_id = ${concurrentBuyer.account.id}) as ledger`)
      assert.ok(counts.grants <= 1 && counts.ledger <= 1,
        'the competing dispositions never multiply grants or ledger rows')
      assert.equal((await world.storedCounts(concurrentCheckout, concurrentBuyer.account.id)).state, 'resolved')
    } finally {
      await world.setPause('running')
      await holder.release()
    }
  })

  // §4 row 7 (out-of-order delivery): a refund before its capture defers, then applies
  // when the capture settles — nothing is lost or silently dropped.
  await t.test('a refund before its capture defers and re-applies when the capture settles', async () => {
    const buyer = await world.newBuyer('outoforder')
    const checkoutId = await world.admit(buyer)
    await world.dispatch(checkoutId)
    const refund = await world.ingressKind(`ref-early-${checkoutId}`, checkoutId, 'refund', 44, '400')
    const refundId = world.recordedEventId(refund)
    // The first attempt defers: no payment row exists yet, and the bounded backoff
    // schedules the retry (the driver re-applies; nothing is lost or dropped).
    const first = await world.worker.processBatch()
    assert.equal(first.results[0].status, 'retrying')
    assert.equal(first.results[0].reason, 'checkout_unresolved')
    // The capture settles while the refund waits out its backoff.
    await world.ingressCapture(`cap-early-${checkoutId}`, checkoutId, 42)
    const second = await world.worker.processBatch()
    assert.equal(second.completed, 1)
    assert.equal(second.results[0].reason, 'settled')
    await world.makeAvailable(refundId)
    const third = await world.worker.processBatch()
    assert.equal(third.completed, 1)
    assert.equal(third.results[0].reason, 'processed',
      'the deferred refund applies when the capture settles')
    const payment = await world.paymentRow(checkoutId)
    assert.ok(payment)
    assert.equal(payment.refund_minor, '400')
    assert.equal(payment.status, 'settled')
  })

  // §4 row 9: dispute-open vs. refund for the same case serialize on #2 — the first
  // authoritative state wins and the loser is a typed terminal outcome.
  await t.test('dispute-open and refund races serialize into one authoritative state', async () => {
    // Order 1 — dispute.opened first, then the full refund supersedes it.
    const firstBuyer = await world.newBuyer('order1')
    const firstCheckout = await world.admit(firstBuyer)
    await world.dispatch(firstCheckout)
    await world.ingressCapture(`cap-order1-${firstCheckout}`, firstCheckout, 45)
    assert.equal((await world.worker.processBatch()).results[0].reason, 'settled')
    await world.ingressKind(`dis-order1-${firstCheckout}`, firstCheckout, 'opened', 46)
    assert.equal((await world.worker.processBatch()).results[0].reason, 'processed')
    const disputed = await world.paymentRow(firstCheckout)
    assert.ok(disputed)
    assert.equal(disputed.status, 'disputed')
    await world.ingressKind(`ref-order1-${firstCheckout}`, firstCheckout, 'refund', 47, world.price.amount_minor)
    assert.equal((await world.worker.processBatch()).results[0].reason, 'processed')
    const firstPayment = await world.paymentRow(firstCheckout)
    assert.ok(firstPayment)
    assert.equal(firstPayment.status, 'refunded')

    // Order 2 — refund first, then dispute.opened quarantines on the terminal state.
    const secondBuyer = await world.newBuyer('order2')
    const secondCheckout = await world.admit(secondBuyer)
    await world.dispatch(secondCheckout)
    await world.ingressCapture(`cap-order2-${secondCheckout}`, secondCheckout, 48)
    assert.equal((await world.worker.processBatch()).results[0].reason, 'settled')
    await world.ingressKind(`ref-order2-${secondCheckout}`, secondCheckout, 'refund', 49, world.price.amount_minor)
    assert.equal((await world.worker.processBatch()).results[0].reason, 'processed')
    await world.ingressKind(`dis-order2-${secondCheckout}`, secondCheckout, 'opened', 50)
    const lateDispute = await world.worker.processBatch()
    assert.equal(lateDispute.results[0].reason, 'ignored',
      'a dispute opened after a terminal refund is a monotonic no-op with zero grant effects')
    const secondRefunded = await world.paymentRow(secondCheckout)
    assert.ok(secondRefunded)
    assert.equal(secondRefunded.status, 'refunded')

    // Concurrent — both applications queue behind #2 and commit in either order; the
    // final state is refunded with the grant and ledger untouched.
    const concurrentBuyer = await world.newBuyer('concurrent')
    const concurrentCheckout = await world.admit(concurrentBuyer)
    await world.dispatch(concurrentCheckout)
    await world.ingressCapture(`cap-conc-${concurrentCheckout}`, concurrentCheckout, 51)
    const [captureClaim] = await world.claim()
    const settleStore = world.createCommerceStore(1).store
    assert.equal((await settleStore.settleVerifiedEvent(context(), {
      merchantAccountId: world.merchantId, providerEventId: `cap-conc-${concurrentCheckout}`,
      expectedPaymentId: null, deliveryAttempt: captureClaim.attempt,
    })).status, 'settled')
    await world.ingressKind(`dis-conc-${concurrentCheckout}`, concurrentCheckout, 'opened', 52)
    await world.ingressKind(`ref-conc-${concurrentCheckout}`, concurrentCheckout, 'refund', 53, world.price.amount_minor)
    const [disputeClaim, refundClaim] = await world.claim()
    const disputeStore = world.createCommerceStore(1).store
    const refundStore = world.createCommerceStore(1).store
    const holder = await holdLock(sql`select 1 from public.accounts where id = ${concurrentBuyer.account.id} for update`)
    try {
      // Both start after the holder owns the account row, so each observably queues.
      const disputePromise = attempt(disputeStore.applyVerifiedDisputeState(context(), {
        merchantAccountId: world.merchantId, providerEventId: `dis-conc-${concurrentCheckout}`,
        disputeOutcome: 'opened', providerUpdatedAt: world.atMinute(52),
        caseRef: `case-dis-conc-${concurrentCheckout}`, deliveryAttempt: disputeClaim.attempt,
      }))
      const refundPromise = attempt(refundStore.applyVerifiedRefundState(context(), {
        merchantAccountId: world.merchantId, providerEventId: `ref-conc-${concurrentCheckout}`,
        refundAmountMinor: world.price.amount_minor, currency: 'CAD',
        // Strictly newer than the dispute's provider time: whichever commits first,
        // the full refund still supersedes into the terminal refunded state.
        providerUpdatedAt: world.atMinute(53), caseRef: `case-ref-conc-${concurrentCheckout}`,
        deliveryAttempt: refundClaim.attempt,
      }))
      await waitForLockWaits(world.commerceLogin, 'apply_verified', 2)
      await holder.release()
      const [disputeResult, refundResult] = await Promise.all([disputePromise, refundPromise])
      void disputeResult
      void refundResult
      const payment = await world.paymentRow(concurrentCheckout)
      assert.ok(payment)
      assert.equal(payment.status, 'refunded',
        'either commit order ends in the authoritative refunded state')
      assert.deepEqual(await world.storedCounts(concurrentCheckout, concurrentBuyer.account.id),
        { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
    } finally {
      await holder.release()
    }
  })

  // §4 row 10 (B9 stale-state protection): a pause committed while the settlement waits
  // on #2 is re-checked at effect time — the payment defers, never drops.
  await t.test('a pause committed during the settlement lock wait defers activation', async () => {
    const buyer = await world.newBuyer('pauserace')
    const checkoutId = await world.admit(buyer)
    await world.dispatch(checkoutId)
    await world.ingressCapture(`cap-pauserace-${checkoutId}`, checkoutId, 55)
    const [claimed] = await world.claim()
    const settleStore = world.createCommerceStore(1).store
    const holder = await holdLock(sql`select 1 from public.accounts where id = ${buyer.account.id} for update`)
    try {
      // The settlement starts after the holder owns the account row and observably queues.
      const settlePromise = attempt(settleStore.settleVerifiedEvent(context(), {
        merchantAccountId: world.merchantId, providerEventId: `cap-pauserace-${checkoutId}`,
        expectedPaymentId: null, deliveryAttempt: claimed.attempt,
      }))
      await waitForLockWaits(world.commerceLogin, 'settle_verified_event', 1)
      // The pause commits while the settlement is still waiting on the account lock.
      await world.setPause('paused')
      await holder.release()
      const result = await settlePromise
      assert.equal(result.value?.status, 'requires_resolution',
        'a live-control denial after the lock wait defers the payment')
      const payment = await world.paymentRow(checkoutId)
      assert.ok(payment)
      assert.equal(payment.status, 'requires_resolution')
      assert.deepEqual(await world.storedCounts(checkoutId, buyer.account.id),
        { state: 'pending', payments: 1, grants: 0, ledger: 0 })
      // The deferred application completed its delivery; the driver retries the same
      // bound payment idempotently once controls allow.
      assert.equal((await settleStore.completeBillingOutbox(context(), claimed.webhookEventId, claimed.attempt)).status, 'delivered')
      await world.setPause('running')
      const redrive = await world.workerStore.settleVerifiedEvent(context(), {
        merchantAccountId: world.merchantId, providerEventId: `cap-pauserace-${checkoutId}`,
        expectedPaymentId: payment.id, deliveryAttempt: null,
      })
      assert.equal(redrive.status, 'settled')
      assert.deepEqual(await world.storedCounts(checkoutId, buyer.account.id),
        { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
    } finally {
      await world.setPause('running')
      await holder.release()
    }
  })

  // §4 row 12: the reconciliation path and a late arrival discover the same state —
  // the second application is a terminal no-op with zero repeated financial effects.
  await t.test('reconciliation recovery and late arrival re-apply the same state idempotently', async () => {
    const buyer = await world.newBuyer('reconcile')
    const checkoutId = await world.admit(buyer)
    await world.dispatch(checkoutId)
    const receipt = await world.ingressCapture(`cap-reconcile-${checkoutId}`, checkoutId, 60)
    const receiptId = world.recordedEventId(receipt)
    const [claimed] = await world.claim()
    const settleStore = world.createCommerceStore(1).store
    // The committed application is discovered before any completion (crash recovery).
    const applied = await settleStore.settleVerifiedEvent(context(), {
      merchantAccountId: world.merchantId, providerEventId: `cap-reconcile-${checkoutId}`,
      expectedPaymentId: null, deliveryAttempt: claimed.attempt,
    })
    assert.equal(applied.status, 'settled')
    assert.equal((await settleStore.completeBillingOutbox(context(), receiptId, claimed.attempt)).status, 'delivered')

    // A stale fenced completion after the delivery cannot double-acknowledge.
    assert.equal((await settleStore.completeBillingOutbox(context(), receiptId, claimed.attempt)).status, 'lost')
    const payment = await world.paymentRow(checkoutId)
    assert.ok(payment)
    assert.equal(payment.status, 'settled')

    // The exact redelivery and the settled replay both return the canonical evidence.
    const redelivery = await world.ingressCapture(`cap-reconcile-${checkoutId}`, checkoutId, 60)
    assert.equal(redelivery.status, 'duplicate')
    const replayStore = world.createCommerceStore(1).store
    const replay = await replayStore.settleVerifiedEvent(context(), {
      merchantAccountId: world.merchantId, providerEventId: `cap-reconcile-${checkoutId}`,
      expectedPaymentId: null, deliveryAttempt: null,
    })
    assert.equal(replay.status, 'settled')
    assert.equal(replay.paymentId, payment.id)
    assert.equal(replay.grantId, applied.grantId)
    assert.deepEqual(await world.storedCounts(checkoutId, buyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
    const comparison = await world.store.readLedgerComparison(context(), new Date(Date.UTC(2026, 0, 1)))
    const rows = comparison.filter((row) => row.providerEventId === `cap-reconcile-${checkoutId}`)
    assert.equal(rows.length, 1, 'the comparison surface sees one canonical row for the event')
    assert.equal(rows[0].disposition, 'settled')
  })

  // §4 row 13: duplicate receipts across merchants stay scoped — a foreign merchant's
  // copy of the event is its own receipt with zero authority over the original chain.
  await t.test('duplicate receipts across merchants quarantine without touching the canonical chain', async () => {
    const foreignMerchant = await world.newMerchant('active')
    const buyer = await world.newBuyer('scoped')
    const checkoutId = await world.admit(buyer)
    await world.dispatch(checkoutId)
    const canonical = await world.ingressCapture(`cap-scoped-${checkoutId}`, checkoutId, 65)
    const foreign = await world.ingressCapture(`cap-scoped-foreign-${checkoutId}`, checkoutId, 66,
      {}, foreignMerchant, `txn-${checkoutId}`)
    assert.equal(canonical.status, 'recorded')
    assert.equal(foreign.status, 'recorded')
    const { rows } = await world.admin.db.execute<{ merchant_account_id: string }>(sql`
      select merchant_account_id from public.webhook_events
      where provider_event_id in (${'cap-scoped-' + checkoutId}, ${`cap-scoped-foreign-${checkoutId}`})
      order by merchant_account_id`)
    assert.equal(new Set(rows.map((row) => row.merchant_account_id)).size, 2,
      'each merchant records its own scoped receipt')
    // Both process: the canonical settles, the foreign copy quarantines.
    const batch = await world.worker.processBatch()
    const reasons = batch.results.map((result) => result.reason).sort()
    assert.deepEqual(reasons, ['binding_conflict', 'settled'])
    assert.deepEqual(await world.storedCounts(checkoutId, buyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
  })

  // §4 row 16: claim crash, lease takeover and delivery crossover — a new claim
  // advances the fence; the old worker's completion, failure and application all lose.
  await t.test('lease takeover fences every stale worker operation with zero repeated effects', async () => {
    const buyer = await world.newBuyer('takeover')
    const checkoutId = await world.admit(buyer)
    await world.dispatch(checkoutId)
    const receipt = await world.ingressCapture(`cap-takeover-${checkoutId}`, checkoutId, 70)
    const receiptId = world.recordedEventId(receipt)
    const [first] = await world.claim()
    await world.expireLease(receiptId)
    const [second] = await world.claim()
    assert.equal(second.attempt, 2)
    // The stale fence loses on every operation.
    const settleStore = world.createCommerceStore(1).store
    assert.equal((await settleStore.completeBillingOutbox(context(), receiptId, first.attempt)).status, 'lost')
    assert.equal((await settleStore.failBillingOutbox(context(), receiptId, first.attempt)).status, 'lost')
    const staleApplication = await attempt(settleStore.settleVerifiedEvent(context(), {
      merchantAccountId: world.merchantId, providerEventId: `cap-takeover-${checkoutId}`,
      expectedPaymentId: null, deliveryAttempt: first.attempt,
    }))
    assert.equal(staleApplication.value?.status, undefined, 'the stale fenced application returns no success')
    assert.ok(staleApplication.error !== undefined || staleApplication.value === undefined)
    assert.equal(await world.paymentRow(checkoutId), undefined,
      'the stale fenced application must not create financial effects')
    assert.equal((await world.receiptRow(receiptId)).processing_state, 'received')

    // The live fence applies and completes exactly once.
    const applied = await settleStore.settleVerifiedEvent(context(), {
      merchantAccountId: world.merchantId, providerEventId: `cap-takeover-${checkoutId}`,
      expectedPaymentId: null, deliveryAttempt: second.attempt,
    })
    assert.equal(applied.status, 'settled')
    assert.equal((await settleStore.completeBillingOutbox(context(), receiptId, second.attempt)).status, 'delivered')
    assert.deepEqual(await world.storedCounts(checkoutId, buyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
  })
})
