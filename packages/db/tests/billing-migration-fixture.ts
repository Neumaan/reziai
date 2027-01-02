import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { sql, type SQL } from 'drizzle-orm'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { deployment } from '../../auth/tests/fixtures.ts'
import type { connectDatabase } from '../src/client.ts'
import { migrateDatabase } from '../src/migrate.ts'
import { createOutboxDelivery } from '../src/outbox.ts'
import { seedUncertainDispatch } from './commerce-billing-fixture.ts'

type Database = ReturnType<typeof connectDatabase>['db']
type Executor = Pick<Database, 'execute'>
type Checkout = { id: string; account: string; amount: number }
type Receipt = { outcome: string; event_id: string | null; conflict_id: string | null }
type Settlement = { outcome: string; payment_id: string | null; grant_id: string | null; checkout_state: string | null }
type ClaimedLookup = {
  outcome: string
  terminal_disposition: string | null
  merchant_account_id: string | null
  provider_event_id: string | null
  event_type: string | null
  refund_amount_minor: string | null
  refund_currency: string | null
  case_ref: string | null
  provider_updated_at_utc: string | null
}

interface Fixture {
  owner: Database
  commerce: Database
  governance: Database
  ownerSettings: Parameters<typeof migrateDatabase>[0]
  merchantId: string
  deploymentId: string
  admit(): Promise<Checkout>
  prepareForUpgrade(): Promise<void>
  afterUpgrade(): Promise<void>
}

function pgCode(error: unknown): string | undefined {
  if (error instanceof Error) return (error as Error & { code?: string }).code ?? pgCode(error.cause)
}

async function single<T extends Record<string, unknown>>(database: Executor, query: SQL): Promise<T> {
  const { rows } = await database.execute<T>(query)
  assert.equal(rows.length, 1)
  return rows[0] as T
}

export async function verifyBillingMigration(t: TestContext, fixture: Fixture) {
  const { owner, commerce, governance, merchantId, deploymentId, admit } = fixture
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
  // Topic 12.3 §3.3 (checkpoint 12.3.2): both quote pins freeze at the 0020 upgrade, so
  // the already-expired pending checkout is supplied as a pre-upgrade row the migration
  // must preserve - exactly the state a real 0013 database could contain.
  await owner.execute(sql`update public.checkouts
    set expires_at = clock_timestamp() - interval '1 second' where id = ${expired.id}`)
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
  await fixture.afterUpgrade()
  assert.deepEqual((await Promise.all([payments(), configurationOutbox(), ledger()])).map((result) => result.rows),
    before.map((result) => result.rows))
  assert.deepEqual((await configurationContract()).rows, beforeContract)
  assert.deepEqual((await owner.execute(sql`select convalidated from pg_constraint
    where conrelid = 'public.payments'::regclass and conname = 'payments_status_state'`)).rows, [{ convalidated: false }])
  assert.deepEqual((await owner.execute(sql`select dispatch_state from public.checkout_dispatch_state
    where checkout_id = ${zeroTax.id}`)).rows, [{ dispatch_state: 'not_dispatched' }])
  assert.deepEqual((await owner.execute(sql`select * from public.billing_outbox_events`)).rows, [])
  const admittedAfterUpgrade = await admit()
  assert.deepEqual((await owner.execute(sql`select dispatch_state from public.checkout_dispatch_state
    where checkout_id = ${admittedAfterUpgrade.id}`)).rows, [{ dispatch_state: 'not_dispatched' }])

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
  const lookupClaimed = (eventId: string, attempt: number) =>
    single<ClaimedLookup>(commerce, sql`select * from commerce_access.read_claimed_billing_event(
      ${env}, ${eventId}::uuid, ${attempt}::integer)`)
  const complete = (id: string, attempt: number) =>
    single<{ outcome: string }>(commerce, sql`select commerce_access.complete_billing_outbox(
      ${env}, ${id}::uuid, ${attempt}::integer) as outcome`)
  const transitionQuery = (checkout: string, state: string, ref: string | null = null) =>
    sql`select * from commerce_access.record_dispatch_transition(${env}, ${checkout}::uuid, ${state}, ${ref})`
  const dispatch = (checkout: string, state: string, ref: string | null = null) =>
    single<{ outcome: string; dispatch_state: string }>(commerce, transitionQuery(checkout, state, ref))
  // Topic 12.3 §5.1 (checkpoint 12.3.2, approved D8): on the migrated world the only
  // transition into dispatch_started_uncertain is the authorized start command, so the
  // owner-side seed carries the complete start tuple and the shipped confirmed-reference
  // transition runs afterwards (the commerce-billing-fixture discipline).
  const expectDispatch = async (checkout: Checkout) => {
    await seedUncertainDispatch(owner, 'test', deploymentId, checkout.id)
    assert.deepEqual(await dispatch(checkout.id, 'dispatched', `billing-${checkout.id}`),
      { outcome: 'recorded', dispatch_state: 'dispatched' })
  }
  // The direct authorized-start driver for the lock subtests below (the races-file
  // discipline): the world's verified binding, the account's live identity and the
  // checkout's frozen request id, with the caller-staged deadline.
  const policyVersion = verificationRuntimeFixture('test').policies.identity!.policy.version
  const identityDeployment = verificationRuntimeContext(deployment).identityDeployment!
  const startFor = async (executor: Executor, checkout: Checkout, invocationId: string,
    deadlineMs = Date.now() + 30_000) => {
    // The provenance read runs on the disposable owner: the restricted commerce login
    // reaches the checkout only through the authorized start command itself.
    const { rows: [provenance] } = await owner.execute<{ subject: string, request_id: string }>(sql`
      select i.subject, c.request_id::text as request_id
      from public.checkouts c
      join public.auth_identities i on i.account_id = c.account_id
        and i.provider = 'clerk' and i.revoked_at is null
      where c.id = ${checkout.id} order by i.id limit 1`)
    if (!provenance?.subject || !provenance.request_id) throw new Error('authorized start provenance unavailable')
    return single<{ outcome: string; dispatch_state: string | null; merchant_account_id: string | null }>(executor, sql`
      select * from commerce_access.start_checkout_dispatch(
        'test'::public.governance_environment, ${deploymentId}, ${deployment.issuer},
        ${identityDeployment.providerMaxSessionAgeMs}::bigint, ${identityDeployment.providerActivityQualified},
        ${identityDeployment.providerTokenLifetimeMs}::bigint, ${provenance.subject},
        ${checkout.account}::uuid, ${checkout.id}::uuid, ${provenance.request_id}::uuid,
        ${invocationId}::uuid, ${createHash('sha256').update(`migration:${checkout.id}:${invocationId}`).digest('hex')},
        ${policyVersion}, ${Date.now() + 10 * 60_000}::bigint, ${deadlineMs}::bigint,
        clock_timestamp() + interval '5 minutes', 'start', ${merchantId}::uuid, null, null)`)
  }
  const allowActivation = (checkout: Checkout) => owner.execute(sql`
    insert into commerce_fixture.activation_controls (environment, account_id, key, state, valid_until) values
    ('test', ${checkout.account}, 'account_security', 'clear', clock_timestamp() + interval '1 hour'),
    ('test', ${checkout.account}, 'account_privacy', 'clear', clock_timestamp() + interval '1 hour')`)
  const stored = async (checkout: Checkout) => single<{ state: string; payments: number; grants: number }>(owner, sql`
    select c.state,
      (select count(*)::int from public.payments p where p.checkout_id = c.id) as payments,
      (select count(*)::int from public.access_grants g where g.account_id = c.account_id) as grants
    from public.checkouts c where c.id = ${checkout.id}`)
  const waitForBlocker = async (waiterPid: number, blockerPid: number) => {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const { rows } = await owner.execute<{ blocked: boolean }>(sql`
        select ${blockerPid} = any(pg_blocking_pids(${waiterPid})) as blocked`)
      if (rows[0]?.blocked) return
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    assert.fail(`backend ${waiterPid} did not queue on ${blockerPid}`)
  }
  const latch = <T = void>() => {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((complete) => { resolve = complete })
    return { promise, resolve }
  }

  await t.test('actual logins keep configuration and billing authority separate', async () => {
    for (const db of [commerce, governance]) {
      await assert.rejects(db.execute(ingressQuery('denied', 'denied', facts(zeroTax))), (error) => pgCode(error) === '42501')
      await assert.rejects(db.execute(sql`select * from commerce_access.activation_settlement(${env}, null::uuid)`),
        (error) => pgCode(error) === '42501')
      for (const name of [
        'webhook_events', 'billing_event_facts', 'billing_event_conflicts', 'billing_outbox_events',
        'checkout_dispatch_state', 'billing_payment_creations', 'billing_settlement_provenance',
        'billing_event_application_commits', 'billing_outbox_delivery_commits',
      ]) {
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
    // The approved D8 world: the only entry into dispatch_started_uncertain is the
    // authorized start command, so the owner-side seed carries the complete start tuple
    // and the shipped reset/reference transitions keep their 6.6 semantics.
    await seedUncertainDispatch(owner, 'test', deploymentId, uncertain.id)
    await assert.rejects(owner.execute(sql`update public.checkout_dispatch_state
      set dispatch_state = 'dispatched', provider_checkout_ref = 'unpaired-reference', updated_at = clock_timestamp()
      where checkout_id = ${uncertain.id}`), (error) => pgCode(error) === '23514')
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
      if (sample === historical[0]) {
        const event = `legacy-hint-${sample.checkout.id}`
        const received = await ingress(event, sample.transaction, facts(sample.checkout))
        const work = await claim()
        assert.equal(work.webhook_event_id, received.event_id)
        const receiptBefore = await single<{ row: unknown }>(owner,
          sql`select to_jsonb(e) as row from public.webhook_events e where id = ${received.event_id}`)
        const fenceBefore = await single<{ row: unknown }>(owner,
          sql`select to_jsonb(q) as row from public.billing_outbox_events q where webhook_event_id = ${received.event_id}`)
        assert.equal((await settle(event, work.attempt, randomUUID())).outcome, 'invalid_request')
        assert.deepEqual(await single<{ row: unknown }>(owner,
          sql`select to_jsonb(e) as row from public.webhook_events e where id = ${received.event_id}`), receiptBefore)
        assert.deepEqual(await single<{ row: unknown }>(owner,
          sql`select to_jsonb(q) as row from public.billing_outbox_events q where webhook_event_id = ${received.event_id}`), fenceBefore)
        assert.equal((await settle(event, work.attempt)).outcome, 'legacy_payment')
        assert.equal((await complete(work.webhook_event_id, work.attempt)).outcome, 'delivered')
      }
      if (sample.status === 'settled') {
        await owner.execute(sql`insert into commerce_fixture.activation_controls
          (environment, account_id, key, state, valid_until) values
          ('test', ${sample.checkout.account}, 'account_security', 'clear', clock_timestamp() + interval '1 hour'),
          ('test', ${sample.checkout.account}, 'account_privacy', 'clear', clock_timestamp() + interval '1 hour')`)
        const eventRef = `legacy-bound-${sample.checkout.id}`
        const received = await ingress(eventRef, sample.transaction, facts(sample.checkout))
        assert.equal(received.outcome, 'recorded')
        await assert.rejects(owner.execute(sql`update public.webhook_events set processing_state = 'processed',
          attempts = 1, payment_id = ${sample.payment}, processed_at = clock_timestamp()
          where id = ${received.event_id}`), (error) => pgCode(error) === '23514')
        try {
          await owner.transaction(async (tx) => {
            await tx.execute(sql`alter table public.webhook_events disable trigger billing_receipts_guard`)
            await tx.execute(sql`update public.webhook_events set processing_state = 'processed',
              attempts = 1, payment_id = ${sample.payment}, processed_at = clock_timestamp()
              where id = ${received.event_id}`)
          })
        } finally {
          await owner.execute(sql`alter table public.webhook_events enable trigger billing_receipts_guard`)
        }
        assert.deepEqual((await owner.execute(sql`select * from commerce_access.activation_settlement(
          ${env}, ${sample.payment}::uuid)`)).rows, [])
        assert.deepEqual(await single<{ outcome: string }>(commerce, sql`select outcome from commerce_access.activate_pass(
          ${env}, ${sample.payment}::uuid)`), { outcome: 'authority_unavailable' })
        const work = await claim()
        assert.equal(work.webhook_event_id, received.event_id)
        assert.equal((await settle(eventRef, work.attempt)).outcome, 'legacy_payment')
        assert.equal((await complete(work.webhook_event_id, work.attempt)).outcome, 'delivered')
      } else {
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
      assert.equal((await settle(event, work.attempt, randomUUID())).outcome, 'invalid_request')
      assert.equal((await settle(event, work.attempt, sample.payment)).outcome, 'invalid_request')
      assert.deepEqual((await owner.execute(sql`select processing_state, attempts, payment_id from public.webhook_events
        where id = ${received.event_id}`)).rows, [{ processing_state: 'received', attempts: 0, payment_id: null }])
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
      assert.deepEqual(await single<ClaimedLookup>(tx, sql`select * from commerce_access.read_claimed_billing_event(
        ${env}, ${received.event_id}::uuid, 1)`), {
        outcome: 'lost', terminal_disposition: null, merchant_account_id: null,
        provider_event_id: null, event_type: null, refund_amount_minor: null,
        refund_currency: null, case_ref: null, provider_updated_at_utc: null,
      })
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
    assert.deepEqual((await owner.execute(sql`select claim_txid is not null as committed_claim
      from public.billing_outbox_events where webhook_event_id = ${received.event_id}`)).rows,
    [{ committed_claim: true }])
    assert.equal((await complete(current.webhook_event_id, 1)).outcome, 'lost')
    assert.deepEqual((await commerce.execute(sql`select commerce_access.fail_billing_outbox(
      ${env}, ${current.webhook_event_id}::uuid, 1) as outcome`)).rows, [{ outcome: 'lost' }])
    assert.equal((await settle(event, 1)).outcome, 'lost')
    assert.equal((await settle(event, 2, randomUUID())).outcome, 'invalid_request')
    assert.deepEqual((await owner.execute(sql`select processing_state, attempts, payment_id from public.webhook_events
      where id = ${current.webhook_event_id}`)).rows, [{ processing_state: 'received', attempts: 0, payment_id: null }])
    assert.equal((await settle(event, 2)).outcome, 'binding_conflict')
    assert.equal((await complete(current.webhook_event_id, 2)).outcome, 'delivered')
    assert.deepEqual((await owner.execute(sql`select claim_txid is null as claim_cleared
      from public.billing_outbox_events where webhook_event_id = ${received.event_id}`)).rows,
    [{ claim_cleared: true }])
    assert.deepEqual(await stored(uncertain), { state: 'pending', payments: 0, grants: 0 })

    const retryEvent = 'delivery-retry-backoff'
    const retryReceipt = await ingress(retryEvent, `txn-${expired.id}`, facts(expired))
    const firstClaim = await claim()
    assert.equal(firstClaim.webhook_event_id, retryReceipt.event_id)
    assert.deepEqual(await single<{ outcome: string }>(commerce, sql`select commerce_access.fail_billing_outbox(
      ${env}, ${firstClaim.webhook_event_id}::uuid, ${firstClaim.attempt}::integer) as outcome`),
    { outcome: 'retrying' })
    assert.deepEqual((await owner.execute(sql`select state, attempts, failure_code,
      available_at > clock_timestamp() as delayed from public.billing_outbox_events
      where webhook_event_id = ${retryReceipt.event_id}`)).rows,
    [{ state: 'pending', attempts: 1, failure_code: 'delivery_failed', delayed: true }])
    assert.deepEqual((await commerce.execute(sql`select * from commerce_access.claim_billing_outbox(${env}, 1)`)).rows, [])
    await owner.transaction(async (tx) => {
      await tx.execute(sql`alter table public.billing_outbox_events disable trigger billing_outbox_guard`)
      await tx.execute(sql`update public.billing_outbox_events set available_at = clock_timestamp() - interval '1 second'
        where webhook_event_id = ${retryReceipt.event_id}`)
      await tx.execute(sql`alter table public.billing_outbox_events enable trigger billing_outbox_guard`)
    })
    const secondClaim = await claim()
    assert.equal(secondClaim.webhook_event_id, retryReceipt.event_id)
    assert.equal(secondClaim.attempt, 2)
    assert.deepEqual(await single<{ outcome: string }>(commerce, sql`select commerce_access.fail_billing_outbox(
      ${env}, ${secondClaim.webhook_event_id}::uuid, ${secondClaim.attempt}::integer) as outcome`),
    { outcome: 'retrying' })
    assert.deepEqual((await owner.execute(sql`select state, attempts, failure_code,
      available_at > clock_timestamp() as delayed from public.billing_outbox_events
      where webhook_event_id = ${retryReceipt.event_id}`)).rows,
    [{ state: 'pending', attempts: 2, failure_code: 'delivery_failed', delayed: true }])
    await owner.transaction(async (tx) => {
      await tx.execute(sql`alter table public.billing_outbox_events disable trigger billing_outbox_guard`)
      await tx.execute(sql`update public.billing_outbox_events set attempts = 9,
        available_at = clock_timestamp() - interval '1 second'
        where webhook_event_id = ${retryReceipt.event_id}`)
      await tx.execute(sql`alter table public.billing_outbox_events enable trigger billing_outbox_guard`)
    })
    const finalClaim = await claim()
    assert.equal(finalClaim.webhook_event_id, retryReceipt.event_id)
    assert.equal(finalClaim.attempt, 10)
    assert.deepEqual(await single<{ outcome: string }>(commerce, sql`select commerce_access.fail_billing_outbox(
      ${env}, ${finalClaim.webhook_event_id}::uuid, ${finalClaim.attempt}::integer) as outcome`), { outcome: 'dead' })
    assert.deepEqual((await owner.execute(sql`select state, attempts, failure_code from public.billing_outbox_events
      where webhook_event_id = ${retryReceipt.event_id}`)).rows,
    [{ state: 'dead', attempts: 10, failure_code: 'delivery_failed' }])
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
    assert.ok(received.event_id)
    const work = await claim()
    assert.equal(work.webhook_event_id, received.event_id)
    assert.deepEqual(await lookupClaimed(received.event_id, work.attempt), {
      outcome: 'ready',
      terminal_disposition: null,
      merchant_account_id: merchantId,
      provider_event_id: originalEvent,
      event_type: 'payment.captured',
      refund_amount_minor: null,
      refund_currency: null,
      case_ref: null,
      provider_updated_at_utc: null,
    })
    assert.equal((await settle(originalEvent, work.attempt, randomUUID())).outcome, 'invalid_request')
    assert.deepEqual((await owner.execute(sql`select processing_state, attempts, payment_id from public.webhook_events
      where id = ${received.event_id}`)).rows, [{ processing_state: 'received', attempts: 0, payment_id: null }])
    const applied = await commerce.transaction(async (tx) => {
      const result = await single<Settlement>(tx, sql`select * from commerce_access.settle_verified_event(
        ${env}, ${merchantId}::uuid, ${originalEvent}, null, ${work.attempt}::integer)`)
      await tx.execute(sql`set constraints billing_receipt_application_commit immediate`)
      assert.deepEqual(await single<{ outcome: string }>(tx, sql`select commerce_access.complete_billing_outbox(
        ${env}, ${work.webhook_event_id}::uuid, ${work.attempt}::integer) as outcome`), { outcome: 'not_ready' })
      return result
    })
    assert.equal(applied.outcome, 'settled')
    assert.ok(applied.grant_id && applied.payment_id)
    assert.deepEqual(await lookupClaimed(received.event_id, work.attempt), {
      outcome: 'terminal',
      terminal_disposition: 'processed',
      merchant_account_id: null,
      provider_event_id: null,
      event_type: null,
      refund_amount_minor: null,
      refund_currency: null,
      case_ref: null,
      provider_updated_at_utc: null,
    })
    assert.deepEqual(await stored(zeroTax), { state: 'resolved', payments: 1, grants: 1 })
    assert.deepEqual((await owner.execute(sql`select processing_state,
      committed_txid <> txid_current() as independently_committed
      from public.billing_event_application_commits where webhook_event_id = ${received.event_id}`)).rows,
    [{ processing_state: 'processed', independently_committed: true }])
    assert.equal((await complete(work.webhook_event_id, work.attempt)).outcome, 'delivered')
    assert.deepEqual((await owner.execute(sql`select attempts,
      committed_txid <> txid_current() as independently_committed
      from public.billing_outbox_delivery_commits where webhook_event_id = ${received.event_id}`)).rows,
    [{ attempts: work.attempt, independently_committed: true }])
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
      assert.ok(input.event_id)
      const delivery = await claim()
      assert.equal(delivery.webhook_event_id, input.event_id)
      assert.deepEqual(await lookupClaimed(input.event_id, delivery.attempt), {
        outcome: 'ready',
        terminal_disposition: null,
        merchant_account_id: merchantId,
        provider_event_id: event,
        event_type: 'payment.refunded',
        refund_amount_minor: String(amount),
        refund_currency: 'CAD',
        case_ref: 'refund-case',
        provider_updated_at_utc: updated.replace('Z', '.000000Z'),
      })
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

  await t.test('won dispute authority is durably deferred without lease retries', async () => {
    const winEvent = `dispute-won-${pending.id}`
    const winTransaction = `txn-${pending.id}`
    const winFacts = {
      case_ref: 'dispute-case',
      provider_updated_at: '2026-01-05T00:00:00Z',
    }
    const winReceipt = await single<Receipt>(owner, sql`select * from commerce_access.record_verified_event(
      ${env}, ${merchantId}::uuid, ${winEvent}, 'dispute.won', ${winTransaction}, ${winFacts.provider_updated_at}::timestamptz,
      decode(${digest}, 'hex'), ${JSON.stringify(winFacts)}::jsonb)`)
    assert.equal(winReceipt.outcome, 'recorded')
    assert.deepEqual((await owner.execute(sql`select state, attempts, lease_until, claim_txid, failure_code
      from public.billing_outbox_events where webhook_event_id = ${winReceipt.event_id}`)).rows,
    [{ state: 'pending', attempts: 0, lease_until: null, claim_txid: null, failure_code: null }])
    const winWork = await claim()
    assert.equal(winWork.webhook_event_id, winReceipt.event_id)
    assert.deepEqual(await lookupClaimed(winReceipt.event_id!, winWork.attempt), {
      outcome: 'ready',
      terminal_disposition: null,
      merchant_account_id: merchantId,
      provider_event_id: winEvent,
      event_type: 'dispute.won',
      refund_amount_minor: null,
      refund_currency: null,
      case_ref: 'dispute-case',
      provider_updated_at_utc: '2026-01-05T00:00:00.000000Z',
    })
    assert.deepEqual(await single<{ outcome: string }>(commerce, sql`
      select outcome from commerce_access.apply_verified_dispute_state(
        ${env}, ${merchantId}::uuid, ${winEvent}, 'won',
        ${winFacts.provider_updated_at}::timestamptz, 'dispute-case', ${winWork.attempt}::integer)`),
    { outcome: 'authority_unavailable' })
    assert.deepEqual((await owner.execute(sql`select processing_state, attempts, last_error_code, payment_id
      from public.webhook_events where id = ${winReceipt.event_id}`)).rows,
    [{ processing_state: 'received', attempts: 1, last_error_code: 'authority_unavailable', payment_id: null }])
    assert.deepEqual((await owner.execute(sql`select state, attempts, lease_until, claim_txid,
      failure_code from public.billing_outbox_events where webhook_event_id = ${winReceipt.event_id}`)).rows,
    [{ state: 'pending', attempts: 1, lease_until: null, claim_txid: null, failure_code: null }])
    assert.deepEqual((await commerce.execute(sql`select * from commerce_access.claim_billing_outbox(${env}, 100)`)).rows, [])
    assert.deepEqual(await lookupClaimed(winReceipt.event_id!, winWork.attempt), {
      outcome: 'lost',
      terminal_disposition: null,
      merchant_account_id: null,
      provider_event_id: null,
      event_type: null,
      refund_amount_minor: null,
      refund_currency: null,
      case_ref: null,
      provider_updated_at_utc: null,
    })
    assert.equal((await complete(winReceipt.event_id!, winWork.attempt)).outcome, 'lost')
    assert.deepEqual(await single<{ outcome: string }>(commerce, sql`select commerce_access.fail_billing_outbox(
      ${env}, ${winReceipt.event_id}::uuid, ${winWork.attempt}::integer) as outcome`),
    { outcome: 'lost' })

    const finalWinEvent = `dispute-won-attempt10-${pending.id}`
    const finalWinFacts = {
      case_ref: 'dispute-case-final',
      provider_updated_at: '2026-01-06T00:00:00Z',
    }
    const finalWinReceipt = await single<Receipt>(owner, sql`select * from commerce_access.record_verified_event(
      ${env}, ${merchantId}::uuid, ${finalWinEvent}, 'dispute.won', ${winTransaction}, ${finalWinFacts.provider_updated_at}::timestamptz,
      decode(${digest}, 'hex'), ${JSON.stringify(finalWinFacts)}::jsonb)`)
    await owner.transaction(async (tx) => {
      await tx.execute(sql`alter table public.billing_outbox_events disable trigger billing_outbox_guard`)
      await tx.execute(sql`update public.billing_outbox_events set attempts = 9,
        available_at = clock_timestamp() - interval '1 second'
        where webhook_event_id = ${finalWinReceipt.event_id}`)
      await tx.execute(sql`alter table public.billing_outbox_events enable trigger billing_outbox_guard`)
    })
    const finalWinWork = await claim()
    assert.equal(finalWinWork.attempt, 10)
    assert.deepEqual(await single<{ outcome: string }>(commerce, sql`
      select outcome from commerce_access.apply_verified_dispute_state(
        ${env}, ${merchantId}::uuid, ${finalWinEvent}, 'won',
        ${finalWinFacts.provider_updated_at}::timestamptz, 'dispute-case-final', 10)`),
    { outcome: 'authority_unavailable' })
    assert.deepEqual((await owner.execute(sql`select state, attempts, lease_until, claim_txid, failure_code
      from public.billing_outbox_events where webhook_event_id = ${finalWinReceipt.event_id}`)).rows,
    [{ state: 'pending', attempts: 10, lease_until: null, claim_txid: null, failure_code: null }])
    assert.deepEqual((await commerce.execute(sql`select * from commerce_access.claim_billing_outbox(${env}, 100)`)).rows, [])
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
    await commerce.transaction(async (tx) => {
      assert.deepEqual(await single<{ outcome: string }>(tx, sql`select commerce_access.complete_billing_outbox(
        ${env}, ${work.webhook_event_id}::uuid, ${work.attempt}::integer) as outcome`), { outcome: 'delivered' })
      await tx.execute(sql`set constraints billing_outbox_delivery_commit immediate`)
      assert.deepEqual(await single<Settlement>(tx, sql`select * from commerce_access.settle_verified_event(
        ${env}, ${merchantId}::uuid, ${event}, ${paused.payment_id}::uuid, null)`), paused)
    })
    assert.deepEqual(await stored(pending), { state: 'pending', payments: 1, grants: 0 })
    assert.deepEqual(await settle(event, null), paused)
    const applied = await settle(event, null, paused.payment_id)
    assert.equal(applied.outcome, 'settled')
    assert.equal(applied.payment_id, paused.payment_id)
    assert.ok(applied.grant_id)
    assert.deepEqual(await stored(pending), { state: 'resolved', payments: 1, grants: 1 })

    const finalControlCheckout = await admit()
    await expectDispatch(finalControlCheckout)
    await owner.execute(sql`insert into commerce_fixture.activation_controls
      (environment, account_id, key, state, valid_until) values
      ('test', ${finalControlCheckout.account}, 'account_security', 'clear', clock_timestamp() + interval '1 hour'),
      ('test', ${finalControlCheckout.account}, 'account_privacy', 'clear', clock_timestamp() + interval '1 hour')`)
    const finalControlEvent = `final-control-${finalControlCheckout.id}`
    const finalControlReceipt = await ingress(finalControlEvent, `txn-${finalControlCheckout.id}`, facts(finalControlCheckout))
    const finalControlWork = await claim()
    assert.equal(finalControlWork.webhook_event_id, finalControlReceipt.event_id)
    const controlsSignature = 'commerce_access.activation_controls_allow(public.governance_environment,uuid)'
    const { rows: [{ definition: originalControls }] } = await owner.execute<{ definition: string }>(sql`
      select pg_get_functiondef(${controlsSignature}::regprocedure) as definition`)
    const finalControlProbe = `
      CREATE OR REPLACE FUNCTION commerce_access.activation_controls_allow(
        bound_environment public.governance_environment, account_id uuid
      ) RETURNS TABLE (allowed boolean)
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fixture$
      DECLARE calls integer;
      BEGIN
        IF current_setting('commerce_fixture.final_deny_account', true) = account_id::text THEN
          calls := coalesce(nullif(current_setting('commerce_fixture.final_deny_calls', true), ''), '0')::integer;
          PERFORM set_config('commerce_fixture.final_deny_calls', (calls + 1)::text, true);
          RETURN QUERY SELECT calls = 0;
          RETURN;
        END IF;
        IF bound_environment <> 'test' OR bound_environment IS NULL OR account_id IS NULL THEN
          RETURN QUERY SELECT false::boolean;
          RETURN;
        END IF;
        PERFORM 1 FROM commerce_fixture.environment_controls ec
          WHERE ec.environment = bound_environment AND ec.key = 'pass_activation'
            AND ec.state = 'running' AND ec.valid_until > clock_timestamp() FOR SHARE;
        IF NOT FOUND THEN RETURN QUERY SELECT false::boolean; RETURN; END IF;
        RETURN QUERY SELECT count(*) = 2 FROM commerce_fixture.activation_controls ec
          WHERE ec.environment = bound_environment AND ec.account_id = activation_controls_allow.account_id
            AND ec.key IN ('account_security', 'account_privacy') AND ec.state = 'clear'
            AND ec.valid_until > clock_timestamp();
      END
      $fixture$`
    await owner.execute(sql.raw(finalControlProbe))
    try {
      const denied = await commerce.transaction(async (tx) => {
        await tx.execute(sql`select set_config('commerce_fixture.final_deny_account',
          ${finalControlCheckout.account}, true), set_config('commerce_fixture.final_deny_calls', '0', true)`)
        return single<Settlement>(tx, sql`select * from commerce_access.settle_verified_event(
          ${env}, ${merchantId}::uuid, ${finalControlEvent}, null, ${finalControlWork.attempt}::integer)`)
      })
      assert.equal(denied.outcome, 'requires_resolution')
      assert.ok(denied.payment_id)
      assert.equal(denied.grant_id, null)
      assert.deepEqual(await stored(finalControlCheckout), { state: 'pending', payments: 1, grants: 0 })
      assert.deepEqual((await owner.execute(sql`select * from commerce_access.activation_settlement(
        ${env}, ${denied.payment_id}::uuid)`)).rows, [])
    } finally {
      await owner.execute(sql.raw(originalControls))
    }

    const witnessCheckout = await admit()
    await expectDispatch(witnessCheckout)
    await owner.execute(sql`insert into commerce_fixture.activation_controls
      (environment, account_id, key, state, valid_until) values
      ('test', ${witnessCheckout.account}, 'account_security', 'clear', clock_timestamp() + interval '1 hour'),
      ('test', ${witnessCheckout.account}, 'account_privacy', 'clear', clock_timestamp() + interval '1 hour')`)
    const witnessEvent = `final-witness-${witnessCheckout.id}`
    const witnessReceipt = await ingress(witnessEvent, `txn-${witnessCheckout.id}`, facts(witnessCheckout))
    const witnessWork = await claim()
    assert.equal(witnessWork.webhook_event_id, witnessReceipt.event_id)
    const settlementSignature = 'commerce_access.activation_settlement(public.governance_environment,uuid)'
    const { rows: [{ definition: originalSettlement }] } = await owner.execute<{ definition: string }>(sql`
      select pg_get_functiondef(${settlementSignature}::regprocedure) as definition`)
    const finalWitnessProbe = `
      CREATE OR REPLACE FUNCTION commerce_access.activation_settlement(
        bound_environment public.governance_environment, payment_id uuid
      ) RETURNS TABLE (event_ref text, evidence_digest bytea, verified_at timestamptz)
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fixture$
      DECLARE calls integer;
      BEGIN
        IF current_setting('commerce_fixture.final_witness_account', true) = (
          SELECT c.account_id::text FROM public.payments p JOIN public.checkouts c ON c.id = p.checkout_id
          WHERE p.id = activation_settlement.payment_id
        ) THEN
          calls := coalesce(nullif(current_setting('commerce_fixture.final_witness_calls', true), ''), '0')::integer;
          PERFORM set_config('commerce_fixture.final_witness_calls', (calls + 1)::text, true);
          IF calls > 0 THEN RETURN; END IF;
        END IF;
        RETURN QUERY
          SELECT event.provider_event_id, event.payload_digest, event.processed_at
          FROM public.payments payment
          CROSS JOIN LATERAL commerce_access.billing_original_capture(bound_environment, payment) event
          WHERE payment.id = activation_settlement.payment_id AND payment.status = 'settled';
      END
      $fixture$`
    await owner.execute(sql.raw(finalControlProbe))
    await owner.execute(sql.raw(finalWitnessProbe))
    try {
      await assert.rejects(commerce.transaction(async (tx) => {
        await tx.execute(sql`select set_config('commerce_fixture.final_witness_account',
          ${witnessCheckout.account}, true), set_config('commerce_fixture.final_witness_calls', '0', true),
          set_config('commerce_fixture.final_deny_account', ${witnessCheckout.account}, true),
          set_config('commerce_fixture.final_deny_calls', '0', true)`)
        await tx.execute(sql`select * from commerce_access.settle_verified_event(
          ${env}, ${merchantId}::uuid, ${witnessEvent}, null, ${witnessWork.attempt}::integer)`)
      }), (error) => pgCode(error) === '40001')
    } finally {
      await owner.execute(sql.raw(originalSettlement))
      await owner.execute(sql.raw(originalControls))
    }
    assert.deepEqual(await stored(witnessCheckout), { state: 'pending', payments: 0, grants: 0 })
    assert.deepEqual((await owner.execute(sql`select processing_state, attempts, payment_id from public.webhook_events
      where id = ${witnessReceipt.event_id}`)).rows,
    [{ processing_state: 'received', attempts: 0, payment_id: null }])
  })

  await t.test('the authorized start rechecks its time bounds after waiting for the merchant lock', async () => {
    const checkout = await admit()
    await allowActivation(checkout)
    // The approved D8 world: the generic start branch is removed, so the post-lock
    // fresh-clock recheck runs inside the authorized start command. The staged bound is
    // the caller-supplied operation deadline: the start queues on the merchant lock,
    // the deadline elapses while it waits, and the post-wait clock read denies start
    // (§5.1 checks the deadline, session expiry, frozen quote expiry and send cutoff
    // together after every wait; the frozen-expiry staging is covered by
    // commerce-billing-races.test.ts on the full chain).
    const deadlineMs = Date.now() + 500
    const releaseMerchant = latch()
    const merchantLocked = latch<number>()
    const holder = owner.transaction(async (tx) => {
      await tx.execute(sql`select id from public.payment_merchant_accounts where id = ${merchantId} for update`)
      const { rows: [{ pid }] } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
      merchantLocked.resolve(pid)
      await releaseMerchant.promise
    })
    const holderPid = await merchantLocked.promise
    const dispatchStarted = latch<number>()
    const dispatchTransaction = commerce.transaction(async (tx) => {
      const { rows: [{ pid }] } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
      dispatchStarted.resolve(pid)
      return startFor(tx, checkout, randomUUID(), deadlineMs)
    })
    const dispatchPid = await dispatchStarted.promise
    let result: Awaited<ReturnType<typeof startFor>> | undefined
    try {
      await waitForBlocker(dispatchPid, holderPid)
      await delay(700)
      releaseMerchant.resolve(undefined)
      result = await dispatchTransaction
    } finally {
      releaseMerchant.resolve(undefined)
      await Promise.allSettled([holder, dispatchTransaction])
    }
    assert.deepEqual(result, { outcome: 'checkout_unavailable', dispatch_state: null, merchant_account_id: null })
    assert.deepEqual((await owner.execute(sql`select dispatch_state from public.checkout_dispatch_state
      where checkout_id = ${checkout.id}`)).rows, [{ dispatch_state: 'not_dispatched' }])
  })

  await t.test('the authorized start serializes with merchant retirement in either lock order', async () => {
    const dispatchFirst = await admit()
    await allowActivation(dispatchFirst)
    const dispatchReady = latch<number>()
    const allowDispatchCommit = latch()
    const dispatchTransaction = commerce.transaction(async (tx) => {
      const result = await startFor(tx, dispatchFirst, randomUUID())
      const { rows: [{ pid }] } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
      dispatchReady.resolve(pid)
      await allowDispatchCommit.promise
      return { ...result, pid }
    })
    const dispatchPid = await dispatchReady.promise
    const retirementStarted = latch<number>()
    const retireAfterDispatch = owner.transaction(async (tx) => {
      const { rows: [{ pid }] } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
      retirementStarted.resolve(pid)
      await tx.execute(sql`update public.payment_merchant_accounts set state = 'retired' where id = ${merchantId}`)
    })
    const retirementPid = await retirementStarted.promise
    try {
      await waitForBlocker(retirementPid, dispatchPid)
    } finally {
      allowDispatchCommit.resolve(undefined)
    }
    assert.deepEqual(await dispatchTransaction,
      { outcome: 'recorded', dispatch_state: 'dispatch_started_uncertain', merchant_account_id: null, pid: dispatchPid })
    await retireAfterDispatch

    await owner.transaction(async (tx) => {
      await tx.execute(sql`alter table public.payment_merchant_accounts disable trigger commerce_guard_state`)
      await tx.execute(sql`update public.payment_merchant_accounts set state = 'active' where id = ${merchantId}`)
      await tx.execute(sql`alter table public.payment_merchant_accounts enable trigger commerce_guard_state`)
    })

    const retirementFirst = await admit()
    await allowActivation(retirementFirst)
    const allowRetirementCommit = latch()
    const retirementLocked = latch<number>()
    const retirementTransaction = owner.transaction(async (tx) => {
      const { rows: [{ pid }] } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
      await tx.execute(sql`update public.payment_merchant_accounts set state = 'retired' where id = ${merchantId}`)
      retirementLocked.resolve(pid)
      await allowRetirementCommit.promise
    })
    const retirementPid2 = await retirementLocked.promise
    const dispatchStarted = latch<number>()
    const deniedDispatch = commerce.transaction(async (tx) => {
      const { rows: [{ pid }] } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
      dispatchStarted.resolve(pid)
      return { result: await startFor(tx, retirementFirst, randomUUID()), pid }
    })
    const deniedPid = await dispatchStarted.promise
    try {
      await waitForBlocker(deniedPid, retirementPid2)
    } finally {
      allowRetirementCommit.resolve(undefined)
    }
    await retirementTransaction
    const denied = await deniedDispatch
    // The retired merchant breaks the frozen route chain before any write: the start
    // denies with the route-chain outcome and leaves the checkout untouched.
    assert.deepEqual(denied.result, { outcome: 'offer_unavailable', dispatch_state: null, merchant_account_id: null })
    assert.deepEqual((await owner.execute(sql`select dispatch_state from public.checkout_dispatch_state
      where checkout_id = ${retirementFirst.id}`)).rows, [{ dispatch_state: 'not_dispatched' }])
    assert.deepEqual(await stored(retirementFirst), { state: 'pending', payments: 0, grants: 0 })
  })
}
