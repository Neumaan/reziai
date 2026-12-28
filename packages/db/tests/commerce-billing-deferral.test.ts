import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { CommerceError } from '../src/commerce.ts'
import { installBillingWorld } from './commerce-billing-fixture.ts'
import { backendPid, holdBillingTransaction, untilDatabase, waitForBlocker } from './commerce-billing-locks.ts'

const context = () => ({ deadline: Date.now() + 12_000, signal: AbortSignal.timeout(12_000) })
const status = (expected: string) => (error: unknown) => error instanceof CommerceError && error.status === expected

test('restricted won-dispute deferral survives claim and exhaustion races', async (t) => {
  const world = await installBillingWorld(t, 'c66defer')
  const application = world.createCommerceStore(1)
  const claimant = world.createCommerceStore(1)
  const applicationPid = await backendPid(application.db)
  const claimantPid = await backendPid(claimant.db)
  const observer = world.admin.db

  // Stop the candidate scan after its snapshot starts, before FOR UPDATE locks
  // the queue. The restricted application runs the real SQL and commits in
  // this window. The probe changes timing only and is installed in this fixture.
  await observer.execute(sql`
    create function commerce_fixture.claim_probe(id uuid) returns boolean
    language plpgsql volatile set search_path = pg_catalog, pg_temp as $$
    begin
      perform pg_advisory_xact_lock(hashtextextended(id::text, 124));
      return true;
    end
    $$
  `)
  const { rows: [claim] } = await observer.execute<{ definition: string }>(sql`
    select pg_get_functiondef('commerce_access.claim_billing_outbox(public.governance_environment,integer)'::regprocedure)
      as definition
  `)
  const candidate = 'WHERE merchant.environment = bound_environment AND queue.attempts'
  assert.equal(claim.definition.split(candidate).length, 3)
  await observer.execute(sql.raw(claim.definition.replaceAll(candidate,
    'WHERE merchant.environment = bound_environment AND commerce_fixture.claim_probe(queue.webhook_event_id) AND queue.attempts')))

  async function prepare(name: string, attempt: number, withPayment: boolean) {
    const buyer = await world.newBuyer(name)
    const checkout = await world.admit(buyer)
    await world.dispatch(checkout)
    if (withPayment) {
      await world.ingressCapture(`capture-${name}`, checkout, 2)
      assert.equal((await world.worker.processBatch()).results[0]?.reason, 'settled')
    }
    const eventId = `win-${name}`
    const receiptId = world.recordedEventId(await world.ingressKind(eventId, checkout, 'won', 5))
    if (attempt > 1) await world.setQueueAttempts(receiptId, attempt - 1)
    assert.equal((await world.claim()).find((work) => work.webhookEventId === receiptId)?.attempt, attempt)
    const request = {
      merchantAccountId: world.merchantId, providerEventId: eventId, disputeOutcome: 'won' as const,
      providerUpdatedAt: world.atMinute(5), caseRef: `case-${eventId}`, deliveryAttempt: attempt,
    }
    return { buyer, checkout, receiptId, request }
  }

  async function shortenLease(id: string) {
    await world.withQueueGuard((tx) => tx.execute(sql`
      update public.billing_outbox_events set lease_until = clock_timestamp() + interval '2 seconds'
      where webhook_event_id = ${id}
    `))
  }

  function expectExpiry(id: string) {
    return untilDatabase(async () => {
      const { rows: [row] } = await observer.execute<{ expired: boolean }>(sql`
        select lease_until <= clock_timestamp() as expired from public.billing_outbox_events
        where webhook_event_id = ${id}
      `)
      return row.expired
    }, 'Expected the original lease to expire in server time')
  }

  for (const fence of [1, 10]) {
    await t.test(`deferral committing before the stale candidate lock preserves attempt ${fence}`, async () => {
      const { receiptId, request, buyer, checkout } = await prepare(`deferral-first-${fence}`, fence, fence === 10)
      const state = await world.storedCounts(checkout, buyer.account.id)
      const originalQueue = await world.queueRow(receiptId)
      await shortenLease(receiptId)
      const holder = await holdBillingTransaction(application.db, async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${receiptId}::text, 124))`)
        const { rows: [row] } = await tx.execute<{ outcome: string; payment_id: string | null; status: string | null }>(sql`
          select * from commerce_access.apply_verified_dispute_state('test', ${request.merchantAccountId},
            ${request.providerEventId}, 'won', ${request.providerUpdatedAt}::timestamptz, ${request.caseRef}, ${fence})
        `)
        return row
      })
      let claimed: ReturnType<typeof claimant.store.claimBillingOutbox> | undefined
      try {
        assert.deepEqual(holder.result, { outcome: 'authority_unavailable', payment_id: null, status: null })
        await expectExpiry(receiptId)
        claimed = claimant.store.claimBillingOutbox(context(), 10)
        void claimed.catch(() => {})
        await waitForBlocker(observer, claimantPid, holder.pid)
      } finally {
        await holder.release()
        await claimed?.catch(() => {})
      }
      const queue = await world.queueRow(receiptId)
      assert.deepEqual(await claimed, [], `committed deferral at attempt ${fence} cannot be reclaimed`)
      assert.deepEqual(queue, {
        state: 'pending', attempts: fence, lease_until: null, claim_txid: null,
        available_at: originalQueue.available_at, failure_code: null,
      }, `committed deferral at attempt ${fence} cannot be exhausted`)
      assert.deepEqual(await world.receiptRow(receiptId), {
        processing_state: 'received', attempts: fence, payment_id: null, last_error_code: 'authority_unavailable',
      })
      assert.deepEqual(await world.storedCounts(checkout, buyer.account.id), state)
      assert.equal((await application.store.completeBillingOutbox(context(), receiptId, fence)).status, 'lost')
      assert.equal((await application.store.failBillingOutbox(context(), receiptId, fence)).status, 'lost')
    })

    await t.test(`claim or exhaustion committing first invalidates expired attempt ${fence}`, async () => {
      const { receiptId, request } = await prepare(`claim-first-${fence}`, fence, false)
      const before = await world.receiptRow(receiptId)
      await world.expireLease(receiptId)
      const holder = await holdBillingTransaction(claimant.db, (tx) => tx.execute<{ webhook_event_id: string; attempt: number }>(
        sql`select * from commerce_access.claim_billing_outbox('test', 10)`))
      const rejected = assert.rejects(application.store.applyVerifiedDisputeState(context(), request), status('lost'))
      void rejected.catch(() => {})
      try {
        await waitForBlocker(observer, applicationPid, holder.pid)
      } finally {
        await holder.release()
        await rejected
      }
      assert.deepEqual(await world.receiptRow(receiptId), before)
      const queue = await world.queueRow(receiptId)
      assert.equal(queue.state, fence === 10 ? 'dead' : 'leased')
      assert.equal(queue.attempts, fence === 10 ? 10 : 2)
      if (fence === 1) {
        const replacement = holder.result.rows.find((row) => row.webhook_event_id === receiptId)
        assert.equal(replacement?.attempt, 2)
        assert.equal((await application.store.applyVerifiedDisputeState(context(), {
          ...request, deliveryAttempt: 2,
        })).status, 'authority_unavailable')
        assert.equal((await world.queueRow(receiptId)).attempts, 2)
      }
    })
  }

  await observer.execute(sql`
    create function commerce_fixture.defer_probe() returns trigger
    language plpgsql set search_path = pg_catalog, pg_temp as $$
    begin
      perform pg_advisory_xact_lock(hashtextextended(new.webhook_event_id::text, 125));
      return new;
    end
    $$;
    create trigger billing_defer_probe before update on public.billing_outbox_events for each row
      when (old.state = 'leased' and new.state = 'pending')
      execute function commerce_fixture.defer_probe()
  `)
  for (const withPayment of [false, true]) {
    const label = withPayment ? 'bound payment' : 'before capture'
    await t.test(`lease expiry at the final deferral write rolls back ${label}`, async () => {
      const { receiptId, request, checkout, buyer } = await prepare(withPayment ? 'late-bound' : 'late-no-capture', 1, withPayment)
      await shortenLease(receiptId)
      const before = await world.queueRow(receiptId)
      const receipt = await world.receiptRow(receiptId)
      const state = await world.storedCounts(checkout, buyer.account.id)
      const holder = await holdBillingTransaction(observer, (tx) =>
        tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${receiptId}::text, 125))`))
      const rejected = assert.rejects(application.store.applyVerifiedDisputeState(context(), request),
        status('commerce_unavailable'), `final won-dispute fence must roll back ${label}`)
      void rejected.catch(() => {})
      try {
        await waitForBlocker(observer, applicationPid, holder.pid)
        await expectExpiry(receiptId)
      } finally {
        await holder.release()
        await rejected
      }
      assert.deepEqual(await world.queueRow(receiptId), before)
      assert.deepEqual(await world.receiptRow(receiptId), receipt)
      assert.deepEqual(await world.storedCounts(checkout, buyer.account.id), state)
      // Clear the expired work through a valid restricted reclaim for the next case.
      const [replacement] = await world.claim()
      assert.equal(replacement.webhookEventId, receiptId)
      assert.equal((await application.store.applyVerifiedDisputeState(context(), {
        ...request, deliveryAttempt: replacement.attempt,
      })).status, 'authority_unavailable')
    })
  }
})
