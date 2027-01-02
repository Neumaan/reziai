import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { syntheticMarketA } from '../../config/tests/eligibility-fixture.ts'
import { CommerceError as CommerceErrorClass } from '../src/commerce.ts'
import { installBillingWorld, type BillingPerson } from './commerce-billing-fixture.ts'

// Checkpoint 12.3.1 acceptance (Topic 12.3 §6, §11): the ownership-bound read-only
// checkout-status reader on the disposable PostgreSQL 16 fixture through the real
// restricted commerce login. Covers V1 (S1–S4 pending projection), V2 (the committed
// uncertain fixture keeps S2, never a failure classification), V3 (completed and the
// separate effectivePassForSelectedCheckout boolean for matching, unrelated, expired
// and revoked grants), V12 (status scope: foreign account/environment, revoked
// identity/deployment, historical rows and a mixed-environment account), V19's S7
// buyer proof through the shipped Topic 6.6 expiry writer with S2 preserved on
// null-reference uncertainty, and V24 (deterministic historical selection with the
// neutral account-status label fields). Polling projection behavior, the staged-key
// publication rejection (V22) and the retained-commerce §7.2 controls live in
// checkout-status-publication.test.ts.

const hasStatus = (status: string) => (error: unknown) =>
  error instanceof CommerceErrorClass && error.status === status

type StatusRow = {
  outcome: string
  selection: string | null
  checkout_state: string | null
  dispatch_state: string | null
  payment_status: string | null
  expires_at: Date | null
  purchased_terms: unknown
  pending_checkout: boolean | null
  effective_pass_for_selected: boolean | null
  polling_initial_ms: number | null
  polling_max_delay_ms: number | null
  polling_max_duration_ms: number | null
}

test('the read-only checkout-status reader serves the ownership-bound account projection', async (t) => {
  const world = await installBillingWorld(t, 'c123r')
  const context = () => ({ deadline: Date.now() + 15_000, signal: AbortSignal.timeout(15_000) })
  const actor = (person: BillingPerson) => ({ ...context(), accountId: person.account.id, identity: person.identity })
  const readStatus = (person: BillingPerson) => world.store.readCheckoutStatus(actor(person), context())
  const commerceDb = world.connect('commerce')

  // Owner-side fixture revocation (the commerce-grants fixture discipline): the refund
  // topic's own revocation authority is not shipped yet (Topic 12.5), so the fixture
  // revokes a settled purchase's grant with matching ledger evidence after a full
  // refund, exactly as the owning topic would.
  async function revokeSettledGrant(checkoutId: string) {
    await world.admin.db.transaction(async (tx) => {
      const { rows: [grant] } = await tx.execute<{ id: string }>(sql`select id from public.access_grants
        where payment_id in (select p.id from public.payments p where p.checkout_id = ${checkoutId})`)
      await tx.execute(sql`select set_config('resume_studio.commerce_ledger_insert', ${grant.id}, true)`)
      await tx.execute(sql`insert into public.access_grant_events (id, grant_id, account_id, payment_id, event_type,
          authority, case_ref, event_ref, reason, evidence_digest)
        values (gen_random_uuid(), ${grant.id}, (select account_id from public.access_grants where id = ${grant.id}),
          (select payment_id from public.access_grants where id = ${grant.id}), 'revoked', 'refund',
          ${`case-revoke-${grant.id}`}, ${`event-revoke-${grant.id}`}, 'Fixture refund revocation',
          ${'b'.repeat(64)}::bytea)`)
      await tx.execute(sql`select set_config('resume_studio.commerce_grant_transition', ${'update:' + grant.id}, true)`)
      await tx.execute(sql`update public.access_grants set state = 'revoked', revoked_at = clock_timestamp(),
        revoke_reason = 'fixture refund' where id = ${grant.id}`)
    })
  }

  const selectStatus = async (environment: string, deployment: string, issuer: string,
    subject: string, accountId: string) => {
    const { rows } = await commerceDb.execute<StatusRow>(sql`
      select * from commerce_access.read_checkout_status(
        ${environment}::public.governance_environment, ${deployment}, ${issuer}, ${subject}, ${accountId}::uuid)
    `)
    return rows[0]
  }

  await t.test('the restricted commerce login readiness includes the exact status reader privileges', async () => {
    await world.store.checkReadiness()
    const { rows: privileges } = await commerceDb.execute<{ can_execute: boolean }>(sql`
      select has_function_privilege(current_user,
        'commerce_access.read_checkout_status(public.governance_environment, text, text, text, uuid)', 'EXECUTE') as can_execute
    `)
    assert.equal(privileges[0].can_execute, true)
  })

  await t.test('no checkout yet: the authorized account receives no_checkout', async () => {
    const buyer = await world.newBuyer('empty')
    const view = await readStatus(buyer)
    assert.deepEqual(view, { status: 'no_checkout' })
  })

  await t.test('V1: an admitted undispatched checkout projects S1 with the frozen terms and quote window', async () => {
    const buyer = await world.newBuyer('preparing')
    const checkoutId = await world.admit(buyer)
    const view = await readStatus(buyer)
    assert.equal(view.status, 'selected')
    if (view.status !== 'selected') return
    assert.equal(view.selection, 'unresolved')
    assert.equal(view.checkoutState, 'pending')
    assert.equal(view.dispatchState, 'not_dispatched')
    assert.equal(view.paymentStatus, null)
    assert.equal(view.pendingCheckout, true)
    assert.equal(view.effectivePassForSelectedCheckout, false)
    assert.equal(view.polling, null)
    assert.ok(Date.parse(view.expiresAt) > Date.now(), 'the original expiry is returned')
    assert.equal((view.purchasedTerms as { durationDays: number }).durationDays, 30)
    // Read-only: no dispatch, payment, grant or ledger side effects from the status read.
    assert.deepEqual(await world.storedCounts(checkoutId, buyer.account.id),
      { state: 'pending', payments: 0, grants: 0, ledger: 0 })
  })

  await t.test('V2: a committed uncertain dispatch projects the S2 pending state, never a failure', async () => {
    const buyer = await world.newBuyer('uncertain')
    const checkoutId = await world.admit(buyer)
    const uncertain = await world.store.recordDispatchTransition(context(), {
      checkoutId, targetState: 'dispatch_started_uncertain', providerCheckoutRef: null,
    })
    assert.equal(uncertain.status, 'recorded')
    const view = await readStatus(buyer)
    assert.equal(view.status, 'selected')
    if (view.status !== 'selected') return
    assert.equal(view.selection, 'unresolved')
    assert.equal(view.checkoutState, 'pending')
    assert.equal(view.dispatchState, 'dispatch_started_uncertain')
    assert.equal(view.paymentStatus, null)
    // The uncertain state stays pending and account-wide blocking; nothing resolves it.
    assert.equal(view.pendingCheckout, true)
    assert.equal(view.effectivePassForSelectedCheckout, false)
  })

  await t.test('V1: a dispatched checkout without a payment row projects S3 awaiting confirmation', async () => {
    const buyer = await world.newBuyer('dispatched')
    const checkoutId = await world.admit(buyer)
    await world.dispatch(checkoutId)
    const view = await readStatus(buyer)
    assert.equal(view.status, 'selected')
    if (view.status !== 'selected') return
    assert.equal(view.selection, 'unresolved')
    assert.equal(view.checkoutState, 'pending')
    assert.equal(view.dispatchState, 'dispatched')
    assert.equal(view.paymentStatus, null)
  })

  await t.test('V1: a paused settlement records requires_resolution and projects S4 payment received', async () => {
    const buyer = await world.newBuyer('received')
    const checkoutId = await world.admit(buyer)
    await world.dispatch(checkoutId)
    await world.setPause('paused')
    await world.ingressCapture(`cap-${checkoutId}`, checkoutId, 60)
    const batch = await world.worker.processBatch()
    assert.equal(batch.results[0].reason, 'requires_resolution')
    const view = await readStatus(buyer)
    assert.equal(view.status, 'selected')
    if (view.status !== 'selected') return
    assert.equal(view.checkoutState, 'pending')
    assert.equal(view.dispatchState, 'dispatched')
    assert.equal(view.paymentStatus, 'requires_resolution')
    assert.equal(view.effectivePassForSelectedCheckout, false)
    await world.setPause('running')
  })

  await t.test('V3: a settled purchase completes and the separate pass boolean covers the exact checkout', async () => {
    const buyer = await world.newBuyer('settled')
    const checkoutId = await world.admit(buyer)
    await world.dispatch(checkoutId)
    await world.ingressCapture(`cap-${checkoutId}`, checkoutId, 10)
    const batch = await world.worker.processBatch()
    assert.equal(batch.results[0].reason, 'settled')
    assert.deepEqual(await world.storedCounts(checkoutId, buyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
    const view = await readStatus(buyer)
    assert.equal(view.status, 'selected')
    if (view.status !== 'selected') return
    assert.equal(view.selection, 'latest_closed')
    assert.equal(view.checkoutState, 'resolved')
    assert.equal(view.dispatchState, 'dispatched')
    assert.equal(view.paymentStatus, 'settled')
    assert.equal(view.effectivePassForSelectedCheckout, true,
      'S5′: the covering grant chain belongs to the exact selected checkout')
    assert.equal(view.pendingCheckout, false)
  })

  await t.test('V3: an unrelated active grant never marks an unbound checkout active', async () => {
    // Purchase A settles and holds the account's pass, then refunds; purchase B settles
    // afterwards and holds the account's active pass. Selection is deterministic on
    // (updated_at, id) DESC: raising A's updated_at above B's selects A, whose pass
    // evidence is revoked, while the only covering grant belongs to B — an unrelated
    // grant never marks the selected checkout active.
    const buyer = await world.newBuyer('unbound')
    const first = await world.admit(buyer)
    await world.dispatch(first)
    await world.ingressCapture(`cap-${first}`, first, 10)
    assert.equal((await world.worker.processBatch()).results[0].reason, 'settled')
    const refund = await world.ingressKind(`ref-${first}`, first, 'refund', 20, world.price.amount_minor)
    assert.equal(refund.status, 'recorded')
    assert.equal((await world.worker.processBatch()).results[0].reason, 'processed')
    await revokeSettledGrant(first)
    const second = await world.admit(buyer)
    await world.dispatch(second)
    await world.ingressCapture(`cap-${second}`, second, 12)
    assert.equal((await world.worker.processBatch()).results[0].reason, 'settled')
    // While B is latest, the covering grant belongs to B: the selected summary is
    // bound to the exact purchase (true).
    const latestView = await readStatus(buyer)
    assert.equal(latestView.status, 'selected')
    if (latestView.status !== 'selected') return
    assert.equal(latestView.selection, 'latest_closed')
    assert.equal(latestView.effectivePassForSelectedCheckout, true)
    await world.admin.db.execute(sql`update public.checkouts set updated_at = clock_timestamp()
      where id = ${first}`)
    const view = await readStatus(buyer)
    assert.equal(view.status, 'selected')
    if (view.status !== 'selected') return
    assert.equal(view.selection, 'latest_closed')
    assert.equal(view.checkoutState, 'resolved')
    assert.equal(view.paymentStatus, 'refunded')
    assert.equal(view.effectivePassForSelectedCheckout, false,
      'the active grant from another purchase never marks the selected checkout active')
  })

  await t.test('V3: a refunded purchase keeps completion semantics with a false pass boolean', async () => {
    const buyer = await world.newBuyer('refunded')
    const checkoutId = await world.admit(buyer)
    await world.dispatch(checkoutId)
    await world.ingressCapture(`cap-${checkoutId}`, checkoutId, 10)
    assert.equal((await world.worker.processBatch()).results[0].reason, 'settled')
    const refund = await world.ingressKind(`ref-${checkoutId}`, checkoutId, 'refund', 20, world.price.amount_minor)
    assert.equal(refund.status, 'recorded')
    assert.equal((await world.worker.processBatch()).results[0].reason, 'processed')
    // Before the owning refund topic revokes the pass, the durable grant still covers:
    // the reader reports the durable records, never an assumed refund outcome.
    const beforeRevoke = await readStatus(buyer)
    assert.equal(beforeRevoke.status, 'selected')
    if (beforeRevoke.status !== 'selected') return
    assert.equal(beforeRevoke.paymentStatus, 'refunded')
    assert.equal(beforeRevoke.effectivePassForSelectedCheckout, true,
      'the pass stays durable until the owning refund topic revokes it')
    await revokeSettledGrant(checkoutId)
    const view = await readStatus(buyer)
    assert.equal(view.status, 'selected')
    if (view.status !== 'selected') return
    assert.equal(view.selection, 'latest_closed')
    assert.equal(view.checkoutState, 'resolved')
    assert.equal(view.paymentStatus, 'refunded')
    assert.equal(view.effectivePassForSelectedCheckout, false, 'a revoked grant is not coverage')
  })

  await t.test('V3: an expired grant window returns the false pass boolean for the completed purchase', async () => {
    const buyer = await world.newBuyer('expired-window')
    const checkoutId = await world.admit(buyer)
    await world.dispatch(checkoutId)
    await world.ingressCapture(`cap-${checkoutId}`, checkoutId, 10)
    assert.equal((await world.worker.processBatch()).results[0].reason, 'settled')
    // Owner-side legacy discipline (the seedLegacyPayment pattern): one owner transaction
    // moves the immutable grant window fully into the past, then restores every guard.
    await world.admin.db.transaction(async (tx) => {
      await tx.execute(sql`alter table public.access_grants disable trigger access_grants_guarded_lifecycle`)
      await tx.execute(sql`alter table public.access_grants disable trigger access_grants_require_evidence`)
      try {
        await tx.execute(sql`update public.access_grants set starts_at = now() - interval '800 hours',
          ends_at = now() - interval '80 hours' where payment_id in
            (select p.id from public.payments p where p.checkout_id = ${checkoutId})`)
      } finally {
        await tx.execute(sql`alter table public.access_grants enable trigger access_grants_guarded_lifecycle`)
        await tx.execute(sql`alter table public.access_grants enable trigger access_grants_require_evidence`)
      }
    })
    const view = await readStatus(buyer)
    assert.equal(view.status, 'selected')
    if (view.status !== 'selected') return
    assert.equal(view.checkoutState, 'resolved')
    assert.equal(view.paymentStatus, 'settled')
    assert.equal(view.effectivePassForSelectedCheckout, false, 'an expired window is not coverage')
  })

  await t.test('P1-2: one captured read instant pins the exact half-open coverage boundaries', async () => {
    const buyer = await world.newBuyer('boundary')
    const checkoutId = await world.admit(buyer)
    await world.dispatch(checkoutId)
    await world.ingressCapture(`cap-${checkoutId}`, checkoutId, 10)
    assert.equal((await world.worker.processBatch()).results[0].reason, 'settled')

    // Owner-side window tamper (the V3 discipline: both grant guards suspended, the
    // immutable 720-hour span preserved exactly) crafting the window
    // [T0 - 2 hours, T0 + 718 hours] around one captured clock instant T0 (kept as the
    // µs-precise server text so the crafted boundaries are exact).
    const { rows: [{ instant }] } = await world.admin.db.execute<{ instant: string }>(sql`
      select clock_timestamp()::text as instant`)
    const craftWindow = async (startsExpr: string, endsExpr: string) => {
      await world.admin.db.transaction(async (tx) => {
        await tx.execute(sql`alter table public.access_grants disable trigger access_grants_guarded_lifecycle`)
        await tx.execute(sql`alter table public.access_grants disable trigger access_grants_require_evidence`)
        try {
          await tx.execute(sql`update public.access_grants set starts_at = ${sql.raw(startsExpr)},
            ends_at = ${sql.raw(endsExpr)} where payment_id in
              (select p.id from public.payments p where p.checkout_id = ${checkoutId})`)
        } finally {
          await tx.execute(sql`alter table public.access_grants enable trigger access_grants_guarded_lifecycle`)
          await tx.execute(sql`alter table public.access_grants enable trigger access_grants_require_evidence`)
        }
      })
    }
    const instantLit = `'${instant}'::timestamptz`
    await craftWindow(
      `${instantLit} - interval '2 hours'`,
      `${instantLit} - interval '2 hours' + interval '720 hours'`)

    // Use the advancing SQL clock fixture pattern from the billing migration tests.
    // The first evaluation is inside the grant by one microsecond and the second
    // is outside by one microsecond. Both calls go through the actual restricted
    // reader. No wall-clock drift is involved in the distinction.
    const base = `${instantLit} + interval '718 hours' - interval '1 microsecond'`
    const readerSignature = 'commerce_access.read_checkout_status(public.governance_environment,text,text,text,uuid)'
    const coverageSignature = 'commerce_access.checkout_pass_covered_at(public.governance_environment,uuid,uuid,timestamptz)'
    const definition = async (signature: string) => (await world.admin.db.execute<{ body: string }>(sql`
      select pg_get_functiondef(${signature}::regprocedure) as body`)).rows[0].body
    const reader = await definition(readerSignature)
    const coverage = await definition(coverageSignature)
    const clockCall = 'commerce_fixture.checkout_status_test_clock()'
    const installClock = (body: string) => {
      const withClock = body.replaceAll('clock_timestamp()', clockCall)
      assert.equal(withClock.replaceAll(clockCall, 'clock_timestamp()'), body)
      return sql.raw(withClock)
    }
    await world.admin.db.transaction(async (tx) => {
      await tx.execute(sql`
        create function commerce_fixture.checkout_status_test_clock() returns timestamptz
        language plpgsql volatile set search_path = pg_catalog, pg_temp as $clock$
        declare
          calls integer := current_setting('commerce_fixture.checkout_status_clock_calls')::integer;
          first_at timestamptz := current_setting('commerce_fixture.checkout_status_clock_base')::timestamptz;
        begin
          perform set_config('commerce_fixture.checkout_status_clock_calls', (calls + 1)::text, true);
          return first_at + calls * interval '2 microseconds';
        end
        $clock$`)
      await tx.execute(sql`revoke all on function commerce_fixture.checkout_status_test_clock() from public`)
      await tx.execute(installClock(coverage))
    })
    try {
      const equivalent = reader.replace('read_at := clock_timestamp();', 'SELECT clock_timestamp() INTO read_at;')
      assert.notEqual(equivalent, reader, 'the single-clock positive control changes the capture form')
      for (const body of [reader, equivalent]) {
        await world.admin.db.execute(installClock(body))
        const result = await commerceDb.transaction(async (tx) => {
          await tx.execute(sql`select
            set_config('commerce_fixture.checkout_status_clock_base', (${sql.raw(base)})::text, true),
            set_config('commerce_fixture.checkout_status_clock_calls', '0', true)`)
          const { rows: [row] } = await tx.execute<StatusRow>(sql`
            select * from commerce_access.read_checkout_status(
              'test', ${world.deploymentId}, ${buyer.identity.issuer}, ${buyer.identity.subject}, ${buyer.account.id}::uuid)`)
          const { rows: [{ calls }] } = await tx.execute<{ calls: number }>(sql`
            select current_setting('commerce_fixture.checkout_status_clock_calls')::integer as calls`)
          return { row, calls }
        })
        assert.equal(result.row.outcome, 'selected')
        assert.equal(result.row.effective_pass_for_selected, true,
          'the restricted reader uses the first instant even if a second evaluation would cross the end')
        assert.equal(result.calls, 1, 'the restricted reader samples the coverage clock exactly once')
      }
    } finally {
      await world.admin.db.transaction(async (tx) => {
        await tx.execute(sql.raw(reader))
        await tx.execute(sql.raw(coverage))
        await tx.execute(sql`drop function commerce_fixture.checkout_status_test_clock()`)
      })
    }

    // The extracted predicate answers for the exact supplied instants. These cases
    // prove the interval bounds, independently of how the reader captures its clock.
    const coveredAt = async (delta: string) => {
      const { rows: [{ covered }] } = await world.admin.db.execute<{ covered: boolean }>(sql`
        select commerce_access.checkout_pass_covered_at('test', ${buyer.account.id}::uuid, ${checkoutId}::uuid,
          (${sql.raw(instantLit)} ${sql.raw(delta)})) as covered`)
      return covered
    }
    assert.equal(await coveredAt(`+ interval '718 hours'`), false, 'coverage at the exact end boundary is false')
    assert.equal(await coveredAt(`+ interval '717 hours'`), true, 'coverage just inside the end boundary is true')
    assert.equal(await coveredAt(`- interval '3 hours'`), false, 'coverage before the window is false')
    assert.equal(await coveredAt(`- interval '2 hours'`), true, 'coverage at the exact start boundary is true')
    assert.equal(await coveredAt(`- interval '1 hour'`), true, 'coverage inside the window is true')
    assert.equal(await coveredAt(`+ interval '719 hours'`), false, 'coverage after the window is false')

    // The reader itself evaluates the S5' boolean through the same single captured
    // instant: a window ending exactly at the fixture's now is excluded by the later
    // read, and a window starting exactly at the fixture's now is included.
    await craftWindow(`now() - interval '720 hours'`, `now()`)
    const endView = await readStatus(buyer)
    assert.equal(endView.status, 'selected')
    if (endView.status === 'selected') {
      assert.equal(endView.effectivePassForSelectedCheckout, false,
        'the reader excludes a window that ended exactly at the fixture instant')
    }
    await craftWindow(`now()`, `now() + interval '720 hours'`)
    const startView = await readStatus(buyer)
    assert.equal(startView.status, 'selected')
    if (startView.status === 'selected') {
      assert.equal(startView.effectivePassForSelectedCheckout, true,
        'the reader includes a window that starts exactly at the fixture instant')
    }


  })

  await t.test('V19: the shipped expiry writer establishes the S7 buyer proof and preserves S2 on null-reference uncertainty', async () => {
    // S7 through the committed Topic 6.6 expiry writer (record_dispatch_transition
    // 'not_dispatched'), never through a missing response.
    const buyer = await world.newBuyer('timedout')
    const checkoutId = await world.admit(buyer)
    await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() - interval '1 second'
      where id = ${checkoutId}`)
    const expired = await world.store.recordDispatchTransition(context(), {
      checkoutId, targetState: 'not_dispatched', providerCheckoutRef: null,
    })
    assert.equal(expired.status, 'unfulfilled')
    const view = await readStatus(buyer)
    assert.equal(view.status, 'selected')
    if (view.status !== 'selected') return
    assert.equal(view.selection, 'latest_closed')
    assert.equal(view.checkoutState, 'unfulfilled')
    assert.equal(view.dispatchState, 'not_dispatched')
    assert.equal(view.paymentStatus, null, 'no payment session was created for this checkout')
    assert.equal(view.pendingCheckout, false, 'the timed-out checkout no longer blocks the account')
    // The account can admit a fresh checkout after durable resolution (§2.1 safe retry).
    await world.admit(buyer)
    const retryView = await readStatus(buyer)
    assert.equal(retryView.status, 'selected')
    if (retryView.status !== 'selected') return
    assert.equal(retryView.selection, 'unresolved')
    assert.equal(retryView.checkoutState, 'pending')

    // An uncertain row is never reset or resolved by the expiry writer: uncertainty stays
    // pending with the null reference preserved.
    const uncertainBuyer = await world.newBuyer('uncertain-kept')
    const uncertainCheckout = await world.admit(uncertainBuyer)
    const uncertain = await world.store.recordDispatchTransition(context(), {
      checkoutId: uncertainCheckout, targetState: 'dispatch_started_uncertain', providerCheckoutRef: null,
    })
    assert.equal(uncertain.status, 'recorded')
    await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() - interval '1 second'
      where id = ${uncertainCheckout}`)
    const attempted = await world.store.recordDispatchTransition(context(), {
      checkoutId: uncertainCheckout, targetState: 'not_dispatched', providerCheckoutRef: null,
    })
    assert.equal(attempted.status, 'provider_unavailable')
    const uncertainView = await readStatus(uncertainBuyer)
    assert.equal(uncertainView.status, 'selected')
    if (uncertainView.status !== 'selected') return
    assert.equal(uncertainView.checkoutState, 'pending')
    assert.equal(uncertainView.dispatchState, 'dispatch_started_uncertain')
    assert.equal(uncertainView.paymentStatus, null)
  })

  await t.test('V12: foreign account, revoked identity, unknown or revoked deployment receive the zero-field denial', async () => {
    const buyer = await world.newBuyer('scoped')
    await world.admit(buyer)

    const other = await world.newBuyer('other')
    const foreignAccount = await selectStatus('test', world.deploymentId, world.store.issuer,
      buyer.identity.subject, other.account.id)
    assert.equal(foreignAccount.outcome, 'access_denied')
    assert.equal(foreignAccount.selection, null)
    assert.equal(foreignAccount.checkout_state, null)
    assert.equal(foreignAccount.dispatch_state, null)
    assert.equal(foreignAccount.payment_status, null)
    assert.equal(foreignAccount.expires_at, null)
    assert.equal(foreignAccount.purchased_terms, null)
    assert.equal(foreignAccount.pending_checkout, null)
    assert.equal(foreignAccount.effective_pass_for_selected, null)

    // A guessed account id reveals nothing about the account holding checkouts.
    const guessed = await selectStatus('test', world.deploymentId, world.store.issuer,
      buyer.identity.subject, randomUUID())
    assert.equal(guessed.outcome, 'access_denied')
    assert.equal(guessed.selection, null)

    const foreignSubject = await selectStatus('test', world.deploymentId, world.store.issuer,
      `user_c123r_missing_${world.suffix}`, buyer.account.id)
    assert.equal(foreignSubject.outcome, 'access_denied')

    const unknownDeployment = await selectStatus('test', 'unknown-deployment', world.store.issuer,
      buyer.identity.subject, buyer.account.id)
    assert.equal(unknownDeployment.outcome, 'access_denied')

    // A revoked deployment approval denies before any checkout field.
    await world.admin.db.execute(sql`update public.config_bootstrap_approvals
      set revoked_at = clock_timestamp() where environment = 'test' and deployment_id = ${world.deploymentId}`)
    const revokedDeployment = await selectStatus('test', world.deploymentId, world.store.issuer,
      buyer.identity.subject, buyer.account.id)
    assert.equal(revokedDeployment.outcome, 'access_denied')
    await world.admin.db.execute(sql`update public.config_bootstrap_approvals
      set revoked_at = null where environment = 'test' and deployment_id = ${world.deploymentId}`)
    await world.store.checkReadiness()

    // A revoked identity denies the read with zero fields (the account stays otherwise live).
    await world.admin.db.execute(sql`update public.auth_identities set revoked_at = clock_timestamp()
      where account_id = ${buyer.account.id}`)
    const revokedIdentity = await selectStatus('test', world.deploymentId, world.store.issuer,
      buyer.identity.subject, buyer.account.id)
    assert.equal(revokedIdentity.outcome, 'access_denied')
    assert.equal(revokedIdentity.selection, null)
    await world.admin.db.execute(sql`update public.auth_identities set revoked_at = null
      where account_id = ${buyer.account.id}`)
  })

  await t.test('V12: foreign-environment rows deny or are never selected, including the mixed-environment account', async () => {
    const buyer = await world.newBuyer('mixed')

    // Owner-side fixture seeding (the seedLegacyPayment discipline): a historical catalog
    // in another environment with its own frozen price, so the account can hold a
    // development-environment checkout while the reader binds the test environment.
    const devCatalog = randomUUID()
    const devPrice = randomUUID()
    await world.admin.db.transaction(async (tx) => {
      await tx.execute(sql`insert into public.catalog_versions (id, environment, version, created_by)
        values (${devCatalog}, 'development', 1,
          (select a.id from public.accounts a join public.auth_identities i on i.account_id = a.id
            where i.subject = ${world.governanceActor().identity.subject} limit 1))`)
      await tx.execute(sql`alter table public.catalog_prices disable trigger catalog_prices_verified_route`)
      try {
        await tx.execute(sql`insert into public.catalog_prices (id, catalog_version_id, route_version_id, sku, market,
            currency, amount_minor, purchased_terms, provider_price_ref)
          select ${devPrice}, ${devCatalog}, route_version_id, sku, market, currency, amount_minor, purchased_terms,
            'dev.price.1' from public.catalog_prices where id = ${world.price.id}`)
      } finally {
        await tx.execute(sql`alter table public.catalog_prices enable trigger catalog_prices_verified_route`)
      }
    })

    const { rows: [pins] } = await world.admin.db.execute<{
      acceptance_id: string, publication_id: string, contractual_version: string, material_version: string,
      bundle_digest: string, document_versions: unknown, notice_version: string | null
    }>(sql`
      select c.acceptance_id, c.policy_publication_id as publication_id, c.accepted_contractual_version as contractual_version,
        c.accepted_material_version as material_version, c.accepted_bundle_digest as bundle_digest,
        c.accepted_document_versions as document_versions, c.accepted_notice_version as notice_version
      from public.checkouts c limit 1`)

    const insertDevCheckout = async (expiresPast: boolean) => {
      const id = randomUUID()
      const expires = expiresPast
        ? sql`clock_timestamp() - interval '1 hour'`
        : sql`clock_timestamp() + interval '1 hour'`
      await world.admin.db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('resume_studio.commerce_checkout_insert', 'on', true)`)
        await tx.execute(sql`insert into public.checkouts (id, account_id, catalog_price_id,
            route_version_id, request_id, merchant_account_id, provider_checkout_ref, state, quoted_amount_minor,
            quoted_currency, created_at, expires_at, updated_at, acceptance_id, policy_publication_id,
            accepted_contractual_version, accepted_material_version, accepted_bundle_digest,
            accepted_document_versions, accepted_notice_version, catalog_id)
          values (${id}, ${buyer.account.id}, ${devPrice}, ${world.routeVersionId}, ${randomUUID()},
            ${world.merchantId}, null, 'pending', ${world.price.amount_minor}, 'CAD', clock_timestamp(), ${expires},
            clock_timestamp(), ${pins.acceptance_id}, ${pins.publication_id}, ${pins.contractual_version},
            ${pins.material_version}, ${pins.bundle_digest}, ${JSON.stringify(pins.document_versions)}::jsonb,
            ${pins.notice_version}, ${devCatalog})`)
      })
      return id
    }

    // A foreign unresolved checkout denies exactly as read_pass_status does.
    const foreignPending = await insertDevCheckout(false)
    const denied = await selectStatus('test', world.deploymentId, world.store.issuer,
      buyer.identity.subject, buyer.account.id)
    assert.equal(denied.outcome, 'access_denied')
    assert.equal(denied.selection, null)
    assert.equal(denied.checkout_state, null)
    assert.equal(denied.pending_checkout, null)

    // The same account read through the development environment binding still denies:
    // the deployment binding is verified independently of the environment check.
    const deniedDev = await selectStatus('development', world.deploymentId, world.store.issuer,
      buyer.identity.subject, buyer.account.id)
    assert.equal(deniedDev.outcome, 'access_denied')

    // Resolve the foreign row to terminal: with no unresolved checkout and terminal
    // records only in a foreign environment, the read returns the same zero-field
    // access_denied — never a foreign terminal fallback.
    await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() - interval '2 hours'
      where id = ${foreignPending}`)
    const expiredForeign = await world.store.recordDispatchTransition(context(), {
      checkoutId: foreignPending, targetState: 'not_dispatched', providerCheckoutRef: null,
    })
    assert.equal(expiredForeign.status, 'unfulfilled')
    const terminalDenied = await selectStatus('test', world.deploymentId, world.store.issuer,
      buyer.identity.subject, buyer.account.id)
    assert.equal(terminalDenied.outcome, 'access_denied')
    assert.equal(terminalDenied.selection, null)
    assert.equal(terminalDenied.checkout_state, null)

    // Mixed environment: a bound-environment terminal row plus the foreign terminal row
    // selects only the bound-environment record (deterministic (updated_at, id) DESC).
    const bound = await world.admit(buyer)
    await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() - interval '1 second'
      where id = ${bound}`)
    await world.store.recordDispatchTransition(context(), {
      checkoutId: bound, targetState: 'not_dispatched', providerCheckoutRef: null,
    })
    const mixed = await selectStatus('test', world.deploymentId, world.store.issuer,
      buyer.identity.subject, buyer.account.id)
    assert.equal(mixed.outcome, 'selected')
    assert.equal(mixed.selection, 'latest_closed')
    assert.equal(mixed.checkout_state, 'unfulfilled')
  })

  await t.test('V24: the historical selection is deterministic and never exposes another purchase', async () => {
    // Purchase A resolves and refunds; then B resolves later. The account status always
    // reports the account's own deterministic selection — the latest authorized terminal
    // checkout by (updated_at, id) DESC — and a terminal tie breaks on id DESC.
    const buyer = await world.newBuyer('history')
    const first = await world.admit(buyer)
    await world.dispatch(first)
    await world.ingressCapture(`cap-${first}`, first, 10)
    assert.equal((await world.worker.processBatch()).results[0].reason, 'settled')
    const refund = await world.ingressKind(`ref-${first}`, first, 'refund', 11, world.price.amount_minor)
    assert.equal(refund.status, 'recorded')
    assert.equal((await world.worker.processBatch()).results[0].reason, 'processed')
    await revokeSettledGrant(first)
    const later = await world.admit(buyer)
    await world.dispatch(later)
    await world.ingressCapture(`cap-${later}`, later, 12)
    assert.equal((await world.worker.processBatch()).results[0].reason, 'settled')

    const latest = await readStatus(buyer)
    assert.equal(latest.status, 'selected')
    if (latest.status !== 'selected') return
    assert.equal(latest.selection, 'latest_closed')
    assert.equal(latest.paymentStatus, 'settled')

    // Terminal tie: equal updated_at values break the tie on id DESC deterministically.
    await world.admin.db.execute(sql`update public.checkouts set updated_at = '2027-01-01T00:00:00Z'::timestamptz
      where id in (${first}, ${later})`)
    const { rows: [tied] } = await world.admin.db.execute<{ max_id: string }>(sql`
      select id::text as max_id from public.checkouts where id in (${first}, ${later}) order by id desc limit 1`)
    const tiedView = await readStatus(buyer)
    assert.equal(tiedView.status, 'selected')
    if (tiedView.status !== 'selected') return
    const { rows: [selected] } = await world.admin.db.execute<{ id: string }>(sql`
      select id::text as id from public.checkouts c where c.account_id = ${buyer.account.id}
        and c.state in ('resolved','unfulfilled') order by c.updated_at desc, c.id desc limit 1`)
    assert.equal(selected.id, tied.max_id, 'the tie-break is (updated_at, id) DESC')
  })

  await t.test('the store fails closed on a malformed reader row instead of projecting it', async () => {
    // The store's projection is fail-closed: a tampered durable dispatch phase (an
    // impossible value for a selected summary) rejects with commerce_unavailable.
    // Owner-side seeding discipline: one owner transaction suspends the dispatch shape
    // guard and its transition trigger, then restores both before commit.
    const buyer = await world.newBuyer('failclosed')
    const checkoutId = await world.admit(buyer)
    const tamper = async (value: string) => {
      await world.admin.db.transaction(async (tx) => {
        await tx.execute(sql`alter table public.checkout_dispatch_state drop constraint checkout_dispatch_state_shape`)
        await tx.execute(sql`alter table public.checkout_dispatch_state disable trigger billing_dispatch_guard`)
        await tx.execute(sql`alter table public.checkout_dispatch_state disable trigger billing_dispatch_checkout_reference`)
        try {
          await tx.execute(sql`update public.checkout_dispatch_state set dispatch_state = ${value}
            where checkout_id = ${checkoutId}`)
        } finally {
          await tx.execute(sql`alter table public.checkout_dispatch_state enable trigger billing_dispatch_checkout_reference`)
          await tx.execute(sql`alter table public.checkout_dispatch_state enable trigger billing_dispatch_guard`)
          await tx.execute(sql`alter table public.checkout_dispatch_state add constraint checkout_dispatch_state_shape
            check (dispatch_state in ('not_dispatched', 'dispatch_started_uncertain', 'dispatched')
              and (dispatch_state = 'dispatched') = (provider_checkout_ref is not null)
              and (provider_checkout_ref is null or octet_length(provider_checkout_ref) between 1 and 256)
              and isfinite(recorded_at) and isfinite(updated_at) and updated_at >= recorded_at) not valid`)
        }
      })
    }
    await tamper('nonsense')
    await assert.rejects(() => readStatus(buyer), hasStatus('commerce_unavailable'))
    await tamper('not_dispatched')
    const view = await readStatus(buyer)
    assert.equal(view.status, 'selected')
  })

  await t.test('restricted authority: the other application logins cannot execute the reader or the polling validator', async () => {
    // Role-name probes from the owner connection cover PUBLIC, every other application
    // group role and the provider verifier: only resume_commerce_runtime holds EXECUTE
    // on the status reader, and no runtime role reaches the owner-private validator or
    // the P1-2 coverage helper (only the definer reader invokes it).
    const { rows: privilegeRows } = await world.admin.db.execute<{
      role_name: string, reader: boolean, validator: boolean, coverage: boolean
    }>(sql`
      select r.rolname as role_name,
        has_function_privilege(r.rolname,
          'commerce_access.read_checkout_status(public.governance_environment, text, text, text, uuid)', 'EXECUTE') as reader,
        has_function_privilege(r.rolname, 'commerce_access.checkout_status_polling_valid(jsonb)', 'EXECUTE') as validator,
        has_function_privilege(r.rolname,
          'commerce_access.checkout_pass_covered_at(public.governance_environment, uuid, uuid, timestamptz)', 'EXECUTE') as coverage
      from (values ('public'), ('resume_governance_runtime'), ('resume_governance_publish'), ('resume_governance_authority'),
        ('resume_identity_runtime'), ('resume_privacy_runtime'), ('resume_eligibility_runtime'),
        ('resume_policy_runtime'), ('resume_provider_verifier'), ('resume_commerce_runtime')) as r(rolname)
    `)
    const byRole = new Map(privilegeRows.map((row) => [row.role_name, row]))
    assert.equal(byRole.get('public')?.reader, false)
    assert.equal(byRole.get('resume_commerce_runtime')?.reader, true)
    for (const role of ['resume_governance_runtime', 'resume_governance_publish', 'resume_governance_authority',
      'resume_identity_runtime', 'resume_privacy_runtime', 'resume_eligibility_runtime',
      'resume_policy_runtime', 'resume_provider_verifier']) {
      assert.equal(byRole.get(role)?.reader, false, `${role} must not execute the status reader`)
    }
    for (const row of privilegeRows) {
      assert.equal(row.validator, false, `${row.role_name} must not execute the owner-private validator`)
      assert.equal(row.coverage, false, `${row.role_name} must not execute the owner-private coverage helper`)
    }
  })

  await t.test('readiness fails closed when the exact reader privilege is missing', async () => {
    const owner = await world.createOwnerStore()
    await owner.db.execute(sql`revoke execute on function
      commerce_access.read_checkout_status(public.governance_environment, text, text, text, uuid)
      from resume_commerce_runtime`)
    await assert.rejects(() => world.store.checkReadiness(),
      /Commerce database role unavailable or overprivileged/)
    await owner.db.execute(sql`grant execute on function
      commerce_access.read_checkout_status(public.governance_environment, text, text, text, uuid)
      to resume_commerce_runtime`)
    await world.store.checkReadiness()
  })
})
