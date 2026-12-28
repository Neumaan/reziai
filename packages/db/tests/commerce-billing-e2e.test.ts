import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { gatewayRouteList } from '../../api-contract/src/gateway.ts'
import { syntheticMarketA } from '../../config/tests/eligibility-fixture.ts'
import { routes } from '@resume-studio/config/routes'
import { CommerceError as CommerceErrorClass } from '../src/commerce.ts'
import { createOutboxDelivery } from '../src/outbox.ts'
import { installBillingWorld, type BillingPerson, type BillingWorld } from './commerce-billing-fixture.ts'

// Checkpoint 6.6.3 acceptance (Topic 6.6 §5): end-to-end billing verification on the
// disposable PostgreSQL 16 fixture through the real store, worker and SQL entry points —
// valid zero-tax success on frozen pinned terms, retained evidence with zero payment,
// grant and checkout effects for every inconsistent economics/binding tuple, legacy
// payment denial, conflicting-delivery stability, monotonic provider state, dispatch
// uncertainty retention, pause/re-drive/pending blocking, publication change and
// rollback, cross-queue and cross-login boundaries, delivery fencing, and the
// reconciliation/obligation surface. The deterministic §4 race matrix with observed
// lock waits lives in commerce-billing-races.test.ts; the latency evidence lives in
// commerce-billing-benchmarks.test.ts.

const hasStatus = (status: string) => (error: unknown) =>
  error instanceof CommerceErrorClass && error.status === status

// Owner-side legacy seeding (the 6.6.1 fixture discipline): a real dispatched checkout
// carrying a historical payment row, exactly as a migrated 0013 deployment would hold
// once its structural chain is supplied. The historical insert suspends the canonical
// payment checks inside one owner transaction (transactional DDL restores every guard
// on rollback; the NOT VALID status check is re-added unvalidated exactly as shipped).
async function seedLegacyPayment(world: BillingWorld, person: BillingPerson, status: string, amountMinor = Number(world.price.amount_minor)) {
  const checkoutId = await world.admit(person)
  await world.dispatch(checkoutId)
  const txnRef = `txn-legacy-${checkoutId}`
  await world.admin.db.transaction(async (tx) => {
    await tx.execute(sql`alter table public.payments drop constraint payments_status_state`)
    await tx.execute(sql`alter table public.payments disable trigger billing_payment_state_guard`)
    await tx.execute(sql`alter table public.payments disable trigger billing_payment_evidence`)
    try {
      await tx.execute(sql`insert into public.payments (checkout_id, account_id, merchant_account_id,
          provider_transaction_ref, currency, subtotal_minor, tax_minor, total_minor, refund_minor, status,
          provider_updated_at, settled_at)
        values (${checkoutId}, ${person.account.id}, ${world.merchantId}, ${txnRef}, 'CAD',
          ${amountMinor}, 0, ${amountMinor}, 0, ${status}, '2026-03-01T00:00:00Z'::timestamptz, '2026-03-01T00:00:00Z'::timestamptz)`)
    } finally {
      await tx.execute(sql`alter table public.payments enable trigger billing_payment_state_guard`)
      await tx.execute(sql`alter table public.payments enable trigger billing_payment_evidence`)
      await tx.execute(sql`alter table public.payments add constraint payments_status_state
        check (status in ('settled','requires_resolution','disputed','refunded')) not valid`)
    }
  })
  return { checkoutId, txnRef }
}

// Drizzle wraps the driver error; the PostgreSQL SQLSTATE lives on the cause chain.
const pgCode = (error: unknown): string | undefined => {
  if (error instanceof Error) {
    return (error as Error & { code?: string }).code ?? pgCode((error as { cause?: unknown }).cause)
  }
  return undefined
}

test('the billing E2E verification covers financial integrity, lifecycle, reconciliation and boundaries', async (t) => {
  const world = await installBillingWorld(t, 'c66e')
  const context = () => ({ deadline: Date.now() + 15_000, signal: AbortSignal.timeout(15_000) })
  const actor = (person: BillingPerson) => ({ ...context(), accountId: person.account.id, identity: person.identity })

  // 1. The canonical zero-tax lifecycle on frozen pinned terms.
  const lifecycleBuyer = await world.newBuyer('lifecycle')
  const lifecycleCheckout = await world.admit(lifecycleBuyer)
  await world.dispatch(lifecycleCheckout)
  await t.test('a dispatched zero-tax capture settles end to end on the frozen pinned terms', async () => {
    const receipt = await world.ingressCapture(`cap-${lifecycleCheckout}`, lifecycleCheckout, 10)
    assert.equal(receipt.status, 'recorded')
    const batch = await world.worker.processBatch()
    assert.equal(batch.claimed, 1)
    assert.equal(batch.completed, 1)
    assert.equal(batch.results[0].reason, 'settled')

    const payment = await world.paymentRow(lifecycleCheckout)
    assert.ok(payment)
    assert.equal(payment.status, 'settled')
    assert.equal(payment.total_minor, world.price.amount_minor)
    assert.equal(payment.currency, 'CAD')
    assert.equal(payment.refund_minor, '0')
    // Original merchant, checkout, account, route, catalog price and transaction binding.
    const { rows: [chain] } = await world.admin.db.execute<{
      merchant_ok: boolean; checkout_ok: boolean; route_ok: boolean; catalog_ok: boolean;
      account_ok: boolean; capture_ok: boolean; transaction_ok: boolean
    }>(sql`select
        p.merchant_account_id = ${world.merchantId} and c.merchant_account_id = p.merchant_account_id
          and route.merchant_account_id = p.merchant_account_id as merchant_ok,
        p.checkout_id = ${lifecycleCheckout} and c.provider_checkout_ref = ${world.dispatchRef(lifecycleCheckout)} as checkout_ok,
        c.route_version_id = ${world.routeVersionId} and cp.route_version_id = c.route_version_id as route_ok,
        p.total_minor = c.quoted_amount_minor and p.subtotal_minor = c.quoted_amount_minor
          and p.currency = c.quoted_currency and cp.amount_minor = p.total_minor and cp.currency = p.currency
          and cp.id = ${world.price.id} and c.catalog_id = ${world.price.catalog_id}
          and cp.catalog_version_id = c.catalog_id as catalog_ok,
        p.account_id = ${lifecycleBuyer.account.id} and c.account_id = p.account_id as account_ok,
        e.id = ${world.recordedEventId(receipt)} and e.payment_id = p.id and e.merchant_account_id = p.merchant_account_id
          as capture_ok,
        p.provider_transaction_ref = ${`txn-${lifecycleCheckout}`} and e.provider_transaction_ref = p.provider_transaction_ref
          as transaction_ok
      from public.payments p join public.checkouts c on c.id = p.checkout_id
      join public.catalog_prices cp on cp.id = c.catalog_price_id
      join public.settlement_route_versions route on route.id = c.route_version_id
      join public.billing_settlement_provenance evidence on evidence.payment_id = p.id
      join public.webhook_events e on e.id = evidence.webhook_event_id
      where p.id = ${payment.id}`)
    assert.deepEqual(chain, {
      merchant_ok: true, checkout_ok: true, route_ok: true, catalog_ok: true, account_ok: true,
      capture_ok: true, transaction_ok: true,
    },
      'the settled payment keeps the original merchant, checkout, account, route and frozen quote binding')

    assert.deepEqual(await world.storedCounts(lifecycleCheckout, lifecycleBuyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 },
      'exactly one payment, grant and ledger row (single entitlement activation)')
    const pass = await world.store.readPassStatus(actor(lifecycleBuyer), context())
    assert.equal(pass.status, 'effective')
    assert.equal(pass.pendingCheckout, false)
    // Receipt and queue terminal state.
    const receiptRow = await world.receiptRow(world.recordedEventId(receipt))
    assert.equal(receiptRow.processing_state, 'processed')
    assert.equal(receiptRow.payment_id, payment.id)
    const queue = await world.queueRow(world.recordedEventId(receipt))
    assert.equal(queue.state, 'delivered')

    // Exact replay of the same delivery is an idempotent duplicate with no new work.
    const replay = await world.ingressCapture(`cap-${lifecycleCheckout}`, lifecycleCheckout, 10)
    assert.equal(replay.status, 'duplicate')
    assert.equal(replay.eventId, world.recordedEventId(receipt))
    assert.equal((await world.admin.db.execute<{ count: number }>(sql`select count(*)::int as count
      from public.billing_outbox_events`)).rows[0].count, 1)

    // A settled replay through the settlement entry point is read-only recovery evidence.
    const settledReplay = await world.workerStore.settleVerifiedEvent(context(), {
      merchantAccountId: world.merchantId, providerEventId: `cap-${lifecycleCheckout}`,
      expectedPaymentId: null, deliveryAttempt: null,
    })
    assert.equal(settledReplay.status, 'settled')
    assert.equal(settledReplay.paymentId, payment.id)
    assert.equal(settledReplay.grantId, (await world.admin.db.execute<{ id: string }>(sql`
      select g.id from public.access_grants g join public.payments p on p.id = g.payment_id
      where p.checkout_id = ${lifecycleCheckout} limit 1`)).rows[0].id,
      'the settled replay returns the original grant with zero repeated effects')
    assert.deepEqual(await world.storedCounts(lifecycleCheckout, lifecycleBuyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })

    // A re-emitted capture (different event id, same provider transaction) is inert.
    const reemission = await world.ingressCapture(`cap2-${lifecycleCheckout}`, lifecycleCheckout, 12)
    assert.equal(reemission.status, 'recorded')
    const secondBatch = await world.worker.processBatch()
    assert.equal(secondBatch.results[0].reason, 'ignored')
    assert.deepEqual(await world.storedCounts(lifecycleCheckout, lifecycleBuyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
    // A repeated batch claims nothing: terminal retention without re-drive.
    assert.equal((await world.worker.processBatch()).claimed, 0)
  })

  // 2. The financial quarantine matrix: every inconsistent economics tuple retains its
  // verified evidence with zero payment, grant and checkout-release effects.
  await t.test('independently invalid capture economics retain evidence with zero settlement effects', async () => {
    const cases = [
      ['nonzero tax', { taxMinor: '10' }, 'unsupported_tax'],
      ['an unsupported tax mode with zero tax', { taxTreatment: 'unqualified' }, 'unsupported_tax'],
      ['a mismatched subtotal', { subtotalMinor: String(Number(world.price.amount_minor) + 1) }, 'financial_conflict'],
      ['a mismatched total', { totalMinor: String(Number(world.price.amount_minor) + 1) }, 'financial_conflict'],
      ['a mismatched currency', { currency: 'USD' }, 'financial_conflict'],
    ] as const
    for (const [name, override, outcome] of cases) {
      const buyer = await world.newBuyer(`matrix-${outcome}-${Object.keys(override).join('')}`)
      const checkoutId = await world.admit(buyer)
      await world.dispatch(checkoutId)
      const receipt = await world.ingressCapture(`cap-${checkoutId}`, checkoutId, 20, override)
      assert.equal(receipt.status, 'recorded', `${name} records durable evidence`)
      const batch = await world.worker.processBatch()
      assert.equal(batch.completed, 1)
      assert.equal(batch.results[0].reason, outcome,
        `${name} must quarantine as ${outcome} with zero settlement effects`)
      if (name === 'nonzero tax') {
        assert.equal(batch.results[0].reason, 'unsupported_tax',
          'nonzero tax must quarantine as unsupported_tax with zero settlement effects')
      }
      const receiptId = world.recordedEventId(receipt)
      const row = await world.receiptRow(receiptId)
      assert.equal(row.processing_state, 'quarantined')
      assert.equal(row.last_error_code, outcome)
      assert.equal(row.payment_id, null)
      const { rows: [facts] } = await world.admin.db.execute<{ facts: number }>(sql`
        select count(*)::int as facts from public.billing_event_facts where webhook_event_id = ${receiptId}`)
      assert.equal(facts.facts, 1, `${name} keeps the immutable normalized facts`)
      assert.equal(await world.paymentRow(checkoutId), undefined, `${name} creates no payment`)
      assert.deepEqual(await world.storedCounts(checkoutId, buyer.account.id),
        { state: 'pending', payments: 0, grants: 0, ledger: 0 })
      const obligations = await world.store.readBillingObligations(context(), 100)
      assert.ok(obligations.some((item) => item.kind === 'receipt' && item.recordId === receiptId && item.reason === outcome),
        `${name} surfaces on the obligation read`)
      assert.equal((await world.queueRow(receiptId)).state, 'delivered')
    }
  })

  await t.test('the private activation reader independently revalidates verified economics', async () => {
    for (const [field, change, label] of [
      ['tax_minor', 1, 'tax'],
      ['total_minor', Number(world.price.amount_minor) + 1, 'frozen total'],
    ] as const) {
      const buyer = await world.newBuyer(`authority-${field}`)
      const checkout = await world.admit(buyer)
      await world.dispatch(checkout)
      const receiptId = world.recordedEventId(await world.ingressCapture(`authority-${checkout}`, checkout, 24))
      assert.equal((await world.worker.processBatch()).results[0]?.reason, 'settled')
      const payment = await world.paymentRow(checkout)
      assert.ok(payment)
      const probe = new Error('Roll back isolated invalid evidence fixture')
      await assert.rejects(world.admin.db.transaction(async (tx) => {
        // Change only one normalized fact while preserving a real canonical
        // payment, receipt, provenance, frozen purchase and ledger.
        await tx.execute(sql`alter table public.billing_event_facts disable trigger billing_facts_immutable`)
        await tx.execute(sql`update public.billing_event_facts
          set event_fields = jsonb_set(event_fields, array[${field}], to_jsonb(${change}::bigint))
          where webhook_event_id = ${receiptId}`)
        await tx.execute(sql`alter table public.billing_event_facts enable trigger billing_facts_immutable`)
        const { rows } = await tx.execute(sql`
          select * from commerce_access.activation_settlement('test', ${payment.id})`)
        assert.deepEqual(rows, [], `the private activation reader must reject invalid ${label}`)
        throw probe
      }), (error: unknown) => {
        if (error instanceof assert.AssertionError) throw error
        return error === probe
      })
      assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
        { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
    }
  })

  // 3. Binding mismatches: foreign merchant, unknown checkout, cross-checkout and
  // transaction references quarantine without adoption.
  await t.test('foreign merchant, checkout and transaction bindings quarantine as binding conflicts', async () => {
    async function assertQuarantined(receiptId: string) {
      assert.deepEqual(await world.receiptRow(receiptId), {
        processing_state: 'quarantined', attempts: 1, payment_id: null, last_error_code: 'binding_conflict',
      })
      const { rows } = await world.admin.db.execute(sql`
        select event_fields from public.billing_event_facts where webhook_event_id = ${receiptId}`)
      assert.equal(rows.length, 1)
      assert.equal((await world.queueRow(receiptId)).state, 'delivered')
    }
    // A foreign active merchant records a capture pointing at the original merchant's
    // checkout: the composite ownership chain fails and the receipt quarantines.
    const foreignMerchant = await world.newMerchant('active')
    const buyer = await world.newBuyer('binding')
    const checkoutId = await world.admit(buyer)
    await world.dispatch(checkoutId)
    const foreignReceipt = await world.ingressCapture(`cap-foreign-${checkoutId}`, checkoutId, 25, {}, foreignMerchant)
    assert.equal(foreignReceipt.status, 'recorded')
    let batch = await world.worker.processBatch()
    assert.equal(batch.results[0].reason, 'binding_conflict',
      'a foreign merchant capture must quarantine as binding_conflict')
    const foreignReceiptId = world.recordedEventId(foreignReceipt)
    await assertQuarantined(foreignReceiptId)
    assert.equal(await world.paymentRow(checkoutId), undefined,
      'the foreign merchant capture must not adopt the original checkout')
    assert.deepEqual(await world.storedCounts(checkoutId, buyer.account.id),
      { state: 'pending', payments: 0, grants: 0, ledger: 0 })

    // An unknown provider checkout reference quarantines as a binding conflict.
    const unknownBuyer = await world.newBuyer('unknown')
    const unknownCheckout = await world.admit(unknownBuyer)
    await world.dispatch(unknownCheckout)
    const unknown = await world.ingressCapture(`cap-unknown-${unknownCheckout}`, unknownCheckout, 26,
      { providerCheckoutRef: 'unknown-checkout' })
    batch = await world.worker.processBatch()
    assert.equal(batch.results[0].reason, 'binding_conflict')
    await assertQuarantined(world.recordedEventId(unknown))
    assert.deepEqual(await world.storedCounts(unknownCheckout, unknownBuyer.account.id),
      { state: 'pending', payments: 0, grants: 0, ledger: 0 })

    // A cross-checkout transaction mismatch: a settled checkout's provider transaction
    // redelivered against a second dispatched checkout of another account.
    const settledBuyer = await world.newBuyer('settledref')
    const settledCheckout = await world.admit(settledBuyer)
    await world.dispatch(settledCheckout)
    await world.ingressCapture(`cap-${settledCheckout}`, settledCheckout, 27)
    assert.equal((await world.worker.processBatch()).results[0].reason, 'settled')
    const crossBuyer = await world.newBuyer('cross')
    const crossCheckout = await world.admit(crossBuyer)
    await world.dispatch(crossCheckout)
    const cross = await world.ingressCapture(`cap-cross-${crossCheckout}`, crossCheckout, 28, {},
      world.merchantId, `txn-${settledCheckout}`)
    assert.equal(cross.status, 'recorded')
    batch = await world.worker.processBatch()
    assert.equal(batch.results[0].reason, 'binding_conflict',
      'a cross-account transaction binding must quarantine as binding_conflict')
    await assertQuarantined(world.recordedEventId(cross))
    assert.deepEqual(await world.storedCounts(crossCheckout, crossBuyer.account.id),
      { state: 'pending', payments: 0, grants: 0, ledger: 0 })
    assert.deepEqual(await world.storedCounts(settledCheckout, settledBuyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 },
      'the settled original is untouched by the cross-checkout delivery')

    // A transaction mismatch on the same checkout: a second capture under a different
    // provider transaction reference for the same purchase.
    const reBuyer = await world.newBuyer('retxn')
    const reCheckout = await world.admit(reBuyer)
    await world.dispatch(reCheckout)
    await world.ingressCapture(`cap-${reCheckout}`, reCheckout, 29)
    assert.equal((await world.worker.processBatch()).results[0].reason, 'settled')
    const reRef = await world.ingressCapture(`cap-retxn-${reCheckout}`, reCheckout, 30, {},
      world.merchantId, `txn-other-${reCheckout}`)
    assert.equal(reRef.status, 'recorded')
    batch = await world.worker.processBatch()
    assert.equal(batch.results[0].reason, 'binding_conflict')
    await assertQuarantined(world.recordedEventId(reRef))
    assert.deepEqual(await world.storedCounts(reCheckout, reBuyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })

    // An otherwise matching purchase with an independently wrong route pin:
    // clone the route for the same merchant, seller, environment and currency.
    const routeBuyer = await world.newBuyer('wrong-route')
    const routeCheckout = await world.admit(routeBuyer)
    await world.dispatch(routeCheckout)
    const unrelatedRoute = randomUUID()
    await world.admin.db.transaction(async (tx) => {
      await tx.execute(sql`insert into public.settlement_route_versions (
        id, environment, seller_id, merchant_account_id, route_key, version, supported_markets, charge_currency,
        remittance_currency, bank_credit_currency, seller_disclosure_ref, seller_disclosure_label,
        settlement_account_ref, evidence_ref, release_approval_id, digest_sha256)
      select ${unrelatedRoute}, environment, seller_id, merchant_account_id, route_key, version + 1,
        supported_markets, charge_currency, remittance_currency, bank_credit_currency, seller_disclosure_ref,
        seller_disclosure_label, settlement_account_ref, evidence_ref, release_approval_id, digest_sha256
      from public.settlement_route_versions where id = ${world.routeVersionId}`)
      await tx.execute(sql`alter table public.checkouts disable trigger checkouts_guarded_pins`)
      await tx.execute(sql`update public.checkouts set route_version_id = ${unrelatedRoute} where id = ${routeCheckout}`)
      await tx.execute(sql`alter table public.checkouts enable trigger checkouts_guarded_pins`)
    })
    const routeReceipt = world.recordedEventId(await world.ingressCapture(`route-${routeCheckout}`, routeCheckout, 32))
    assert.equal((await world.worker.processBatch()).results[0]?.reason, 'binding_conflict',
      'a route distinct from the frozen price must quarantine before applying a capture')
    await assertQuarantined(routeReceipt)
    assert.deepEqual(await world.storedCounts(routeCheckout, routeBuyer.account.id),
      { state: 'pending', payments: 0, grants: 0, ledger: 0 })
  })

  // 4. Legacy payment authority denial (§1.4.3): no adoption, no activation.
  await t.test('matching historical payments never adopt or activate through canonical settlement', async () => {
    for (const legacyStatus of ['fixture', 'fixture-verified', 'settled']) {
      const buyer = await world.newBuyer(`legacy-${legacyStatus}`)
      const { checkoutId, txnRef } = await seedLegacyPayment(world, buyer, legacyStatus)
      const paymentBefore = (await world.admin.db.execute<{ row: unknown }>(sql`
        select to_jsonb(p) as row from public.payments p where p.checkout_id = ${checkoutId}`)).rows[0].row
      // The capture matches the legacy payment's transaction and frozen economics.
      const receipt = await world.ingressCapture(`cap-legacy-${checkoutId}`, checkoutId, 31, {},
        world.merchantId, txnRef)
      assert.equal(receipt.status, 'recorded')
      const batch = await world.worker.processBatch()
      assert.equal(batch.results[0].reason, 'legacy_payment',
        'a matching capture of a legacy payment must quarantine without adoption')
      const receiptId = world.recordedEventId(receipt)
      const row = await world.receiptRow(receiptId)
      assert.equal(row.processing_state, 'quarantined')
      assert.equal(row.last_error_code, 'legacy_payment')
      assert.equal(row.payment_id, null)
      // Exactly the original legacy payment remains — untouched byte for byte.
      const { rows: [after] } = await world.admin.db.execute<{ row: unknown }>(sql`
        select to_jsonb(p) as row from public.payments p where p.checkout_id = ${checkoutId}`)
      assert.deepEqual(after.row, paymentBefore, `the ${legacyStatus} payment row is unchanged`)
      assert.deepEqual(await world.storedCounts(checkoutId, buyer.account.id),
        { state: 'pending', payments: 1, grants: 0, ledger: 0 },
        'the legacy checkout gains no grant and stays pending')
    }
  })

  // 5. Conflicting delivery stability before, during and after settlement (B1/B2/B10).
  await t.test('conflicting delivery before, during and after settlement keeps the canonical receipt stable', async () => {
    const buyer = await world.newBuyer('conflict')
    const checkoutId = await world.admit(buyer)
    await world.dispatch(checkoutId)
    const original = await world.ingressCapture(`cap-${checkoutId}`, checkoutId, 40)
    const originalId = world.recordedEventId(original)
    const originalEvidence = () => world.admin.db.execute<{ row: unknown }>(sql`
      select to_jsonb(e) as row from public.webhook_events e where e.id = ${originalId}`)
    const beforeVariant = (await originalEvidence()).rows[0].row

    // A conflicting variant arrives while the original is still received: it appends
    // durable conflict evidence and leaves the original untouched — the full original
    // row, including its identity, digest, facts binding, attempts and error fields.
    const variant = await world.ownerStore.recordVerifiedEvent(context(), {
      merchantAccountId: world.merchantId, providerEventId: `cap-${checkoutId}`,
      eventFields: {
        eventType: 'payment.captured', providerCheckoutRef: world.dispatchRef(checkoutId),
        subtotalMinor: '999', taxMinor: '0', totalMinor: '999', currency: 'CAD',
        providerUpdatedAt: world.atMinute(40), taxTreatment: 'zero_tax',
      },
      providerTransactionRef: `txn-${checkoutId}`, occurredAt: new Date(Date.UTC(2026, 2, 1)),
      payloadDigestHex: world.digestHex(`variant-${checkoutId}`),
    })
    assert.equal(variant.status, 'conflict', 'a mismatching redelivery must return a durable conflict variant')
    assert.ok(variant.conflictId, 'a mismatching redelivery must return a durable conflict variant')
    assert.equal(variant.eventId, null)
    const { rows: durableVariant } = await world.admin.db.execute<{ original_event_id: string }>(sql`
      select original_event_id from public.billing_event_conflicts where id = ${variant.conflictId}`)
    assert.deepEqual(durableVariant, [{ original_event_id: originalId }],
      'a conflict acknowledgment must identify a committed variant')
    assert.deepEqual((await originalEvidence()).rows[0].row, beforeVariant,
      'a conflicting redelivery must never modify the original receipt')

    // The original still settles with its own evidence and the grant commits.
    const batch = await world.worker.processBatch()
    assert.equal(batch.results[0].reason, 'settled')
    const settledReceipt = await world.receiptRow(originalId)
    assert.equal(settledReceipt.processing_state, 'processed')
    assert.ok(settledReceipt.payment_id)
    assert.deepEqual(await world.storedCounts(checkoutId, buyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
    const evidence = () => world.admin.db.execute<{ row: unknown }>(sql`
      select to_jsonb(e) as row from public.webhook_events e where e.id = ${originalId}`)

    // After settlement: the exact variant replays to the same conflict id, a different
    // variant gets its own evidence row, and the processed binding stays immutable.
    const before = (await evidence()).rows[0].row
    const replay = await world.ownerStore.recordVerifiedEvent(context(), {
      merchantAccountId: world.merchantId, providerEventId: `cap-${checkoutId}`,
      eventFields: {
        eventType: 'payment.captured', providerCheckoutRef: world.dispatchRef(checkoutId),
        subtotalMinor: '999', taxMinor: '0', totalMinor: '999', currency: 'CAD',
        providerUpdatedAt: world.atMinute(40), taxTreatment: 'zero_tax',
      },
      providerTransactionRef: `txn-${checkoutId}`, occurredAt: new Date(Date.UTC(2026, 2, 1)),
      payloadDigestHex: world.digestHex(`variant-${checkoutId}`),
    })
    assert.equal(replay.status, 'conflict')
    assert.equal(replay.conflictId, variant.conflictId, 'the exact variant replays to the same evidence row')
    const second = await world.ownerStore.recordVerifiedEvent(context(), {
      merchantAccountId: world.merchantId, providerEventId: `cap-${checkoutId}`,
      eventFields: {
        eventType: 'payment.captured', providerCheckoutRef: world.dispatchRef(checkoutId),
        subtotalMinor: '998', taxMinor: '0', totalMinor: '998', currency: 'CAD',
        providerUpdatedAt: world.atMinute(40), taxTreatment: 'zero_tax',
      },
      providerTransactionRef: `txn-${checkoutId}`, occurredAt: new Date(Date.UTC(2026, 2, 1)),
      payloadDigestHex: world.digestHex(`variant2-${checkoutId}`),
    })
    assert.equal(second.status, 'conflict')
    assert.notEqual(second.conflictId, variant.conflictId)
    assert.deepEqual((await evidence()).rows[0].row, before,
      'a conflicting redelivery must never modify the original receipt')
    const { rows: [conflicts] } = await world.admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.billing_event_conflicts
      where original_event_id = ${originalId}`)
    assert.equal(conflicts.count, 2)
    // One queue row, one work item, one payment: the variant produced no work.
    const { rows: [queue] } = await world.admin.db.execute<{ count: number }>(sql`
      select count(*)::int as count from public.billing_outbox_events where webhook_event_id = ${originalId}`)
    assert.equal(queue.count, 1)
    // The obligation read exposes the variants for investigation only.
    const obligations = await world.store.readBillingObligations(context(), 100)
    assert.ok(obligations.some((item) => item.kind === 'conflict' && item.recordId === variant.conflictId))
  })

  // 6. Monotonic provider state (B4/B5): stale and equal totals never reverse state.
  await t.test('stale and newer provider state never reverses the recorded financial state', async () => {
    const buyer = await world.newBuyer('monotonic')
    const checkoutId = await world.admit(buyer)
    await world.dispatch(checkoutId)
    await world.ingressCapture(`cap-${checkoutId}`, checkoutId, 50)
    assert.equal((await world.worker.processBatch()).results[0].reason, 'settled')

    // Partial cumulative refund.
    await world.ingressKind(`ref-p-${checkoutId}`, checkoutId, 'refund', 52, '400')
    let batch = await world.worker.processBatch()
    assert.equal(batch.results[0].reason, 'processed')
    let payment = await world.paymentRow(checkoutId)
    assert.ok(payment)
    assert.equal(payment.refund_minor, '400')

    // A stale (older-timestamped) larger cumulative total is a monotonic no-op.
    await world.ingressKind(`ref-s-${checkoutId}`, checkoutId, 'refund', 45, '900')
    batch = await world.worker.processBatch()
    assert.equal(batch.results[0].reason, 'ignored',
      'a stale refund delivery must never change the recorded refund state')
    payment = await world.paymentRow(checkoutId)
    assert.ok(payment)
    assert.equal(payment.refund_minor, '400',
      'a stale refund delivery must never change the recorded refund state')
    assert.equal(payment.status, 'settled')

    // A newer equal total is a no-op.
    await world.ingressKind(`ref-e-${checkoutId}`, checkoutId, 'refund', 53, '400')
    batch = await world.worker.processBatch()
    assert.equal(batch.results[0].reason, 'ignored')
    const equalPayment = await world.paymentRow(checkoutId)
    assert.ok(equalPayment)
    assert.equal(equalPayment.refund_minor, '400')

    // A terminal full cumulative refund.
    await world.ingressKind(`ref-f-${checkoutId}`, checkoutId, 'refund', 54, world.price.amount_minor)
    batch = await world.worker.processBatch()
    assert.equal(batch.results[0].reason, 'processed')
    payment = await world.paymentRow(checkoutId)
    assert.ok(payment)
    assert.equal(payment.status, 'refunded')
    assert.equal(payment.refund_minor, world.price.amount_minor)
    assert.equal((await world.storedCounts(checkoutId, buyer.account.id)).state, 'resolved')

    // A late stale capture after the terminal refund is an inert no-op (B4).
    await world.ingressCapture(`cap-late-${checkoutId}`, checkoutId, 56)
    batch = await world.worker.processBatch()
    assert.equal(batch.results[0].reason, 'ignored')
    assert.deepEqual(await world.storedCounts(checkoutId, buyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
  })

  // 7. Dispatch uncertainty retention (§1.4.4a): uncertain and missing evidence never
  // reach unfulfilled; only committed not_dispatched evidence does.
  await t.test('dispatch uncertainty retention gates unfulfilled behind committed evidence', async () => {
    const buyer = await world.newBuyer('uncertain')
    const checkoutId = await world.admit(buyer)
    const uncertain = await world.store.recordDispatchTransition(context(), {
      checkoutId, targetState: 'dispatch_started_uncertain', providerCheckoutRef: null,
    })
    assert.equal(uncertain.status, 'recorded')
    // Expire the quote window.
    await world.admin.db.execute(sql`update public.checkouts
      set expires_at = clock_timestamp() - interval '1 second' where id = ${checkoutId}`)
    // A simulated ambiguous dispatch must remain pending in every test: direct owner
    // resolution is rejected by the guard.
    await assert.rejects(
      () => world.admin.db.execute(sql`update public.checkouts set state = 'unfulfilled' where id = ${checkoutId}`),
      (error: unknown) => pgCode(error) === '23514',
      'an uncertain dispatch must never reach unfulfilled')
    assert.deepEqual(await world.storedCounts(checkoutId, buyer.account.id),
      { state: 'pending', payments: 0, grants: 0, ledger: 0 })
    // The obligation surface exposes the uncertain dispatch for the driver.
    let obligations = await world.store.readBillingObligations(context(), 100)
    assert.ok(obligations.some((item) => item.kind === 'checkout' && item.recordId === checkoutId && item.reason === 'dispatch_uncertain'))
    // Without the 7.8 seam, the reset fails closed.
    const reset = await world.store.recordDispatchTransition(context(), {
      checkoutId, targetState: 'not_dispatched', providerCheckoutRef: null,
    })
    assert.equal(reset.status, 'provider_unavailable')
    assert.equal(reset.dispatchState, 'dispatch_started_uncertain')

    // Missing evidence rows surface through the obligation read and never resolve.
    const missingBuyer = await world.newBuyer('missingevidence')
    const missingCheckout = await world.admit(missingBuyer)
    await world.admin.db.transaction(async (tx) => {
      await tx.execute(sql`alter table public.checkout_dispatch_state disable trigger billing_dispatch_no_delete`)
      await tx.execute(sql`delete from public.checkout_dispatch_state where checkout_id = ${missingCheckout}`)
      await tx.execute(sql`alter table public.checkout_dispatch_state enable trigger billing_dispatch_no_delete`)
    })
    await world.admin.db.execute(sql`update public.checkouts
      set expires_at = clock_timestamp() - interval '1 second' where id = ${missingCheckout}`)
    await assert.rejects(
      () => world.admin.db.execute(sql`update public.checkouts set state = 'unfulfilled' where id = ${missingCheckout}`),
      (error: unknown) => pgCode(error) === '23514',
      'missing dispatch evidence must never reach unfulfilled')
    obligations = await world.store.readBillingObligations(context(), 100)
    assert.ok(obligations.some((item) => item.kind === 'checkout' && item.recordId === missingCheckout && item.reason === 'dispatch_evidence_missing'))

    // Committed not_dispatched evidence with a passed quote permits unfulfilled.
    const undispatchedBuyer = await world.newBuyer('undispatched')
    const undispatched = await world.admit(undispatchedBuyer)
    await world.admin.db.execute(sql`update public.checkouts
      set expires_at = clock_timestamp() - interval '1 second' where id = ${undispatched}`)
    const expired = await world.store.recordDispatchTransition(context(), {
      checkoutId: undispatched, targetState: 'not_dispatched', providerCheckoutRef: null,
    })
    assert.equal(expired.status, 'unfulfilled')
    assert.equal((await world.storedCounts(undispatched, undispatchedBuyer.account.id)).state, 'unfulfilled')
  })

  // 8. Pause, blocked accounts, the monitored re-drive and pending-checkout blocking.
  await t.test('pause, blocked accounts, re-drive and pending checkout blocking stay durable', async () => {
    // Environment pause: the payment records requires_resolution and blocks the account.
    const pausedBuyer = await world.newBuyer('paused')
    const pausedCheckout = await world.admit(pausedBuyer)
    await world.dispatch(pausedCheckout)
    await world.setPause('paused')
    await world.ingressCapture(`cap-${pausedCheckout}`, pausedCheckout, 60)
    const pausedBatch = await world.worker.processBatch()
    assert.equal(pausedBatch.results[0].reason, 'requires_resolution')
    const pausedPayment = await world.paymentRow(pausedCheckout)
    assert.ok(pausedPayment, 'the paused settlement records its payment')
    assert.equal(pausedPayment.status, 'requires_resolution')
    assert.deepEqual(await world.storedCounts(pausedCheckout, pausedBuyer.account.id),
      { state: 'pending', payments: 1, grants: 0, ledger: 0 })
    // §1.4.4b: the pending checkout blocks a new admission account-wide.
    await assert.rejects(() => world.admit(pausedBuyer), hasStatus('pending_checkout'),
      'a requires_resolution checkout must block new admission')
    // The monitored re-drive settles the same payment once controls allow.
    await world.setPause('running')
    const redrive = await world.workerStore.settleVerifiedEvent(context(), {
      merchantAccountId: world.merchantId, providerEventId: `cap-${pausedCheckout}`,
      expectedPaymentId: pausedPayment.id, deliveryAttempt: null,
    })
    assert.equal(redrive.status, 'settled')
    assert.equal(redrive.paymentId, pausedPayment.id)
    assert.deepEqual(await world.storedCounts(pausedCheckout, pausedBuyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
    // After the resolution the account-wide pending block is gone: the next denial is
    // the effective pass itself, never the resolved checkout.
    await assert.rejects(() => world.admit(pausedBuyer), hasStatus('active_pass'),
      'after resolution the blocking reason is the effective pass, not the pending checkout')

    // A blocked account control denies activation into the same durable obligation.
    const blockedBuyer = await world.newBuyer('blocked')
    const blockedCheckout = await world.admit(blockedBuyer)
    await world.dispatch(blockedCheckout)
    await world.setAccountControl(blockedBuyer, 'account_security', 'blocked')
    await world.ingressCapture(`cap-${blockedCheckout}`, blockedCheckout, 61)
    const blockedBatch = await world.worker.processBatch()
    assert.equal(blockedBatch.results[0].reason, 'requires_resolution')
    const blockedPayment = await world.paymentRow(blockedCheckout)
    assert.ok(blockedPayment)
    assert.equal(blockedPayment.status, 'requires_resolution')
    await world.setAccountControl(blockedBuyer, 'account_security', 'clear')
    const blockedRedrive = await world.workerStore.settleVerifiedEvent(context(), {
      merchantAccountId: world.merchantId, providerEventId: `cap-${blockedCheckout}`,
      expectedPaymentId: blockedPayment.id, deliveryAttempt: null,
    })
    assert.equal(blockedRedrive.status, 'settled')
    assert.deepEqual(await world.storedCounts(blockedCheckout, blockedBuyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
  })

  // 10. Cross-queue and cross-login boundaries (§3 item 2, §1.4.11).
  await t.test('cross-queue and cross-login boundaries stay closed', async () => {
    // The governance login holds no billing delivery authority.
    await assert.rejects(() => world.governanceStore.claimBillingOutbox(context(), 10),
      hasStatus('commerce_unavailable'), 'the governance login must not execute the billing claim')
    await assert.rejects(() => world.governanceDb.execute(sql`select 1 from public.billing_outbox_events`),
      (error: unknown) => pgCode(error) === '42501')
    // The commerce login holds no configuration delivery authority.
    const commercePool = world.createCommerceStore(1)
    const unauthorizedConfiguration = createOutboxDelivery(commercePool.db, { environment: 'test' })
    await assert.rejects(() => unauthorizedConfiguration.claim(10), (error: unknown) => pgCode(error) === '42501',
      'the commerce login must not claim configuration delivery')
    await assert.rejects(() => commercePool.db.execute(sql`select 1 from public.outbox_events`),
      (error: unknown) => pgCode(error) === '42501',
      'the commerce login must not read the configuration outbox')

    // The billing queue never touches the configuration outbox and vice versa.
    const boundaryBuyer = await world.newBuyer('queues')
    const boundaryCheckout = await world.admit(boundaryBuyer)
    await world.dispatch(boundaryCheckout)
    const boundaryReceipt = world.recordedEventId(await world.ingressCapture(`cap-${boundaryCheckout}`, boundaryCheckout, 80))
    const billingBefore = await world.queueRow(boundaryReceipt)
    assert.equal(billingBefore.state, 'pending')
    for (const operation of [world.governanceStore.completeBillingOutbox, world.governanceStore.failBillingOutbox]) {
      await assert.rejects(() => operation(context(), boundaryReceipt, 1), hasStatus('commerce_unavailable'))
    }

    // Both queues have due work when the governance worker claims.
    const configuration = createOutboxDelivery(world.governanceDb, { environment: 'test' })
    const claimed = await configuration.claim(1)
    assert.equal(claimed.length, 1, 'the configuration outbox still serves its own queue')
    assert.equal(claimed.some((row) => row.id === boundaryReceipt), false)
    await assert.rejects(() => unauthorizedConfiguration.complete(claimed[0]), (error: unknown) => pgCode(error) === '42501')
    await assert.rejects(() => unauthorizedConfiguration.fail(claimed[0], 'delivery_failed'), (error: unknown) => pgCode(error) === '42501')
    assert.deepEqual(await world.queueRow(boundaryReceipt), billingBefore)
    const { rows: configBefore } = await world.admin.db.execute<{ id: string; state: string; attempts: number }>(sql`
      select id, state, attempts from public.outbox_events order by id`)
    assert.ok(configBefore.some((row) => row.state === 'pending'), 'configuration still has work while billing claims')
    const batch = await world.worker.processBatch()
    assert.equal(batch.completed, 1)
    const { rows: configAfter } = await world.admin.db.execute<{ id: string; state: string; attempts: number }>(sql`
      select id, state, attempts from public.outbox_events order by id`)
    assert.deepEqual(configAfter, configBefore, 'the billing worker never claims configuration delivery')

    assert.equal((await world.queueRow(boundaryReceipt)).state, 'delivered')

    // A production environment binding produces no receipt through the raw owner seam.
    const { rows: [production] } = await world.admin.db.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.record_verified_event('production'::public.governance_environment,
        ${world.merchantId}::uuid, 'production-event', 'payment.captured', null,
        '2026-03-01T00:00:00Z'::timestamptz, decode(${world.digestHex('production-event')}, 'hex'),
        '{"provider_checkout_ref": null, "subtotal_minor": 1000, "tax_minor": 0, "total_minor": 1000,
          "currency": "CAD", "provider_updated_at": "2026-03-01T00:00:00.000000Z", "tax_treatment": "zero_tax"}'::jsonb)`)
    assert.equal(production.outcome, 'invalid_request')
    const { rows: [foreign] } = await world.admin.db.execute<{ outcome: string }>(sql`
      select outcome from commerce_access.record_verified_event('development'::public.governance_environment,
        ${world.merchantId}::uuid, 'foreign-event', 'payment.captured', null,
        '2026-03-01T00:00:00Z'::timestamptz, decode(${world.digestHex('foreign-event')}, 'hex'),
        '{"provider_checkout_ref": null, "subtotal_minor": 1000, "tax_minor": 0, "total_minor": 1000,
          "currency": "CAD", "provider_updated_at": "2026-03-01T00:00:00.000000Z", "tax_treatment": "zero_tax"}'::jsonb)`)
    assert.equal(foreign.outcome, 'access_denied')
  })

  // 11. Delivery fencing: only a durable terminal receipt under the live fence
  // acknowledges (§3.1 composition).
  await t.test('delivery completion acknowledges only durable terminal receipts under the live fence', async () => {
    const buyer = await world.newBuyer('fence')
    const checkoutId = await world.admit(buyer)
    await world.dispatch(checkoutId)
    const receipt = await world.ingressCapture(`cap-${checkoutId}`, checkoutId, 85)
    const receiptId = world.recordedEventId(receipt)

    // Completion before any application must not acknowledge.
    const [first] = await world.claim()
    assert.equal(first.attempt, 1)
    assert.equal((await world.workerStore.completeBillingOutbox(context(), receiptId, 1)).status, 'not_ready',
      'completion before a durable terminal receipt must not acknowledge')

    // A stale fence loses after a reclaim advances it.
    await world.expireLease(receiptId)
    const [second] = await world.claim()
    assert.equal(second.attempt, 2)
    assert.equal((await world.workerStore.completeBillingOutbox(context(), receiptId, 1)).status, 'lost',
      'completion must require the live lease fence')
    assert.equal((await world.workerStore.failBillingOutbox(context(), receiptId, 1)).status, 'lost')

    // The live fence applies once and completes.
    const applied = await world.workerStore.settleVerifiedEvent(context(), {
      merchantAccountId: world.merchantId, providerEventId: `cap-${checkoutId}`,
      expectedPaymentId: null, deliveryAttempt: 2,
    })
    assert.equal(applied.status, 'settled')
    assert.equal((await world.workerStore.completeBillingOutbox(context(), receiptId, 2)).status, 'delivered')
    assert.deepEqual(await world.storedCounts(checkoutId, buyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
    // Terminal retention: the delivered row is never re-claimed.
    assert.equal((await world.worker.processBatch()).claimed, 0)
  })

  // 12. The reconciliation surface reconstructs the evidence chain (§3 item 7/§1.4.9).
  await t.test('the reconciliation surface reconstructs the obligation and ledger evidence', async () => {
    const obligations = await world.store.readBillingObligations(context(), 100)
    // Quarantined receipts from the matrix carry their typed reasons.
    for (const reason of ['unsupported_tax', 'financial_conflict', 'binding_conflict', 'legacy_payment']) {
      assert.ok(obligations.some((item) => item.kind === 'receipt' && item.reason === reason),
        `the obligation read surfaces ${reason}`)
    }
    // Conflict variants, uncertain dispatch and delivered dead letters all surface.
    assert.ok(obligations.some((item) => item.kind === 'conflict'))
    assert.ok(obligations.some((item) => item.kind === 'checkout' && item.reason === 'dispatch_uncertain'))
    assert.ok(obligations.some((item) => item.kind === 'checkout' && item.reason === 'dispatch_evidence_missing'))

    // The ledger comparison mirrors every observed disposition.
    const comparison = await world.store.readLedgerComparison(context(), new Date(Date.UTC(2026, 0, 1)))
    const settledRow = comparison.find((row) => row.providerEventId === `cap-${lifecycleCheckout}`)
    assert.ok(settledRow)
    assert.equal(settledRow.eventType, 'payment.captured')
    assert.equal(settledRow.disposition, 'settled')
    assert.equal(settledRow.merchantAccountId, world.merchantId)
    assert.ok(settledRow.paymentId)
    const refundedRow = comparison.find((row) => row.providerEventId.startsWith('ref-f-'))
    assert.equal(refundedRow?.disposition, 'refunded')
    const quarantinedRow = comparison.find((row) => row.providerEventId.startsWith('cap-') &&
      row.disposition === 'quarantined')
    assert.ok(quarantinedRow, 'quarantined receipts appear in the comparison with their terminal state')
    const ignoredRow = comparison.find((row) => row.disposition === 'ignored')
    assert.ok(ignoredRow, 'ignored re-emissions appear in the comparison')

    // A recovery-point replay of the settled capture changes nothing.
    const beforeCount = comparison.length
    const replay = await world.workerStore.settleVerifiedEvent(context(), {
      merchantAccountId: world.merchantId, providerEventId: `cap-${lifecycleCheckout}`,
      expectedPaymentId: null, deliveryAttempt: null,
    })
    assert.equal(replay.status, 'settled')
    const after = await world.store.readLedgerComparison(context(), new Date(Date.UTC(2026, 0, 1)))
    assert.equal(after.length, beforeCount, 'the recovery-point replay is read-only')

    // The since bound excludes later observations and rejects invalid instants.
    const laterOnly = await world.store.readLedgerComparison(context(), new Date(Date.now() + 60_000))
    assert.equal(laterOnly.length, 0)
    await assert.rejects(() => world.store.readLedgerComparison(context(), new Date('invalid')),
      hasStatus('invalid_request'))
  })

  // 9. Publication change and rollback (B8): settlement never consults current offers.
  await t.test('publication change and rollback preserve the frozen settlement terms', async () => {
    const pinnedBuyer = await world.newBuyer('pinned')
    const pinnedCheckout = await world.admit(pinnedBuyer)
    await world.dispatch(pinnedCheckout)
    // Publish a new offer price: the pending checkout keeps its frozen 1000 quote.
    await world.publishCommercePrice(2000)
    const pricePublication = await world.currentPublication()
    await world.ingressCapture(`cap-${pinnedCheckout}`, pinnedCheckout, 70)
    const batch = await world.worker.processBatch()
    assert.equal(batch.results[0].reason, 'settled')
    const pinnedPayment = await world.paymentRow(pinnedCheckout)
    assert.ok(pinnedPayment, 'the pinned checkout settles its payment')
    assert.equal(pinnedPayment.total_minor, world.price.amount_minor,
      'the pinned checkout settles on its frozen quote after a publication change')
    assert.deepEqual(await world.storedCounts(pinnedCheckout, pinnedBuyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })

    // New checkouts see the new price and settle on the new pins.
    const freshBuyer = await world.newBuyer('fresh')
    const quote = await world.resolve(freshBuyer)
    assert.equal(quote.amountMinor, 2000, 'a new checkout resolves the current offer price')
    const freshAdmission = await world.store.admitCheckout(actor(freshBuyer), context(), {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: quote.priceId,
      requestId: randomUUID(), merchantAccountId: quote.merchantAccountId,
      quotedAmountMinor: quote.amountMinor, quotedCurrency: quote.currency,
      quotedExpiresAt: new Date(Date.now() + 10 * 60_000),
    })
    assert.equal(freshAdmission.status, 'admitted')
    await world.dispatch(freshAdmission.checkoutId)
    await world.ingressCapture(`cap-${freshAdmission.checkoutId}`, freshAdmission.checkoutId, 71, {
      subtotalMinor: '2000', totalMinor: '2000',
    })
    assert.equal((await world.worker.processBatch()).results[0].reason, 'settled',
      'the new checkout settles on the new pinned quote')

    // A same-catalog rollback of an unrelated section with live obligations present
    // leaves the billing surface intact.
    await world.publishPresentationChange()
    const afterRollback = await world.rollbackPublication(pricePublication)
    assert.ok(afterRollback, 'the unrelated rollback commits while obligations are live')
    // Billing still works after the rollback: the refunded payment's state applies.
    const refund = await world.ingressKind(`ref-rollback-${pinnedCheckout}`, pinnedCheckout, 'refund', 72, '100')
    assert.equal(refund.status, 'recorded')
    const refundBatch = await world.worker.processBatch()
    assert.equal(refundBatch.results[0].reason, 'processed',
      'billing delivery continues unaffected by the publication rollback')
    const refundedAfterRollback = await world.paymentRow(pinnedCheckout)
    assert.ok(refundedAfterRollback)
    assert.equal(refundedAfterRollback.refund_minor, '100')
  })

  // 13. Readiness and the internal-only surface.
  await t.test('billing readiness stays exact and no public HTTP surface is added', async () => {
    await world.store.checkReadiness()
    await world.workerStore.checkReadiness()
    assert.equal(gatewayRouteList.every((route) => !route.path.toLowerCase().includes('billing')), true)
    assert.equal(Object.values(routes).every((route) => !route.toLowerCase().includes('billing')), true)
  })
})
