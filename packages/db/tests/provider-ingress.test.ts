import { provisionDodoBinding } from './provider-fixture.ts'
import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { verifyDodoWebhook } from '../src/dodo-webhook.ts'
import { dodoWebhookEvidence } from '../src/dodo-vocabulary.ts'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { sql, type SQL } from 'drizzle-orm'
import { holdBillingTransaction } from './commerce-billing-locks.ts'
import { installBillingWorld, type BillingWorld } from './commerce-billing-fixture.ts'
import { checkDodoVerifierReadiness } from '../src/dodo-verifier-readiness.ts'
import { providerOperationCeilings } from '@resume-studio/config/provider-operations'

type Db = BillingWorld['admin']['db']
type Executor = Pick<Db, 'execute'>
type Receipt = { outcome: string; event_id: string | null; conflict_id: string | null; observation_id: string | null }
const denied = (outcome: string) => ({ outcome, event_id: null, conflict_id: null, observation_id: null })
const utc = (time = Date.now()) => new Date(time).toISOString().replace('Z', '000Z')

async function one<T extends Record<string, unknown>>(db: Executor, query: SQL) {
  const { rows } = await db.execute<T>(query)
  assert.equal(rows.length, 1)
  return rows[0]
}

async function record(db: Executor, scope: { merchantId: string; publicationId: string }, proof: object) {
  return one<Receipt>(db, sql`select * from commerce_access.record_dodo_evidence(
    ${scope.merchantId}::uuid, ${scope.publicationId}::uuid, ${JSON.stringify(proof)}::jsonb)`)
}

function code(error: unknown): string | undefined {
  if (error instanceof Error) return (error as Error & { code?: string }).code ?? code(error.cause)
}

function webhook(world: BillingWorld, changes: Record<string, unknown> = {}) {
  return {
    source: 'webhook', business_ref: world.businessRef, binding_generation: '1', key_generation: '1',
    provider_type: 'payment.succeeded', transaction_ref: `pay_${randomUUID()}`, occurred_at: utc(),
    payload_digest: world.digestHex(String(randomUUID())), webhook_id: `evt_${randomUUID()}`, delivery_time: utc(),
    matched_slot_refs: ['fixture.current'], disposition: 'observed', reason: 'unsupported_tax',
    observed_facts: { tax_evidence: 'missing', total_minor: '1000', currency: 'CAD' }, ...changes,
  }
}

async function installProviderWorld(t: Parameters<typeof installBillingWorld>[0], prefix: string, check = true) {
  const world = await installBillingWorld(t, prefix, { providerPolicy: true })
  if (check) await world.store.checkReadiness()
  await world.admin.db.execute(sql`
    insert into commerce_access.provider_webhook_keysets (environment,merchant_account_id,generation,current_slot_ref)
    values ('test',${world.merchantId},1,'fixture.current')
  `)
  return { world, verifier: await world.openVerifier(), scope: {
    merchantId: world.merchantId, publicationId: (await world.currentPublication()).id,
  } }
}

async function rotate(db: Executor, merchant: string, rotation = utc(Date.now() - 1000)) {
  await db.execute(sql`select id from public.payment_merchant_accounts where id = ${merchant} for update`)
  await db.execute(sql`update commerce_access.provider_webhook_keysets
    set generation = generation + 1, current_slot_ref = 'fixture.new', previous_slot_ref = 'fixture.current',
      rotated_at = ${rotation}::timestamptz where merchant_account_id = ${merchant}`)
}

function latch() {
  let release!: () => void
  return { read: new Promise<void>((resolve) => { release = resolve }), release }
}

async function pid(db: Executor) {
  return (await one<{ pid: number }>(db, sql`select pg_backend_pid() AS pid`)).pid
}

async function blockedBy(monitor: Executor, waiter: number, blocker: number) {
  const deadline = Date.now() + 3000
  do {
    const snapshot = await one<{ blockers: number[] }>(monitor, sql`select pg_blocking_pids(${waiter}) AS blockers`)
    if (snapshot.blockers.length) {
      assert.deepEqual(snapshot.blockers, [blocker])
      return
    }
    await delay(10)
  } while (Date.now() < deadline)
  assert.fail(`Expected backend ${waiter} to wait on ${blocker}`)
}

test('0017 isolates login/deployment authority and appends non-financial evidence by immutable source identity', async (t) => {
  const { world, verifier, scope } = await installProviderWorld(t, 'dodo', false)
  const { db } = world.admin
  const ordinary = world.connect('commerce')
  const proof = webhook(world)
  const forOtherDeployment = await world.openVerifier('test', 'foreign.fixture')
  const forOtherEnvironment = await world.openVerifier('development')
  await assert.rejects(record(ordinary, scope, proof), (error) => code(error) === '42501',
    'ordinary login cannot invoke the verifier writer')
  await checkDodoVerifierReadiness(verifier, { environment: 'test', deploymentId: world.deploymentId })
  await assert.rejects(checkDodoVerifierReadiness(ordinary, { environment: 'test', deploymentId: world.deploymentId }),
    /Provider verifier database role unavailable/)
  await assert.rejects(checkDodoVerifierReadiness(verifier, { environment: 'test', deploymentId: 'foreign.fixture' }),
    /Provider verifier scope or policy unavailable/)
  const candidates = await verifier.execute(sql`select * from commerce_access.read_dodo_verifier_candidates()`)
  assert.equal(candidates.rows.length, 1)
  assert.deepEqual({
    deployment: candidates.rows[0].deployment_id, merchant: candidates.rows[0].merchant_account_id,
    generation: candidates.rows[0].key_generation, policy: candidates.rows[0].provider_operations,
  }, { deployment: world.deploymentId, merchant: world.merchantId, generation: '1', policy: providerOperationCeilings })
  for (const foreign of [forOtherDeployment, forOtherEnvironment]) {
    assert.deepEqual((await foreign.execute(sql`select * from commerce_access.read_dodo_verifier_candidates()`)).rows, [])
    assert.deepEqual(await record(foreign, scope, proof), denied('access_denied'),
      'foreign deployment or environment must not create verified evidence')
  }
  await world.store.checkReadiness()
  for (const deniedWrite of [
    () => record(world.governanceDb, scope, proof),
    () => record(world.connect('identity'), scope, proof),
    () => record(world.connect('privacy'), scope, proof),
    () => record(world.connect('policy'), scope, proof),
    () => record(world.connect('eligibility'), scope, proof),
    () => ordinary.execute(sql`set role resume_provider_verifier`),
    () => verifier.execute(sql`select * from public.webhook_events`),
    () => verifier.execute(sql`select * from commerce_access.provider_merchant_bindings`),
    () => verifier.execute(sql`select * from commerce_access.read_billing_obligations('test', 1)`),
    () => verifier.execute(sql`select * from commerce_access.record_verified_event('test',null,null,null,null,null,null,null)`),
    () => verifier.execute(sql`select * from commerce_access.dodo_scope()`),
    () => verifier.execute(sql`select * from commerce_access.record_dodo_evidence_0017(null,null,null)`),
    () => verifier.execute(sql`select * from commerce_access.read_dodo_invocation_target_0017(null,null)`),
    () => verifier.execute(sql`select * from commerce_access.dodo_comparison_session(null,null,null)`),
  ]) await assert.rejects(deniedWrite, (error) => code(error) === '42501')
  assert.deepEqual(await record(verifier, scope, { ...proof, guessed_authority: true }), denied('invalid_request'))
  assert.deepEqual(await record(verifier, scope, { ...proof, business_ref: 'foreign' }), denied('access_denied'))
  assert.deepEqual(await record(verifier, { ...scope, publicationId: randomUUID() }, proof), denied('binding_changed'))

  const observation = await record(verifier, scope, proof)
  assert.equal(observation.outcome, 'evidence_only')
  assert.equal(observation.event_id, null)
  assert.equal(await one(db, sql`select count(*)::int AS count from public.webhook_events`).then((r) => r.count), 0)
  assert.deepEqual(await record(verifier, scope, proof), observation)
  const changed = { ...proof, payload_digest: world.digestHex('different body') }
  const conflict = await record(verifier, scope, changed)
  assert.equal(conflict.outcome, 'evidence_only')
  assert.notEqual(conflict.observation_id, observation.observation_id)
  assert.deepEqual(await record(verifier, scope, changed), conflict)
  assert.deepEqual(await one(db, sql`
    select reason, original_observation_id from commerce_access.provider_ingress_observations where id = ${conflict.observation_id}
  `), { reason: 'identity_conflict', original_observation_id: observation.observation_id })
  await assert.rejects(db.execute(sql`delete from commerce_access.provider_ingress_observations`), (error) => code(error) === '23514')
  const compared = await world.store.readLedgerComparison(world.actor(), new Date(Date.now() - 60_000))
  assert.equal(compared.length, 2)
  assert.ok(compared.every((row) => row.eventType === 'provider.observation' && row.paymentId === null))
  assert.deepEqual(await world.store.readBillingObligations(world.actor(), 20), [])
  assert.deepEqual(await world.claim(), [])
  const target = await one(verifier, sql`select * from commerce_access.read_dodo_invocation_target(
    'reconcile_observation',${observation.observation_id}::uuid)`)
  assert.equal(target.provider_transaction_ref, proof.transaction_ref)
  assert.equal(target.provider_checkout_ref, null)
  for (const invalid of [forOtherDeployment, forOtherEnvironment]) {
    assert.deepEqual((await invalid.execute(sql`select * from commerce_access.read_dodo_invocation_target(
      'reconcile_observation',${observation.observation_id}::uuid)`)).rows, [])
  }
  await world.publishPresentationChange()
  assert.deepEqual(await record(verifier, scope, proof), denied('binding_changed'))
  const updated = (await world.currentPublication()).id
  assert.notEqual(updated, scope.publicationId)
  assert.deepEqual(await record(verifier, { ...scope, publicationId: updated }, proof), observation)
  await world.rollbackPublication({ id: scope.publicationId, version: 2 })
  const rollback = (await world.currentPublication()).id
  assert.notEqual(rollback, scope.publicationId)
  assert.notEqual(rollback, updated)
  assert.deepEqual(await record(verifier, { ...scope, publicationId: updated }, proof), denied('binding_changed'))
  assert.deepEqual(await record(verifier, { ...scope, publicationId: rollback }, proof), observation)
})

test('0017 projects only committed pinned checkout evidence and preserves zero-tax authority on the existing billing path', async (t) => {
  const { world, verifier, scope } = await installProviderWorld(t, 'dodp')
  const buyer = await world.newBuyer('providerbuyer')
  await world.attest(buyer)
  await world.accept(buyer)
  const checkout = await world.admit(buyer)
  const prepare = await one(verifier, sql`select * from commerce_access.read_dodo_invocation_target('checkout_prepare',${checkout})`)
  assert.deepEqual({
    kind: prepare.kind, priceId: prepare.catalog_price_id, routeId: prepare.route_version_id,
    amount: prepare.amount_minor, currency: prepare.currency, product: prepare.provider_product_ref,
    merchant: prepare.merchant_account_id, session: prepare.provider_checkout_ref, pub: prepare.publication_id,
  }, { kind: 'checkout_prepare', priceId: world.price.id, routeId: world.routeVersionId, amount: '1000',
    currency: 'CAD', product: 'fixture_price_1', merchant: world.merchantId, session: null, pub: scope.publicationId })
  const beforeDispatch = sql`select * from commerce_access.read_dodo_invocation_target('reconcile_checkout',${checkout})`
  assert.deepEqual((await verifier.execute(beforeDispatch)).rows, [])
  await world.admin.db.execute(sql`update public.identity_qualifications q
    set evidence = jsonb_set(evidence,'{status}','"revoked"'::jsonb)
    where q.environment = 'test' and q.deployment_id = ${world.deploymentId}
      and q.evidence->>'routeVersionId' = ${world.routeVersionId}`)
  assert.deepEqual((await verifier.execute(sql`select * from commerce_access.read_dodo_invocation_target(
    'checkout_prepare',${checkout})`)).rows, [], 'current route qualification is required before preparing a payable session')
  await world.dispatch(checkout)
  const projected = await one(verifier, beforeDispatch)
  assert.equal(projected.provider_checkout_ref, world.dispatchRef(checkout))
  assert.equal(projected.catalog_price_id, null)
  const version = utc()
  const transactionRef = `pay_${randomUUID()}`
  const checkoutRef = world.dispatchRef(checkout)
  const raw = Buffer.from(JSON.stringify({
    type: 'payment.succeeded', business_id: world.businessRef, timestamp: version,
    data: { payload_type: 'Payment', payment_id: transactionRef, status: 'succeeded', total_amount: 1000, tax: 0,
      currency: 'CAD', checkout_session_id: checkoutRef, created_at: version, updated_at: version },
  }))
  const key = Buffer.from('checkpoint 240 disposable webhook signing key')
  const timestamp = String(Math.floor(Date.now() / 1000))
  const id = `evt_${randomUUID()}`
  const signature = createHmac('sha256', key).update(`${id}.${timestamp}.`).update(raw).digest('base64')
  const verified = verifyDodoWebhook([
    ['webhook-id', id], ['webhook-timestamp', timestamp], ['webhook-signature', `v1,${signature}`],
  ], raw, [{
    merchantAccountId: world.merchantId, businessRef: world.businessRef, bindingGeneration: '1',
    keyGeneration: '1', current: { ref: 'fixture.current', secret: `whsec_${key.toString('base64')}` },
  }], Date.now())
  assert.equal(verified.status, 'verified')
  const normalized = dodoWebhookEvidence(verified.delivery, {
    transactionRef, checkoutRef, businessRef: world.businessRef, comparableVersion: version, chargeTaxSemantics: 'qualified',
  })
  assert.equal(normalized.status, 'ready_to_record')
  const { evidence } = normalized
  await assert.rejects(record(world.connect('commerce'), scope, evidence), (error) => code(error) === '42501')
  assert.deepEqual(await world.claim(), [])
  const written = await record(verifier, scope, evidence)
  assert.equal(written.outcome, 'recorded')
  assert.deepEqual(await record(verifier, scope, evidence), { ...written, outcome: 'duplicate' })
  const variant = await record(verifier, scope, { ...evidence, payload_digest: world.digestHex('different transport') })
  assert.equal(variant.outcome, 'conflict')
  assert.equal(variant.event_id, written.event_id)
  assert.ok(variant.conflict_id)
  const claimed = await world.claim()
  assert.deepEqual(claimed.map((row) => row.webhookEventId), [written.event_id])
  assert.equal((await world.lookup(world.store, claimed[0])).outcome, 'ready')
  assert.equal((await world.paymentRow(checkout)), undefined, 'receipt alone never grants settlement')
})

test('0017 retains current authority locks through commit and rechecks rotation after an actual lock wait', async (t) => {
  const { world, verifier, scope } = await installProviderWorld(t, 'dodr')
  const owner = world.connectOwner(1)
  const monitor = world.admin.db
  // Rotation first. Force a stale attempt to wait on the actual merchant lock.
  const rotation = await holdBillingTransaction(owner, (tx) => rotate(tx, world.merchantId))
  const proof = webhook(world)
  const vpid = await pid(verifier)
  const stale = record(verifier, scope, proof)
  try { await blockedBy(monitor, vpid, rotation.pid) } finally { await rotation.release() }
  assert.deepEqual(await stale, denied('binding_changed'), 'verification before rotation cannot authorize a write after rotation')
  const oldStillLive = { ...proof, key_generation: '2' }
  assert.equal((await record(verifier, scope, oldStillLive)).outcome, 'evidence_only')

  // Recording first. Retirement takes the same merchant lock as provisioning.
  const evidence = { ...webhook(world), key_generation: '2', matched_slot_refs: ['fixture.new'] }
  const recording = await holdBillingTransaction(verifier, (tx) => record(tx, scope, evidence))
  const started = latch()
  let ownerPid = 0
  const retiring = owner.transaction(async (tx) => {
    ownerPid = await pid(tx)
    started.release()
    await tx.execute(sql`select id from public.payment_merchant_accounts where id = ${world.merchantId} for update`)
    await tx.execute(sql`update public.payment_merchant_accounts set state = 'retired' where id = ${world.merchantId}`)
  })
  try {
    // The first assertion stays inside the cleanup guard so an assertion failure
    // still releases both held transactions (P2-1 fixture cleanup).
    assert.equal(recording.result.outcome, 'evidence_only')
    await Promise.race([started.read, retiring])
    await blockedBy(monitor, ownerPid, recording.pid)
  } finally {
    await recording.release()
    await retiring
  }
  assert.deepEqual(await record(verifier, scope, evidence), denied('access_denied'))
  assert.deepEqual((await verifier.execute(sql`select * from commerce_access.read_dodo_verifier_candidates()`)).rows, [])
  assert.equal((await one(monitor, sql`select count(*)::int AS count from commerce_access.provider_ingress_observations`)).count, 2)
})

test('0017 serializes dispute versions across authenticated sources in both commit orders', async (t) => {
  const { world, verifier, scope } = await installProviderWorld(t, 'dodd')
  const other = await world.openVerifier()
  const observe = world.admin.db
  for (const firstSource of ['webhook','reconciliation'] as const) {
    const ref = `pay_${randomUUID()}`
    const buyer = await world.newBuyer(firstSource)
    const checkout = await world.admit(buyer)
    await world.dispatch(checkout)
    assert.equal((await world.ingressCapture(randomUUID(), checkout, 0, {}, undefined, ref)).status, 'recorded')
    assert.equal((await world.worker.processBatch()).results[0]?.reason, 'settled')
    const caseRef = `case_${randomUUID()}`
    const version = utc(Date.now() - 1000)
    const base = webhook(world, { transaction_ref: ref })
    assert.equal((await record(verifier, scope, base)).outcome, 'evidence_only')
    const input = (source: 'webhook' | 'reconciliation', outcome: 'won' | 'lost') => {
      const eventType = `dispute.${outcome}`
      const details = {
        provider_type: eventType, disposition: 'ready', event_type: eventType, verified_version: version,
        event_fields: { case_ref: caseRef, provider_updated_at: version },
        dispute_proof: {
          case_ref: caseRef, outcome, stage: 'dispute', total_minor: '1000', currency: 'CAD',
          disputed_amount_minor: '1000', disputed_currency: 'CAD',
        },
      }
      const { reason: _reason, observed_facts: _facts, ...signed } = webhook(world, { transaction_ref: ref })
      if (source === 'webhook') return { ...signed, ...details }
      return {
        source, ...details, business_ref: world.businessRef, transaction_ref: ref, binding_generation: '1',
        occurred_at: version, payload_digest: world.digestHex(`${ref}/${outcome}`), lookup_kind: 'reconcile_observation',
        lookup_ref: ref, comparison_checkout_ref: world.dispatchRef(checkout), case_ref: caseRef, observed_state: outcome, api_credential_ref: 'key.1',
      }
    }
    const conflictingSource = firstSource === 'webhook' ? 'reconciliation' : 'webhook'
    const conflicting = input(conflictingSource, 'lost')
    const waiter = await pid(other)
    const holder = await holdBillingTransaction(verifier, (tx) => record(tx, scope, input(firstSource, 'won')))
    const pending = record(other, scope, conflicting)
    try {
      assert.equal(holder.result.outcome, 'recorded')
      await blockedBy(observe, waiter, holder.pid)
    } finally { await holder.release() }
    const losingVariant = await pending
    assert.equal(losingVariant.outcome, 'evidence_only', 'a conflicting dispute version stays evidence-only')
    assert.equal(losingVariant.event_id, null, 'a conflicting dispute version never enqueues work')
    assert.deepEqual(await record(other, scope, conflicting), losingVariant)
    assert.equal((await one(observe, sql`select reason,canonical_dispute_event_id
      from commerce_access.provider_ingress_observations where id = ${losingVariant.observation_id}`)).reason,
      'dispute_version_conflict', 'only the canonical dispute version can enqueue work')
    assert.equal((await one(observe, sql`select canonical_dispute_event_id
      from commerce_access.provider_ingress_observations where id = ${losingVariant.observation_id}`)).canonical_dispute_event_id,
      holder.result.event_id)
    const equivalent = await record(other, scope, input(conflictingSource, 'won'))
    assert.equal(equivalent.outcome, 'evidence_only')
    assert.equal((await one(observe, sql`select reason from commerce_access.provider_ingress_observations
      where id = ${equivalent.observation_id}`)).reason, 'equivalent_dispute_version')
    assert.deepEqual((await observe.execute(sql`select e.event_type from public.webhook_events e
      join public.billing_outbox_events q on q.webhook_event_id = e.id
      where e.provider_transaction_ref = ${ref} and e.event_type like 'dispute.%'`)).rows,
    [{ event_type: 'dispute.won' }])
    assert.equal((await world.worker.processBatch()).results[0]?.status, 'deferred')
  }
})

test('0017 preserves populated 0016 receipts, ledgers and obligations and does not backfill dispute authority', async (t) => {
  const world = await installBillingWorld(t, 'dodu', { providerPolicy: true, beforeProviderIngress: true })
  const { db } = world.admin
  await assert.rejects(world.store.checkReadiness(), /Commerce provider database boundary unavailable/)
  const buyer = await world.newBuyer('historicalprovider')
  await world.attest(buyer)
  await world.accept(buyer)
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  const ref = `prior_${randomUUID()}`
  // The new loss must be otherwise applicable to discriminate the historical
  // case-version guard from the separate no-canonical-capture denial.
  assert.equal((await world.ingressCapture('fixture-historical-capture', checkout, 0, {}, undefined, ref)).status, 'recorded')
  assert.equal((await world.worker.processBatch()).results[0]?.reason, 'settled')
  const caseRef = `case_${randomUUID()}`
  const old = await world.ingressKind('fixture-historical-won', checkout, 'won', 10, undefined, undefined, ref, caseRef)
  assert.equal(old.status, 'recorded')
  // Checkpoint 12.3.2 adds the quote-publication pin and the start tuple; the
  // upgrade invariant compares the pre-0020 columns, so the added keys are
  // projected away on both sides of the upgrade.
  const stored = () => one(db, sql`select
    (select jsonb_agg(to_jsonb(e) order by e.id) from public.webhook_events e) AS receipts,
    (select jsonb_agg(to_jsonb(f) order by f.webhook_event_id) from public.billing_event_facts f) AS facts,
    (select jsonb_agg(to_jsonb(q) order by q.webhook_event_id) from public.billing_outbox_events q) AS queue,
    (select jsonb_agg(to_jsonb(q) order by q.id) from public.outbox_events q) AS configuration_queue,
    (select jsonb_agg(to_jsonb(c) - 'quote_publication_id' order by c.id) from public.checkouts c) AS checkouts,
    (select jsonb_agg(to_jsonb(p) order by p.id) from public.payments p) AS payments,
    (select jsonb_agg(to_jsonb(g) order by g.id) from public.access_grants g) AS grants,
    (select jsonb_agg(to_jsonb(sp) order by sp.payment_id) from public.billing_settlement_provenance sp) AS provenance,
    (select jsonb_agg(to_jsonb(d) - 'start_invocation_id' - 'start_at' - 'plan_digest' - 'actor_identity_id'
       - 'bound_deployment' - 'start_publication_id' - 'identity_policy_version' - 'acceptance_evidence_id'
       - 'session_expires_at_ms' - 'deadline_ms' - 'send_by' order by d.checkout_id) from public.checkout_dispatch_state d) AS dispatch`)
  const before = await stored()
  await world.upgradeProviderIngress()
  await world.upgradeProviderIngress()
  assert.deepEqual(await stored(), before, '0017 must not manufacture financial or deployment authority from prior rows')
  await assert.rejects(world.store.checkReadiness())
  await provisionDodoBinding(db, world.deploymentId, world.merchantId)
  await world.store.checkReadiness()
  await db.execute(sql`insert into commerce_access.provider_webhook_keysets
    (environment,merchant_account_id,generation,current_slot_ref) values ('test',${world.merchantId},1,'fixture.current')`)
  const verifier = await world.openVerifier()
  const scope = { merchantId: world.merchantId, publicationId: (await world.currentPublication()).id }
  const { reason: _reason, observed_facts: _facts, ...proof } = webhook(world, { transaction_ref: ref })
  const version = world.atMinute(10)
  const contradictory = await record(verifier, scope, {
    ...proof, provider_type: 'dispute.lost', disposition: 'ready', event_type: 'dispute.lost', verified_version: version,
    event_fields: { case_ref: caseRef, provider_updated_at: version },
    dispute_proof: { case_ref: caseRef, outcome: 'lost', stage: 'dispute',
      total_minor: '1000', currency: 'CAD', disputed_amount_minor: '1000', disputed_currency: 'CAD' },
  })
  assert.equal(contradictory.outcome, 'evidence_only')
  assert.deepEqual(await one(db, sql`select reason,canonical_dispute_event_id
    from commerce_access.provider_ingress_observations where id = ${contradictory.observation_id}`),
  { reason: 'dispute_version_conflict', canonical_dispute_event_id: old.eventId })
  assert.deepEqual(await stored(), before)
  assert.deepEqual((await db.execute(sql`select * from commerce_access.provider_dispute_versions`)).rows, [])
})

test('0017 does not project a staged observation or allow a second receipt command in its transaction', async (t) => {
  const { world, verifier, scope } = await installProviderWorld(t, 'dodc')
  const proof = webhook(world)
  let uncommitted: string | null = null
  await assert.rejects(verifier.transaction(async (tx) => {
    const received = await record(tx, scope, proof)
    assert.equal(received.outcome, 'evidence_only')
    uncommitted = received.observation_id
    assert.deepEqual((await tx.execute(sql`
      select * from commerce_access.read_dodo_invocation_target('reconcile_observation',${uncommitted}::uuid)
    `)).rows, [], 'the verifier cannot project its own staged evidence')
    assert.deepEqual(await record(tx, scope, webhook(world)), denied('invalid_request'))
    throw new Error('abort verifier evidence transaction')
  }), /abort verifier evidence transaction/)
  assert.ok(uncommitted)
  assert.deepEqual((await verifier.execute(sql`
    select * from commerce_access.read_dodo_invocation_target('reconcile_observation',${uncommitted}::uuid)
  `)).rows, [])
  assert.equal((await record(verifier, scope, proof)).outcome, 'evidence_only')
})

test('0017 expires a previous slot after an observed evidence-lock wait and rolls back staged evidence', async (t) => {
  const { world, verifier, scope } = await installProviderWorld(t, 'dodx')
  const owner = world.connectOwner(1)
  const monitor = world.admin.db
  const cutoff = Date.now() + 1750
  await owner.transaction((tx) => rotate(tx, world.merchantId, utc(cutoff - 24 * 60 * 60 * 1000)))
  const proof = { ...webhook(world), key_generation: '2' }
  const identity = `dodo:w:${world.digestHex(String(proof.webhook_id))}`
  const sourceLock = await holdBillingTransaction(owner, (tx) => tx.execute(sql`
    select pg_advisory_xact_lock(7817,hashtext(${world.merchantId + ':' + identity}))`))
  const verifierPid = await pid(verifier)
  const attempt = record(verifier, scope, proof)
  try {
    // This wait is reached only after the first fresh-clock check passes.
    await blockedBy(monitor, verifierPid, sourceLock.pid)
    const deadline = cutoff + 1200
    while (!(await one<{ expired: boolean }>(monitor,
      sql`select clock_timestamp() >= ${utc(cutoff)}::timestamptz AS expired`)).expired) {
      assert.ok(Date.now() < deadline)
      await delay(10)
    }
  } finally {
    await sourceLock.release()
  }
  assert.deepEqual(await attempt, denied('binding_changed'), 'an old slot that expired while waiting must roll back staged evidence')
  assert.deepEqual((await monitor.execute(sql`select id from commerce_access.provider_ingress_observations`)).rows, [])
})

test('0017 holds merchant provisioning through guarded publication and denies a revoked successor in the opposite order', async (t) => {
  const { world } = await installProviderWorld(t, 'dodg')
  const owner = world.connectOwner(1)
  const monitor = world.admin.db
  const lockId = 91724
  const original = await world.currentPublication()
  await monitor.execute(sql.raw(`create function commerce_access.fixture_pause_publication() returns trigger
    language plpgsql as \$\$ begin perform pg_advisory_xact_lock(${lockId}); return NEW; end \$\$;
    create trigger fixture_pause_publication before insert on public.config_publications
      for each row execute function commerce_access.fixture_pause_publication()`))
  const publisherHold = await holdBillingTransaction(owner, (tx) => tx.execute(sql`select pg_advisory_xact_lock(${lockId})`))
  const publication = world.publishCommercePrice(1200)
  const revoke = async (db: Executor) => db.execute(sql`update commerce_access.provider_merchant_bindings
    set revoked_at = clock_timestamp() where deployment_id = ${world.deploymentId} and merchant_account_id = ${world.merchantId}`)
  const waitOn = async (blocker: number) => {
    const limit = Date.now() + 4000
    do {
      const result = await monitor.execute<{ pid: number }>(sql`select pid from pg_stat_activity
        where datname = current_database() and ${blocker}::int = any(pg_blocking_pids(pid))`)
      if (result.rows.length) return result.rows[0].pid
      await delay(10)
    } while (Date.now() < limit)
    return assert.fail(`No operation waited on backend ${blocker}`)
  }
  let revocation: Promise<unknown> | undefined
  try {
    const publisher = await waitOn(publisherHold.pid)
    const revoker = world.connectOwner(1)
    const revokerPid = await pid(revoker)
    revocation = revoke(revoker)
    await blockedBy(monitor, revokerPid, publisher)
  } finally {
    await publisherHold.release()
    await Promise.all([publication, revocation])
  }
  const committed = await world.currentPublication()
  assert.equal(committed.version, original.version + 1)
  await assert.rejects(world.store.checkReadiness())
  await monitor.execute(sql`update commerce_access.provider_merchant_bindings set generation = 2, revoked_at = null
    where deployment_id = ${world.deploymentId} and merchant_account_id = ${world.merchantId}`)
  await world.store.checkReadiness()
  await monitor.execute(sql`drop trigger fixture_pause_publication on public.config_publications`)

  const governance = world.connectOwner(1)
  const revocationFirst = await holdBillingTransaction(governance, (tx) => revoke(tx))
  const blocked = world.publishCommercePrice(1300)
  const outcome = assert.rejects(blocked, /unavailable/, 'publication must deny an earlier committed binding revocation')
  try { await waitOn(revocationFirst.pid) } finally { await revocationFirst.release() }
  await outcome
  assert.deepEqual(await world.currentPublication(), committed)
})

test('0017 denies an incomplete or overflowing authoritative candidate set without dropping rows', async (t) => {
  const { world, verifier } = await installProviderWorld(t, 'dodl')
  const { db } = world.admin
  const candidates = async () => (await verifier.execute(sql`select * from commerce_access.read_dodo_verifier_candidates()`)).rows
  for (let index = 2; index <= 9; index++) {
    const merchantId = randomUUID()
    const routeId = randomUUID()
    const approvalId = randomUUID()
    const routeKey = `fixture-route-${index}`
    const businessRef = `fixture-business-${index}`
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        insert into public.payment_merchant_accounts
          (id,environment,seller_id,provider,provider_merchant_ref,api_credential_ref,webhook_secret_ref,state)
        select ${merchantId},environment,seller_id,provider,${businessRef},api_credential_ref,webhook_secret_ref,'active'
        from public.payment_merchant_accounts where id = ${world.merchantId}
      `)
      const release = await one<{ digest: string }>(tx, sql`
        insert into public.release_approvals
          (id,environment,deployment_id,signer_account_id,designation_version,publication_id,catalog_id,purpose,target_evidence_digest)
        select ${approvalId},a.environment,a.deployment_id,a.signer_account_id,a.designation_version,
          a.publication_id,a.catalog_id,a.purpose,
          encode(sha256(convert_to(array_to_json(array['commerce-route.1',v.environment::text,
            a.deployment_id,${routeId},${routeKey},v.version::text,s.id::text,s.founder_account_id::text,
            s.support_contact_ref,${merchantId},m.provider,${businessRef},m.api_credential_ref,m.webhook_secret_ref,
            v.seller_disclosure_ref,v.seller_disclosure_label,
            (select string_agg(code,',' order by position) from
              jsonb_array_elements_text(v.supported_markets) with ordinality as market(code,position)),
            v.charge_currency,v.remittance_currency,v.bank_credit_currency,v.settlement_account_ref,v.evidence_ref
          ])::text,'UTF8')),'hex')
        from public.settlement_route_versions v
        join public.release_approvals a on a.environment=v.environment and a.id=v.release_approval_id
        join public.seller_profiles s on s.environment=v.environment and s.id=v.seller_id
        join public.payment_merchant_accounts m on m.environment=v.environment and m.id=v.merchant_account_id
        where v.id=${world.routeVersionId} returning target_evidence_digest AS digest
      `)
      await tx.execute(sql`insert into public.settlement_route_versions
        (id,environment,seller_id,merchant_account_id,route_key,version,supported_markets,charge_currency,
          remittance_currency,bank_credit_currency,seller_disclosure_ref,seller_disclosure_label,settlement_account_ref,
          evidence_ref,release_approval_id,digest_sha256)
        select ${routeId},environment,seller_id,${merchantId},${routeKey},version,supported_markets,charge_currency,
          remittance_currency,bank_credit_currency,seller_disclosure_ref,seller_disclosure_label,settlement_account_ref,
          evidence_ref,${approvalId},${release.digest}
        from public.settlement_route_versions where id=${world.routeVersionId}`)
      await tx.execute(sql`insert into commerce_access.provider_webhook_keysets
        (environment,merchant_account_id,generation,current_slot_ref) values ('test',${merchantId},1,${`current.${index}`})`)
    })
    if (index === 2) {
      assert.deepEqual(await candidates(), [])
      await assert.rejects(world.store.checkReadiness(), 'readiness must check distinct merchants sharing identical logical refs')
    }
    await provisionDodoBinding(db, world.deploymentId, merchantId)
    const rows = await candidates()
    assert.equal(rows.length, index === 9 ? 0 : index, 'overflow must deny the entire verified candidate set')
    const ids = rows.map((row) => row.merchant_account_id)
    assert.deepEqual(ids, [...ids].sort())
  }
  await world.store.checkReadiness()
})

test('0017 persists only closed observation combinations before any evidence is stored', async (t) => {
  const { world, verifier, scope } = await installProviderWorld(t, 'dodo')
  const { db } = world.admin
  const observations = async () => (await one<{ count: number }>(db,
    sql`select count(*)::int AS count from commerce_access.provider_ingress_observations`)).count
  // Positive: every supported (provider_type, reason, status) combination records.
  const supported = [
    { provider_type: 'refund.succeeded', reason: 'refund_total_unverified',
      observed_facts: { case_ref: 'refund_1', status: 'succeeded', reported_amount_minor: '1000', currency: 'CAD' } },
    { provider_type: 'dispute.accepted', reason: 'dispute_outcome_unverified',
      observed_facts: { case_ref: 'case_1', status: 'dispute_accepted', stage: 'pre_dispute', reported_amount_minor: '1000', currency: 'CAD' } },
    { provider_type: 'dispute.lost', reason: 'dispute_outcome_unverified',
      observed_facts: { case_ref: 'case_2', status: 'dispute_lost', stage: 'dispute' } },
    { provider_type: 'payment.succeeded', reason: 'provider_version_unverified',
      observed_facts: { status: 'succeeded', reported_amount_minor: '1000', currency: 'CAD' } },
    { provider_type: 'dispute.won', reason: 'provider_version_unverified',
      observed_facts: { case_ref: 'case_4', status: 'dispute_won', stage: 'pre_arbitration' } },
  ]
  for (const facts of supported) {
    const recorded = await record(verifier, scope, webhook(world, {
      disposition: 'observed', ...facts,
    }))
    assert.equal(recorded.outcome, 'evidence_only')
    assert.ok(recorded.observation_id)
  }
  // Positive: an observed reconciliation over a recorded transaction reports the
  // provider's own state and records its own distinct evidence-only observation.
  const observedTransaction = `pay_${randomUUID()}`
  assert.equal((await record(verifier, scope, webhook(world, {
    disposition: 'observed', transaction_ref: observedTransaction,
    provider_type: 'payment.succeeded', reason: 'provider_version_unverified',
    observed_facts: { status: 'succeeded', reported_amount_minor: '1000', currency: 'CAD' },
  }))).outcome, 'evidence_only')
  const observedReconciliation = (changes: Record<string, unknown> = {}) => ({
    source: 'reconciliation', provider_type: 'payment.succeeded', disposition: 'observed',
    reason: 'provider_version_unverified',
    observed_facts: { status: 'succeeded', reported_amount_minor: '1000', currency: 'CAD' },
    business_ref: world.businessRef, transaction_ref: observedTransaction, binding_generation: '1',
    occurred_at: utc(), payload_digest: world.digestHex(`observed-reconciliation-${observedTransaction}`),
    lookup_kind: 'reconcile_observation', lookup_ref: observedTransaction, comparison_checkout_ref: 'fixture-session',
    api_credential_ref: 'key.1', observed_state: 'succeeded', provider_fact_time: utc(), ...changes,
  })
  const reconciled = await record(verifier, scope, observedReconciliation())
  assert.equal(reconciled.outcome, 'evidence_only')
  assert.ok(reconciled.observation_id)
  assert.equal(await observations(), supported.length + 2)
  // Negative: a status contradicting the closed combinations is rejected before
  // persistence, a stage outside the provider vocabulary is rejected, and the
  // exact per-shape closure rejects cross-type fields, missing required fields
  // and unexpected fields.
  for (const [contradicted, denial] of [
    [{ provider_type: 'refund.succeeded', reason: 'refund_total_unverified',
      observed_facts: { case_ref: 'refund_2', status: 'failed', reported_amount_minor: '1000', currency: 'CAD' } },
      'a refund status other than succeeded is rejected'],
    [{ provider_type: 'dispute.accepted', reason: 'dispute_outcome_unverified',
      observed_facts: { case_ref: 'case_3', status: 'dispute_won', stage: 'dispute' } },
      'a dispute status contradicting the provider type is rejected'],
    [{ provider_type: 'payment.succeeded', reason: 'provider_version_unverified',
      observed_facts: { status: 'pending', reported_amount_minor: '1000', currency: 'CAD' } },
      'a payment status other than succeeded is rejected'],
    [{ provider_type: 'dispute.won', reason: 'provider_version_unverified',
      observed_facts: { case_ref: 'case_5', status: 'dispute_won', stage: 'arbitration' } },
      'a dispute stage outside the provider vocabulary is rejected'],
    [{ provider_type: 'refund.succeeded', reason: 'unsupported_tax',
      observed_facts: { tax_evidence: 'missing', total_minor: '1000', currency: 'CAD' } },
      'a type and reason combination the mapper cannot produce is rejected'],
    [{ provider_type: 'payment.succeeded', reason: 'provider_version_unverified',
      observed_facts: { status: 'succeeded', stage: 'dispute', reported_amount_minor: '1000', currency: 'CAD' } },
      'a dispute stage on a payment observation is rejected'],
    [{ provider_type: 'payment.succeeded', reason: 'provider_version_unverified',
      observed_facts: { case_ref: 'case_6', status: 'succeeded', reported_amount_minor: '1000', currency: 'CAD' } },
      'a dispute case reference on a payment observation is rejected'],
    [{ provider_type: 'dispute.won', reason: 'provider_version_unverified',
      observed_facts: { case_ref: 'case_7', status: 'dispute_won' } },
      'a dispute observation without its stage is rejected'],
    [{ provider_type: 'payment.succeeded', reason: 'unsupported_tax',
      observed_facts: { tax_evidence: 'missing', total_minor: '1000', currency: 'CAD', status: 'succeeded' } },
      'an unexpected field on a payment tax observation is rejected'],
  ] as [{ provider_type: string; reason: string; observed_facts: Record<string, string> }, string][]) {
    assert.deepEqual(await record(verifier, scope, webhook(world, {
      disposition: 'observed', ...contradicted,
    })), denied('invalid_request'), denial)
  }
  // Negative: a reconciliation observation whose reported provider state
  // contradicts its normalized facts is rejected before any evidence is stored.
  for (const [contradicted, denial] of [
    [{ observed_state: 'failed' }, 'a payment reconciliation state other than succeeded is rejected'],
    [{ observed_state: 'dispute_won' }, 'a reconciliation state contradicting the provider type is rejected'],
    [{ observed_state: 'succeeded', observed_facts: { status: 'pending', reported_amount_minor: '1000', currency: 'CAD' } },
      'a reconciliation state contradicting the normalized facts is rejected'],
  ] as [Record<string, unknown>, string][]) {
    assert.deepEqual(await record(verifier, scope, observedReconciliation(contradicted)),
      denied('invalid_request'), denial)
  }
  assert.equal(await observations(), supported.length + 2, 'contradictory observations are never persisted')
})

test('0017 keeps verified dispute observations with optional case references and stable fact time', async (t) => {
  const { world, verifier, scope } = await installProviderWorld(t, 'dodfacts')
  const monitor = world.admin.db
  const buyer = await world.newBuyer('incomplete')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  const transactionRef = randomUUID()
  const timestamp = world.atMinute(1)
  const observed = (reason: string, caseRef?: string) => ({
    source: 'reconciliation', provider_type: 'dispute.lost', disposition: 'observed', reason,
    observed_facts: { status: 'dispute_lost', stage: 'dispute', ...(caseRef ? { case_ref: caseRef } : {}) },
    ...(caseRef ? { case_ref: caseRef } : {}),
    business_ref: world.businessRef, transaction_ref: transactionRef, binding_generation: '1',
    occurred_at: timestamp, provider_fact_time: timestamp, observed_state: 'lost',
    payload_digest: world.digestHex(JSON.stringify([reason, timestamp, caseRef])),
    lookup_kind: 'reconcile_checkout', lookup_ref: world.dispatchRef(checkout), api_credential_ref: 'key.1',
  })
  for (const reason of ['dispute_outcome_unverified', 'provider_version_unverified']) {
    const incomplete = observed(reason)
    const { provider_fact_time: _time, ...missingTime } = incomplete
    assert.deepEqual(await record(verifier, scope, missingTime), denied('invalid_request'))
    assert.deepEqual(await record(verifier, scope, { ...incomplete, provider_fact_time: 'not a timestamp' }),
      denied('invalid_request'), 'an incomplete observation without a stable fact time is denied')
    assert.deepEqual(await record(verifier, scope, { ...incomplete, observed_state: 'won' }), denied('invalid_request'))
    assert.deepEqual(await record(verifier, scope, { ...incomplete, case_ref: randomUUID() }), denied('invalid_request'))
    for (const candidate of [incomplete, observed(reason, randomUUID())]) {
      const result = await record(verifier, scope, candidate)
      assert.equal(result.outcome, 'evidence_only', 'an authenticated incomplete dispute is retained without a case reference')
      assert.ok(result.observation_id)
      assert.deepEqual(await record(verifier, scope, candidate), result)
      assert.deepEqual(await one(monitor, sql`select reason, observed_facts, provider_version
        from commerce_access.provider_ingress_observations where id = ${result.observation_id}`),
      { reason, observed_facts: candidate.observed_facts, provider_version: null })
    }
  }
  const { reason: _reason, observed_facts: _facts, provider_fact_time: _time, ...base } = observed('dispute_outcome_unverified')
  assert.deepEqual(await record(verifier, scope, { ...base, disposition: 'ready', event_type: 'dispute.lost',
    verified_version: timestamp, event_fields: { provider_updated_at: timestamp },
    dispute_proof: { outcome: 'lost', stage: 'dispute', total_minor: '1000', currency: 'CAD',
      disputed_amount_minor: '1000', disputed_currency: 'CAD' },
  }), denied('invalid_request'), 'an actionable dispute still requires a verified case reference')
  assert.deepEqual(await world.claim(), [])
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id), { state: 'pending', payments: 0, grants: 0, ledger: 0 })
  assert.deepEqual((await monitor.execute(sql`select event_id from commerce_access.provider_dispute_versions`)).rows, [])
})

test('0017 binds a full-loss proof to the canonical stored payment before authorizing reversal', async (t) => {
  const { world, verifier, scope } = await installProviderWorld(t, 'dodf')
  const { db } = world.admin
  const buyer = await world.newBuyer('lossbuyer')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  const transactionRef = `pay_${randomUUID()}`
  const caseRef = `case_${randomUUID()}`
  const captureVersion = utc()
  const lostVersion = utc(Date.now() + 3000)
  const { reason: _reason, observed_facts: _facts, ...signed } = webhook(world, { transaction_ref: transactionRef })
  const lostProof = (changes: Record<string, unknown> = {}) => ({
    ...signed, provider_type: 'dispute.lost', disposition: 'ready', event_type: 'dispute.lost',
    verified_version: lostVersion, event_fields: { case_ref: caseRef, provider_updated_at: lostVersion },
    dispute_proof: {
      case_ref: caseRef, outcome: 'lost', stage: 'dispute', total_minor: '1000', currency: 'CAD',
      disputed_amount_minor: '1000', disputed_currency: 'CAD', ...changes,
    },
  })
  // A full-loss dispute that arrives before its capture never authorizes the
  // financial reversal: it persists as a non-authoritative unverified outcome.
  const premature = await record(verifier, scope, lostProof())
  assert.equal(premature.outcome, 'evidence_only', 'a pre-capture full loss stays a non-authoritative observation')
  assert.ok(premature.observation_id)
  assert.equal(premature.event_id, null)
  assert.deepEqual(await one(db, sql`select reason, observed_facts from commerce_access.provider_ingress_observations
    where id = ${premature.observation_id}`), {
    reason: 'dispute_outcome_unverified',
    observed_facts: { case_ref: caseRef, status: 'dispute_lost', stage: 'dispute',
      reported_amount_minor: '1000', currency: 'CAD' },
  })
  assert.equal((await one<{ count: number }>(db, sql`select count(*)::int AS count from public.webhook_events`)).count, 0)
  assert.deepEqual(await world.claim(), [])
  // A redelivery of the identical delivery replays the same observation instead
  // of manufacturing an identity conflict or a delayed authorization.
  assert.deepEqual(await record(verifier, scope, lostProof()), premature,
    'an identical full-loss redelivery replays the same observation')

  // Capture the payment and settle it, then replay a separately bound full loss.
  const raw = Buffer.from(JSON.stringify({
    type: 'payment.succeeded', business_id: world.businessRef, timestamp: captureVersion,
    data: { payload_type: 'Payment', payment_id: transactionRef, status: 'succeeded', total_amount: 1000, tax: 0,
      currency: 'CAD', checkout_session_id: world.dispatchRef(checkout), created_at: captureVersion,
      updated_at: captureVersion },
  }))
  const key = Buffer.from('checkpoint 240 disposable webhook signing key')
  const timestamp = String(Math.floor(Date.now() / 1000))
  const id = `evt_${randomUUID()}`
  const signature = createHmac('sha256', key).update(`${id}.${timestamp}.`).update(raw).digest('base64')
  const verified = verifyDodoWebhook([
    ['webhook-id', id], ['webhook-timestamp', timestamp], ['webhook-signature', `v1,${signature}`],
  ], raw, [{
    merchantAccountId: world.merchantId, businessRef: world.businessRef, bindingGeneration: '1',
    keyGeneration: '1', current: { ref: 'fixture.current', secret: `whsec_${key.toString('base64')}` },
  }], Date.now())
  assert.equal(verified.status, 'verified')
  const captured = dodoWebhookEvidence(verified.delivery, {
    transactionRef, checkoutRef: world.dispatchRef(checkout), businessRef: world.businessRef,
    comparableVersion: captureVersion, chargeTaxSemantics: 'qualified',
  })
  assert.equal(captured.status, 'ready_to_record')
  assert.equal((await record(verifier, scope, captured.evidence)).outcome, 'recorded')
  assert.equal((await world.worker.processBatch()).results[0]?.reason, 'settled')
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
    { state: 'resolved', payments: 1, grants: 1, ledger: 1 })

  assert.deepEqual(await record(verifier, scope, lostProof()), premature,
    'a signed full-loss observation stays observational after capture')
  // A fresh full-loss delivery whose proof binds the canonical stored amount and
  // currency authorizes the reversal on the existing billing path.
  const boundProof = { ...lostProof(), webhook_id: `evt_${randomUUID()}`,
    payload_digest: world.digestHex(`bound-loss-${transactionRef}`) }
  const bound = await record(verifier, scope, boundProof)
  assert.equal(bound.outcome, 'recorded')
  assert.equal((await world.worker.processBatch()).results[0]?.reason, 'processed')
  const refunded = await world.paymentRow(checkout)
  assert.ok(refunded)
  assert.equal(refunded.status, 'refunded')
  assert.equal(refunded.refund_minor, '1000')
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
    { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
  // An unqualified variant of an existing signed receipt must be retained
  // without invoking the billing conflict writer. A qualified variant still
  // takes the established conflict path.
  const qualified = { ...boundProof, payload_digest: world.digestHex(`qualified-variant-${transactionRef}`) }
  const unqualified = { ...lostProof({ total_minor: '999', disputed_amount_minor: '999' }),
    webhook_id: boundProof.webhook_id, payload_digest: world.digestHex(`unqualified-variant-${transactionRef}`) }
  const observational = await record(verifier, scope, unqualified)
  assert.equal(observational.outcome, 'evidence_only', 'a full-loss proof with foreign totals never authorizes reversal')
  assert.deepEqual(await record(verifier, scope, unqualified), observational)
  assert.deepEqual((await db.execute(sql`select id from public.billing_event_conflicts`)).rows, [])
  const conflict = await record(verifier, scope, qualified)
  assert.equal(conflict.outcome, 'conflict')
  assert.equal(conflict.event_id, bound.event_id)
  assert.deepEqual(await record(verifier, scope, qualified), conflict)
  assert.deepEqual(await world.claim(), [])

  // A full-loss proof whose totals differ from the canonical stored payment is
  // never authorized, even after the capture exists.
  const otherCase = `case_${randomUUID()}`
  const mismatchProof: Record<string, unknown> = {
    ...webhook(world, { transaction_ref: transactionRef }),
    provider_type: 'dispute.lost', disposition: 'ready', event_type: 'dispute.lost',
    verified_version: lostVersion, event_fields: { case_ref: otherCase, provider_updated_at: lostVersion },
    dispute_proof: {
      case_ref: otherCase, outcome: 'lost', stage: 'dispute', total_minor: '2000', currency: 'CAD',
      disputed_amount_minor: '2000', disputed_currency: 'CAD',
    },
  }
  delete mismatchProof.reason
  delete mismatchProof.observed_facts
  const mismatch = await record(verifier, scope, mismatchProof)
  assert.equal(mismatch.outcome, 'evidence_only', 'a full-loss proof with foreign totals never authorizes reversal')
  assert.equal(await one<{ reason: string }>(db, sql`select reason from commerce_access.provider_ingress_observations
    where id = ${mismatch.observation_id}`).then((row) => row.reason), 'dispute_outcome_unverified')
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
    { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
})

test('0017 replays retained signed variants by immutable identity across capture and settlement', async (t) => {
  const { world, verifier, scope } = await installProviderWorld(t, 'dodoreplay')
  const monitor = world.admin.db
  const otherVerifier = await world.openVerifier()
  const totals = () => one<{ observations: number; conflicts: number; receipts: number; queue: number }>(monitor, sql`
    select
      (select count(*)::int from commerce_access.provider_ingress_observations) as observations,
      (select count(*)::int from public.billing_event_conflicts) as conflicts,
      (select count(*)::int from public.webhook_events) as receipts,
      (select count(*)::int from public.billing_outbox_events) as queue`)
  const signedCapture = (checkoutId: string, transactionRef: string) => {
    const checkoutRef = world.dispatchRef(checkoutId)
    const version = utc()
    const raw = Buffer.from(JSON.stringify({
      type: 'payment.succeeded', business_id: world.businessRef, timestamp: version,
      data: { payload_type: 'Payment', payment_id: transactionRef, status: 'succeeded', total_amount: 1000, tax: 0,
        currency: 'CAD', checkout_session_id: checkoutRef, created_at: version, updated_at: version },
    }))
    const key = Buffer.from('checkpoint 240 replay identity signing key')
    const timestamp = String(Math.floor(Date.now() / 1000))
    const id = `evt_${randomUUID()}`
    const signature = createHmac('sha256', key).update(`${id}.${timestamp}.`).update(raw).digest('base64')
    const verified = verifyDodoWebhook([
      ['webhook-id', id], ['webhook-timestamp', timestamp], ['webhook-signature', `v1,${signature}`],
    ], raw, [{
      merchantAccountId: world.merchantId, businessRef: world.businessRef, bindingGeneration: '1',
      keyGeneration: '1', current: { ref: 'fixture.current', secret: `whsec_${key.toString('base64')}` },
    }], Date.now())
    assert.equal(verified.status, 'verified')
    const normalized = dodoWebhookEvidence(verified.delivery, {
      transactionRef, checkoutRef, businessRef: world.businessRef,
      comparableVersion: version, chargeTaxSemantics: 'qualified',
    })
    assert.equal(normalized.status, 'ready_to_record')
    return normalized.evidence
  }
  const signedBase = (transactionRef: string) => {
    const { reason: _reason, observed_facts: _facts, ...base } = webhook(world, { transaction_ref: transactionRef })
    return base
  }
  const dispute = (base: ReturnType<typeof signedBase>, webhookId: string, caseRef: string, version: string,
    outcome: 'lost' | 'won', label: string) => ({
    ...base, webhook_id: webhookId, provider_type: `dispute.${outcome}`, event_type: `dispute.${outcome}`,
    disposition: 'ready', verified_version: version, payload_digest: world.digestHex(label),
    event_fields: { case_ref: caseRef, provider_updated_at: version },
    dispute_proof: {
      case_ref: caseRef, outcome, stage: 'dispute', total_minor: '1000', currency: 'CAD',
      disputed_amount_minor: '1000', disputed_currency: 'CAD',
    },
  })

  // Sequence A: a ready receipt exists, then an unqualified signed variant is
  // retained as an evidence-only observation before canonical settlement.
  const buyerA = await world.newBuyer('replayready')
  const checkoutA = await world.admit(buyerA)
  await world.dispatch(checkoutA)
  const transactionA = `pay_${randomUUID()}`
  const caseA = `case_${randomUUID()}`
  const versionA = utc(Date.now() + 3000)
  const captureA = signedCapture(checkoutA, transactionA)
  const capturedA = await record(verifier, scope, captureA)
  assert.equal(capturedA.outcome, 'recorded')
  assert.ok(capturedA.event_id)
  const variantA = dispute(signedBase(transactionA), captureA.webhook_id, caseA, versionA, 'lost', 'retained-variant-a')
  const retainedA = await record(verifier, scope, variantA)
  assert.equal(retainedA.outcome, 'evidence_only', 'a pre-settlement full-loss variant stays observational')
  assert.ok(retainedA.observation_id)
  assert.notEqual(retainedA.observation_id, capturedA.event_id)
  assert.deepEqual(await record(verifier, scope, variantA), retainedA,
    'retained signed variant replay is idempotent before settlement')
  assert.deepEqual(await record(verifier, scope, captureA), { ...capturedA, outcome: 'duplicate' },
    'original ready receipt replay is duplicate before settlement')
  assert.deepEqual(await one(monitor, sql`
    select reason, original_event_id, original_observation_id
    from commerce_access.provider_ingress_observations where id = ${retainedA.observation_id}`),
  { reason: 'identity_conflict', original_event_id: capturedA.event_id, original_observation_id: null })
  const beforeSettlement = await totals()
  assert.equal(beforeSettlement.conflicts, 0)
  assert.equal(beforeSettlement.receipts, 1)
  assert.equal(beforeSettlement.observations, 1)

  // Replay and settlement race under the established source lock. The first
  // replay holds that lock while a second replay waits and capture settlement
  // commits; both transactions must preserve the retained observation.
  const holder = await holdBillingTransaction(verifier, (tx) => record(tx, scope, variantA))
  let waiterPid = 0
  const started = latch()
  let lateReplay: Promise<Receipt> | undefined
  try {
    assert.deepEqual(holder.result, retainedA)
    lateReplay = otherVerifier.transaction(async (tx) => {
      waiterPid = await pid(tx)
      started.release()
      return record(tx, scope, variantA)
    })
    void lateReplay.catch(() => {})
    await Promise.race([started.read, lateReplay])
    await blockedBy(monitor, waiterPid, holder.pid)
    assert.equal((await world.worker.processBatch()).results[0]?.reason, 'settled',
      'settlement commits while retained-variant replay holds its source transaction')
    assert.deepEqual(await world.storedCounts(checkoutA, buyerA.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
  } finally {
    await Promise.all([holder.release(), lateReplay])
  }
  assert.deepEqual(await lateReplay, retainedA,
    'a source-locked replay after settlement returns the original observation')
  const settledA = await totals()
  assert.deepEqual({
    observations: settledA.observations, conflicts: settledA.conflicts,
    receipts: settledA.receipts, queue: settledA.queue,
  }, beforeSettlement, 'settlement does not change evidence or conflict counts')
  assert.deepEqual(await record(verifier, scope, captureA), { ...capturedA, outcome: 'duplicate' },
    'original ready receipt replay remains duplicate after settlement')
  assert.deepEqual(await record(verifier, scope, variantA), retainedA,
    'retained signed variant replay preserves observation identity after settlement')
  assert.deepEqual(await totals(), settledA, 'exact replay leaves observation, receipt and conflict counts unchanged')
  const passA = await world.store.effectivePass(world.actor(buyerA), world.actor(buyerA))
  assert.equal(passA.status, 'effective')
  assert.deepEqual(await world.storedCounts(checkoutA, buyerA.account.id),
    { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
  assert.deepEqual(await world.claim(), [], 'exact retained variant replay creates no billing work')
  assert.deepEqual(await one(monitor, sql`
    select reason, original_event_id, original_observation_id
    from commerce_access.provider_ingress_observations where id = ${retainedA.observation_id}`),
  { reason: 'identity_conflict', original_event_id: capturedA.event_id, original_observation_id: null })

  // Genuine newly qualified conflicting evidence against the same ready receipt
  // still takes the established billing conflict path.
  const freshConflictA = dispute(signedBase(transactionA), captureA.webhook_id, caseA, versionA, 'lost',
    'fresh-conflict-variant-a')
  const conflictA = await record(verifier, scope, freshConflictA)
  assert.equal(conflictA.outcome, 'conflict')
  assert.equal(conflictA.event_id, capturedA.event_id)
  assert.ok(conflictA.conflict_id)
  assert.notEqual(conflictA.observation_id, retainedA.observation_id)
  assert.deepEqual(await record(verifier, scope, freshConflictA), conflictA,
    'a fresh qualified conflict replays with its established conflict id')
  assert.equal((await totals()).conflicts, 1)
  assert.deepEqual(await world.claim(), [])

  // Sequence B: an observed original exists and a signed variant is retained
  // as evidence-only before capture.
  const buyerB = await world.newBuyer('replayobserved')
  const checkoutB = await world.admit(buyerB)
  await world.dispatch(checkoutB)
  const transactionB = `pay_${randomUUID()}`
  const caseB = `case_${randomUUID()}`
  const versionB = utc(Date.now() + 6000)
  const baseB = signedBase(transactionB)
  const originalBProof = dispute(baseB, baseB.webhook_id, caseB, versionB, 'lost', 'observed-original-b')
  const variantBProof = dispute(baseB, baseB.webhook_id, caseB, versionB, 'lost', 'retained-variant-b')
  const originalB = await record(verifier, scope, originalBProof)
  assert.equal(originalB.outcome, 'evidence_only')
  assert.ok(originalB.observation_id)
  assert.deepEqual(await one(monitor, sql`
    select reason, original_event_id, original_observation_id
    from commerce_access.provider_ingress_observations where id = ${originalB.observation_id}`),
  { reason: 'dispute_outcome_unverified', original_event_id: null, original_observation_id: null })
  assert.deepEqual(await record(verifier, scope, originalBProof), originalB,
    'original observation replay preserves observation identity before capture')
  const retainedB = await record(verifier, scope, variantBProof)
  assert.equal(retainedB.outcome, 'evidence_only', 'a pre-capture variant of an observation stays observational')
  assert.ok(retainedB.observation_id)
  assert.notEqual(retainedB.observation_id, originalB.observation_id)
  assert.deepEqual(await record(verifier, scope, variantBProof), retainedB,
    'retained observation variant replay is idempotent before capture')
  assert.deepEqual(await one(monitor, sql`
    select reason, original_event_id, original_observation_id
    from commerce_access.provider_ingress_observations where id = ${retainedB.observation_id}`),
  { reason: 'identity_conflict', original_event_id: null, original_observation_id: originalB.observation_id })
  const beforeCaptureB = await totals()
  assert.equal(beforeCaptureB.conflicts, 1, 'only the sequence A conflict exists in the billing ledger')

  const captureB = signedCapture(checkoutB, transactionB)
  const capturedB = await record(verifier, scope, captureB)
  assert.equal(capturedB.outcome, 'recorded')
  assert.equal((await world.worker.processBatch()).results[0]?.reason, 'settled')
  assert.deepEqual(await world.storedCounts(checkoutB, buyerB.account.id),
    { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
  const passB = await world.store.effectivePass(world.actor(buyerB), world.actor(buyerB))
  assert.equal(passB.status, 'effective')
  const settledB = await totals()
  assert.equal(settledB.conflicts, beforeCaptureB.conflicts)
  assert.equal(settledB.observations, beforeCaptureB.observations,
    'capture and settlement add no observations')
  assert.deepEqual(await record(verifier, scope, originalBProof), originalB,
    'original downgraded observation replay preserves observation identity after capture')
  assert.deepEqual(await record(verifier, scope, variantBProof), retainedB,
    'retained signed variant replay preserves observation identity after capture')
  assert.deepEqual(await totals(), settledB,
    'retained observation variant replay leaves observation, receipt and conflict counts unchanged')
  assert.deepEqual(await world.storedCounts(checkoutB, buyerB.account.id),
    { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
  assert.deepEqual(await world.store.effectivePass(world.actor(buyerB), world.actor(buyerB)), passB)
  assert.deepEqual(await world.claim(), [], 'exact observation variant replay creates no billing work')
  assert.deepEqual(await one(monitor, sql`
    select reason, original_event_id, original_observation_id
    from commerce_access.provider_ingress_observations where id = ${retainedB.observation_id}`),
  { reason: 'identity_conflict', original_event_id: null, original_observation_id: originalB.observation_id })

  // A genuinely new signed payload under the observed source identity remains
  // a linked observation and cannot promote the original or create work.
  const freshSameSourceB = dispute(baseB, baseB.webhook_id, caseB, versionB, 'lost', 'fresh-same-source-b')
  const freshObservationB = await record(verifier, scope, freshSameSourceB)
  assert.equal(freshObservationB.outcome, 'evidence_only')
  assert.ok(freshObservationB.observation_id)
  assert.notEqual(freshObservationB.observation_id, retainedB.observation_id)
  assert.notEqual(freshObservationB.observation_id, originalB.observation_id)
  assert.deepEqual(await record(verifier, scope, freshSameSourceB), freshObservationB)
  assert.equal((await totals()).conflicts, beforeCaptureB.conflicts)
  assert.deepEqual(await world.claim(), [])

  // Genuinely fresh qualified evidence under a new source identity records one
  // actionable dispute version, and a contradictory outcome at that version
  // remains observational without additional work.
  const freshLossBProof = dispute(baseB, `evt_${randomUUID()}`, caseB, versionB, 'lost', 'fresh-source-loss-b')
  const freshLossB = await record(verifier, scope, freshLossBProof)
  assert.equal(freshLossB.outcome, 'recorded')
  assert.ok(freshLossB.event_id)
  const contradictoryBProof = dispute(baseB, `evt_${randomUUID()}`, caseB, versionB, 'won', 'contradictory-source-won-b')
  const contradictoryB = await record(verifier, scope, contradictoryBProof)
  assert.equal(contradictoryB.outcome, 'evidence_only')
  assert.ok(contradictoryB.observation_id)
  assert.deepEqual(await one(monitor, sql`
    select reason, canonical_dispute_event_id
    from commerce_access.provider_ingress_observations where id = ${contradictoryB.observation_id}`),
  { reason: 'dispute_version_conflict', canonical_dispute_event_id: freshLossB.event_id })
  assert.deepEqual(await record(verifier, scope, contradictoryBProof), contradictoryB)
  assert.equal((await world.worker.processBatch()).results[0]?.reason, 'processed')
  assert.equal((await world.paymentRow(checkoutB))?.status, 'refunded')
  assert.deepEqual(await world.storedCounts(checkoutB, buyerB.account.id),
    { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
  assert.deepEqual(await world.claim(), [])
})

test('0017 keeps an unbound loss observation separate from fresh actionable reconciliation', async (t) => {
  const { world, verifier, scope } = await installProviderWorld(t, 'dodloss')
  const monitor = world.admin.db
  const other = await world.openVerifier()
  const buyer = await world.newBuyer('reconciliationloss')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  const transactionRef = `pay_${randomUUID()}`
  const caseRef = `case_${randomUUID()}`
  const version = world.atMinute(1)
  const evidence = (outcome: 'lost' | 'won', total = '1000', currency = 'CAD') => ({
    source: 'reconciliation', provider_type: `dispute.${outcome}`, event_type: `dispute.${outcome}`,
    disposition: 'ready', verified_version: version, occurred_at: version, case_ref: caseRef,
    observed_state: outcome, api_credential_ref: 'key.1', business_ref: world.businessRef,
    binding_generation: '1', transaction_ref: transactionRef,
    lookup_kind: 'reconcile_checkout', lookup_ref: world.dispatchRef(checkout),
    payload_digest: world.digestHex(`${transactionRef}/${outcome}/${total}/${currency}`),
    event_fields: { case_ref: caseRef, provider_updated_at: version },
    dispute_proof: {
      case_ref: caseRef, outcome, stage: 'dispute', total_minor: total, currency,
      disputed_amount_minor: total, disputed_currency: currency,
    },
  })
  const loss = evidence('lost')
  const observed = await record(verifier, scope, loss)
  assert.ok(observed.observation_id)
  assert.deepEqual(observed, { ...denied('evidence_only'), observation_id: observed.observation_id })
  const observationRow = () => one<{ provider_event_id: string }>(monitor, sql`
    select * from commerce_access.provider_ingress_observations where id = ${observed.observation_id}`)
  const original = await observationRow()
  assert.deepEqual(await record(other, scope, loss), observed, 'pre-capture reconciliation redelivery is idempotent')
  assert.deepEqual(await world.claim(), [])
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
    { state: 'pending', payments: 0, grants: 0, ledger: 0 })
  assert.deepEqual((await monitor.execute(sql`select event_id from commerce_access.provider_dispute_versions`)).rows, [])

  assert.equal((await world.ingressCapture(`capture-${checkout}`, checkout, 0, {}, undefined, transactionRef)).status, 'recorded')
  assert.equal((await world.worker.processBatch()).results[0]?.reason, 'settled')
  const passBefore = await world.store.effectivePass(world.actor(buyer), world.actor(buyer))
  assert.equal(passBefore.status, 'effective')
  const settled = await world.paymentRow(checkout)
  assert.ok(settled)
  const mismatches = [evidence('lost', '999'), evidence('lost', '1000', 'USD')]
  const mismatchObservations: Receipt[] = []
  for (const mismatch of mismatches) {
    const rejected = await record(other, scope, mismatch)
    mismatchObservations.push(rejected)
    assert.ok(rejected.observation_id)
    assert.deepEqual(rejected, { ...denied('evidence_only'), observation_id: rejected.observation_id })
  }
  assert.deepEqual(await world.claim(), [])
  assert.deepEqual(await world.paymentRow(checkout), settled)
  assert.deepEqual(await world.store.effectivePass(world.actor(buyer), world.actor(buyer)), passBefore)

  const waiter = await pid(other)
  const holder = await holdBillingTransaction(verifier, (tx) => record(tx, scope, loss))
  let contrary: Promise<Receipt> | undefined
  try {
    assert.equal(holder.result.outcome, 'recorded', 'fresh reconciliation of the same version can record one bound loss')
    contrary = record(other, scope, evidence('won'))
    void contrary.catch(() => {})
    await blockedBy(monitor, waiter, holder.pid)
  } finally {
    await holder.release()
    await contrary
  }
  const receiptId = holder.result.event_id
  assert.ok(receiptId)
  const rejected = await contrary
  assert.equal(rejected?.outcome, 'evidence_only')
  assert.ok(rejected.observation_id)
  assert.deepEqual(await one(monitor, sql`
    select reason, canonical_dispute_event_id from commerce_access.provider_ingress_observations
    where id = ${rejected.observation_id}`),
  { reason: 'dispute_version_conflict', canonical_dispute_event_id: receiptId })
  const receipt = await one<{ provider_event_id: string }>(monitor, sql`
    select provider_event_id from public.webhook_events where id = ${receiptId}`)
  assert.notEqual(receipt.provider_event_id, original.provider_event_id)
  assert.deepEqual(await observationRow(), original)
  assert.equal((await world.worker.processBatch()).results[0]?.reason, 'processed')
  assert.deepEqual(await world.paymentRow(checkout), { ...settled, status: 'refunded', refund_minor: '1000' })

  const passAfter = await world.store.effectivePass(world.actor(buyer), world.actor(buyer))
  // Topic 13.1 owns the entitlement transition. This checkpoint applies one
  // financial reversal and does not write a revocation or restoration event.
  assert.deepEqual(passAfter, passBefore)
  const countsAfter = { state: 'resolved', payments: 1, grants: 1, ledger: 1 }
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id), countsAfter)
  assert.deepEqual(await record(other, scope, loss), { ...denied('duplicate'), event_id: receiptId })
  assert.deepEqual(await record(other, scope, evidence('won')), rejected)
  for (const [index, mismatch] of mismatches.entries()) {
    assert.deepEqual(await record(other, scope, mismatch), mismatchObservations[index],
      'an unqualified observation replays unchanged after a ready loss')
  }
  assert.deepEqual((await monitor.execute(sql`select id from public.billing_event_conflicts`)).rows, [])
  assert.deepEqual(await world.claim(), [])
  assert.deepEqual(await world.store.effectivePass(world.actor(buyer), world.actor(buyer)), passAfter)
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id), countsAfter)
  assert.deepEqual(await observationRow(), original)
  assert.deepEqual((await monitor.execute(sql`select event_id from commerce_access.provider_dispute_versions`)).rows,
    [{ event_id: receiptId }])
})

test('0017 binds non-capture reconciliation to the selected dispatched purchase', async (t) => {
  const { world, verifier, scope } = await installProviderWorld(t, 'dodpin')
  const monitor = world.admin.db
  const first = await world.newBuyer('target')
  const second = await world.newBuyer('other')
  const target = await world.admit(first)
  const other = await world.admit(second)
  for (const checkout of [target, other]) await world.dispatch(checkout)
  const session = world.dispatchRef(target)
  const ownTransaction = randomUUID()
  const otherTransaction = randomUUID()
  const capture = (checkout: string, transaction: string) =>
    world.ingressCapture(randomUUID(), checkout, 0, {}, undefined, transaction)
  const proof = (eventType: 'dispute.lost' | 'dispute.won' | 'payment.refunded',
    transaction: string, lookupRef = session, caseRef = randomUUID()) => {
    const version = world.atMinute(1)
    const refund = eventType === 'payment.refunded'
    const outcome = eventType.split('.')[1]
    return {
      source: 'reconciliation', provider_type: refund ? 'refund.succeeded' : eventType, event_type: eventType,
      disposition: 'ready', verified_version: version, occurred_at: version, case_ref: caseRef,
      observed_state: refund ? 'succeeded' : outcome, api_credential_ref: 'key.1', business_ref: world.businessRef,
      binding_generation: '1', transaction_ref: transaction, lookup_kind: 'reconcile_checkout', lookup_ref: lookupRef,
      payload_digest: world.digestHex(JSON.stringify([eventType, transaction, lookupRef, caseRef])),
      event_fields: { case_ref: caseRef, provider_updated_at: version,
        ...(refund ? { refund_amount_minor: '1000', currency: 'CAD' } : {}) },
      ...(refund ? {} : { dispute_proof: { case_ref: caseRef, outcome, stage: 'dispute',
        total_minor: '1000', currency: 'CAD', disputed_amount_minor: '1000', disputed_currency: 'CAD' } }),
    }
  }

  // A pending dispatch does not authorize financial work before the capture exists.
  const loss = proof('dispute.lost', ownTransaction)
  const earlyLoss = await record(verifier, scope, loss)
  assert.equal(earlyLoss.outcome, 'evidence_only')
  for (const eventType of ['dispute.won', 'payment.refunded'] as const) {
    assert.equal((await record(verifier, scope, proof(eventType, ownTransaction))).outcome,
      'evidence_only', 'a checkout adjustment without canonical capture stays observational')
  }
  assert.deepEqual(await world.claim(), [])
  assert.equal((await capture(other, otherTransaction)).status, 'recorded')
  assert.equal((await world.worker.processBatch()).results[0]?.reason, 'settled')
  const otherPayment = await world.paymentRow(other)
  for (const eventType of ['dispute.lost', 'dispute.won', 'payment.refunded'] as const) {
    assert.deepEqual(await record(verifier, scope, proof(eventType, otherTransaction)), denied('binding_changed'),
      'a financial event for a different checkout under the same merchant is denied')
  }
  assert.deepEqual(await record(verifier, scope, proof('dispute.lost', ownTransaction, 'wrong-session')),
    denied('binding_changed'))
  assert.deepEqual(await world.claim(), [])
  assert.deepEqual(await world.paymentRow(other), otherPayment)
  assert.deepEqual(await world.storedCounts(target, first.account.id), { state: 'pending', payments: 0, grants: 0, ledger: 0 })

  // Settlement can also commit while an observation transaction is open. It
  // neither upgrades that observation nor needs a lock from the verifier.
  const observed = await holdBillingTransaction(verifier, (tx) => record(tx, scope, loss))
  try {
    assert.deepEqual(observed.result, earlyLoss)
    assert.equal((await capture(target, ownTransaction)).status, 'recorded')
    assert.equal((await world.worker.processBatch()).results[0]?.reason, 'settled')
  } finally {
    await observed.release()
  }
  assert.deepEqual(await record(verifier, scope, proof('dispute.lost', ownTransaction, world.dispatchRef(other))),
    denied('binding_changed'))
  assert.equal((await record(verifier, scope, loss)).outcome, 'recorded')
  assert.equal((await world.worker.processBatch()).results[0]?.reason, 'processed')
  assert.equal((await world.paymentRow(target))?.status, 'refunded')
  assert.deepEqual(await world.paymentRow(other), otherPayment)
  assert.deepEqual(await world.storedCounts(target, first.account.id), { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
  assert.deepEqual(await world.storedCounts(other, second.account.id), { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
  assert.deepEqual((await monitor.execute(sql`select id from public.billing_event_conflicts`)).rows, [])
})

test('0017 keeps the initial checkout lookup pending-only and lets an in-flight fetch record after commit', async (t) => {
  const { world, verifier, scope } = await installProviderWorld(t, 'dods')
  const { db } = world.admin
  const buyer = await world.newBuyer('settlebuyer')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  const lookup = sql`select * from commerce_access.read_dodo_invocation_target('reconcile_checkout',${checkout})`
  // The initial lookup is pending-only: the dispatched pending checkout projects.
  const target = await one(verifier, lookup)
  assert.equal(target.provider_checkout_ref, world.dispatchRef(checkout))
  const transactionRef = `pay_${randomUUID()}`
  const captureVersion = utc()
  const raw = Buffer.from(JSON.stringify({
    type: 'payment.succeeded', business_id: world.businessRef, timestamp: captureVersion,
    data: { payload_type: 'Payment', payment_id: transactionRef, status: 'succeeded', total_amount: 1000, tax: 0,
      currency: 'CAD', checkout_session_id: world.dispatchRef(checkout), created_at: captureVersion,
      updated_at: captureVersion },
  }))
  const key = Buffer.from('checkpoint 240 disposable webhook signing key')
  const timestamp = String(Math.floor(Date.now() / 1000))
  const id = `evt_${randomUUID()}`
  const signature = createHmac('sha256', key).update(`${id}.${timestamp}.`).update(raw).digest('base64')
  const verified = verifyDodoWebhook([
    ['webhook-id', id], ['webhook-timestamp', timestamp], ['webhook-signature', `v1,${signature}`],
  ], raw, [{
    merchantAccountId: world.merchantId, businessRef: world.businessRef, bindingGeneration: '1',
    keyGeneration: '1', current: { ref: 'fixture.current', secret: `whsec_${key.toString('base64')}` },
  }], Date.now())
  assert.equal(verified.status, 'verified')
  const captured = dodoWebhookEvidence(verified.delivery, {
    transactionRef, checkoutRef: world.dispatchRef(checkout), businessRef: world.businessRef,
    comparableVersion: captureVersion, chargeTaxSemantics: 'qualified',
  })
  assert.equal(captured.status, 'ready_to_record')
  assert.equal((await record(verifier, scope, captured.evidence)).outcome, 'recorded')
  assert.equal((await world.worker.processBatch()).results[0]?.reason, 'settled')
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
    { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
  // A committed settlement resolves the checkout: the initial lookup stays
  // pending-only and returns nothing for the resolved checkout.
  assert.deepEqual((await verifier.execute(lookup)).rows, [],
    'the initial checkout lookup stays pending-only after the settlement commits')
  // The fetch that started while the checkout was pending may still record its
  // independently verified evidence against the same immutable dispatched
  // checkout after the settlement committed.
  const fetchVersion = utc(Date.now() + 5000)
  const reconciliation = await record(verifier, scope, {
    source: 'reconciliation', provider_type: 'payment.succeeded', disposition: 'ready',
    event_type: 'payment.captured', verified_version: fetchVersion, business_ref: world.businessRef,
    binding_generation: '1', transaction_ref: transactionRef, occurred_at: fetchVersion,
    payload_digest: world.digestHex(`settlement-fetch-${transactionRef}`),
    lookup_kind: 'reconcile_checkout', lookup_ref: world.dispatchRef(checkout),
    api_credential_ref: 'key.1', observed_state: 'succeeded',
    event_fields: {
      provider_checkout_ref: world.dispatchRef(checkout), provider_updated_at: fetchVersion, currency: 'CAD',
      total_minor: '1000', tax_minor: '0', subtotal_minor: '1000', tax_treatment: 'zero_tax',
    },
  })
  assert.equal(reconciliation.outcome, 'recorded',
    'an in-flight verified fetch records after the checkout committed')
  // The resolved checkout keeps exactly one payment and one grant: the verified
  // follow-up for the same transaction is acknowledged as an ignored duplicate,
  // never a second payment or grant.
  const batch = await world.worker.processBatch()
  assert.equal(batch.results[0]?.reason, 'ignored')
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
    { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
})

// #245: independently capture the settlement transaction's own epoch-qualified
// PostgreSQL transaction identity. The barrier is the fixture's
// activation-control row — the last lockable read settle_verified_event
// performs (inside activate_pass's activation_controls_allow, whose FOR SHARE
// blocks on a monitor FOR UPDATE) strictly after the payment, provenance and
// receipt-state writes of that same transaction. While the worker is blocked
// there, the fixture's read-only superuser observer reads
// pg_stat_activity.backend_xid of the waiter and reconstructs its full
// 64-bit transaction ID by aligning that 32-bit value to the monitor's own
// epoch-qualified txid_current() anchor under the standard half-window rule
// (the unique full transaction ID with the observed low 32 bits that lies
// within [anchor - 2^31, anchor + 2^31)). The reconstruction is
// wraparound-correct by construction, all arithmetic stays inside
// PostgreSQL bigint arithmetic, and the result travels as exact decimal
// text — never through a JavaScript number. The expected value is never
// derived from billing_settlement_provenance.application_txid,
// billing_payment_creations.created_txid or any other persisted field
// carrying the value under test. PostgreSQL masks the waiter's
// pg_stat_activity row for restricted logins while the backend executes a
// SECURITY DEFINER function, which is why the observer runs on the
// disposable cluster's own superuser pool (the same pool the fixture already
// uses for role provisioning).
type SettlementBatch = Awaited<ReturnType<BillingWorld['worker']['processBatch']>>

async function captureSettlementTransaction(
  world: BillingWorld,
  runBatch: () => Promise<SettlementBatch>,
): Promise<{ txid: string; monitorTxid: string; claimTxid: string; batch: SettlementBatch }> {
  let batch: Promise<SettlementBatch> | undefined
  let committed: Promise<unknown> | undefined
  try {
    const holder = await holdBillingTransaction(world.admin.db, async (tx) => {
      // The monitor holds the activation barrier on its own restricted login.
      await tx.execute(sql`select 1 from commerce_fixture.environment_controls ec
        where ec.environment = 'test' and ec.key = 'pass_activation' for update`)
      const [monitor] = (await tx.execute<{ monitorTxid: string; monitorPid: number; database: string }>(sql`
        select txid_current()::text as "monitorTxid", pg_backend_pid() as "monitorPid",
          current_database() as database`)).rows
      batch = runBatch()
      const deadline = Date.now() + 8_000
      let waiter: { pid: number; txid: string } | undefined
      while (!waiter) {
        // Reconstruct the waiter's full transaction ID from its 32-bit
        // backend_xid: epoch-qualified against the monitor's own full
        // transaction ID (the waiter is blocked by this very monitor, so the
        // two are a few transaction IDs apart and provably share the epoch
        // context) under the half-window rule. All arithmetic is PostgreSQL
        // bigint; the result is returned as text.
        const { rows } = await world.observer.execute<{ pid: number; txid: string }>(sql`
          with anchor as (select ${monitor.monitorTxid}::bigint as full),
          waiter as (
            select a.pid, a.backend_xid::text::bigint as low
            from pg_stat_activity a
            where a.datname = ${monitor.database} and a.pid <> ${monitor.monitorPid}
              and a.wait_event_type = 'Lock' and a.backend_xid is not null
              and pg_blocking_pids(a.pid) @> array[${monitor.monitorPid}::int]
          )
          select w.pid, (a.full + (((w.low - (a.full % 4294967296)
            + 2147483648 + 4294967296) % 4294967296) - 2147483648))::text as txid
          from waiter w cross join anchor a`)
        assert.ok(rows.length <= 1, `Expected exactly one settlement waiter, observed ${rows.length}`)
        if (rows.length === 1) waiter = rows[0]
        else if (Date.now() >= deadline) {
          throw new Error('The settlement worker never reached the activation-control barrier')
        } else await delay(10)
      }
      assert.ok(waiter.txid, 'The blocked settlement backend already owns a transaction ID')
      // The delivery claim's own transaction ID, still visible on the leased
      // queue row while the settlement is blocked and the completion has not
      // run: an adjacent transaction the captured value must differ from.
      const leased = (await tx.execute<{ claimTxid: string }>(sql`
        select claim_txid::text as "claimTxid" from public.billing_outbox_events
        where state = 'leased'`)).rows
      assert.equal(leased.length, 1, 'Exactly the settling receipt holds a delivery lease')
      assert.ok(leased[0].claimTxid, 'The claim transaction ID is committed before settlement starts')
      return { txid: waiter.txid, monitorTxid: monitor.monitorTxid, claimTxid: leased[0].claimTxid }
    })
    committed = holder.release()
    assert.ok(batch, 'The settlement batch started under the capture barrier')
    const settled = await batch
    await committed
    return { ...holder.result, batch: settled }
  } finally {
    // Failure-safe observation: every failure path observes and settles both
    // started promises, so neither the settlement batch nor the barrier
    // transaction can dangle unobserved. holdBillingTransaction already
    // opens its barrier latch on its own failure paths; this additionally
    // covers rejections of either promise after the latch was handed over.
    const settled = (promise: Promise<unknown> | undefined) =>
      promise ? promise.then(() => undefined, () => undefined) : undefined
    await Promise.all([settled(batch), settled(committed)].filter(Boolean) as Promise<void>[])
  }
}

test('0017 races an independently verified fetch against webhook settlement in both commit orders', async (t) => {
  const { world, verifier, scope } = await installProviderWorld(t, 'dodv')
  const other = await world.openVerifier()
  for (const order of ['reconciliation-first', 'settlement-first'] as const) {
    const buyer = await world.newBuyer(order === 'reconciliation-first' ? 'racebuyera' : 'racebuyerb')
    const checkout = await world.admit(buyer)
    await world.dispatch(checkout)
    const checkoutRef = world.dispatchRef(checkout)
    const transactionRef = `pay_${randomUUID()}`
    const captureVersion = utc()
    const raw = Buffer.from(JSON.stringify({
      type: 'payment.succeeded', business_id: world.businessRef, timestamp: captureVersion,
      data: { payload_type: 'Payment', payment_id: transactionRef, status: 'succeeded', total_amount: 1000, tax: 0,
        currency: 'CAD', checkout_session_id: checkoutRef, created_at: captureVersion, updated_at: captureVersion },
    }))
    const key = Buffer.from('checkpoint 240 disposable webhook signing key')
    const timestamp = String(Math.floor(Date.now() / 1000))
    const id = `evt_${randomUUID()}`
    const signature = createHmac('sha256', key).update(`${id}.${timestamp}.`).update(raw).digest('base64')
    const verified = verifyDodoWebhook([
      ['webhook-id', id], ['webhook-timestamp', timestamp], ['webhook-signature', `v1,${signature}`],
    ], raw, [{
      merchantAccountId: world.merchantId, businessRef: world.businessRef, bindingGeneration: '1',
      keyGeneration: '1', current: { ref: 'fixture.current', secret: `whsec_${key.toString('base64')}` },
    }], Date.now())
    assert.equal(verified.status, 'verified')
    const captured = dodoWebhookEvidence(verified.delivery, {
      transactionRef, checkoutRef, businessRef: world.businessRef,
      comparableVersion: captureVersion, chargeTaxSemantics: 'qualified',
    })
    assert.equal(captured.status, 'ready_to_record')
    const fetchVersion = utc(Date.now() + 5000)
    const fetchEvidence = () => ({
      source: 'reconciliation', provider_type: 'payment.succeeded', disposition: 'ready',
      event_type: 'payment.captured', verified_version: fetchVersion, business_ref: world.businessRef,
      binding_generation: '1', transaction_ref: transactionRef, occurred_at: fetchVersion,
      payload_digest: world.digestHex(`race-fetch-${transactionRef}`),
      lookup_kind: 'reconcile_checkout', lookup_ref: checkoutRef, api_credential_ref: 'key.1',
      observed_state: 'succeeded',
      event_fields: {
        provider_checkout_ref: checkoutRef, provider_updated_at: fetchVersion, currency: 'CAD',
        total_minor: '1000', tax_minor: '0', subtotal_minor: '1000', tax_treatment: 'zero_tax',
      },
    })
    const lookup = sql`select * from commerce_access.read_dodo_invocation_target('reconcile_checkout',${checkout})`
    const bound = (rows: { merchant_account_id: string; provider_checkout_ref: string | null }[]) => {
      assert.equal(rows.length, 1, 'the pending-only initial lookup projects the dispatched checkout')
      assert.deepEqual({
        merchant: rows[0].merchant_account_id, checkoutRef: rows[0].provider_checkout_ref,
      }, { merchant: world.merchantId, checkoutRef },
        'the fetch target is bound to the exact merchant and dispatched checkout')
    }
    const provenance = () => one(world.admin.db, sql`
      select origin.payment_id, origin.webhook_event_id, origin.application_txid::text,
        p.checkout_id, p.account_id, p.merchant_account_id, p.provider_transaction_ref,
        p.total_minor::text, p.currency, c.provider_checkout_ref, c.route_version_id, c.catalog_price_id,
        d.provider_checkout_ref as dispatch_ref
      from public.billing_settlement_provenance origin
      join public.payments p on p.id = origin.payment_id
      join public.checkouts c on c.id = p.checkout_id
      join public.checkout_dispatch_state d on d.checkout_id = c.id
      where p.checkout_id = ${checkout}`)
    let canonical: Record<string, unknown>
    let expectedReceipt: string | null
    let settlement: Awaited<ReturnType<typeof captureSettlementTransaction>> | undefined
    if (order === 'reconciliation-first') {
      const fetch = await holdBillingTransaction(verifier, async (tx) => {
        bound((await tx.execute(lookup)).rows as { merchant_account_id: string; provider_checkout_ref: string | null }[])
        return record(tx, scope, fetchEvidence())
      })
      let incoming: Awaited<ReturnType<typeof holdBillingTransaction<Receipt>>> | undefined
      try {
        assert.equal(fetch.result.outcome, 'recorded')
        incoming = await holdBillingTransaction(other, (tx) => record(tx, scope, captured.evidence))
        assert.equal(incoming.result.outcome, 'recorded')
        // Both receipts are staged. Until the webhook transaction is released,
        // only reconciliation can settle.
        await fetch.release()
        settlement = await captureSettlementTransaction(world, () => world.worker.processBatch())
        assert.equal(settlement.batch.results[0]?.reason, 'settled')
        canonical = await provenance()
        expectedReceipt = fetch.result.event_id
        assert.equal(canonical.webhook_event_id, expectedReceipt,
          'the first committed reconciliation receipt is the canonical settlement provenance')
      } finally {
        await Promise.all([fetch.release(), incoming?.release()])
      }
      assert.equal((await world.worker.processBatch()).results[0]?.reason, 'ignored')
      assert.deepEqual(await record(other, scope, captured.evidence), { ...incoming.result, outcome: 'duplicate' })
      assert.deepEqual(await record(verifier, scope, fetchEvidence()), { ...fetch.result, outcome: 'duplicate' })
    } else {
      const started = latch()
      const gate = latch()
      const fetch = verifier.transaction(async (tx) => {
        bound((await tx.execute(lookup)).rows as { merchant_account_id: string; provider_checkout_ref: string | null }[])
        started.release()
        await gate.read
        return record(tx, scope, fetchEvidence())
      })
      void fetch.catch(() => {})
      let incoming: Receipt
      try {
        await Promise.race([started.read, fetch])
        incoming = await record(other, scope, captured.evidence)
        assert.equal(incoming.outcome, 'recorded')
        settlement = await captureSettlementTransaction(world, () => world.worker.processBatch())
        assert.equal(settlement.batch.results[0]?.reason, 'settled')
        canonical = await provenance()
        expectedReceipt = incoming.event_id
        assert.equal(canonical.webhook_event_id, expectedReceipt,
          'the first committed webhook receipt is the canonical settlement provenance')
      } finally {
        gate.release()
        await fetch
      }
      const receipt = await fetch
      assert.equal(receipt.outcome, 'recorded',
        'an in-flight verified fetch records after the settlement committed')
      assert.equal((await world.worker.processBatch()).results[0]?.reason, 'ignored')
      assert.deepEqual(await record(other, scope, captured.evidence), { ...incoming, outcome: 'duplicate' })
      assert.deepEqual(await record(verifier, scope, fetchEvidence()), { ...receipt, outcome: 'duplicate' })
    }
    const payment = await world.paymentRow(checkout)
    assert.ok(payment)
    assert.ok(canonical.application_txid)
    assert.deepEqual(canonical, {
      payment_id: payment.id, webhook_event_id: expectedReceipt, application_txid: canonical.application_txid,
      checkout_id: checkout, account_id: buyer.account.id, merchant_account_id: world.merchantId,
      provider_transaction_ref: transactionRef, total_minor: '1000', currency: 'CAD',
      provider_checkout_ref: checkoutRef, dispatch_ref: checkoutRef,
      route_version_id: world.routeVersionId, catalog_price_id: world.price.id,
    })
    assert.deepEqual(await provenance(), canonical, 'settlement provenance stays immutable across replay')
    assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
      { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
    // #245: the epoch-qualified transaction identity observed on the blocked
    // worker backend equals billing_settlement_provenance.application_txid on
    // the canonical settled payment, and none of the adjacent transactions —
    // the observer monitor, the delivery claim, the delivery completion —
    // can satisfy the equality. The receipt-state witness corroborates that
    // the same transaction flipped the receipt to processed. Every value is
    // an epoch-qualified 64-bit transaction ID compared as exact decimal
    // text; no value is derived from the persisted provenance under test.
    assert.ok(expectedReceipt)
    assert.ok(settlement, 'the settlement batch ran under an independent transaction capture')
    const witness = await one<{ committedTxid: string }>(world.admin.db, sql`
      select committed_txid::text as "committedTxid" from public.billing_event_application_commits
      where webhook_event_id = ${expectedReceipt}`)
    const completed = await one<{ completionTxid: string }>(world.admin.db, sql`
      select committed_txid::text as "completionTxid" from public.billing_outbox_delivery_commits
      where webhook_event_id = ${expectedReceipt}`)
    assert.equal(canonical.application_txid, settlement.txid,
      'the captured in-flight settlement transaction equals the committed application_txid')
    assert.equal(witness.committedTxid, settlement.txid,
      'the same settlement transaction flipped the receipt state')
    assert.notEqual(settlement.txid, settlement.monitorTxid,
      'the captured transaction is not the observer monitor transaction')
    assert.notEqual(settlement.txid, settlement.claimTxid,
      'the captured transaction is not the delivery claim transaction')
    assert.notEqual(settlement.txid, completed.completionTxid,
      'the captured transaction is not the delivery completion transaction')
  }
})

test('0017 retires a webhook slot for life and keeps the retirement isolated per merchant', async (t) => {
  const { world, verifier, scope } = await installProviderWorld(t, 'dodh')
  const { db } = world.admin
  const rotateTo = async (slot: string, rotation = utc(Date.now() - 1000)) => {
    await db.execute(sql`select id from public.payment_merchant_accounts where id = ${world.merchantId} for update`)
    await db.execute(sql`update commerce_access.provider_webhook_keysets
      set generation = generation + 1, current_slot_ref = ${slot}, previous_slot_ref = current_slot_ref,
        rotated_at = ${rotation}::timestamptz where merchant_account_id = ${world.merchantId}`)
  }
  const history = async () => (await db.execute<{ slot_ref: string; generation: string }>(sql`
    select slot_ref, generation::text as generation from commerce_access.provider_webhook_slot_history
      where merchant_account_id = ${world.merchantId} order by slot_ref`)).rows
  // A slot that rotates into the previous position is not yet retired.
  await rotateTo('fixture.new')
  assert.deepEqual(await history(), [])
  // The next rotation retires the slot that leaves the live row, for life.
  await rotateTo('fixture.next')
  assert.deepEqual(await history(), [{ slot_ref: 'fixture.current', generation: '3' }],
    'a slot that leaves the live row is retired into the lifetime history')
  // Neither the current nor the previous position may take a retired slot back.
  await assert.rejects(rotateTo('fixture.current'), (error) => code(error) === '23514',
    'a retired slot must never become current again')
  await assert.rejects(db.execute(sql`update commerce_access.provider_webhook_keysets
    set generation = 4, current_slot_ref = 'fixture.other', previous_slot_ref = 'fixture.current',
      rotated_at = clock_timestamp() where merchant_account_id = ${world.merchantId}`),
    (error) => code(error) === '23514', 'a retired slot must never become previous again')
  assert.deepEqual(await history(), [{ slot_ref: 'fixture.current', generation: '3' }],
    'a rejected rotation cannot alter the retirement ledger')
  await assert.rejects(db.execute(sql`delete from commerce_access.provider_webhook_slot_history`),
    (error) => code(error) === '23514', 'the retirement ledger is immutable')
  // The rotation-time expiry of the live previous slot is preserved, and the
  // retired slot never reaches a fresh verified candidate set.
  const candidates = await one<{ current: string; previous: string | null }>(verifier, sql`
    select current_slot_ref as current, previous_slot_ref as previous
    from commerce_access.read_dodo_verifier_candidates() where merchant_account_id = ${world.merchantId}`)
  assert.deepEqual(candidates, { current: 'fixture.next', previous: 'fixture.new' })
  // The retirement is isolated per merchant: the same slot reference still
  // provisions a different merchant.
  const otherMerchant = await world.newMerchant('drain_only')
  await db.execute(sql`insert into commerce_access.provider_webhook_keysets
    (environment,merchant_account_id,generation,current_slot_ref) values ('test',${otherMerchant},1,'fixture.current')`)
  await db.execute(sql`update commerce_access.provider_webhook_keysets
    set generation = 2, current_slot_ref = 'fixture.other', previous_slot_ref = 'fixture.current',
      rotated_at = clock_timestamp() where merchant_account_id = ${otherMerchant}`)
  assert.equal((await one<{ count: number }>(db, sql`select count(*)::int AS count
    from commerce_access.provider_webhook_slot_history where merchant_account_id = ${otherMerchant}`)).count, 0,
    'a different merchant may still run the same slot reference')
  void scope
})

test('0017 retires a departing slot immediately when no previous slot exists and keeps the retirement authoritative', async (t) => {
  const { world, verifier } = await installProviderWorld(t, 'dodw')
  const { db } = world.admin
  const owner = world.connectOwner(1)
  const monitor = world.admin.db
  const history = async (merchant = world.merchantId) => (await db.execute<{ slot_ref: string; generation: string }>(sql`
    select slot_ref, generation::text as generation from commerce_access.provider_webhook_slot_history
    where merchant_account_id = ${merchant} order by retired_at, slot_ref`)).rows
  const rotateTo = async (executor: Executor, slot: string, rotation = utc(Date.now() - 1000)) => {
    await executor.execute(sql`select id from public.payment_merchant_accounts where id = ${world.merchantId} for update`)
    await executor.execute(sql`update commerce_access.provider_webhook_keysets
      set generation = generation + 1, current_slot_ref = ${slot}, previous_slot_ref = current_slot_ref,
        rotated_at = ${rotation}::timestamptz, current_revoked_at = null where merchant_account_id = ${world.merchantId}`)
  }
  const candidates = async () => one<{ current: string; previous: string | null }>(verifier, sql`
    select current_slot_ref as current, previous_slot_ref as previous
    from commerce_access.read_dodo_verifier_candidates() where merchant_account_id = ${world.merchantId}`)
  // Immediate revocation: the only slot is revoked in place (no previous slot
  // exists yet), and the verifier candidate set fails closed at once.
  await db.execute(sql`update commerce_access.provider_webhook_keysets
    set generation = generation + 1, current_revoked_at = clock_timestamp()
    where merchant_account_id = ${world.merchantId}`)
  assert.deepEqual(await history(), [], 'an in-place revocation retires nothing while the slot stays current')
  assert.deepEqual((await verifier.execute(sql`
    select current_slot_ref from commerce_access.read_dodo_verifier_candidates()
    where merchant_account_id = ${world.merchantId}`)).rows, [],
    'an immediately revoked current slot fails the verifier candidate set closed')
  // Departure when the previous slot is absent: the revoked slot is replaced by
  // a fresh slot without maintaining a previous position, so the replacement
  // keeps previous_slot_ref NULL. The departing slot must still retire for
  // life: a NULL in the exclusion must not silently drop the departure.
  await db.execute(sql`update commerce_access.provider_webhook_keysets
    set generation = generation + 1, current_slot_ref = 'fixture.revoked', current_revoked_at = null
    where merchant_account_id = ${world.merchantId}`)
  assert.deepEqual(await history(), [{ slot_ref: 'fixture.current', generation: '3' }],
    'a slot that leaves the live row without a previous position is retired for life')
  assert.deepEqual(await candidates(), { current: 'fixture.revoked', previous: null },
    'the replacement slot serves while the departed slot is gone')
  // Revival attempts: the retired slot must never serve as current or previous.
  await assert.rejects(rotateTo(db, 'fixture.current'), (error) => code(error) === '23514',
    'a departed slot must never become current again')
  await assert.rejects(db.execute(sql`update commerce_access.provider_webhook_keysets
    set generation = generation + 1, current_slot_ref = 'fixture.other', previous_slot_ref = 'fixture.current',
      rotated_at = clock_timestamp() where merchant_account_id = ${world.merchantId}`),
    (error) => code(error) === '23514', 'a departed slot must never become previous again')
  assert.deepEqual(await history(), [{ slot_ref: 'fixture.current', generation: '3' }],
    'a rejected revival cannot alter the retirement ledger')
  // Multiple rotations record their own departures and keep the generation
  // monotonic; the long-retired slot stays retired through them all. The first
  // rotation from the never-rotated row may carry a past rotation instant, so
  // the actual rotation-time expiry of the live previous slot is observable.
  await rotateTo(db, 'fixture.second', utc(Date.now() - 26 * 60 * 60 * 1000))
  assert.deepEqual(await history(), [{ slot_ref: 'fixture.current', generation: '3' }])
  assert.deepEqual(await candidates(), { current: 'fixture.second', previous: null },
    'a previous slot rotated more than 24 hours ago is expired')
  await rotateTo(db, 'fixture.third', utc(Date.now() - 2000))
  assert.deepEqual(await history(), [{ slot_ref: 'fixture.current', generation: '3' },
    { slot_ref: 'fixture.revoked', generation: '5' }],
    'each slot that leaves the live row retires for life, in departure order')
  assert.deepEqual(await candidates(), { current: 'fixture.third', previous: 'fixture.second' },
    'a previous slot rotated inside the 24 hour window still projects')
  await assert.rejects(rotateTo(db, 'fixture.current'), (error) => code(error) === '23514',
    'a slot retired before several further rotations never revives')
  await assert.rejects(db.execute(sql`update commerce_access.provider_webhook_keysets
    set current_slot_ref = 'fixture.nogen' where merchant_account_id = ${world.merchantId}`),
    (error) => code(error) === '23514', 'a keyset change still requires a new generation')
  assert.deepEqual(await history(), [{ slot_ref: 'fixture.current', generation: '3' },
    { slot_ref: 'fixture.revoked', generation: '5' }])
  // Concurrent rotation: a second independent owner session waits on the
  // actual merchant lock while the first rotation is still in flight, then
  // records its own departure exactly once.
  const secondOwner = world.connectOwner(1)
  const started = latch()
  const staged = latch()
  const finish = latch()
  let waiter = 0
  let second: Promise<unknown> | undefined
  const first = await holdBillingTransaction(owner, (tx) => rotateTo(tx, 'fixture.concurrent.a', utc(Date.now() - 1500)))
  try {
    second = secondOwner.transaction(async (tx) => {
      await tx.execute(sql`set local statement_timeout = '10s'`)
      waiter = await pid(tx)
      started.release()
      await rotateTo(tx, 'fixture.concurrent.b', utc(Date.now() - 1000))
      staged.release()
      await finish.read
    })
    void second.catch(() => {})
    await Promise.race([started.read, second])
    await blockedBy(monitor, waiter, first.pid)
    await first.release()
    await Promise.race([staged.read, second])
    // A retirement-history FK also takes KEY SHARE. NO KEY UPDATE is compatible
    // with that incidental lock and detects the explicit merchant lock instead.
    await assert.rejects(owner.execute(sql`
      select id from public.payment_merchant_accounts where id = ${world.merchantId} for no key update nowait`),
      (error) => code(error) === '55P03', 'the second rotation retains the merchant lock through the staged keyset update')
  } finally {
    finish.release()
    await Promise.all([first.release(), second])
  }
  assert.deepEqual(await history(), [{ slot_ref: 'fixture.current', generation: '3' },
    { slot_ref: 'fixture.revoked', generation: '5' }, { slot_ref: 'fixture.second', generation: '6' },
    { slot_ref: 'fixture.third', generation: '7' }],
    'each concurrent rotation retires its own departing slot exactly once')
  const keyset = await one(monitor, sql`select generation::text as generation, current_slot_ref, previous_slot_ref
    from commerce_access.provider_webhook_keysets where merchant_account_id = ${world.merchantId}`)
  assert.deepEqual({ generation: keyset.generation, current: keyset.current_slot_ref, previous: keyset.previous_slot_ref },
    { generation: '7', current: 'fixture.concurrent.b', previous: 'fixture.concurrent.a' },
    'the concurrent rotations keep a monotonic generation')
  assert.deepEqual(await candidates(), { current: 'fixture.concurrent.b', previous: 'fixture.concurrent.a' })
  // A revocation instant inside the rotation window still expires the previous
  // slot; the monotonic guard keeps that revocation irreversible.
  await db.execute(sql`update commerce_access.provider_webhook_keysets
    set generation = generation + 1, previous_revoked_at = clock_timestamp() - interval '25 hours'
    where merchant_account_id = ${world.merchantId}`)
  assert.deepEqual(await candidates(), { current: 'fixture.concurrent.b', previous: null },
    'a previous-slot revocation expires the previous slot at its instant')
  await assert.rejects(db.execute(sql`update commerce_access.provider_webhook_keysets
    set generation = generation + 1, previous_revoked_at = null
    where merchant_account_id = ${world.merchantId}`),
    (error) => code(error) === '23514', 'a previous-slot revocation is irreversible')
  assert.deepEqual(await history(), [{ slot_ref: 'fixture.current', generation: '3' },
    { slot_ref: 'fixture.revoked', generation: '5' }, { slot_ref: 'fixture.second', generation: '6' },
    { slot_ref: 'fixture.third', generation: '7' }], 'revocation-only changes retire nothing')
  // Merchant isolation: the same slot reference still provisions another merchant.
  const otherMerchant = await world.newMerchant('drain_only')
  await db.execute(sql`insert into commerce_access.provider_webhook_keysets
    (environment,merchant_account_id,generation,current_slot_ref) values ('test',${otherMerchant},1,'fixture.current')`)
  await db.execute(sql`update commerce_access.provider_webhook_keysets
    set generation = 2, current_slot_ref = 'fixture.other', previous_slot_ref = 'fixture.current',
      rotated_at = clock_timestamp() - interval '26 hours' where merchant_account_id = ${otherMerchant}`)
  await db.execute(sql`update commerce_access.provider_webhook_keysets
    set generation = 3, current_slot_ref = 'fixture.fresh', previous_slot_ref = current_slot_ref,
      rotated_at = clock_timestamp() where merchant_account_id = ${otherMerchant}`)
  assert.deepEqual(await history(otherMerchant), [{ slot_ref: 'fixture.current', generation: '3' }],
    'a different merchant runs its own retirement history for the same slot reference')
})

test('0017 denies a revoked provider binding on every successor that retains commerce', async (t) => {
  const { world } = await installProviderWorld(t, 'dodi')
  const { db } = world.admin
  const commercePublication = await world.currentPublication()
  // A first presentation successor commits while the binding is intact, so the
  // revoked-binding denials below run against a distinct rollback target.
  const initial = await world.publishPresentationChange().then(() => 'published', () => 'denied')
  assert.equal(initial, 'published', 'a presentation successor publishes while the binding is intact')
  const revoke = () => db.execute(sql`update commerce_access.provider_merchant_bindings
    set revoked_at = clock_timestamp() where deployment_id = ${world.deploymentId} and merchant_account_id = ${world.merchantId}`)
  await revoke()
  // The protected SQL writer independently denies the same route at its final
  // check. Detect a missing application precheck before that backstop runs.
  await db.execute(sql`
    create function commerce_access.fixture_unexpected_successor() returns trigger
    language plpgsql as $$ begin
      raise exception 'Application route precheck was skipped' using errcode = '42501';
    end $$;
    create trigger fixture_unexpected_successor before insert on public.config_publications
      for each row execute function commerce_access.fixture_unexpected_successor()
  `)
  try {
    await assert.rejects(world.publishPresentationChange('#EFF7F6'), /unavailable/,
      'a presentation-only successor denies the revoked provider binding')
    await assert.rejects(world.rollbackPublication({ id: commercePublication.id, version: commercePublication.version }),
      /unavailable/, 'a rollback successor denies the revoked provider binding')
  } finally {
    await db.execute(sql`drop trigger fixture_unexpected_successor on public.config_publications;
      drop function commerce_access.fixture_unexpected_successor()`)
  }
  await db.execute(sql`update commerce_access.provider_merchant_bindings set generation = 2, revoked_at = null
    where deployment_id = ${world.deploymentId} and merchant_account_id = ${world.merchantId}`)
  const presented = await world.publishPresentationChange('#FDF2E9').then(() => 'published', () => 'denied')
  assert.equal(presented, 'published', 'a re-provisioned binding publishes a presentation successor')
  const presentation = await world.currentPublication()
  assert.equal(presentation.version, commercePublication.version + 2)
  const rolledBack = await world.rollbackPublication({ id: commercePublication.id, version: commercePublication.version })
    .then(() => 'rolled', () => 'denied')
  assert.equal(rolledBack, 'rolled', 'a re-provisioned binding publishes a rollback successor')
  const rolled = await world.currentPublication()
  assert.equal(rolled.version, commercePublication.version + 3)
})

test('0017 protects retained-commerce successors under the restricted SQL writers', async (t) => {
  const { world } = await installProviderWorld(t, 'doddirect')
  const monitor = world.admin.db
  const publisher = world.connect('governance', 1)
  const authority = world.connect('authority', 1)
  const owner = world.connectOwner(1)
  const publicationRef = (publication: { id: string; version: number }) => ({ kind: 'published', publication })
  const snapshot = (id: string) => one<{
    settings: { presentation: { brand: Record<string, string> }; governance: {
      roles: { permissions: { action: string; section?: string }[] }[]
      environment?: string; version?: string
    } }
    catalog_id: string
  }>(monitor, sql`
    select p.catalog_id, s.settings from public.config_publications p
    join public.settings_versions s on s.environment = p.environment and s.id = p.settings_id
    where p.environment = 'test' and p.id = ${id}`)
  async function setBinding(tx: Executor, revoked: boolean) {
    await tx.execute(sql`select id from public.payment_merchant_accounts where id = ${world.merchantId} for update`)
    await tx.execute(sql`update commerce_access.provider_merchant_bindings
      set generation = generation + 1, revoked_at = case when ${revoked} then clock_timestamp() else null end
      where deployment_id = ${world.deploymentId} and merchant_account_id = ${world.merchantId}`)
  }
  function writerContext() {
    const actor = world.governanceActor()
    return JSON.stringify({
      environment: 'test', deployment: world.deploymentId, issuer: actor.identity.issuer,
      actorId: actor.accountId, subject: actor.identity.subject, policyVersion: actor.identityPolicyVersion,
      expiresAt: new Date(actor.sessionExpiresAt).toISOString(), deadline: new Date(actor.deadline).toISOString(),
    })
  }
  async function successor(action: 'settings.publish' | 'settings.rollback', highlight: string,
    target?: { id: string; version: number }) {
    const active = await world.currentPublication()
    const { settings, catalog_id: catalogId } = await snapshot(target?.id ?? active.id)
    if (!target) settings.presentation.brand['--rs-brand-highlight'] = highlight
    const reason = 'Retained commerce SQL writer fixture'
    const expectedActivePublication = publicationRef(active)
    const request = target
      ? { requestId: randomUUID(), reason, expectedActivePublication, target: publicationRef(target) }
      : { requestId: randomUUID(), reason, proposal: { schemaVersion: 1, reason, expectedActivePublication,
        changes: [{ section: 'presentation', values: settings.presentation.brand }] } }
    const publicationId = randomUUID()
    const settingsId = randomUUID()
    const candidate = JSON.stringify({ settings, settingsId, catalogId, publicationId, summary: {} })
    return { publicationId, settingsId, write: (tx: Executor) => one(tx, sql`
      select governance_access.write_settings_publication(${writerContext()}::jsonb,
        ${action}, ${JSON.stringify(request)}::jsonb, ${candidate}::jsonb) AS receipt`).catch((error: unknown) => {
        throw error instanceof Error && error.cause ? error.cause : error
      }) }
  }
  const deniedRoute = (error: unknown) => code(error) === '55000'
    && error instanceof Error && /Route qualification unavailable/.test(String(error.cause ?? error))
  const initial = await world.currentPublication()
  const seed = await successor('settings.publish', '#FFDD88')
  await seed.write(publisher)
  assert.equal((await world.currentPublication()).id, seed.publicationId)

  // A healthy authorized call commits first. An owner following merchant-before-
  // binding order must wait for the writer to release its authority locks.
  for (const action of ['settings.publish', 'settings.rollback'] as const) {
    const target = action === 'settings.rollback' ? initial : undefined
    const plan = await successor(action, '#FFCC88', target)
    const held = await holdBillingTransaction(publisher, plan.write)
    let revokerPid = 0
    const revoking = latch()
    const revocation = owner.transaction(async (tx) => {
      revokerPid = await pid(tx)
      revoking.release()
      await setBinding(tx, true)
    })
    void revocation.catch(() => {})
    try {
      await Promise.race([revoking.read, revocation])
      await blockedBy(monitor, revokerPid, held.pid)
    } finally {
      await held.release()
      await revocation
    }
    assert.equal((await world.currentPublication()).id, plan.publicationId)
    assert.equal((await snapshot(plan.publicationId)).catalog_id, (await snapshot(initial.id)).catalog_id)
    await owner.transaction((tx) => setBinding(tx, false))
    if (action === 'settings.rollback') {
      const update = await successor('settings.publish', '#FFDD88')
      await update.write(publisher)
    }
  }

  // A committed revocation before the restricted successor must make the
  // successor and its settings, audit and outbox roll back together.
  const before = await world.currentPublication()
  async function assertRolledBack({ publicationId, settingsId }: { publicationId: string; settingsId: string }) {
    assert.deepEqual(await world.currentPublication(), before)
    assert.deepEqual(await one(monitor, sql`select
      exists(select from public.config_publications where id = ${publicationId}) as publication,
      exists(select from public.settings_versions where id = ${settingsId}) as settings,
      exists(select from public.operator_actions where target_id = ${publicationId}) as audit,
      exists(select from public.outbox_events where aggregate_id = ${publicationId}) as outbox`),
    { publication: false, settings: false, audit: false, outbox: false })
  }
  for (const action of ['settings.publish', 'settings.rollback'] as const) {
    const plan = await successor(action, '#FFCC88', action === 'settings.rollback' ? initial : undefined)
    const revokeFirst = await holdBillingTransaction(owner, (tx) => setBinding(tx, true))
    let writerPid = 0
    const writing = latch()
    const attempted = publisher.transaction(async (tx) => {
      writerPid = await pid(tx)
      writing.release()
      return plan.write(tx)
    })
    const rejected = assert.rejects(attempted, deniedRoute, 'restricted SQL writer must deny a revoked retained route')
    void rejected.catch(() => {})
    try {
      await Promise.race([writing.read, attempted])
      await blockedBy(monitor, writerPid, revokeFirst.pid)
    } finally {
      await revokeFirst.release()
      await rejected
    }
    await assertRolledBack(plan)
    await owner.transaction((tx) => setBinding(tx, false))
  }

  // The dedicated authority login can also publish a governance-only successor
  // carrying the active commerce routes. Its entry point must apply the same gate.
  const { settings: { governance: policy } } = await snapshot(before.id)
  delete policy.environment
  delete policy.version
  policy.roles[0].permissions = policy.roles[0].permissions.filter((permission) =>
    permission.action !== 'settings.history.read' || permission.section !== 'privacy')
  const policyRequest = () => JSON.stringify({ requestId: randomUUID(), reason: 'Retained route on governance change',
    policy, expectedActivePublication: publicationRef(before) })
  const activate = () => one(authority, sql`select governance_access.activate_governance_policy(
    ${writerContext()}::jsonb, ${policyRequest()}::jsonb) AS receipt`)
  await owner.transaction((tx) => setBinding(tx, true))
  await assert.rejects(activate, deniedRoute, 'authority SQL writer must deny a revoked retained route')
  assert.deepEqual(await world.currentPublication(), before)
  await owner.transaction((tx) => setBinding(tx, false))
  await activate()
  assert.equal((await world.currentPublication()).version, before.version + 1)
})

test('0017 asserts the successor route registry in canonical merchant order across independent sessions', async (t) => {
  const { world } = await installProviderWorld(t, 'dodk')
  const { db } = world.admin
  const owner = world.connectOwner(1)
  const monitor = world.admin.db
  // A second merchant with its own approved route joins the published set.
  const merchantB = randomUUID()
  const routeB = randomUUID()
  const approvalB = randomUUID()
  // The policy schema orders routes by route key, so the route key of the second
  // merchant is chosen to oppose the canonical merchant UUID order: the
  // registry assertion's canonical order is then observable independently of the
  // random UUID draw (and deterministically detectable when it is removed).
  const routeKeyB = world.merchantId < merchantB ? 'aaa-fixture-route-b' : 'zzz-fixture-route-b'
  const businessB = `fixture-business-b`
  const qualificationB = `dodk-route-b.${world.suffix}`
  const releaseDigest = await db.transaction(async (tx) => {
    await tx.execute(sql`
      insert into public.payment_merchant_accounts
          (id,environment,seller_id,provider,provider_merchant_ref,api_credential_ref,webhook_secret_ref,state)
        select ${merchantB},environment,seller_id,provider,${businessB},api_credential_ref,webhook_secret_ref,'active'
        from public.payment_merchant_accounts where id = ${world.merchantId}
    `)
    const { rows: [release] } = await tx.execute<{ digest: string }>(sql`
      insert into public.release_approvals
          (id,environment,deployment_id,signer_account_id,designation_version,publication_id,catalog_id,purpose,target_evidence_digest)
        select ${approvalB},a.environment,a.deployment_id,a.signer_account_id,a.designation_version,
          a.publication_id,a.catalog_id,a.purpose,
          encode(sha256(convert_to(array_to_json(array['commerce-route.1',v.environment::text,
            a.deployment_id,${routeB},${routeKeyB},v.version::text,s.id::text,s.founder_account_id::text,
            s.support_contact_ref,${merchantB},m.provider,${businessB},m.api_credential_ref,m.webhook_secret_ref,
            v.seller_disclosure_ref,v.seller_disclosure_label,
            (select string_agg(code,',' order by position) from
              jsonb_array_elements_text(v.supported_markets) with ordinality as market(code,position)),
            'USD',v.remittance_currency,v.bank_credit_currency,v.settlement_account_ref,v.evidence_ref
          ])::text,'UTF8')),'hex')
        from public.settlement_route_versions v
        join public.release_approvals a on a.environment=v.environment and a.id=v.release_approval_id
        join public.seller_profiles s on s.environment=v.environment and s.id=v.seller_id
        join public.payment_merchant_accounts m on m.environment=v.environment and m.id=v.merchant_account_id
        where v.id=${world.routeVersionId} returning target_evidence_digest AS digest
    `)
    await tx.execute(sql`insert into public.settlement_route_versions
        (id,environment,seller_id,merchant_account_id,route_key,version,supported_markets,charge_currency,
          remittance_currency,bank_credit_currency,seller_disclosure_ref,seller_disclosure_label,settlement_account_ref,
          evidence_ref,release_approval_id,digest_sha256)
      select ${routeB},environment,seller_id,${merchantB},${routeKeyB},version,supported_markets,'USD',
          remittance_currency,bank_credit_currency,seller_disclosure_ref,seller_disclosure_label,settlement_account_ref,
          evidence_ref,${approvalB},${release.digest}
      from public.settlement_route_versions where id=${world.routeVersionId}`)
    return release.digest
  })
  await provisionDodoBinding(db, world.deploymentId, merchantB)
  // The second route mirrors the original registry row under the new key.
  const { rows: [registryRow] } = await db.execute<{
    seller_profile_id: string; supported_markets: string[]; charge_currency: string; remittance_currency: string
    bank_credit_currency: string; seller_disclosure_ref: string; seller_disclosure_label: string
  }>(sql`
    select seller_id::text as seller_profile_id, supported_markets, charge_currency, remittance_currency,
      bank_credit_currency, seller_disclosure_ref, seller_disclosure_label
    from public.settlement_route_versions where id = ${routeB}`)
  const { qualification: _dropped, ...secondRouteFields } = {
    routeKey: routeKeyB, sellerProfileId: registryRow.seller_profile_id, merchantAccountId: merchantB,
    routeVersionId: routeB, provider: 'dodo',
    sellerOfRecord: { reference: registryRow.seller_disclosure_ref, label: registryRow.seller_disclosure_label },
    supportedMarkets: registryRow.supported_markets, chargeCurrency: registryRow.charge_currency,
    remittanceCurrency: registryRow.remittance_currency, bankCreditCurrency: registryRow.bank_credit_currency,
    qualification: qualificationB,
  }
  await db.execute(sql`insert into public.identity_qualifications (environment, deployment_id, id, evidence)
    values ('test', ${world.deploymentId}, ${qualificationB}, ${JSON.stringify({
      ...secondRouteFields, id: qualificationB, environment: 'test', kind: 'commerce-seller-route',
      source: 'local-publication', status: 'current', releaseOwnerApprovalDigest: releaseDigest,
    })}::jsonb)`)
  const secondRoute = { ...secondRouteFields, qualification: qualificationB }
  const { rows: [policy] } = await db.execute<{ commerce: unknown }>(sql`
    select s.settings->'commerce' as commerce from public.config_publications p
    join public.settings_versions s on s.environment = p.environment and s.id = p.settings_id
    join public.active_config_publications a on a.environment = p.environment and a.publication_id = p.id
    where p.environment = 'test'
  `)
  const published = policy.commerce as { routes: { qualification: string; routeKey: string; sellerProfileId: string;
    merchantAccountId: string; routeVersionId: string; provider: string; sellerOfRecord: { reference: string; label: string };
    supportedMarkets: string[]; chargeCurrency: string; remittanceCurrency: string; bankCreditCurrency: string }[] }
  const originalRoute = published.routes.find((route) => route.routeVersionId === world.routeVersionId)
  assert.ok(originalRoute)
  const order = [originalRoute.merchantAccountId, merchantB].sort()
  const reversedSettingsOrder = order[0] === originalRoute.merchantAccountId
    ? [secondRoute, originalRoute] : [originalRoute, secondRoute]
  assert.notEqual(reversedSettingsOrder[0].merchantAccountId, order[0],
    'the settings order must oppose the canonical merchant order')
  // Holder takes the canonically first merchant; the publication must reach that
  // merchant first regardless of the settings order.
  const holder = await holdBillingTransaction(owner, (tx) => tx.execute(sql`
    select id from public.payment_merchant_accounts where id = ${order[0]}::uuid for update`))
  const publication = world.publishCommerceWithRoutes(1300, reversedSettingsOrder)
  const waitOn = async (blocker: number) => {
    const limit = Date.now() + 8000
    do {
      const result = await monitor.execute<{ pid: number }>(sql`select pid from pg_stat_activity
        where datname = current_database() and ${blocker}::int = any(pg_blocking_pids(pid))`)
      if (result.rows.length) return result.rows[0].pid
      await delay(10)
    } while (Date.now() < limit)
    return assert.fail('No operation waited on the holder')
  }
  const before = await world.currentPublication()
  try {
    void await waitOn(holder.pid)
    // While the publication waits on the canonically first merchant, the canonically
    // last merchant must still be lockable: the publication has not reached it yet.
    const probe = await monitor.transaction(async (tx) => {
      await tx.execute(sql`select id from public.payment_merchant_accounts
        where id = ${order[1]}::uuid for update nowait`)
      throw new Error('probe rollback')
    }).then(() => 'committed', (error: unknown) => error instanceof Error && error.message === 'probe rollback'
      ? 'rolled-back' : 'unexpected')
    assert.equal(probe, 'rolled-back',
      'the publication must not hold the canonically last merchant while waiting on the first')
  } finally {
    await holder.release()
  }
  await publication
  const committed = await world.currentPublication()
  assert.equal(committed.version, before.version + 1)
})

test('0017 keeps readiness exact against unauthorized named grants and PUBLIC provider access', async (t) => {
  const { world, verifier, scope } = await installProviderWorld(t, 'dodp2')
  const { db } = world.admin
  await world.store.checkReadiness()
  // An unauthorized named grant on a provider table denies readiness.
  await db.execute(sql`grant select on commerce_access.provider_ingress_observations to resume_governance_runtime`)
  await assert.rejects(world.store.checkReadiness(), /Commerce provider database boundary unavailable/,
    'an unauthorized named grant on a provider table denies readiness')
  await db.execute(sql`revoke select on commerce_access.provider_ingress_observations from resume_governance_runtime`)
  await world.store.checkReadiness()
  // PUBLIC access on a provider table denies readiness.
  await db.execute(sql`grant select on commerce_access.provider_webhook_keysets to public`)
  await assert.rejects(world.store.checkReadiness(), /Commerce provider database boundary unavailable/,
    'PUBLIC access on a provider table denies readiness')
  await db.execute(sql`revoke select on commerce_access.provider_webhook_keysets from public`)
  await world.store.checkReadiness()
  // A named grant on the verifier-only writer denies readiness even though the
  // commerce role itself still cannot execute it.
  await db.execute(sql`grant execute on function commerce_access.record_dodo_evidence(uuid,uuid,jsonb)
    to resume_governance_runtime`)
  await assert.rejects(world.store.checkReadiness(), /Commerce provider database boundary unavailable/,
    'a named grant on the verifier writer denies readiness')
  await db.execute(sql`revoke execute on function commerce_access.record_dodo_evidence(uuid,uuid,jsonb)
    from resume_governance_runtime`)
  // PUBLIC access on a provider helper denies readiness.
  await db.execute(sql`grant execute on function commerce_access.dodo_scope() to public`)
  await assert.rejects(world.store.checkReadiness(), /Commerce provider database boundary unavailable/,
    'PUBLIC access on a provider helper denies readiness')
  await db.execute(sql`revoke execute on function commerce_access.dodo_scope() from public`)
  await world.store.checkReadiness()
  // An exact per-signature allowed grant: the commerce reader must not be
  // executable by the verifier runtime even though each signature allows one
  // of the two runtime roles. The actual verifier login really gains the
  // unauthorized call while the grant is live.
  await db.execute(sql`grant execute on function
    commerce_access.has_provisioned_merchant_binding(public.governance_environment,text,uuid)
    to resume_provider_verifier`)
  await assert.rejects(world.store.checkReadiness(), /Commerce provider database boundary unavailable/,
    'a cross-role grant on the commerce reader denies readiness')
  assert.equal((await verifier.execute(sql`select commerce_access.has_provisioned_merchant_binding(
    'test',${world.deploymentId},${world.merchantId}::uuid) as bound`)).rows[0].bound, true,
    'the rogue verifier grant is actually exercisable by the verifier login')
  await db.execute(sql`revoke execute on function
    commerce_access.has_provisioned_merchant_binding(public.governance_environment,text,uuid)
    from resume_provider_verifier`)
  await world.store.checkReadiness()
  await assert.rejects(verifier.execute(sql`select commerce_access.has_provisioned_merchant_binding(
    'test',${world.deploymentId},${world.merchantId}::uuid) as bound`), (error) => code(error) === '42501',
    'the verifier login loses the unauthorized call again')
  // Removing the single allowed grant on a verifier function denies readiness,
  // and the actual verifier login loses the read until the grant is restored.
  await db.execute(sql`revoke execute on function commerce_access.read_dodo_verifier_candidates()
    from resume_provider_verifier`)
  await assert.rejects(world.store.checkReadiness(), /Commerce provider database boundary unavailable/,
    'a missing verifier grant on the candidate reader denies readiness')
  await assert.rejects(verifier.execute(sql`select * from commerce_access.read_dodo_verifier_candidates()`),
    (error) => code(error) === '42501', 'the verifier login cannot read candidates without its grant')
  await db.execute(sql`grant execute on function commerce_access.read_dodo_verifier_candidates()
    to resume_provider_verifier`)
  await world.store.checkReadiness()
  assert.equal((await verifier.execute(sql`select * from commerce_access.read_dodo_verifier_candidates()`)).rows.length,
    1, 'the restored verifier grant serves the candidate read again')
  // A named column ACL on a provider table denies readiness even though no
  // table-level grant exists: the actual governance login really gains that
  // single column while the grant is live.
  await db.execute(sql`grant select (merchant_account_id) on commerce_access.provider_webhook_keysets
    to resume_governance_runtime`)
  await assert.rejects(world.store.checkReadiness(), /Commerce provider database boundary unavailable/,
    'a named column grant on a provider table denies readiness')
  const governance = world.connect('governance')
  assert.equal((await governance.execute(sql`select merchant_account_id from
    commerce_access.provider_webhook_keysets`)).rows.length, 1,
    'the rogue column grant is actually exercisable by the governance login')
  await assert.rejects(governance.execute(sql`select generation from commerce_access.provider_webhook_keysets`),
    (error) => code(error) === '42501', 'the column grant exposes only its named column')
  await db.execute(sql`revoke select (merchant_account_id) on commerce_access.provider_webhook_keysets
    from resume_governance_runtime`)
  await world.store.checkReadiness()
  await assert.rejects(governance.execute(sql`select merchant_account_id from
    commerce_access.provider_webhook_keysets`), (error) => code(error) === '42501',
    'the governance login loses the rogue column read again')
  // The verifier surface itself stays functional after the probes.
  assert.equal((await record(verifier, scope, webhook(world))).outcome, 'evidence_only')
})

test('0017 denies delegable runtime EXECUTE grants in both readiness probes', async (t) => {
  const { world, verifier } = await installProviderWorld(t, 'dodgrant')
  const { db } = world.admin
  const scope = { environment: 'test' as const, deploymentId: world.deploymentId }
  const candidate = sql`commerce_access.read_dodo_verifier_candidates()`
  await checkDodoVerifierReadiness(verifier, scope)
  await db.execute(sql`grant execute on function ${candidate} to resume_provider_verifier with grant option`)
  try {
    assert.equal((await one(verifier, sql`select has_function_privilege(current_user,
      'commerce_access.read_dodo_verifier_candidates()', 'EXECUTE WITH GRANT OPTION') AS can_delegate`)).can_delegate, true)
    await assert.rejects(world.store.checkReadiness(), /Commerce provider database boundary unavailable/,
      'commerce readiness denies a delegable verifier grant')
    await assert.rejects(checkDodoVerifierReadiness(verifier, scope), /Provider verifier database role unavailable/,
      'verifier readiness denies a delegable verifier grant')
  } finally {
    await db.execute(sql`revoke grant option for execute on function ${candidate} from resume_provider_verifier`)
  }
  await world.store.checkReadiness()
  await checkDodoVerifierReadiness(verifier, scope)

  const binding = sql`commerce_access.has_provisioned_merchant_binding(public.governance_environment,text,uuid)`
  await db.execute(sql`grant execute on function ${binding} to resume_commerce_runtime with grant option`)
  try {
    assert.equal((await one(world.connect('commerce'), sql`select has_function_privilege(current_user,
      'commerce_access.has_provisioned_merchant_binding(public.governance_environment,text,uuid)',
      'EXECUTE WITH GRANT OPTION') AS can_delegate`)).can_delegate, true)
    await assert.rejects(world.store.checkReadiness(), /Commerce provider database boundary unavailable/,
      'commerce readiness denies a delegable commerce grant')
  } finally {
    await db.execute(sql`revoke grant option for execute on function ${binding} from resume_commerce_runtime`)
  }
  await world.store.checkReadiness()
  await checkDodoVerifierReadiness(verifier, scope)
})

test('0017 fails closed for an overprivileged verifier login that escapes the verifier role', async (t) => {
  const { world, verifier, scope } = await installProviderWorld(t, 'dodq')
  const overprivileged = await world.openVerifier('test', world.deploymentId, 'resume_governance_runtime')
  assert.deepEqual((await overprivileged.execute(sql`select * from commerce_access.read_dodo_verifier_candidates()`)).rows,
    [], 'a verifier login with an additional role is unbound')
  assert.deepEqual(await record(overprivileged, scope, webhook(world)), denied('access_denied'))
  // The correctly bound verifier on the same deployment keeps working.
  assert.equal((await record(verifier, scope, webhook(world, { transaction_ref: `pay_${randomUUID()}` }))).outcome,
    'evidence_only')
})

test('0017 runs governance approval, publication and rollback without provider credentials', async (t) => {
  const world = await installBillingWorld(t, 'dodcred', { providerPolicy: true, withoutCredentials: true })
  await world.store.checkReadiness()
  await world.currentPublication()
  const commerce = await world.publishCommercePrice(1200)
  assert.ok(commerce)
  const commercePublication = await world.currentPublication()
  const presentation = await world.publishPresentationChange()
  assert.ok(presentation)
  const afterPresentation = await world.currentPublication()
  assert.equal(afterPresentation.version, commercePublication.version + 1)
  // The rollback target keeps the same catalog as its successor (only the
  // presentation section differs), so no real credential is needed there either.
  const rollback = await world.rollbackPublication({ id: commercePublication.id, version: commercePublication.version })
  assert.ok(rollback)
  const final = await world.currentPublication()
  assert.equal(final.version, commercePublication.version + 2)
  await world.store.checkReadiness()
})
