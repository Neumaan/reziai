import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { deployment } from '../../auth/tests/fixtures.ts'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { CommerceError, ProtectedDomainError, type CommerceStore } from '../src/commerce.ts'
import { createBillingReconciliation, type BillingReconciliationTarget } from '../src/billing-reconciliation.ts'
import { backendPid, holdBillingTransaction, untilDatabase, waitForBlocker } from './commerce-billing-locks.ts'
import { syntheticMarketA } from '../../config/tests/eligibility-fixture.ts'
import { installBillingWorld, type BillingPerson, type BillingTx } from './commerce-billing-fixture.ts'

// Checkpoint 6.6.3 acceptance (Topic 6.6 §5 + §4): the deterministic concurrency race
// matrix on disposable PostgreSQL 16 fixtures through the actual restricted runtime
// sessions. Lock-dependent races identify the actual blocker. SKIP LOCKED paths
// assert the result while the holder is still open. Both preserve the #2 account
// lock before #7 commerce writes and the existing commit-buffered outcomes.

const hasStatus = (status: string) => (error: unknown) =>
  error instanceof CommerceError && error.status === status

const attempt = async <T>(promise: Promise<T>): Promise<{ value?: T; error?: unknown }> =>
  promise.then((value) => ({ value }), (error: unknown) => ({ error }))

test('the deterministic billing race matrix holds invariants under observed lock waits', async (t) => {
  const world = await installBillingWorld(t, 'c66r')
  const context = () => ({ deadline: Date.now() + 15_000, signal: AbortSignal.timeout(15_000) })
  const actor = (person: BillingPerson) => ({ ...context(), accountId: person.account.id, identity: person.identity })

  const observe = world.admin.db
  const captureRequest = (providerEventId: string, deliveryAttempt: number) => ({
    merchantAccountId: world.merchantId, providerEventId, expectedPaymentId: null, deliveryAttempt,
  })

  async function applyCapture(tx: BillingTx, providerEventId: string, fence: number) {
    const { rows: [row] } = await tx.execute<{
      outcome: string; payment_id: string | null; grant_id: string | null; checkout_state: string | null
    }>(sql`select * from commerce_access.settle_verified_event(
      'test', ${world.merchantId}, ${providerEventId}, null, ${fence})`)
    return row
  }

  async function finish(work: { webhookEventId: string; attempt: number }) {
    assert.equal((await world.workerStore.completeBillingOutbox(context(), work.webhookEventId, work.attempt)).status, 'delivered')
    assert.equal((await world.queueRow(work.webhookEventId)).state, 'delivered')
  }

  function captureEvidence(providerEventId: string, checkout: string, amount = world.price.amount_minor) {
    return {
      merchantAccountId: world.merchantId, providerEventId,
      providerTransactionRef: `txn-${checkout}`,
      occurredAt: new Date(Date.UTC(2026, 2, 1)),
      payloadDigestHex: world.digestHex(`${providerEventId}/${amount}`),
      eventFields: {
        eventType: 'payment.captured' as const, providerCheckoutRef: world.dispatchRef(checkout),
        subtotalMinor: amount, taxMinor: '0', totalMinor: amount, currency: 'CAD',
        providerUpdatedAt: world.atMinute(10), taxTreatment: 'zero_tax' as const,
      },
    }
  }

  async function recordCapture(tx: BillingTx, capture: ReturnType<typeof captureEvidence>) {
    const fields = capture.eventFields
    const { rows: [row] } = await tx.execute<{ outcome: string; event_id: string | null; conflict_id: string | null }>(sql`
      select * from commerce_access.record_verified_event('test', ${capture.merchantAccountId}, ${capture.providerEventId},
        'payment.captured', ${capture.providerTransactionRef}, ${capture.occurredAt},
        decode(${capture.payloadDigestHex}, 'hex'), jsonb_build_object(
          'provider_checkout_ref', ${fields.providerCheckoutRef}::text,
          'subtotal_minor', ${fields.subtotalMinor}::bigint,
          'tax_minor', ${fields.taxMinor}::bigint,
          'total_minor', ${fields.totalMinor}::bigint,
          'currency', ${fields.currency}::text,
          'provider_updated_at', ${fields.providerUpdatedAt}::text,
          'tax_treatment', ${fields.taxTreatment}::text))`)
    return row
  }

  await t.test('concurrent duplicate delivery commits exactly one canonical receipt', async () => {
    const first = world.createOwnerStore()
    const second = world.createOwnerStore()
    const secondPid = await backendPid(second.db)
    const buyer = await world.newBuyer('duplicate')
    const checkout = await world.admit(buyer)
    await world.dispatch(checkout)
    const capture = captureEvidence(`duplicate-${checkout}`, checkout)
    const holder = await holdBillingTransaction(first.db, (tx) => recordCapture(tx, capture))
    const duplicate = attempt(second.store.recordVerifiedEvent(context(), capture))
    try {
      assert.equal(holder.result.outcome, 'recorded')
      await waitForBlocker(observe, secondPid, holder.pid)
    } finally {
      await holder.release()
      await duplicate
    }
    assert.deepEqual((await duplicate).value, { status: 'duplicate', eventId: holder.result.event_id, conflictId: null })
    const { rows: [counts] } = await observe.execute<{ receipts: number; facts: number; queue: number }>(sql`
      select count(*)::int as receipts, count(f.webhook_event_id)::int as facts, count(q.webhook_event_id)::int as queue
      from public.webhook_events e
      left join public.billing_event_facts f on f.webhook_event_id = e.id
      left join public.billing_outbox_events q on q.webhook_event_id = e.id
      where e.provider_event_id = ${capture.providerEventId}
    `)
    assert.deepEqual(counts, { receipts: 1, facts: 1, queue: 1 })
    assert.equal((await world.worker.processBatch()).results[0]?.reason, 'settled')
  })

  await t.test('original receipt and financial effects survive conflict in both lock orders', async () => {
    const ingress = world.createOwnerStore()
    const application = world.createCommerceStore(1)
    const applicationPid = await backendPid(application.db)
    const ingressPid = await backendPid(ingress.db)
    for (const conflictFirst of [true, false]) {
      const buyer = await world.newBuyer(conflictFirst ? 'conflict-first' : 'original-first')
      const checkout = await world.admit(buyer)
      await world.dispatch(checkout)
      const capture = captureEvidence(`conflict-${checkout}`, checkout)
      const conflict = captureEvidence(capture.providerEventId, checkout, '555')
      const original = world.recordedEventId(await ingress.store.recordVerifiedEvent(context(), capture))
      const [work] = await world.claim()
      assert.equal(work.webhookEventId, original)
      let variantId: string | null | undefined
      if (conflictFirst) {
        const holder = await holdBillingTransaction(ingress.db, (tx) => recordCapture(tx, conflict))
        const settlement = attempt(application.store.settleVerifiedEvent(context(), captureRequest(capture.providerEventId, work.attempt)))
        try {
          assert.equal(holder.result.outcome, 'conflict')
          await waitForBlocker(observe, applicationPid, holder.pid)
        } finally {
          await holder.release()
          await settlement
        }
        variantId = holder.result.conflict_id
        assert.equal((await settlement).value?.status, 'settled')
      } else {
        const holder = await holdBillingTransaction(application.db, (tx) => applyCapture(tx, capture.providerEventId, work.attempt))
        const waiting = attempt(ingress.store.recordVerifiedEvent(context(), conflict))
        try {
          assert.equal(holder.result.outcome, 'settled')
          await waitForBlocker(observe, ingressPid, holder.pid)
        } finally {
          await holder.release()
          await waiting
        }
        const result = (await waiting).value
        assert.ok(result?.status === 'conflict')
        variantId = result.conflictId
      }
      assert.ok(variantId)
      const processed = await world.receiptRow(original)
      assert.equal(processed.processing_state, 'processed')
      assert.ok(processed.payment_id)
      assert.deepEqual(await ingress.store.recordVerifiedEvent(context(), conflict),
        { status: 'conflict', eventId: null, conflictId: variantId })
      assert.deepEqual(await ingress.store.recordVerifiedEvent(context(), capture),
        { status: 'duplicate', eventId: original, conflictId: null })
      assert.deepEqual(await world.receiptRow(original), processed)
      await finish(work)
      const obligations = await world.store.readBillingObligations(context(), 100)
      assert.ok(obligations.some((item) => item.kind === 'conflict' && item.recordId === variantId))
      assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
        { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
    }
  })

  // The approved late-capture case spans an already resolved historical
  // checkout. Seed only the prior state, retaining all original Gate 1 pins
  // and committed dispatch evidence. Both new admissions still run Gate 1.
  async function historicalCheckout(checkoutId: string) {
    await observe.transaction(async (tx) => {
      await tx.execute(sql`alter table public.checkouts disable trigger billing_checkout_resolution`)
      await tx.execute(sql`update public.checkouts set state = 'resolved' where id = ${checkoutId}`)
      await tx.execute(sql`alter table public.checkouts enable trigger billing_checkout_resolution`)
    })
  }

  await t.test('distinct re-emissions agree or quarantine against one original capture in both orders', async () => {
    const first = world.createCommerceStore(1)
    const second = world.createCommerceStore(1)
    const secondPid = await backendPid(second.db)
    for (const reverse of [false, true]) {
      const buyer = await world.newBuyer(reverse ? 'reemit-reverse' : 'reemit-forward')
      const checkout = await world.admit(buyer)
      await world.dispatch(checkout)
      const ids = [`a-${checkout}`, `b-${checkout}`, `mismatch-${checkout}`]
      const receipts: string[] = []
      for (const [index, eventId] of ids.entries()) {
        const override = index === 2 ? { subtotalMinor: '7', totalMinor: '7' } : undefined
        receipts.push(world.recordedEventId(await world.ingressCapture(eventId, checkout, 15, override)))
      }
      const claims = await world.claim()
      const pick = (index: number) => {
        const work = claims.find(({ webhookEventId }) => webhookEventId === receipts[index])
        assert.ok(work)
        return work
      }
      const [winner, replay] = reverse ? [1, 0] : [0, 1]
      const [contender, later] = reverse ? [2, replay] : [replay, 2]
      const holder = await holdBillingTransaction(first.db, (tx) => applyCapture(tx, ids[winner], pick(winner).attempt))
      const waiting = attempt(second.store.settleVerifiedEvent(context(), captureRequest(ids[contender], pick(contender).attempt)))
      try {
        assert.equal(holder.result.outcome, 'settled')
        await waitForBlocker(observe, secondPid, holder.pid)
      } finally {
        await holder.release()
        await waiting
      }
      assert.deepEqual((await waiting).value, { status: reverse ? 'financial_conflict' : 'ignored' })
      assert.deepEqual(await second.store.settleVerifiedEvent(context(), captureRequest(ids[later], pick(later).attempt)),
        { status: reverse ? 'ignored' : 'financial_conflict' })
      assert.ok(holder.result.payment_id)
      assert.equal((await world.receiptRow(receipts[winner])).payment_id, holder.result.payment_id)
      assert.equal((await world.receiptRow(receipts[replay])).processing_state, 'ignored')
      assert.deepEqual(await world.receiptRow(receipts[2]), {
        processing_state: 'quarantined', attempts: pick(2).attempt, payment_id: null, last_error_code: 'financial_conflict',
      })
      await finish(pick(winner))
      await finish(pick(replay))
      await finish(pick(2))
      assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
        { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
    }
  })

  await t.test('settlement and a genuinely eligible admission overlap on the same account in both orders', async () => {
    await observe.execute(sql`
      create function commerce_fixture.admission_probe() returns trigger
      language plpgsql set search_path = pg_catalog, pg_temp as $$
      begin
        perform pg_advisory_xact_lock(hashtextextended(new.account_id::text, 127));
        return new;
      end
      $$;
      create trigger billing_admission_probe before insert on public.checkouts
        for each row execute function commerce_fixture.admission_probe()
    `)
    const admission = world.createCommerceStore(1)
    const settlement = world.createCommerceStore(1)
    const admissionPid = await backendPid(admission.db)
    const settlementPid = await backendPid(settlement.db)
    for (const admissionFirst of [false, true]) {
      const buyer = await world.newBuyer(admissionFirst ? 'admission-first' : 'settlement-first')
      const checkout = await world.admit(buyer)
      await world.dispatch(checkout)
      await historicalCheckout(checkout)
      const eventId = `race-admission-${checkout}`
      const receiptId = world.recordedEventId(await world.ingressCapture(eventId, checkout, 20))
      const [work] = await world.claim()
      assert.equal(work.webhookEventId, receiptId)
      const admit = () => admission.store.admitCheckout(actor(buyer), context(), {
        market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: world.price.id,
        requestId: randomUUID(),
        quotedAmountMinor: Number(world.price.amount_minor), quotedCurrency: 'CAD',
      })
      if (admissionFirst) {
        const holder = await holdBillingTransaction(observe, (tx) =>
          tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${buyer.account.id}::text, 127))`))
        const admitted = attempt(admit())
        let settled: ReturnType<typeof attempt<Awaited<ReturnType<CommerceStore['settleVerifiedEvent']>>>> | undefined
        try {
          await waitForBlocker(observe, admissionPid, holder.pid)
          settled = attempt(settlement.store.settleVerifiedEvent(context(), captureRequest(eventId, work.attempt)))
          await waitForBlocker(observe, settlementPid, admissionPid)
        } finally {
          await holder.release()
          await Promise.all([admitted, settled])
        }
        const admittedResult = (await admitted).value
        assert.ok(admittedResult?.status === 'admitted')
        assert.notEqual(admittedResult.checkoutId, checkout)
        assert.equal((await settled)?.value?.status, 'settled')
        assert.deepEqual(await world.storedCounts(admittedResult.checkoutId, buyer.account.id),
          { state: 'pending', payments: 0, grants: 1, ledger: 1 })
      } else {
        const holder = await holdBillingTransaction(settlement.db, (tx) => applyCapture(tx, eventId, work.attempt))
        const rejected = assert.rejects(admit(), hasStatus('active_pass'))
        void rejected.catch(() => {})
        try {
          assert.equal(holder.result.outcome, 'settled')
          await waitForBlocker(observe, admissionPid, holder.pid)
        } finally {
          await holder.release()
          await rejected
        }
        const { rows: [count] } = await observe.execute<{ count: number }>(sql`
          select count(*)::int as count from public.checkouts where account_id = ${buyer.account.id}`)
        assert.equal(count.count, 1)
      }
      await finish(work)
      assert.equal((await world.receiptRow(receiptId)).processing_state, 'processed')
      assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
        { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
    }
  })

  await t.test('competing verified payments on two dispatched checkouts retain one losing obligation', async () => {
    const first = world.createCommerceStore(1)
    const second = world.createCommerceStore(1)
    const secondPid = await backendPid(second.db)
    for (const reverse of [false, true]) {
      const buyer = await world.newBuyer(reverse ? 'compete-reverse' : 'compete-forward')
      const a = await world.admit(buyer)
      await world.dispatch(a)
      await historicalCheckout(a)
      const b = await world.admit(buyer)
      await world.dispatch(b)
      // Seed the two in-flight purchases as pending. Admission's I7 check is
      // never disabled, and both verification and application remain real.
      await observe.transaction(async (tx) => {
        await tx.execute(sql`alter table public.checkouts disable trigger billing_checkout_resolution`)
        await tx.execute(sql`update public.checkouts set state = 'pending' where id = ${a}`)
        await tx.execute(sql`alter table public.checkouts enable trigger billing_checkout_resolution`)
      })
      const [winner, loser] = reverse ? [b, a] : [a, b]
      const winningEvent = `compete-${winner}`
      const losingEvent = `compete-${loser}`
      const winningReceipt = world.recordedEventId(await world.ingressCapture(winningEvent, winner, 30))
      const losingReceipt = world.recordedEventId(await world.ingressCapture(losingEvent, loser, 31))
      const claims = await world.claim()
      const firstWork = claims.find(({ webhookEventId }) => webhookEventId === winningReceipt)
      const secondWork = claims.find(({ webhookEventId }) => webhookEventId === losingReceipt)
      assert.ok(firstWork && secondWork)
      const holder = await holdBillingTransaction(first.db, (tx) => applyCapture(tx, winningEvent, firstWork.attempt))
      const contention = attempt(second.store.settleVerifiedEvent(context(), captureRequest(losingEvent, secondWork.attempt)))
      try {
        assert.equal(holder.result.outcome, 'settled')
        await waitForBlocker(observe, secondPid, holder.pid)
      } finally {
        await holder.release()
        await contention
      }
      const result = (await contention).value
      assert.ok(result?.status === 'requires_resolution')
      assert.equal(result.grantId, null)
      assert.equal(result.checkoutState, 'pending')
      assert.notEqual(result.paymentId, holder.result.payment_id)
      assert.equal((await world.receiptRow(winningReceipt)).payment_id, holder.result.payment_id)
      assert.equal((await world.receiptRow(losingReceipt)).payment_id, result.paymentId)
      const obligations = await world.store.readBillingObligations(context(), 100)
      assert.ok(obligations.some((item) => item.recordId === result.paymentId && item.reason === 'requires_resolution'))
      await finish(firstWork)
      await finish(secondWork)
      assert.deepEqual(await world.storedCounts(winner, buyer.account.id),
        { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
      assert.deepEqual(await world.storedCounts(loser, buyer.account.id),
        { state: 'pending', payments: 1, grants: 1, ledger: 1 })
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

  await t.test('same-case dispute and refund serialize in both commit orders', async () => {
    const first = world.createCommerceStore(1)
    const second = world.createCommerceStore(1)
    const secondPid = await backendPid(second.db)
    for (const disputeFirst of [true, false]) {
      const buyer = await world.newBuyer(disputeFirst ? 'dispute-first' : 'refund-first')
      const checkout = await world.admit(buyer)
      await world.dispatch(checkout)
      await world.ingressCapture(`capture-${checkout}`, checkout, 45)
      assert.equal((await world.worker.processBatch()).results[0]?.reason, 'settled')
      const caseRef = `case-shared-${checkout}`
      const disputeId = `dispute-${checkout}`
      const refundId = `refund-${checkout}`
      const disputeReceipt = world.recordedEventId(await world.ingressKind(disputeId, checkout, 'opened', 46,
        undefined, 'CAD', undefined, caseRef))
      const refundReceipt = world.recordedEventId(await world.ingressKind(refundId, checkout, 'refund', 47,
        world.price.amount_minor, 'CAD', undefined, caseRef))
      const claims = await world.claim()
      const dispute = claims.find(({ webhookEventId }) => webhookEventId === disputeReceipt)
      const refund = claims.find(({ webhookEventId }) => webhookEventId === refundReceipt)
      assert.ok(dispute && refund)
      const holder = await holdBillingTransaction(first.db, async (tx) => {
        const { rows: [row] } = await tx.execute<{ outcome: string; status: string }>(disputeFirst
          ? sql`select * from commerce_access.apply_verified_dispute_state('test', ${world.merchantId},
              ${disputeId}, 'opened', ${world.atMinute(46)}::timestamptz, ${caseRef}, ${dispute.attempt})`
          : sql`select * from commerce_access.apply_verified_refund_state('test', ${world.merchantId},
              ${refundId}, ${world.price.amount_minor}::bigint, 'CAD', ${world.atMinute(47)}::timestamptz,
              ${caseRef}, ${refund.attempt})`)
        return row
      })
      const common = { merchantAccountId: world.merchantId, caseRef }
      const waiting = attempt(disputeFirst
        ? second.store.applyVerifiedRefundState(context(), {
          ...common, providerEventId: refundId, refundAmountMinor: world.price.amount_minor, currency: 'CAD',
          providerUpdatedAt: world.atMinute(47), deliveryAttempt: refund.attempt,
        })
        : second.store.applyVerifiedDisputeState(context(), {
          ...common, providerEventId: disputeId, disputeOutcome: 'opened',
          providerUpdatedAt: world.atMinute(46), deliveryAttempt: dispute.attempt,
        }))
      try {
        assert.equal(holder.result.outcome, 'processed')
        assert.equal(holder.result.status, disputeFirst ? 'disputed' : 'refunded')
        await waitForBlocker(observe, secondPid, holder.pid)
      } finally {
        await holder.release()
        await waiting
      }
      assert.equal((await waiting).value?.status, disputeFirst ? 'processed' : 'ignored')
      assert.equal((await world.paymentRow(checkout))?.status, 'refunded')
      assert.equal((await world.receiptRow(disputeReceipt)).processing_state, disputeFirst ? 'processed' : 'ignored')
      assert.equal((await world.receiptRow(refundReceipt)).processing_state, 'processed')
      await finish(dispute)
      await finish(refund)
      assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
        { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
    }
  })

  await t.test('a stale capture and authoritative full refund serialize without reversing payment state', async () => {
    const first = world.createCommerceStore(1)
    const second = world.createCommerceStore(1)
    const secondPid = await backendPid(second.db)
    for (const refundFirst of [true, false]) {
      const buyer = await world.newBuyer(refundFirst ? 'full-refund-first' : 'reemit-before-refund')
      const checkout = await world.admit(buyer)
      await world.dispatch(checkout)
      await world.ingressCapture(`initial-${checkout}`, checkout, 10)
      assert.equal((await world.worker.processBatch()).results[0]?.reason, 'settled')
      const capture = `stale-${checkout}`
      const refund = `full-refund-${checkout}`
      const captureReceipt = world.recordedEventId(await world.ingressCapture(capture, checkout, 11))
      const refundReceipt = world.recordedEventId(await world.ingressKind(refund, checkout, 'refund', 14))
      const claims = await world.claim()
      const captureWork = claims.find((work) => work.webhookEventId === captureReceipt)
      const refundWork = claims.find((work) => work.webhookEventId === refundReceipt)
      assert.ok(captureWork && refundWork)
      const holder = await holdBillingTransaction(first.db, async (tx) => {
        if (!refundFirst) return applyCapture(tx, capture, captureWork.attempt)
        const { rows: [row] } = await tx.execute<{ outcome: string }>(sql`
          select * from commerce_access.apply_verified_refund_state('test', ${world.merchantId},
            ${refund}, ${world.price.amount_minor}::bigint, 'CAD', ${world.atMinute(14)}::timestamptz,
            ${`case-${refund}`}, ${refundWork.attempt})`)
        return row
      })
      const waiting = refundFirst
        ? attempt(second.store.settleVerifiedEvent(context(), captureRequest(capture, captureWork.attempt)))
        : attempt(second.store.applyVerifiedRefundState(context(), {
            merchantAccountId: world.merchantId, providerEventId: refund, refundAmountMinor: world.price.amount_minor,
            currency: 'CAD', providerUpdatedAt: world.atMinute(14), caseRef: `case-${refund}`, deliveryAttempt: refundWork.attempt,
          }))
      try {
        assert.equal(holder.result.outcome, refundFirst ? 'processed' : 'ignored')
        await waitForBlocker(observe, secondPid, holder.pid)
      } finally {
        await holder.release()
        await waiting
      }
      assert.equal((await waiting).value?.status, refundFirst ? 'ignored' : 'processed')
      assert.equal((await world.receiptRow(captureReceipt)).processing_state, 'ignored')
      assert.equal((await world.receiptRow(refundReceipt)).processing_state, 'processed')
      assert.equal((await world.paymentRow(checkout))?.status, 'refunded')
      await finish(captureWork)
      await finish(refundWork)
      assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
        { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
    }
  })

  await t.test('pause, account block and deletion serialize with capture in both orders', async () => {
    const settlement = world.createCommerceStore(1)
    const settlementPid = await backendPid(settlement.db)
    const controls = world.connectOwner(1)
    const controlsPid = await backendPid(controls)
    for (const control of ['pause', 'blocked', 'deletion_pending'] as const) {
      for (const controlFirst of [true, false]) {
        const buyer = await world.newBuyer(`${control}-${controlFirst ? 'first' : 'second'}`)
        const checkout = await world.admit(buyer)
        await world.dispatch(checkout)
        const eventId = `control-${checkout}`
        const receipt = world.recordedEventId(await world.ingressCapture(eventId, checkout, 55))
        const [work] = await world.claim()
        assert.equal(work.webhookEventId, receipt)
        const change = sql`update public.accounts set state = ${control}::public.account_state,
          deleted_at = case when ${control} = 'deletion_pending' then clock_timestamp() else null end
          where id = ${buyer.account.id}`
        const controlSql = control === 'pause' ? sql`update commerce_fixture.environment_controls
          set state = 'paused' where environment = 'test' and key = 'pass_activation'` : change
        try {
          if (controlFirst) {
            const holder = await holdBillingTransaction(controls, (tx) => tx.execute(controlSql))
            const waiting = attempt(settlement.store.settleVerifiedEvent(context(), captureRequest(eventId, work.attempt)))
            try {
              await waitForBlocker(observe, settlementPid, holder.pid)
            } finally {
              await holder.release()
              await waiting
            }
            assert.equal((await waiting).value?.status, 'requires_resolution')
          } else {
            const holder = await holdBillingTransaction(settlement.db, (tx) => applyCapture(tx, eventId, work.attempt))
            const waiting = attempt(controls.execute(controlSql))
            try {
              assert.equal(holder.result.outcome, 'settled')
              await waitForBlocker(observe, controlsPid, holder.pid)
            } finally {
              await holder.release()
              const controlResult = await waiting
              assert.ifError(controlResult.error)
            }
          }
          const payment = await world.paymentRow(checkout)
          assert.equal(payment?.status, controlFirst ? 'requires_resolution' : 'settled')
          assert.equal((await world.receiptRow(receipt)).payment_id, payment?.id)
          await finish(work)
          assert.deepEqual(await world.storedCounts(checkout, buyer.account.id), controlFirst
            ? { state: 'pending', payments: 1, grants: 0, ledger: 0 }
            : { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
          if (control === 'pause' && controlFirst) {
            assert.ok(payment)
            await world.setPause('running')
            const recovery = createBillingReconciliation(world.workerStore)
            const redrive = await recovery.redrive(context(), {
              merchantAccountId: world.merchantId, providerEventId: eventId, paymentId: payment.id,
            })
            assert.equal(redrive.status, 'settled')
            assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
              { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
          }
        } finally {
          if (control === 'pause') await world.setPause('running')
        }
      }
    }
  })

  await t.test('write-ahead dispatch and quote expiry serialize in both commit orders', async () => {
    const first = world.createCommerceStore(1)
    const second = world.createCommerceStore(1)
    const secondPid = await backendPid(second.db)
    const policyVersion = verificationRuntimeFixture('test').policies.identity!.policy.version
    // The start binds the deployment's actual identity-provider numbers; the
    // fixture deployment leaves the provider activity unqualified.
    const identityDeployment = verificationRuntimeContext(deployment).identityDeployment!
    // Topic 12.3 §§2.3/5.1 (checkpoint 12.3.2, approved D8): the generic start branch
    // is removed, so the dispatch side of the race is the real authorized start
    // (start_checkout_dispatch mode 'start') and the expiry side keeps the shipped
    // not_dispatched transition. Both commit orders serialize through the same #2/#7
    // account and evidence locks.
    for (const dispatchFirst of [true, false]) {
      const buyer = await world.newBuyer(dispatchFirst ? 'dispatch-first' : 'expiry-first')
      // The controlled expiry window is fixed at insert: both quote pins are frozen
      // after admission (§3.3), so the short-window row is the owner-side seed.
      const checkout = await world.insertCheckout(buyer, {
        expiresAt: new Date(Date.now() + (dispatchFirst ? 2_000 : -1_000)),
      })
      const { rows: [requestRow] } = await world.admin.db.execute<{ request_id: string }>(sql`
        select request_id::text as request_id from public.checkouts where id = ${checkout}`)
      const startArgs = (invocationId: string) => sql`
        select * from commerce_access.start_checkout_dispatch(
          'test'::public.governance_environment, ${world.deploymentId}, ${world.store.issuer},
          ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
          ${identityDeployment.providerTokenLifetimeMs}::bigint, ${buyer.identity.subject},
          ${buyer.account.id}::uuid, ${checkout}::uuid, ${requestRow.request_id}::uuid,
          ${invocationId}::uuid, ${createHash('sha256').update(`race:${checkout}`).digest('hex')},
          ${policyVersion}, ${Date.now() + 10 * 60_000}::bigint, ${Date.now() + 10_000}::bigint,
          clock_timestamp() + interval '5 minutes', 'start', ${world.merchantId}::uuid, null, null)
      `
      const holder = await holdBillingTransaction(first.db, async (tx) => {
        if (dispatchFirst) {
          const { rows: [row] } = await tx.execute<{ outcome: string; dispatch_state: string | null }>(startArgs(randomUUID()))
          return row
        }
        const { rows: [row] } = await tx.execute<{ outcome: string }>(sql`
          select * from commerce_access.record_dispatch_transition('test', ${checkout}, 'not_dispatched', null)
        `)
        return row
      })
      type WaitingResult = Awaited<ReturnType<CommerceStore['recordDispatchTransition']>> | Awaited<ReturnType<CommerceStore['startCheckoutDispatch']>>
      let waiting: ReturnType<typeof attempt<WaitingResult>> | undefined
      try {
        assert.equal(holder.result.outcome, dispatchFirst ? 'recorded' : 'unfulfilled')
        await untilDatabase(async () => {
          const { rows: [row] } = await observe.execute<{ expired: boolean }>(sql`
            select expires_at <= clock_timestamp() as expired from public.checkouts where id = ${checkout}`)
          return row.expired
        }, 'Expected the checkout quote window to expire')
        const waitingAttempt: Promise<WaitingResult> = dispatchFirst
          ? second.store.recordDispatchTransition(context(), {
            checkoutId: checkout, targetState: 'not_dispatched', providerCheckoutRef: null,
          })
          : second.store.startCheckoutDispatch({ identity: buyer.identity, accountId: buyer.account.id }, context(), {
            checkoutId: checkout, checkoutRequestId: requestRow.request_id, invocationId: randomUUID(),
            operation: 'start', identityPolicyVersion: policyVersion,
            sessionExpiresAtMs: Date.now() + 10 * 60_000, deadlineMs: Date.now() + 10_000,
            planDigest: createHash('sha256').update(`race:${checkout}:second`).digest('hex'),
            sendByUtc: new Date(Date.now() + 5 * 60_000).toISOString(),
            expectedMerchantAccountId: world.merchantId,
          })
        waiting = attempt(waitingAttempt)
        await waitForBlocker(observe, secondPid, holder.pid)
      } finally {
        await holder.release()
        await waiting
      }
      const settled = await waiting
      if (dispatchFirst) {
        // The start won: the sweep cannot release the committed uncertainty.
        assert.deepEqual(settled?.value, { status: 'provider_unavailable', dispatchState: 'dispatch_started_uncertain' })
      } else {
        // The expiry won: a start cannot reopen the unfulfilled checkout (the typed
        // checkout_unavailable denial throws from the store and commits zero start
        // transitions).
        assert.ok(settled?.error instanceof CommerceError && settled.error.status === 'checkout_unavailable',
          `expected the typed start denial, received ${JSON.stringify(settled?.value ?? settled?.error)}`)
        const { rows: [phase] } = await world.admin.db.execute<{ dispatch_state: string }>(sql`
          select dispatch_state from public.checkout_dispatch_state where checkout_id = ${checkout}`)
        assert.equal(phase.dispatch_state, 'not_dispatched')
      }
      assert.deepEqual(await world.storedCounts(checkout, buyer.account.id), {
        state: dispatchFirst ? 'pending' : 'unfulfilled', payments: 0, grants: 0, ledger: 0,
      })
      const obligations = await world.store.readBillingObligations(context(), 100)
      assert.equal(obligations.some((item) => item.recordId === checkout && item.reason === 'dispatch_uncertain'), dispatchFirst)
    }
  })

  await t.test('reconciliation validates scope and preserves typed error precedence before persistence', async () => {
    const buyer = await world.newBuyer('reconcile-validation')
    const checkout = await world.admit(buyer)
    await world.dispatch(checkout)
    const verified = captureEvidence(`reconcile-validation-${checkout}`, checkout)
    const target = { merchantAccountId: world.merchantId, providerTransactionRef: `txn-${checkout}` }
    let calls = 0
    const available = createBillingReconciliation(world.store, {
      async fetchVerifiedEvent(_, input) {
        calls += 1
        assert.deepEqual(input, target)
        return { status: 'verified', event: verified }
      },
    })
    await assert.rejects(available.fetchAndRecord(context(), { providerTransactionRef: 'missing-merchant' } as BillingReconciliationTarget),
      hasStatus('invalid_request'))
    await assert.rejects(available.fetchAndRecord(context(), { ...target, providerTransactionRef: 'é'.repeat(129) }),
      hasStatus('invalid_request'))
    assert.equal(calls, 0)
    const widened = { ...target, merchantAccountId: target.merchantAccountId.toUpperCase(), extra: 'fixture-only' }
    await assert.rejects(available.fetchAndRecord(context(), widened), hasStatus('commerce_unavailable'),
      'verified-shaped data cannot grant the restricted store ingress authority')
    assert.equal(calls, 1)
    const mismatched = createBillingReconciliation(world.ownerStore, {
      async fetchVerifiedEvent() {
        return { status: 'verified', event: { ...verified, providerTransactionRef: 'other-transaction' } }
      },
    })
    await assert.rejects(mismatched.fetchAndRecord(context(), target), hasStatus('binding_conflict'))
    const controller = new AbortController()
    const canceled = createBillingReconciliation(world.ownerStore, {
      async fetchVerifiedEvent() {
        controller.abort()
        throw new ProtectedDomainError('forbidden', 'access_denied')
      },
    })
    await assert.rejects(canceled.fetchAndRecord({ ...context(), signal: controller.signal }, target),
      hasStatus('commerce_unavailable'))
    assert.deepEqual(await world.claim(), [])
    assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
      { state: 'pending', payments: 0, grants: 0, ledger: 0 })
  })

  await t.test('verified reconciliation and late ingress converge in both observed commit orders', async () => {
    await world.admin.db.execute(sql`
      create function commerce_fixture.ingress_commit_probe() returns trigger
      language plpgsql set search_path = pg_catalog, pg_temp as $$
      begin
        perform pg_advisory_xact_lock(hashtextextended(new.provider_event_id, 126));
        return new;
      end
      $$;
      create trigger ingress_commit_probe after insert on public.webhook_events
        for each row execute function commerce_fixture.ingress_commit_probe()
    `)
    const reconciliation = world.createOwnerStore()
    const arrival = world.createOwnerStore()
    const driverPid = await backendPid(reconciliation.db)
    const arrivalPid = await backendPid(arrival.db)
    const unavailable = createBillingReconciliation(world.store)
    for (const driverFirst of [true, false]) {
      const buyer = await world.newBuyer(driverFirst ? 'driver-first' : 'arrival-first')
      const checkoutId = await world.admit(buyer)
      await world.dispatch(checkoutId)
      const providerEventId = `reconcile-${checkoutId}`
      const target = { merchantAccountId: world.merchantId, providerCheckoutRef: world.dispatchRef(checkoutId) }
      const verified: Parameters<CommerceStore['recordVerifiedEvent']>[1] = {
        merchantAccountId: target.merchantAccountId, providerEventId,
        providerTransactionRef: `txn-${checkoutId}`,
        occurredAt: new Date(Date.UTC(2026, 2, 1)), payloadDigestHex: world.digestHex(providerEventId),
        eventFields: {
          eventType: 'payment.captured', providerCheckoutRef: target.providerCheckoutRef,
          subtotalMinor: world.price.amount_minor, taxMinor: '0', totalMinor: world.price.amount_minor,
          currency: 'CAD', taxTreatment: 'zero_tax', providerUpdatedAt: world.atMinute(60),
        },
      }
      assert.deepEqual(await unavailable.fetchAndRecord(context(), target), { status: 'provider_unavailable' })
      assert.deepEqual(await world.workerStore.claimBillingOutbox(context(), 10), [])
      assert.deepEqual(await world.storedCounts(checkoutId, buyer.account.id),
        { state: 'pending', payments: 0, grants: 0, ledger: 0 })
      const driver = createBillingReconciliation(reconciliation.store, {
        async fetchVerifiedEvent(_, requested) {
          assert.deepEqual(requested, target)
          // A size-one provider-side query succeeds while fetching. A local
          // financial transaction on this pool would monopolize the connection.
          assert.equal(await backendPid(reconciliation.db), driverPid)
          return { status: 'verified', event: verified }
        },
      })
      const holder = await holdBillingTransaction(world.admin.db, (tx) =>
        tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${providerEventId}, 126))`))
      const reconcile = () => driver.fetchAndRecord(context(), target)
      const arrive = () => arrival.store.recordVerifiedEvent(context(), verified)
      const firstPid = driverFirst ? driverPid : arrivalPid
      const secondPid = driverFirst ? arrivalPid : driverPid
      const first = attempt(driverFirst ? reconcile() : arrive())
      let second: ReturnType<typeof attempt<Awaited<ReturnType<typeof reconcile>>>> | undefined
      try {
        await waitForBlocker(world.admin.db, firstPid, holder.pid)
        second = attempt(driverFirst ? arrive() : reconcile())
        await waitForBlocker(world.admin.db, secondPid, firstPid)
      } finally {
        await holder.release()
        await Promise.all([first, second])
      }
      const [{ value: winner }, duplicate] = await Promise.all([first, second])
      assert.ok(winner?.status === 'recorded')
      assert.deepEqual(duplicate?.value, { status: 'duplicate', eventId: winner.eventId, conflictId: null })
      const receiptId = winner.eventId
      const [claimed] = await world.claim()
      assert.equal(claimed.webhookEventId, receiptId)
      const applied = await world.workerStore.settleVerifiedEvent(context(), {
        merchantAccountId: world.merchantId, providerEventId, expectedPaymentId: null, deliveryAttempt: claimed.attempt,
      })
      assert.ok(applied.status === 'settled')
      const original = await world.receiptRow(receiptId)
      await world.expireLease(receiptId)
      const [replacement] = await world.claim()
      assert.equal(replacement.webhookEventId, receiptId)
      assert.equal(replacement.attempt, claimed.attempt + 1)
      assert.deepEqual(await world.lookup(world.workerStore, replacement),
        { outcome: 'terminal', terminalDisposition: 'processed' })
      assert.equal((await world.workerStore.completeBillingOutbox(context(), receiptId, replacement.attempt)).status, 'delivered')
      const replay = await driver.fetchAndRecord(context(), target)
      assert.deepEqual(replay, { status: 'duplicate', eventId: receiptId, conflictId: null })
      assert.deepEqual(await world.receiptRow(receiptId), original)
      assert.equal(await world.paymentRow(checkoutId).then((row) => row?.id), applied.paymentId)
      assert.deepEqual(await world.storedCounts(checkoutId, buyer.account.id),
        { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
      const rows = (await driver.readLedgerComparison(context(), new Date(Date.UTC(2026, 0, 1))))
        .filter((row) => row.providerEventId === providerEventId)
      assert.equal(rows.length, 1)
      assert.equal(rows[0].disposition, 'settled')
    }
  })

  // §4 row 13: duplicate receipts across merchants stay scoped — a foreign merchant's
  // copy of the event is its own receipt with zero authority over the original chain.
  await t.test('duplicate receipts across merchants quarantine without touching the canonical chain', async () => {
    const foreignMerchant = await world.newMerchant('active')
    const buyer = await world.newBuyer('scoped')
    const checkoutId = await world.admit(buyer)
    await world.dispatch(checkoutId)
    const canonical = await world.ingressCapture(`cap-scoped-${checkoutId}`, checkoutId, 65)
    const foreign = await world.ingressCapture(`cap-scoped-${checkoutId}`, checkoutId, 65,
      {}, foreignMerchant, `txn-${checkoutId}`)
    assert.equal(canonical.status, 'recorded')
    assert.equal(foreign.status, 'recorded')
    const { rows } = await world.admin.db.execute<{ merchant_account_id: string }>(sql`
      select merchant_account_id from public.webhook_events
      where provider_event_id = ${'cap-scoped-' + checkoutId}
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

  await t.test('lease takeover and application contend without repeating financial effects', async () => {
    const first = world.createCommerceStore(1)
    const second = world.createCommerceStore(1)
    const secondPid = await backendPid(second.db)
    for (const applicationFirst of [false, true]) {
      const buyer = await world.newBuyer(applicationFirst ? 'application-first' : 'takeover-first')
      const checkout = await world.admit(buyer)
      await world.dispatch(checkout)
      const eventId = `takeover-${checkout}`
      const receiptId = world.recordedEventId(await world.ingressCapture(eventId, checkout, 70))
      const [old] = await world.claim()
      assert.equal(old.webhookEventId, receiptId)
      if (applicationFirst) {
        const holder = await holdBillingTransaction(first.db, (tx) => applyCapture(tx, eventId, old.attempt))
        try {
          assert.equal(holder.result.outcome, 'settled')
          // SKIP LOCKED must return without blocking while the application owns the queue.
          assert.deepEqual(await second.store.claimBillingOutbox(context(), 10), [])
        } finally {
          await holder.release()
        }
        await world.expireLease(receiptId)
        const [fresh] = await world.claim()
        assert.equal(fresh.webhookEventId, receiptId)
        assert.equal(fresh.attempt, old.attempt + 1)
        assert.deepEqual(await world.lookup(second.store, fresh), { outcome: 'terminal', terminalDisposition: 'processed' })
        await finish(fresh)
      } else {
        await world.expireLease(receiptId)
        const holder = await holdBillingTransaction(first.db, async (tx) => {
          const { rows: [work] } = await tx.execute<{ webhook_event_id: string; attempt: number }>(sql`
            select * from commerce_access.claim_billing_outbox('test', 10)`)
          return { webhookEventId: work.webhook_event_id, attempt: work.attempt }
        })
        const rejected = assert.rejects(second.store.settleVerifiedEvent(context(), captureRequest(eventId, old.attempt)),
          hasStatus('lost'))
        void rejected.catch(() => {})
        try {
          assert.deepEqual(holder.result, { webhookEventId: receiptId, attempt: old.attempt + 1 })
          await waitForBlocker(observe, secondPid, holder.pid)
        } finally {
          await holder.release()
          await rejected
        }
        assert.equal((await world.receiptRow(receiptId)).processing_state, 'received')
        assert.equal(await world.paymentRow(checkout), undefined)
        assert.equal((await second.store.completeBillingOutbox(context(), receiptId, old.attempt)).status, 'lost')
        assert.equal((await second.store.failBillingOutbox(context(), receiptId, old.attempt)).status, 'lost')
        assert.equal((await first.store.settleVerifiedEvent(context(), captureRequest(eventId, holder.result.attempt))).status, 'settled')
        await finish(holder.result)
      }
      assert.equal((await second.store.completeBillingOutbox(context(), receiptId, old.attempt)).status, 'lost')
      assert.equal((await world.receiptRow(receiptId)).processing_state, 'processed')
      assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
        { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
    }
  })

  // Topic 12.3 §1.2 (checkpoint 12.3.2, V20): authorization precedes receipt or
  // conflict. The #2 account lock orders a concurrent identity revocation against an
  // admission: the revoked identity denies with the zero-field access_denied after
  // the wait - never a receipt and never the conflict a mismatched tuple would
  // otherwise produce. The winner's tuple is permanent under both concurrent
  // request-id orders, and the authorized waiter receives the typed conflict.
  await t.test('V20: authorization precedes receipt or conflict under both commit orders', async () => {
    const revokedBuyer = await world.newBuyer('v20revoked')
    await world.attest(revokedBuyer)
    await world.accept(revokedBuyer)
    const revokedQuote = await world.resolve(revokedBuyer)
    const tuple = {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: revokedQuote.priceId,
      quotedAmountMinor: revokedQuote.amountMinor, quotedCurrency: revokedQuote.currency,
    }

    // (1) The revocation commits first under #2: the waiter's post-wait identity
    // recheck denies access_denied before any tuple comparison - never the
    // conflict its mismatched replay of an existing row would otherwise produce,
    // and never a receipt.
    const committedRequestId = randomUUID()
    await world.store.admitCheckout(actor(revokedBuyer), context(), { ...tuple, requestId: committedRequestId })
    const revoker = await holdBillingTransaction(world.admin.db, async (tx) => {
      await tx.execute(sql`select id from public.accounts where id = ${revokedBuyer.account.id} for update`)
      await tx.execute(sql`update public.auth_identities set revoked_at = clock_timestamp()
        where account_id = ${revokedBuyer.account.id}`)
    })
    const waiter = world.createCommerceStore(1)
    const waiterPid = await backendPid(waiter.db)
    const deniedAttempt = attempt(waiter.store.admitCheckout(actor(revokedBuyer), context(), {
      ...tuple, requestId: committedRequestId, quotedAmountMinor: tuple.quotedAmountMinor + 1,
    }))
    await waitForBlocker(observe, waiterPid, revoker.pid)
    await revoker.release()
    const denied = await deniedAttempt
    assert.ok(denied.error instanceof CommerceError && denied.error.status === 'access_denied',
      'the revoked identity denies with the zero-field access_denied after the wait')
    assert.equal((await world.admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.checkouts where account_id = ${revokedBuyer.account.id}`)).rows[0].count, 1,
      'the conflicting replay of a revoked identity commits zero rows')

    // (2) The admission commits first: the receipt stands, and the terminal
    // revocation turns the exact replay into the same zero-field access_denied -
    // never the frozen receipt, never the conflict.
    const survivor = await world.newBuyer('v20survivor')
    await world.attest(survivor)
    await world.accept(survivor)
    const survivorQuote = await world.resolve(survivor)
    const survivorTuple = {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: survivorQuote.priceId,
      quotedAmountMinor: survivorQuote.amountMinor, quotedCurrency: survivorQuote.currency,
    }
    const survivorRequestId = randomUUID()
    const receipt = await world.store.admitCheckout(actor(survivor), context(), {
      ...survivorTuple, requestId: survivorRequestId,
    })
    await world.admin.db.execute(sql`update public.auth_identities set revoked_at = clock_timestamp()
      where account_id = ${survivor.account.id}`)
    await assert.rejects(world.store.admitCheckout(actor(survivor), context(), {
      ...survivorTuple, requestId: survivorRequestId,
    }), hasStatus('access_denied'))
    await assert.rejects(world.store.admitCheckout(actor(survivor), context(), {
      ...survivorTuple, requestId: survivorRequestId, quotedAmountMinor: survivorTuple.quotedAmountMinor + 1,
    }), hasStatus('access_denied'))
    assert.equal((await world.admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.checkouts where account_id = ${survivor.account.id}`)).rows[0].count, 1,
      'exactly the original receipt row survives')

    // (3) Concurrent different request ids under both commit orders: the #2 winner
    // admits; the account-wide pending block denies the waiter with the typed
    // pending_checkout regardless of which request wins the lock.
    for (const order of [0, 1]) {
      const racer = await world.newBuyer(`v20racer${order}`)
      await world.attest(racer)
      await world.accept(racer)
      const racerQuote = await world.resolve(racer)
      const racers = [world.createCommerceStore(1), world.createCommerceStore(1)]
      const requests = [randomUUID(), randomUUID()]
      const fired = requests.map((requestId, index) =>
        attempt(racers[(index + order) % 2].store.admitCheckout(actor(racer), context(), {
          market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: racerQuote.priceId,
          requestId, quotedAmountMinor: racerQuote.amountMinor, quotedCurrency: racerQuote.currency,
        })))
      const results = [await fired[0], await fired[1]]
      const outcomes = results.map((result) =>
        result.error instanceof CommerceError ? result.error.status : result.value?.status)
      assert.deepEqual([...outcomes].sort(), ['admitted', 'pending_checkout'],
        `one receipt and one account-wide block, received ${JSON.stringify(outcomes)}`)
      assert.equal((await world.admin.db.execute<{ count: number }>(sql`
        select count(*)::int as count from public.checkouts where account_id = ${racer.account.id}`)).rows[0].count, 1)
    }
  })
})
