import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { CommerceError } from '../src/commerce.ts'
import type { ExpiredCheckoutCandidate } from '../src/commerce.ts'
import { createExpirySweep } from '../src/commerce-expiry-sweep.ts'
import { installBillingWorld, seedUncertainDispatch } from './commerce-billing-fixture.ts'
import type { BillingPerson, BillingWorld } from './commerce-billing-fixture.ts'

// Topic 12.3 §2.7 (checkpoint 12.3.2): the bounded expiry pass on the ordinary commerce
// composition. The scheduler mechanics run against a controlled stub store (cursor
// advance on attempted rows, wrap and revisit, busy-skip, shutdown cancellation,
// degraded fallback) and the acceptance path runs against the real PostgreSQL chain:
// an abandoned expired admissible checkout resolves to the committed unfulfilled state
// through the guarded transition alone, the account-wide admission block releases, and
// no live, uncertain, dispatched or paid row is ever selected.

type SweepStore = Parameters<typeof createExpirySweep>[0]
const context = () => ({ deadline: Date.now() + 10_000, signal: AbortSignal.timeout(10_000) })

test('the expiry sweep scheduler keeps its bounded pass, cursor and shutdown discipline', async (t) => {
  function stubStore(candidates: ExpiredCheckoutCandidate[], transition: (
    checkoutId: string, attempt: number, signal: AbortSignal,
  ) => Promise<{ status: string; dispatchState: string }>): SweepStore & { attempts: string[] } {
    const attempts: string[] = []
    return {
      attempts,
      async readExpiredUndispatchedCheckouts(passContext, cursor, rowLimit) {
        const rows = cursor
          ? candidates.filter((row) => row.expiresAt > cursor.afterExpiresAt
            || (row.expiresAt === cursor.afterExpiresAt && row.checkoutId > cursor.afterCheckoutId))
          : candidates
        return rows.slice(0, rowLimit)
      },
      async recordDispatchTransition(passContext, request) {
        attempts.push(request.checkoutId)
        return transition(request.checkoutId, attempts.length, passContext.signal)
      },
    } as SweepStore & { attempts: string[] }
  }

  await t.test('a bounded failure advances the cursor and the wrap revisits the row', async () => {
    const candidates = [
      { checkoutId: 'aaaa', expiresAt: '2026-01-01T00:00:01.000Z' },
      { checkoutId: 'bbbb', expiresAt: '2026-01-01T00:00:02.000Z' },
    ]
    const store = stubStore(candidates, (checkoutId, attempt) => {
      if (attempt === 1) return Promise.reject(new Error('transient backend failure'))
      if (attempt === 2) return Promise.resolve({ status: 'provider_unavailable', dispatchState: 'dispatch_started_uncertain' })
      return Promise.resolve({ status: 'unfulfilled', dispatchState: 'not_dispatched' })
    })
    const sweep = createExpirySweep(store, {
      readPolicy: () => ({ intervalMs: 10_000, batchSize: 25 }), fallbackIntervalMs: 10_000,
    })
    const first = await sweep.wake()
    // Attempt 1 fails closed (infrastructure), attempt 2 retains committed evidence:
    // the cursor still advanced past both attempted rows and the pass wrapped.
    assert.deepEqual(first, { mode: 'policy', selected: 2, attempted: 2, unfulfilled: 0, denied: 1, failed: 1, wrapped: true })
    assert.deepEqual(sweep.readCursor(), null)
    const second = await sweep.wake()
    assert.deepEqual(second, { mode: 'policy', selected: 2, attempted: 2, unfulfilled: 2, denied: 0, failed: 0, wrapped: true })
    assert.deepEqual(store.attempts, ['aaaa', 'bbbb', 'aaaa', 'bbbb'])
  })

  await t.test('the degraded fallback runs one candidate per pass and emits the redacted signal', async () => {
    const candidates = [
      { checkoutId: 'aaaa', expiresAt: '2026-01-01T00:00:01.000Z' },
      { checkoutId: 'bbbb', expiresAt: '2026-01-01T00:00:02.000Z' },
    ]
    const store = stubStore(candidates, () => Promise.resolve({ status: 'unfulfilled', dispatchState: 'not_dispatched' }))
    const signals: Array<{ type: string; mode: string; detail: string }> = []
    const sweep = createExpirySweep(store, {
      readPolicy: () => undefined, fallbackIntervalMs: 10_000,
      report: (event) => signals.push(event),
    })
    const first = await sweep.wake()
    assert.equal(first?.mode, 'fallback')
    assert.equal(first?.selected, 1)
    assert.equal(first?.unfulfilled, 1)
    assert.equal(first?.wrapped, false)
    assert.deepEqual(sweep.readCursor(), { afterExpiresAt: candidates[0].expiresAt, afterCheckoutId: 'aaaa' })
    const second = await sweep.wake()
    assert.equal(second?.selected, 1)
    assert.equal(second?.unfulfilled, 1)
    // A full degraded batch cannot know it reached the queue's end: the next wake's
    // empty read wraps the cursor.
    assert.equal(second?.wrapped, false)
    const third = await sweep.wake()
    assert.equal(third?.selected, 0)
    assert.equal(third?.wrapped, true)
    assert.deepEqual(sweep.readCursor(), null)
    assert.equal(signals.length, 3)
    assert.equal(signals[0].type, 'commerce.expiry-sweep')
    assert.match(signals[0].detail, /fallback/)
  })

  await t.test('an out-of-range policy value falls back to the code-enforced cadence', async () => {
    const store = stubStore([], () => Promise.resolve({ status: 'unfulfilled', dispatchState: 'not_dispatched' }))
    const sweep = createExpirySweep(store, {
      readPolicy: () => ({ intervalMs: 5_000, batchSize: 99 }), fallbackIntervalMs: 15_000,
    })
    assert.equal((await sweep.wake())?.mode, 'fallback')
  })

  await t.test('ticks skip while a pass is in flight and stop cancels and awaits it', async () => {
    const candidates = [{ checkoutId: 'aaaa', expiresAt: '2026-01-01T00:00:01.000Z' }]
    const held: SweepStore = {
      async readExpiredUndispatchedCheckouts(passContext) {
        await new Promise<void>((resolve, reject) => {
          if (passContext.signal.aborted) { reject(new Error('aborted')); return }
          passContext.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
        return candidates
      },
      recordDispatchTransition: () => { throw new Error('unreached') },
    }
    const sweep = createExpirySweep(held, {
      readPolicy: () => ({ intervalMs: 10_000, batchSize: 25 }), fallbackIntervalMs: 10_000,
    })
    const inFlight = sweep.wake()
    await new Promise<void>((resolve) => setImmediate(resolve))
    // A second wake while the first pass holds the single in-flight slot skips.
    assert.equal(await sweep.wake(), undefined)
    // Shutdown cancels the outstanding selection and awaits confirmed cleanup.
    await sweep.stop()
    assert.equal(await inFlight, undefined)
    // A stopped sweep never wakes again.
    assert.equal(await sweep.wake(), undefined)
  })
})

test('the bounded expiry sweep resolves abandoned undispatched checkouts on the real chain', async (t) => {
  const world: BillingWorld = await installBillingWorld(t, 'c67x')
  const expiredAt = () => new Date(Date.now() - 60_000)
  const sweepPolicy = { intervalMs: 10_000, batchSize: 25 }
  const sweepFor = (readPolicy: () => typeof sweepPolicy | undefined = () => sweepPolicy) =>
    createExpirySweep(world.store, { readPolicy, fallbackIntervalMs: 10_000 })

  async function abandonedBuyer(name: string): Promise<BillingPerson> {
    const person = await world.newBuyer(name)
    await world.attest(person)
    await world.accept(person)
    return person
  }
  const dispatchState = async (checkoutId: string) => (await world.admin.db.execute<{ dispatch_state: string }>(sql`
    select dispatch_state from public.checkout_dispatch_state where checkout_id = ${checkoutId}`)).rows[0].dispatch_state
  // The billing world has no settlement-witness authority, so the paid-row fixture is
  // the guarded owner insert (the seedLegacyPayment discipline: the payment guards drop
  // inside this owner transaction and are restored exactly as shipped, the constraint
  // re-added NOT VALID).
  const seedPaymentRow = (checkoutId: string, account: { id: string }, txnRef: string) =>
    world.admin.db.transaction(async (tx) => {
      await tx.execute(sql`select id from public.accounts where id = ${account.id} for update`)
      await tx.execute(sql`alter table public.payments drop constraint payments_status_state`)
      await tx.execute(sql`alter table public.payments disable trigger billing_payment_state_guard`)
      await tx.execute(sql`alter table public.payments disable trigger billing_payment_evidence`)
      try {
        await tx.execute(sql`insert into public.payments (checkout_id, account_id, merchant_account_id,
          provider_transaction_ref, currency, subtotal_minor, tax_minor, total_minor, refund_minor,
          status, provider_updated_at, settled_at)
          values (${checkoutId}, ${account.id}, ${world.merchantId}, ${txnRef}, 'CAD',
            ${Number(world.price.amount_minor)}, 0, ${Number(world.price.amount_minor)}, 0,
            'fixture-verified', now(), now())`)
      } finally {
        await tx.execute(sql`alter table public.payments enable trigger billing_payment_state_guard`)
        await tx.execute(sql`alter table public.payments enable trigger billing_payment_evidence`)
        await tx.execute(sql`alter table public.payments add constraint payments_status_state
          check (status in ('settled','requires_resolution','disputed','refunded')) not valid`)
      }
    })

  await t.test('an abandoned expired checkout resolves to unfulfilled and releases the admission block', async () => {
    const buyer = await abandonedBuyer('sweep-acceptance')
    const checkoutId = await world.insertCheckout(buyer, { expiresAt: expiredAt() })
    // The account-wide admission block is live before the sweep runs.
    await assert.rejects(world.resolve(buyer),
      (error: unknown) => error instanceof CommerceError && error.status === 'pending_checkout')
    const result = await sweepFor().wake()
    assert.deepEqual(result, { mode: 'policy', selected: 1, attempted: 1, unfulfilled: 1, denied: 0, failed: 0, wrapped: true })
    assert.deepEqual(await world.storedCounts(checkoutId, buyer.account.id),
      { state: 'unfulfilled', payments: 0, grants: 0, ledger: 0 })
    assert.equal(await dispatchState(checkoutId), 'not_dispatched')
    // No buyer or provider call happened: the guarded transition alone resolved the row
    // and released the account-wide block, so the admission path is open again.
    const quote = await world.resolve(buyer)
    assert.equal(quote.status, 'available')
    const obligations = await world.store.readBillingObligations(context(), 100)
    assert.equal(obligations.some((item) => item.recordId === checkoutId && item.reason === 'dispatch_uncertain'), false)
  })

  await t.test('live, uncertain, dispatched and paid rows are never selected', async () => {
    const live = await abandonedBuyer('sweep-live')
    const liveCheckout = await world.insertCheckout(live, { expiresAt: new Date(Date.now() + 30 * 60_000) })
    const uncertain = await abandonedBuyer('sweep-uncertain')
    const uncertainCheckout = await world.insertCheckout(uncertain, { expiresAt: expiredAt() })
    await seedUncertainDispatch(world.admin.db, 'test', world.deploymentId, uncertainCheckout)
    const dispatched = await abandonedBuyer('sweep-dispatched')
    const dispatchedCheckout = await world.insertCheckout(dispatched, { expiresAt: expiredAt() })
    await world.dispatch(dispatchedCheckout)
    const paid = await abandonedBuyer('sweep-paid')
    const paidCheckout = await world.insertCheckout(paid, { expiresAt: expiredAt() })
    await seedPaymentRow(paidCheckout, paid.account, `txn-sweep-paid-${world.suffix}`)
    const result = await sweepFor().wake()
    assert.equal(result?.selected, 0, 'the bounded selector never selects a live, uncertain, dispatched or paid row')
    assert.equal(result?.unfulfilled, 0)
    assert.equal(await dispatchState(uncertainCheckout), 'dispatch_started_uncertain')
    assert.equal(await dispatchState(dispatchedCheckout), 'dispatched')
    assert.equal((await world.admin.db.execute<{ state: string }>(sql`
      select state from public.checkouts where id = ${liveCheckout}`)).rows[0].state, 'pending')
    assert.deepEqual(await world.storedCounts(paidCheckout, paid.account.id),
      { state: 'pending', payments: 1, grants: 0, ledger: 0 })
  })

  await t.test('each wake rereads the effective policy and a smaller batch bounds the pass', async () => {
    const first = await abandonedBuyer('sweep-policy-a')
    const second = await abandonedBuyer('sweep-policy-b')
    await world.insertCheckout(first, { expiresAt: expiredAt() })
    await world.insertCheckout(second, { expiresAt: new Date(Date.now() - 120_000) })
    let policy: typeof sweepPolicy | undefined = { intervalMs: 10_000, batchSize: 25 }
    const sweep = createExpirySweep(world.store, { readPolicy: () => policy, fallbackIntervalMs: 10_000 })
    const wide = await sweep.wake()
    assert.equal(wide?.selected, 2)
    assert.equal(wide?.unfulfilled, 2)
    // The next wake consumes the reconfigured (smaller) effective batch: the bounded
    // selector alone decides how many candidates a pass may attempt.
    const third = await abandonedBuyer('sweep-policy-c')
    await world.insertCheckout(third, { expiresAt: new Date(Date.now() - 180_000) })
    policy = { intervalMs: 10_000, batchSize: 1 }
    const narrow = await sweep.wake()
    assert.equal(narrow?.selected, 1)
    assert.equal(narrow?.unfulfilled, 1)
    assert.equal(narrow?.wrapped, false)
  })
})
