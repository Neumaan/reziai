import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import { installBillingWorld, type BillingPerson } from './commerce-billing-fixture.ts'

// Checkpoint 6.6.3 (Topic 6.6 §5): threshold-free reproducible PostgreSQL 16 latency
// evidence for the sixth-pool billing lifecycle — verified ingress, lease claim,
// claimed-receipt lookup, settlement composition through activate_pass, delivery
// completion, refund/dispute application, the obligation and comparison reads, and
// worker contention — following the established benchmark discipline (p50/p95/p99,
// no thresholds, disposable fixture, real restricted runtime logins).
test('Topic 6.6 billing lifecycle benchmarks on the sixth commerce pool', async (t) => {
  const world = await installBillingWorld(t, 'c66b')
  const context = () => ({ deadline: Date.now() + 15_000, signal: AbortSignal.timeout(15_000) })
  const actor = (person: BillingPerson) => ({ ...context(), accountId: person.account.id, identity: person.identity })

  // Pre-stage a dispatched checkout per sample so each measured cycle covers the full
  // lifecycle: ingress → claim → lookup → settle → complete.
  const buyers: BillingPerson[] = []
  const checkouts: string[] = []
  for (let i = 0; i < 40; i++) {
    const buyer = await world.newBuyer(`bench${i}`)
    buyers.push(buyer)
    const checkoutId = await world.admit(buyer)
    checkouts.push(checkoutId)
    await world.dispatch(checkoutId)
  }
  // A settled buyer with a settled payment for the refund/dispute projections.
  const refundBuyer = await world.newBuyer('benchrefund')
  const refundCheckout = await world.admit(refundBuyer)
  await world.dispatch(refundCheckout)
  await world.ingressCapture(`cap-benchrefund-${refundCheckout}`, refundCheckout, 90)
  assert.equal((await world.worker.processBatch()).results[0].reason, 'settled')

  function measure(label: string, count: number, concurrency: number, run: (i: number) => Promise<void>) {
    return t.test(`${label} (${count}, c=${concurrency})`, async () => {
      const durations: number[] = []
      for (let i = 0; i < count; i += concurrency) {
        await Promise.all(Array.from({ length: Math.min(concurrency, count - i) }, async (_, idx) => {
          const start = performance.now()
          await run(i + idx)
          durations.push(performance.now() - start)
        }))
      }
      durations.sort((a, b) => a - b)
      const p = (f: number) => Number(durations[Math.ceil(count * f) - 1]!.toFixed(2))
      t.diagnostic(JSON.stringify({ label, count, concurrency, p50: p(0.5), p95: p(0.95), p99: p(0.99), max: p(1), unit: 'ms' }))
    })
  }

  // Verified ingress (owner seam, the 7.8 trusted-invocation shape).
  await measure('PostgreSQL billingStore.recordVerifiedEvent', 40, 1, async (i) => {
    const receipt = await world.ingressCapture(`cap-bench-${checkouts[i]}`, checkouts[i], i)
    assert.equal(receipt.status, 'recorded')
  })

  // The full worker cycle per checkout through the actual store seams:
  // claim(1) → lookup → settle → complete.
  await measure('PostgreSQL billing claim→lookup→settle→complete', 40, 1, async (i) => {
    const [claimed] = await world.workerStore.claimBillingOutbox(context(), 1)
    assert.ok(claimed)
    const looked = await world.lookup(world.workerStore, claimed)
    assert.equal(looked.outcome, 'ready')
    const applied = await world.workerStore.settleVerifiedEvent(context(), {
      merchantAccountId: world.merchantId, providerEventId: `cap-bench-${checkouts[i]}`,
      expectedPaymentId: null, deliveryAttempt: claimed.attempt,
    })
    assert.equal(applied.status, 'settled')
    assert.ok(applied.grantId)
    const completion = await world.workerStore.completeBillingOutbox(context(), claimed.webhookEventId, claimed.attempt)
    assert.equal(completion.status, 'delivered')
  })
  for (let i = 0; i < 40; i++) {
    const counts = await world.storedCounts(checkouts[i], buyers[i].account.id)
    assert.deepEqual(counts, { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
  }

  // The claim seam on a drained queue.
  await measure('PostgreSQL billingStore.claimBillingOutbox (idle)', 30, 1, async () => {
    const claimed = await world.workerStore.claimBillingOutbox(context(), 10)
    assert.equal(claimed.length, 0)
  })

  // Refund-state application through the restricted entry point: each event carries a
  // distinct verified cumulative total (10, 20, 30, ...), so every application applies.
  await measure('PostgreSQL billingStore.applyVerifiedRefundState', 10, 1, async (i) => {
    const total = String((i + 1) * 10)
    const receipt = await world.ingressKind(`ref-bench-${i}-${refundCheckout}`, refundCheckout, 'refund', 100 + i, total)
    assert.equal(receipt.status, 'recorded')
    const batch = await world.worker.processBatch()
    assert.equal(batch.results[0]?.reason, 'processed')
    assert.equal(batch.completed, 1)
  })

  // The internal read surfaces.
  await measure('PostgreSQL billingStore.readBillingObligations', 30, 1, async () => {
    const obligations = await world.store.readBillingObligations(context(), 100)
    assert.ok(Array.isArray(obligations))
  })
  await measure('PostgreSQL billingStore.readLedgerComparison', 30, 1, async () => {
    const comparison = await world.store.readLedgerComparison(context(), new Date(Date.UTC(2026, 0, 1)))
    assert.ok(comparison.length >= 40)
  })
  await measure('PostgreSQL commerceStore.readPassStatus (effective)', 30, 1, async () => {
    const view = await world.store.readPassStatus(actor(refundBuyer), context())
    assert.equal(view.status, 'effective')
  })

  // Concurrent independent billing lifecycles through the shared queue (the worker
  // discipline): eight restricted sessions each claim whatever the queue serves and run
  // the full lookup → settle → complete cycle for that item.
  for (let i = 0; i < 24; i++) {
    const buyer = await world.newBuyer(`benchconc${i}`)
    const checkoutId = await world.admit(buyer)
    await world.dispatch(checkoutId)
    const receipt = await world.ingressCapture(`cap-benchconc-${checkoutId}`, checkoutId, i)
    assert.equal(receipt.status, 'recorded')
  }
  const contentionStores = Array.from({ length: 8 }, () => world.createCommerceStore(1).store)
  await measure('PostgreSQL billing lifecycle contention', 24, 8, async (i) => {
    const store = contentionStores[i % 8]!
    const [claimed] = await store.claimBillingOutbox(context(), 1)
    assert.ok(claimed, `iteration ${i} must claim work`)
    const looked = await store.readClaimedBillingEvent(context(), claimed.webhookEventId, claimed.attempt)
    assert.equal(looked.outcome, 'ready')
    assert.equal(looked.command.type, 'payment.captured')
    const applied = await store.settleVerifiedEvent(context(), {
      merchantAccountId: looked.command.merchantAccountId,
      providerEventId: looked.command.providerEventId,
      expectedPaymentId: null, deliveryAttempt: claimed.attempt,
    })
    assert.equal(applied.status, 'settled')
    assert.ok(applied.grantId)
    assert.equal((await store.completeBillingOutbox(context(), claimed.webhookEventId, claimed.attempt)).status, 'delivered')
  })
})
