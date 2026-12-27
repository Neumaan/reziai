import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { TestContext } from 'node:test'
import { sql, type SQL } from 'drizzle-orm'
import type { connectDatabase } from '../src/client.ts'
import { migrateDatabase } from '../src/migrate.ts'
import { createOutboxDelivery } from '../src/outbox.ts'

type Database = ReturnType<typeof connectDatabase>['db']
type Checkout = { id: string; account: string; amount: number }
type Receipt = { outcome: string; event_id: string | null; conflict_id: string | null }
type Settlement = { outcome: string; payment_id: string | null; grant_id: string | null; checkout_state: string | null }

interface Fixture {
  owner: Database
  commerce: Database
  governance: Database
  ownerSettings: Parameters<typeof migrateDatabase>[0]
  merchantId: string
  admit(): Promise<Checkout>
  prepareForUpgrade(): Promise<void>
}

function pgCode(error: unknown): string | undefined {
  if (error instanceof Error) return (error as Error & { code?: string }).code ?? pgCode(error.cause)
}

async function single<T extends Record<string, unknown>>(database: Database, query: SQL): Promise<T> {
  const { rows } = await database.execute<T>(query)
  assert.equal(rows.length, 1)
  return rows[0] as T
}

export async function verifyBillingMigration(t: TestContext, fixture: Fixture) {
  const { owner, commerce, governance, merchantId, admit } = fixture
  const env = sql`'test'::public.governance_environment`
  const at = '2026-01-01T00:00:00.000Z'
  const digest = 'ab'.repeat(32)
  const legacyStatuses = ['fixture', 'fixture-verified', 'archived_example', 'settled']
  const historical: Array<{ checkout: Checkout; ref: string; transaction: string; payment: string; status: string }> = []
  for (const status of legacyStatuses) {
    const checkout = await admit()
    const ref = `billing-${checkout.id}`
    const transaction = `txn-${checkout.id}`
    const payment = randomUUID()
    await owner.execute(sql`update public.checkouts set provider_checkout_ref = ${ref} where id = ${checkout.id}`)
    await owner.execute(sql`insert into public.payments
      (id, checkout_id, account_id, merchant_account_id, provider_transaction_ref, currency,
       subtotal_minor, tax_minor, total_minor, refund_minor, status, provider_updated_at)
      values (${payment}, ${checkout.id}, ${checkout.account}, ${merchantId}, ${transaction}, 'CAD',
              ${checkout.amount}, 0, ${checkout.amount}, 0, ${status}, ${at}::timestamptz)`)
    historical.push({ checkout, ref, transaction, payment, status })
  }
  const zeroTax = await admit()
  const pending = await admit()
  const expired = await admit()
  const uncertain = await admit()
  for (const checkout of [zeroTax, pending]) {
    await owner.execute(sql`insert into commerce_fixture.activation_controls
      (environment, account_id, key, state, valid_until) values
      ('test', ${checkout.account}, 'account_security', 'clear', clock_timestamp() + interval '1 hour'),
      ('test', ${checkout.account}, 'account_privacy', 'clear', clock_timestamp() + interval '1 hour')`)
  }
  await fixture.prepareForUpgrade()
  // A publication with no billing dependency may already have any delivery state.
  const { rows: configRows } = await owner.execute<{ id: string; environment: 'test' | 'development' }>(sql`
    select id, environment from public.outbox_events order by created_at,id limit 4
  `)
  assert.equal(configRows.length, 4)
  await owner.execute(sql`update public.outbox_events set state = 'pending', attempts = 0,
    lease_until = null, delivered_at = null, failure_code = null, available_at = clock_timestamp() - interval '1 second'
    where id in (${sql.join(configRows.map(({ id }) => sql`${id}::uuid`), sql`, `)})`)
  await owner.execute(sql`update public.outbox_events set state = 'leased',
    attempts = 1, lease_until = clock_timestamp() + interval '30 seconds' where id = ${configRows[1].id}`)
  await owner.execute(sql`update public.outbox_events set state = 'delivered',
    attempts = 1, delivered_at = clock_timestamp() where id = ${configRows[2].id}`)
  await owner.execute(sql`update public.outbox_events set state = 'dead',
    attempts = 10, failure_code = 'delivery_failed' where id = ${configRows[3].id}`)
  const payments = () => owner.execute(sql`select to_jsonb(p) as row from public.payments p order by id`)
  const configurationOutbox = () => owner.execute(sql`select to_jsonb(o) as row from public.outbox_events o order by id`)
  const ledger = () => owner.execute(sql`select to_jsonb(e) as row from public.access_grant_events e order by id`)
  const before = await Promise.all([payments(), configurationOutbox(), ledger()])
  assert.ok(before[2].rows.length, 'API fixture populated the pre-upgrade grant ledger')
  const configurationContract = () => owner.execute(sql`
    select conname, pg_get_constraintdef(oid) as definition from pg_constraint
      where conrelid = 'public.outbox_events'::regclass
    union all
    select 'acl', relacl::text from pg_class where oid = 'public.outbox_events'::regclass
    order by 1`)
  const beforeContract = (await configurationContract()).rows
  await migrateDatabase(fixture.ownerSettings)
  await migrateDatabase(fixture.ownerSettings)
  assert.deepEqual((await Promise.all([payments(), configurationOutbox(), ledger()])).map((result) => result.rows),
    before.map((result) => result.rows))
  assert.deepEqual((await configurationContract()).rows, beforeContract)
  assert.deepEqual((await owner.execute(sql`select convalidated from pg_constraint
    where conrelid = 'public.payments'::regclass and conname = 'payments_status_state'`)).rows, [{ convalidated: false }])
  assert.deepEqual((await owner.execute(sql`select dispatch_state from public.checkout_dispatch_state
    where checkout_id = ${zeroTax.id}`)).rows, [{ dispatch_state: 'not_dispatched' }])
  assert.deepEqual((await owner.execute(sql`select * from public.billing_outbox_events`)).rows, [])

  function facts(checkout: Checkout, overrides = {}) {
    return {
      provider_checkout_ref: `billing-${checkout.id}`,
      subtotal_minor: checkout.amount, total_minor: checkout.amount, tax_minor: 0,
      currency: 'CAD', provider_updated_at: at, tax_treatment: 'zero_tax', ...overrides,
    }
  }
  function ingressQuery(event: string, transaction: string | null, incoming: ReturnType<typeof facts>, envValue = env) {
    return sql`select * from commerce_access.record_verified_event(
      ${envValue}, ${merchantId}::uuid, ${event}, 'payment.captured', ${transaction}, ${at}::timestamptz,
      decode(${digest},'hex'), ${JSON.stringify(incoming)}::jsonb)`
  }
  const ingress = (event: string, transaction: string, incoming: ReturnType<typeof facts>) =>
    single<Receipt>(owner, ingressQuery(event, transaction, incoming))
  const claim = () => single<{ webhook_event_id: string; attempt: number }>(commerce,
    sql`select * from commerce_access.claim_billing_outbox(${env}, 1)`)
  const settle = (event: string, attempt: number | null, payment: string | null = null) =>
    single<Settlement>(commerce, sql`select * from commerce_access.settle_verified_event(
      ${env}, ${merchantId}::uuid, ${event}, ${payment}::uuid, ${attempt}::integer)`)
  const complete = (id: string, attempt: number) =>
    single<{ outcome: string }>(commerce, sql`select commerce_access.complete_billing_outbox(
      ${env}, ${id}::uuid, ${attempt}::integer) as outcome`)
  const transitionQuery = (checkout: string, state: string, ref: string | null = null) =>
    sql`select * from commerce_access.record_dispatch_transition(${env}, ${checkout}::uuid, ${state}, ${ref})`
  const dispatch = (checkout: string, state: string, ref: string | null = null) =>
    single<{ outcome: string; dispatch_state: string }>(commerce, transitionQuery(checkout, state, ref))
  const expectDispatch = async (checkout: Checkout) => {
    assert.deepEqual(await dispatch(checkout.id, 'dispatch_started_uncertain'),
      { outcome: 'recorded', dispatch_state: 'dispatch_started_uncertain' })
    assert.deepEqual(await dispatch(checkout.id, 'dispatched', `billing-${checkout.id}`),
      { outcome: 'recorded', dispatch_state: 'dispatched' })
  }
  const expire = (id: string) => owner.execute(sql`update public.checkouts
    set expires_at = clock_timestamp() - interval '1 second' where id = ${id}`)
  const stored = async (checkout: Checkout) => single<{ state: string; payments: number; grants: number }>(owner, sql`
    select c.state,
      (select count(*)::int from public.payments p where p.checkout_id = c.id) as payments,
      (select count(*)::int from public.access_grants g where g.account_id = c.account_id) as grants
    from public.checkouts c where c.id = ${checkout.id}`)

  await t.test('actual logins keep configuration and billing authority separate', async () => {
    for (const db of [commerce, governance]) {
      await assert.rejects(db.execute(ingressQuery('denied', 'denied', facts(zeroTax))), (error) => pgCode(error) === '42501')
      await assert.rejects(db.execute(sql`select * from commerce_access.activation_settlement(${env}, null::uuid)`),
        (error) => pgCode(error) === '42501')
      for (const name of ['webhook_events', 'billing_event_facts', 'billing_event_conflicts', 'billing_outbox_events', 'checkout_dispatch_state']) {
        await assert.rejects(db.execute(sql`select 1 from public.${sql.identifier(name)}`), (error) => pgCode(error) === '42501')
        await assert.rejects(db.execute(sql`delete from public.${sql.identifier(name)} where false`), (error) => pgCode(error) === '42501')
      }
    }
    await assert.rejects(commerce.execute(sql`select 1 from public.outbox_events`), (error) => pgCode(error) === '42501')
    await assert.rejects(commerce.execute(sql`update public.outbox_events set state = 'pending' where false`), (error) => pgCode(error) === '42501')
    await assert.rejects(commerce.execute(sql`update public.payments set status = 'settled' where false`), (error) => pgCode(error) === '42501')
    await assert.rejects(governance.execute(sql`select * from commerce_access.claim_billing_outbox(${env}, 1)`),
      (error) => pgCode(error) === '42501')
    await assert.rejects(governance.execute(sql`select commerce_access.fail_billing_outbox(${env}, null::uuid, 1)`),
      (error) => pgCode(error) === '42501')
    const configuration = createOutboxDelivery(governance, { environment: configRows[0].environment })
    const configured = (await configuration.claim(100)).find(({ id }) => id === configRows[0].id)
    assert.ok(configured)
    assert.equal(configured.state, 'leased')
    assert.equal((await configuration.fail(configured, 'delivery_failed')).status, 'retrying')
    assert.deepEqual(await single<Receipt>(owner, ingressQuery('production', 'production', facts(zeroTax),
      sql`'production'::public.governance_environment`)), { outcome: 'invalid_request', event_id: null, conflict_id: null })
    assert.deepEqual(await single<Receipt>(owner, ingressQuery('foreign', 'foreign', facts(zeroTax),
      sql`'development'::public.governance_environment`)), { outcome: 'access_denied', event_id: null, conflict_id: null })
    const unauthoritative = await ingress('malformed', 'malformed', facts(zeroTax, { total_minor: 1.5 }))
    assert.deepEqual(unauthoritative, { outcome: 'invalid_request', event_id: null, conflict_id: null })
  })

  await t.test('expiry needs committed non-dispatch evidence and uncertain dispatch survives', async () => {
    await expectDispatch(zeroTax)
    await expectDispatch(pending)
    assert.deepEqual(await dispatch(uncertain.id, 'dispatch_started_uncertain'),
      { outcome: 'recorded', dispatch_state: 'dispatch_started_uncertain' })
    await assert.rejects(owner.execute(sql`update public.checkout_dispatch_state
      set dispatch_state = 'dispatched', provider_checkout_ref = 'unpaired-reference', updated_at = clock_timestamp()
      where checkout_id = ${uncertain.id}`), (error) => pgCode(error) === '23514')
    for (const checkout of [uncertain, expired]) await expire(checkout.id)
    assert.deepEqual(await dispatch(uncertain.id, 'not_dispatched'),
      { outcome: 'provider_unavailable', dispatch_state: 'dispatch_started_uncertain' })
    assert.deepEqual(await dispatch(expired.id, 'not_dispatched'),
      { outcome: 'unfulfilled', dispatch_state: 'not_dispatched' })
    await assert.rejects(owner.execute(sql`update public.checkouts set state = 'unfulfilled' where id = ${uncertain.id}`),
      (error) => pgCode(error) === '23514')
    assert.deepEqual(await stored(uncertain), { state: 'pending', payments: 0, grants: 0 })
    assert.deepEqual(await stored(expired), { state: 'unfulfilled', payments: 0, grants: 0 })
    assert.deepEqual((await commerce.execute(sql`select kind, reason from commerce_access.read_billing_obligations(${env}, 100)
      where record_id = ${uncertain.id}`)).rows, [{ kind: 'checkout', reason: 'dispatch_uncertain' }])
  })

  await t.test('matching historical payments are inert in activation and every settle or re-drive path', async () => {
    for (const sample of historical) {
      // Existing imported references had no committed dispatch evidence. Supply just
      // the missing structural chain in the disposable fixture to isolate status/provenance.
      assert.deepEqual((await owner.execute(sql`select from public.checkout_dispatch_state where checkout_id = ${sample.checkout.id}`)).rows, [])
      assert.deepEqual(await dispatch(sample.checkout.id, 'not_dispatched'), { outcome: 'checkout_unresolved', dispatch_state: null })
      await owner.execute(sql`insert into public.checkout_dispatch_state
        (checkout_id, dispatch_state, provider_checkout_ref) values (${sample.checkout.id}, 'dispatched', ${sample.ref})`)
      if (sample.status !== 'settled') {
        const eventId = randomUUID()
        const eventRef = `legacy-bound-${sample.checkout.id}`
        await owner.transaction(async (tx) => {
          await tx.execute(sql`alter table public.webhook_events disable trigger billing_receipts_guard`)
          await tx.execute(sql`insert into public.webhook_events (id, merchant_account_id, provider_event_id, event_type,
            provider_transaction_ref, payment_id, processing_state, attempts, occurred_at, received_at, processed_at, payload_digest)
            values (${eventId}, ${merchantId}, ${eventRef}, 'payment.captured', ${sample.transaction}, ${sample.payment}, 'processed', 1,
              ${at}::timestamptz, clock_timestamp(), clock_timestamp(), decode(${digest}, 'hex'))`)
          await tx.execute(sql`alter table public.webhook_events enable trigger billing_receipts_guard`)
          await tx.execute(sql`insert into public.billing_event_facts values (${eventId}, ${JSON.stringify(facts(sample.checkout))}::jsonb)`)
        })
        assert.equal((await settle(eventRef, null)).outcome, 'legacy_payment')
        assert.equal((await settle(eventRef, null, sample.payment)).outcome, 'legacy_payment')
      }
      assert.deepEqual((await owner.execute(sql`select * from commerce_access.activation_settlement(
        ${env}, ${sample.payment}::uuid)`)).rows, [])
      const event = `legacy-new-${sample.checkout.id}`
      const received = await ingress(event, sample.transaction, facts(sample.checkout))
      assert.equal(received.outcome, 'recorded')
      const work = await claim()
      assert.equal(work.webhook_event_id, received.event_id)
      assert.deepEqual(await settle(event, work.attempt), {
        outcome: 'legacy_payment', payment_id: null, grant_id: null, checkout_state: null,
      })
      assert.equal((await complete(work.webhook_event_id, work.attempt)).outcome, 'delivered')
      assert.deepEqual(await stored(sample.checkout), { state: 'pending', payments: 1, grants: 0 })
    }
    assert.deepEqual((await payments()).rows, before[0].rows)
    assert.deepEqual((await ledger()).rows, before[2].rows)
  })

  await t.test('independently invalid monetary tuples remain durable without authority', async () => {
    const unsupportedCases = [
      [{ tax_minor: 1 }, 'unsupported_tax'],
      [{ tax_treatment: 'inclusive' }, 'unsupported_tax'],
      [{ subtotal_minor: zeroTax.amount + 1 }, 'financial_conflict'],
      [{ total_minor: zeroTax.amount + 1 }, 'financial_conflict'],
      [{ currency: 'USD' }, 'financial_conflict'],
      [{ provider_checkout_ref: 'unknown-checkout' }, 'binding_conflict'],
    ] as const
    for (const [override, outcome] of unsupportedCases) {
      const event = `invalid-${randomUUID()}`
      const received = await ingress(event, `txn-${zeroTax.id}`, facts(zeroTax, override))
      const work = await claim()
      assert.equal(work.webhook_event_id, received.event_id)
      assert.equal((await complete(work.webhook_event_id, work.attempt)).outcome, 'not_ready')
      assert.deepEqual(await settle(event, work.attempt), { outcome, payment_id: null, grant_id: null, checkout_state: null })
      assert.equal((await complete(work.webhook_event_id, work.attempt)).outcome, 'delivered')
      assert.deepEqual((await owner.execute(sql`select e.processing_state, e.last_error_code, e.payment_id,
        (select count(*)::int from public.billing_event_facts where webhook_event_id = e.id) as facts
        from public.webhook_events e where e.id = ${work.webhook_event_id}`)).rows,
      [{ processing_state: 'quarantined', last_error_code: outcome, payment_id: null, facts: 1 }])
      assert.deepEqual(await stored(zeroTax), { state: 'pending', payments: 0, grants: 0 })
    }
  })

  await t.test('only a committed live lease can apply, complete or fail delivery', async () => {
    const event = 'delivery-claim-fence'
    const received = await ingress(event, `txn-${uncertain.id}`, facts(uncertain))
    await commerce.transaction(async (tx) => {
      const { rows } = await tx.execute<{ webhook_event_id: string; attempt: number }>(sql`
        select * from commerce_access.claim_billing_outbox(${env}, 1)`)
      assert.equal(rows[0].webhook_event_id, received.event_id)
      assert.equal(rows[0].attempt, 1)
      assert.deepEqual((await tx.execute(sql`select outcome from commerce_access.settle_verified_event(
        ${env}, ${merchantId}::uuid, ${event}, null, 1)`)).rows, [{ outcome: 'lost' }])
    })
    await owner.transaction(async (tx) => {
      await tx.execute(sql`alter table public.billing_outbox_events disable trigger billing_outbox_guard`)
      await tx.execute(sql`update public.billing_outbox_events set lease_until = clock_timestamp() - interval '1 second'
        where webhook_event_id = ${received.event_id}`)
      await tx.execute(sql`alter table public.billing_outbox_events enable trigger billing_outbox_guard`)
    })
    const current = await claim()
    assert.equal(current.webhook_event_id, received.event_id)
    assert.equal(current.attempt, 2)
    assert.equal((await complete(current.webhook_event_id, 1)).outcome, 'lost')
    assert.deepEqual((await commerce.execute(sql`select commerce_access.fail_billing_outbox(
      ${env}, ${current.webhook_event_id}::uuid, 1) as outcome`)).rows, [{ outcome: 'lost' }])
    assert.equal((await settle(event, 1)).outcome, 'lost')
    assert.equal((await settle(event, 2)).outcome, 'binding_conflict')
    assert.equal((await complete(current.webhook_event_id, 2)).outcome, 'delivered')
    assert.deepEqual(await stored(uncertain), { state: 'pending', payments: 0, grants: 0 })
  })

  await t.test('committed capture, replay, quarantine and activation share the same frozen evidence', async () => {
    const originalEvent = `original-${zeroTax.id}`
    const transaction = `txn-${zeroTax.id}`
    const received = await ingress(originalEvent, transaction, facts(zeroTax))
    assert.equal(received.outcome, 'recorded')
    assert.deepEqual(await ingress(originalEvent, transaction, facts(zeroTax)),
      { ...received, outcome: 'duplicate' })
    const variant = await ingress(originalEvent, transaction, facts(zeroTax, { tax_minor: 25 }))
    assert.equal(variant.outcome, 'conflict')
    assert.equal(variant.event_id, null)
    assert.ok(variant.conflict_id)
    assert.deepEqual(await ingress(originalEvent, transaction, facts(zeroTax, { tax_minor: 25 })), variant)
    const work = await claim()
    assert.equal(work.webhook_event_id, received.event_id)
    const applied = await settle(originalEvent, work.attempt)
    assert.equal(applied.outcome, 'settled')
    assert.ok(applied.grant_id && applied.payment_id)
    assert.deepEqual(await stored(zeroTax), { state: 'resolved', payments: 1, grants: 1 })
    assert.equal((await complete(work.webhook_event_id, work.attempt)).outcome, 'delivered')
    const capture = () => owner.execute(sql`select to_jsonb(e) as receipt from public.webhook_events e where id = ${received.event_id}`)
    const original = (await capture()).rows
    const later = await ingress(originalEvent, transaction, facts(zeroTax, { total_minor: 10 }))
    assert.equal(later.outcome, 'conflict')
    assert.notEqual(later.conflict_id, variant.conflict_id)
    assert.deepEqual((await capture()).rows, original)
    assert.deepEqual(await settle(originalEvent, null, applied.payment_id), applied)
    assert.deepEqual((await owner.execute(sql`select event_ref, encode(evidence_digest, 'hex') as digest
      from commerce_access.activation_settlement(${env}, ${applied.payment_id}::uuid)`)).rows,
    [{ event_ref: originalEvent, digest }])
    // Exercise the private reader independently of ingress and settlement validation.
    // This disposable transaction corrupts only stored facts and always rolls back.
    const restoreFacts = new Error('Restore valid billing fixture facts')
    await assert.rejects(owner.transaction(async (tx) => {
      await tx.execute(sql`alter table public.billing_event_facts disable trigger billing_facts_immutable`)
      for (const overrides of [
        { tax_minor: 1 }, { tax_treatment: 'additive' }, { subtotal_minor: 0 }, { total_minor: 0 },
        { currency: 'USD' }, { provider_checkout_ref: 'another-checkout' },
      ]) {
        await tx.execute(sql`update public.billing_event_facts set event_fields = ${JSON.stringify(facts(zeroTax, overrides))}::jsonb
          where webhook_event_id = ${received.event_id}`)
        assert.deepEqual((await tx.execute(sql`select * from commerce_access.activation_settlement(
          ${env}, ${applied.payment_id}::uuid)`)).rows, [], JSON.stringify(overrides))
      }
      throw restoreFacts
    }), (error) => error === restoreFacts)
    assert.deepEqual(await settle(originalEvent, null, applied.payment_id), applied)
    assert.deepEqual((await owner.execute(sql`select state, attempts from public.billing_outbox_events where webhook_event_id = ${received.event_id}`)).rows,
      [{ state: 'delivered', attempts: 1 }])
    for (const q of [
      sql`update public.webhook_events set occurred_at = clock_timestamp() where id = ${received.event_id}`,
      sql`update public.webhook_events set attempts = 2 where id = ${received.event_id}`,
      sql`delete from public.webhook_events where id = ${received.event_id}`,
      sql`update public.billing_event_facts set event_fields = '{}' where webhook_event_id = ${received.event_id}`,
      sql`delete from public.billing_event_conflicts where id = ${variant.conflict_id}`,
      sql`truncate public.billing_event_conflicts`,
    ]) await assert.rejects(owner.execute(q), (error) => pgCode(error) === '23514')
    assert.deepEqual((await capture()).rows, original)

    // Same transaction, distinct event ID: preserve the original binding and no effect.
    const duplicate = await ingress('capture-reemission', transaction, facts(zeroTax))
    const reemission = await claim()
    assert.equal(reemission.webhook_event_id, duplicate.event_id)
    assert.equal((await settle('capture-reemission', reemission.attempt)).outcome, 'ignored')
    assert.equal((await complete(reemission.webhook_event_id, reemission.attempt)).outcome, 'delivered')
    assert.deepEqual(await stored(zeroTax), { state: 'resolved', payments: 1, grants: 1 })

    const refund = async (event: string, amount: number, updated: string, expected: string) => {
      const refundFacts = { refund_amount_minor: amount, currency: 'CAD', case_ref: 'refund-case', provider_updated_at: updated }
      const input = await single<Receipt>(owner, sql`select * from commerce_access.record_verified_event(
        ${env}, ${merchantId}::uuid, ${event}, 'payment.refunded', ${transaction}, ${updated}::timestamptz,
        decode(${digest}, 'hex'), ${JSON.stringify(refundFacts)}::jsonb)`)
      const delivery = await claim()
      assert.equal(delivery.webhook_event_id, input.event_id)
      const outcome = await single<{ outcome: string }>(commerce, sql`select outcome from commerce_access.apply_verified_refund_state(
        ${env}, ${merchantId}::uuid, ${event}, ${amount}::bigint, 'CAD'::char(3), ${updated}::timestamptz,
        'refund-case', ${delivery.attempt}::integer)`)
      assert.equal(outcome.outcome, expected)
      assert.equal((await complete(delivery.webhook_event_id, delivery.attempt)).outcome, 'delivered')
    }
    await refund('partial-refund', 1, '2026-01-03T00:00:00Z', 'processed')
    await refund('stale-refund', zeroTax.amount, '2026-01-02T00:00:00Z', 'ignored')
    assert.deepEqual((await owner.execute(sql`select status, refund_minor::text from public.payments where id = ${applied.payment_id}`)).rows,
      [{ status: 'settled', refund_minor: '1' }])
    await refund('full-refund', zeroTax.amount, '2026-01-04T00:00:00Z', 'processed')
    assert.deepEqual((await owner.execute(sql`select status, refund_minor::text from public.payments where id = ${applied.payment_id}`)).rows,
      [{ status: 'refunded', refund_minor: String(zeroTax.amount) }])
    assert.deepEqual((await owner.execute(sql`select * from commerce_access.activation_settlement(${env}, ${applied.payment_id}::uuid)`)).rows, [])
    assert.equal((await settle(originalEvent, null, applied.payment_id)).outcome, 'conflict')
    assert.deepEqual(await stored(zeroTax), { state: 'resolved', payments: 1, grants: 1 })
    assert.deepEqual((await commerce.execute(sql`select provider_transaction_ref, event_type, payment_id, disposition
      from commerce_access.read_ledger_comparison(${env}, '2026-01-01T00:00:00Z'::timestamptz)
      where provider_event_id = ${originalEvent}`)).rows,
    [{ provider_transaction_ref: transaction, event_type: 'payment.captured', payment_id: applied.payment_id, disposition: 'refunded' }])
  })

  await t.test('paused activation holds the pending obligation until delivered capture re-drive', async () => {
    const event = `paused-${pending.id}`
    const received = await ingress(event, `txn-${pending.id}`, facts(pending))
    const work = await claim()
    assert.equal(work.webhook_event_id, received.event_id)
    await owner.execute(sql`create function commerce_fixture.reject_billing_commit() returns trigger
      language plpgsql as $$begin raise exception 'Fixture deferred commit rejection' using errcode = 'P6602'; end$$;
      create constraint trigger reject_billing_commit after insert on public.payments
        deferrable initially deferred for each row execute function commerce_fixture.reject_billing_commit()`)
    try {
      await assert.rejects(settle(event, work.attempt), (error) => pgCode(error) === 'P6602')
      assert.deepEqual(await stored(pending), { state: 'pending', payments: 0, grants: 0 })
      assert.deepEqual((await owner.execute(sql`select processing_state, attempts, payment_id from public.webhook_events
        where id = ${received.event_id}`)).rows, [{ processing_state: 'received', attempts: 0, payment_id: null }])
      assert.equal((await complete(work.webhook_event_id, work.attempt)).outcome, 'not_ready')
    } finally {
      await owner.execute(sql`drop trigger reject_billing_commit on public.payments; drop function commerce_fixture.reject_billing_commit()`)
    }
    await owner.execute(sql`update commerce_fixture.environment_controls set state = 'paused' where environment = 'test'`)
    const paused = await settle(event, work.attempt)
    assert.equal(paused.outcome, 'requires_resolution')
    assert.ok(paused.payment_id)
    assert.equal(paused.grant_id, null)
    assert.deepEqual(await stored(pending), { state: 'pending', payments: 1, grants: 0 })
    assert.deepEqual((await owner.execute(sql`select * from commerce_access.activation_settlement(
      ${env}, ${paused.payment_id}::uuid)`)).rows, [])
    await owner.execute(sql`update commerce_fixture.environment_controls set state = 'running' where environment = 'test'`)
    assert.deepEqual(await settle(event, null, paused.payment_id), paused)
    assert.equal((await complete(work.webhook_event_id, work.attempt)).outcome, 'delivered')
    assert.deepEqual(await settle(event, null), paused)
    const applied = await settle(event, null, paused.payment_id)
    assert.equal(applied.outcome, 'settled')
    assert.equal(applied.payment_id, paused.payment_id)
    assert.ok(applied.grant_id)
    assert.deepEqual(await stored(pending), { state: 'resolved', payments: 1, grants: 1 })
  })
}
