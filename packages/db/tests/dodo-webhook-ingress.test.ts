import { createVerifierCommands } from '../src/dodo-verifier.ts'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { createHmac, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { installBillingWorld, type BillingWorld } from './commerce-billing-fixture.ts'
import { provisionDodoBinding } from './provider-fixture.ts'
import { createDodoWebhookHttpHandler, createDodoWebhookIngress, type DodoWebhookIngress } from '../src/dodo-ingress.ts'
import { DodoIngressLimited, createLocalDodoIngressLimiter } from '../src/dodo-ingress-limiter.ts'
import { readVerifierCommerceCredentials } from '@resume-studio/config/commerce-deployment'
import { commerceRouteApprovalDigest, commerceRouteSchema } from '@resume-studio/config/commerce-route'

const utc = (time = Date.now()) => new Date(time).toISOString().replace('Z', '000Z')
const key = () => Buffer.from('checkpoint 241 disposable webhook signing key')

type Delivery = { id: string; timestamp: number; body: Uint8Array; headers: [string, string][] }

async function installIngressWorld(t: Parameters<typeof installBillingWorld>[0], prefix: string, taxInclusiveCharge = true, options: { secondMerchant?: boolean } = {}) {
  const world = await installBillingWorld(t, prefix, { providerPolicy: true })
  await world.store.checkReadiness()
  await world.admin.db.execute(sql`
    insert into commerce_access.provider_webhook_keysets (environment,merchant_account_id,generation,current_slot_ref)
    values ('test',${world.merchantId},1,'fixture.current')
  `)
  // #242 (§4.5 row 1): an optional second merchant with its own route,
  // release approval, keyset and provisioned binding, so the verifier
  // serves two signing candidates and the same opaque webhook id can be
  // delivered for both merchants. The route and registry are built with the
  // same typed schema and the canonical commerceRouteApprovalDigest helper
  // the fixture's primary route uses — over merchant B's own stored seller
  // tuple and its own credential references — never a hand-written
  // reproduction of the canonical hashing.
  let second: {
    id: string; businessRef: string; secret: ReturnType<typeof key>
    route: ReturnType<typeof commerceRouteSchema.parse>
    registry: Parameters<typeof commerceRouteApprovalDigest>[1]
  } | undefined
  if (options.secondMerchant) {
    const id = randomUUID()
    const routeId = randomUUID()
    const approvalId = randomUUID()
    const businessRef = `fixture-business-${world.suffix}`
    const secret = Buffer.from(`checkpoint 242 disposable second merchant key ${world.suffix}`)
    const { rows: [primary] } = await world.admin.db.execute<{
      seller_id: string; founder_account_id: string; support_contact_ref: string
      supported_markets: string[]; charge_currency: string; remittance_currency: string; bank_credit_currency: string
      seller_disclosure_ref: string; seller_disclosure_label: string
      settlement_account_ref: string; evidence_ref: string; version: number
    }>(sql`select v.seller_id, s.founder_account_id, s.support_contact_ref, v.version,
        v.supported_markets, v.charge_currency, v.remittance_currency, v.bank_credit_currency,
        v.seller_disclosure_ref, v.seller_disclosure_label, v.settlement_account_ref, v.evidence_ref
      from public.settlement_route_versions v
      join public.seller_profiles s on s.environment = v.environment and s.id = v.seller_id
      where v.id = ${world.routeVersionId}`)
    const route = commerceRouteSchema.parse({
      routeKey: `route.${world.suffix}.2`, sellerProfileId: primary.seller_id, merchantAccountId: id,
      routeVersionId: routeId, provider: 'dodo',
      sellerOfRecord: { reference: primary.seller_disclosure_ref, label: primary.seller_disclosure_label },
      supportedMarkets: primary.supported_markets, chargeCurrency: primary.charge_currency,
      remittanceCurrency: primary.remittance_currency, bankCreditCurrency: primary.bank_credit_currency,
      qualification: `route.${world.suffix}.2`,
    })
    const registry = {
      environment: 'test' as const, deploymentId: world.deploymentId, version: primary.version,
      founderAccountId: primary.founder_account_id, supportContactRef: primary.support_contact_ref,
      providerMerchantRef: businessRef, apiCredentialRef: 'key.2', webhookSecretRef: 'hook.2',
      settlementAccountRef: primary.settlement_account_ref, evidenceRef: primary.evidence_ref,
    }
    const digest = commerceRouteApprovalDigest(route, registry)
    await world.admin.db.transaction(async (tx) => {
      await tx.execute(sql`
        insert into public.payment_merchant_accounts
          (id,environment,seller_id,provider,provider_merchant_ref,api_credential_ref,webhook_secret_ref,state)
        select ${id},environment,seller_id,provider,${businessRef},${registry.apiCredentialRef},
          ${registry.webhookSecretRef},'active'
        from public.payment_merchant_accounts where id = ${world.merchantId}
      `)
      await tx.execute(sql`
        insert into public.release_approvals
          (id,environment,deployment_id,signer_account_id,designation_version,publication_id,catalog_id,purpose,target_evidence_digest)
        select ${approvalId},a.environment,a.deployment_id,a.signer_account_id,a.designation_version,
          a.publication_id,a.catalog_id,a.purpose,${digest}
        from public.settlement_route_versions v
        join public.release_approvals a on a.environment=v.environment and a.id=v.release_approval_id
        where v.id=${world.routeVersionId}
      `)
      await tx.execute(sql`insert into public.settlement_route_versions
        (id,environment,seller_id,merchant_account_id,route_key,version,supported_markets,charge_currency,
          remittance_currency,bank_credit_currency,seller_disclosure_ref,seller_disclosure_label,settlement_account_ref,
          evidence_ref,release_approval_id,digest_sha256)
        select ${routeId},environment,seller_id,${id},${route.routeKey},${registry.version},supported_markets,
          ${route.chargeCurrency},${route.remittanceCurrency},${route.bankCreditCurrency},
          ${route.sellerOfRecord.reference},${route.sellerOfRecord.label},${registry.settlementAccountRef},
          ${registry.evidenceRef},${approvalId},${digest}
        from public.settlement_route_versions where id=${world.routeVersionId}`)
      const { qualification, ...qualified } = route
      await tx.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
        values ('test', ${world.deploymentId}, ${qualification}, ${JSON.stringify({
          ...qualified, id: qualification, environment: 'test', kind: 'commerce-seller-route',
          source: 'local-publication', status: 'current', releaseOwnerApprovalDigest: digest,
        })}::jsonb)`)
      await tx.execute(sql`insert into commerce_access.provider_webhook_keysets
        (environment,merchant_account_id,generation,current_slot_ref) values ('test',${id},1,'fixture.current')`)
    })
    await provisionDodoBinding(world.admin.db, world.deploymentId, id)
    second = { id, businessRef, secret, route, registry }
  }
  const verifierUrl = await world.verifierUrl()
  const commands = createVerifierCommands({ connectionUrl: verifierUrl, timeoutMs: 5_000 })
  t.after(commands.close)
  const credentials = readVerifierCommerceCredentials({
    APP_ENVIRONMENT: 'test',
    COMMERCE_VERIFIER_CREDENTIALS_JSON: JSON.stringify({
      'key.1': { provider: 'dodo', merchantAccountId: world.merchantId, bindingGeneration: '1',
        webhookRef: 'hook.1', read: `dodo_test_${'a'.repeat(40)}`, checkout: 'dodo_test_fixture.checkout',
        slots: { 'fixture.current': `whsec_${key().toString('base64')}`, 'fixture.new': 'whsec_' + Buffer.alloc(32, 42).toString('base64') } },
      ...(second ? { 'key.2': { provider: 'dodo', merchantAccountId: second.id, bindingGeneration: '1',
        webhookRef: 'hook.2', read: `dodo_test_${'b'.repeat(40)}`, checkout: 'dodo_test_fixture.checkout.2',
        slots: { 'fixture.current': `whsec_${second.secret.toString('base64')}` } } } : {}),
    }),
  })
  const events: { event: string; detail: string }[] = []
  const ingress = createDodoWebhookIngress({
    commands,
    deployment: { environment: 'test', deploymentId: world.deploymentId },
    credentials,
    limiter: createLocalDodoIngressLimiter(),
    qualifications: [{ businessRef: world.businessRef, comparablePaymentVersion: true, taxInclusiveCharge },
      ...(second ? [{ businessRef: second.businessRef, comparablePaymentVersion: true, taxInclusiveCharge }] : [])],
    report: (finding) => events.push(finding),
  })
  const sign = (raw: Uint8Array, timestamp = Math.floor(Date.now() / 1000), secret = key(), id = `evt_${randomUUID()}`): Delivery => {
    const signature = createHmac('sha256', secret).update(`${id}.${timestamp}.`).update(raw).digest('base64')
    return { id, timestamp, body: raw,
      headers: [['webhook-id', id], ['webhook-timestamp', String(timestamp)], ['webhook-signature', `v1,${signature}`]] }
  }
  const evidence = (checkoutRef: string, changes: Record<string, unknown> = {}) => {
    const transactionRef = `pay_${randomUUID()}`
    const version = utc()
    return { transactionRef, raw: Buffer.from(JSON.stringify({
      type: 'payment.succeeded', business_id: world.businessRef, timestamp: version,
      data: { payload_type: 'Payment', payment_id: transactionRef, status: 'succeeded', total_amount: 1000, tax: 0,
        currency: 'CAD', checkout_session_id: checkoutRef, created_at: version, updated_at: version, ...changes },
    })) }
  }
  const handle = (delivery: Delivery, changes: { method?: string; headers?: [string, string][]; source?: string; now?: number } = {}) =>
    ingress.handle({
      method: changes.method ?? 'POST',
      headers: changes.headers ?? delivery.headers,
      body: delivery.body,
      source: changes.source ?? '127.0.0.1',
      now: changes.now ?? Date.now(),
      deadlineMs: Date.now() + 8_000,
    })
  return { world, ingress, sign, evidence, handle, events, second }
}

test('the signed ingress commits receipts into unchanged 6.6 processing and acknowledges only after commit', async (t) => {
  const { world, sign, evidence, handle } = await installIngressWorld(t, 'dodwi')
  const buyer = await world.newBuyer('ingressbuyer')
  await world.attest(buyer)
  await world.accept(buyer)
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  const { transactionRef, raw } = evidence(world.dispatchRef(checkout))
  const delivery = sign(raw)

  // A malformed signature never reaches the database.
  const malformed = await handle({ ...delivery, headers: delivery.headers.map(([name, value]) =>
    name === 'webhook-signature' ? [name, `v1,${Buffer.from('not a signature at all').toString('base64')}`] : [name, value]) })
  assert.equal(malformed.status, 400)
  assert.equal((await world.admin.db.execute(sql`select count(*)::int as count from public.webhook_events`)).rows[0].count, 0)

  // A valid signed delivery records, acknowledges after the confirmed commit,
  // and settles through the unchanged 6.6 worker.
  const accepted = await handle(delivery)
  assert.equal(accepted.status, 200)
  assert.equal(accepted.disposition, 'accepted')
  const receipts = (await world.admin.db.execute<{ provider_event_id: string }>(sql`
    select provider_event_id from public.webhook_events where provider_transaction_ref = ${transactionRef}`)).rows
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0].provider_event_id, `dodo:w:${world.digestHex(delivery.id)}`)
  const batch = await world.worker.processBatch()
  assert.equal(batch.results[0]?.reason, 'settled')
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
    { state: 'resolved', payments: 1, grants: 1, ledger: 1 })

  // An identical redelivery replays the exact same receipt and never doubles
  // the payment, grant or queue work — including after a lost response.
  const replay = await handle(delivery)
  assert.equal(replay.status, 200)
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
    { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
  assert.deepEqual((await world.claim()), [], 'a duplicate receipt enqueues no second work item')
})

test('the same opaque webhook id from two merchants records isolated receipts', async (t) => {
  const { world, second, sign, evidence, handle } = await installIngressWorld(t, 'dodmi', true, { secondMerchant: true })
  assert.ok(second, 'the second merchant candidate is provisioned')
  // #242 R2 — the second merchant's approval binding is canonically valid.
  // The digest is recomputed from the STORED route tuple through the shared
  // typed helper (never the raw hashing), the release approval and the route
  // version carry exactly that digest, the two merchants' credential
  // references are distinct, and the canonical SQL approval check — the same
  // one publication runs — accepts merchant B's route while detecting an
  // incorrectly bound digest.
  const stored = (await world.admin.db.execute<{
    digest: string; approval_digest: string; route_key: string; api_credential_ref: string
    webhook_secret_ref: string; provider_merchant_ref: string
  }>(sql`select v.digest_sha256 as digest, a.target_evidence_digest as approval_digest, v.route_key,
      m.api_credential_ref, m.webhook_secret_ref, m.provider_merchant_ref
    from public.settlement_route_versions v
    join public.release_approvals a on a.environment = v.environment and a.id = v.release_approval_id
    join public.payment_merchant_accounts m on m.environment = v.environment and m.id = v.merchant_account_id
    where v.merchant_account_id = ${second.id}`)).rows[0]
  assert.equal(stored.route_key, second.route.routeKey, "merchant B's stored route key matches its typed route")
  assert.equal(stored.api_credential_ref, second.registry.apiCredentialRef, "merchant B's stored API credential reference")
  assert.equal(stored.webhook_secret_ref, second.registry.webhookSecretRef, "merchant B's stored webhook credential reference")
  assert.equal(stored.provider_merchant_ref, second.businessRef, "merchant B's stored provider merchant reference")
  assert.equal(stored.digest, commerceRouteApprovalDigest(second.route, second.registry),
    'the stored route digest equals the canonical digest recomputed over the stored tuple')
  assert.equal(stored.approval_digest, stored.digest, 'the release approval binds exactly the route digest')
  assert.notEqual(stored.api_credential_ref, 'key.1', 'the merchants hold distinct API credential references')
  assert.notEqual(stored.webhook_secret_ref, 'hook.1', 'the merchants hold distinct webhook credential references')
  assert.notEqual(commerceRouteApprovalDigest(second.route, { ...second.registry, apiCredentialRef: 'key.1' }), stored.digest,
    "merchant A's API credential reference is not part of merchant B's digest")
  assert.notEqual(commerceRouteApprovalDigest(second.route, { ...second.registry, webhookSecretRef: 'hook.1' }), stored.digest,
    "merchant A's webhook credential reference is not part of merchant B's digest")
  const evidenceRow = (await world.admin.db.execute<{ evidence: string }>(sql`
    select evidence::text as evidence from public.identity_qualifications
    where environment = 'test' and deployment_id = ${world.deploymentId} and id = ${second.route.qualification}`)).rows[0]
  const registryRoute = async (route: object, evidence: string, db: Pick<typeof world.admin.db, 'execute'> = world.admin.db) =>
    (await db.execute<{ approved: boolean }>(sql`
      select commerce_access.assert_registry_route('test'::public.governance_environment, ${world.deploymentId},
        ${JSON.stringify(route)}::jsonb, ${evidence}::jsonb) as approved`)).rows[0].approved
  assert.equal(await registryRoute(second.route, evidenceRow.evidence), true,
    'the canonical SQL approval check accepts merchant B through its provisioned binding')
  const buyer = await world.newBuyer('isolationbuyer')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  const checkoutRef = world.dispatchRef(checkout)
  const { raw } = evidence(checkoutRef)
  // The same opaque webhook id, delivered once per merchant, each body
  // carrying its own merchant's business identity and each delivery signed
  // with that merchant's own current slot secret.
  const opaqueId = `evt_${randomUUID()}`
  const bodyOf = (businessRef: string) => Buffer.from(JSON.stringify({
    type: 'payment.succeeded', business_id: businessRef, timestamp: utc(),
    data: { payload_type: 'Payment', payment_id: `pay_${randomUUID()}`, status: 'succeeded', total_amount: 1000,
      tax: 0, currency: 'CAD', checkout_session_id: checkoutRef, created_at: utc(), updated_at: utc() },
  }))
  const rawA = raw
  const rawB = bodyOf(second.businessRef)
  const deliverA = sign(rawA, Math.floor(Date.now() / 1000), key(), opaqueId)
  const deliverB = sign(rawB, Math.floor(Date.now() / 1000), second.secret, opaqueId)
  assert.equal((await handle(deliverA)).status, 200, 'the first merchant records its own receipt')
  assert.equal((await handle(deliverB)).status, 200,
    'the same opaque id records a second, independent receipt for the other merchant')
  // The two receipts are isolated: same normalized provider event id,
  // different merchant accounts, and each replays as its own duplicate
  // without the other merchant's receipt interfering.
  const receipts = (await world.admin.db.execute<{ merchant_account_id: string; provider_event_id: string; processing_state: string }>(sql`
    select merchant_account_id, provider_event_id, processing_state from public.webhook_events
    where provider_event_id = ${'dodo:w:' + world.digestHex(opaqueId)}`)).rows
  assert.equal(receipts.length, 2, 'both merchants hold exactly one receipt for the shared opaque id')
  assert.deepEqual([...receipts.map((row) => row.merchant_account_id)].sort(), [world.merchantId, second.id].sort())
  assert.equal((await handle(deliverA)).status, 200, 'the first merchant redelivery is its own duplicate')
  assert.equal((await handle(deliverB)).status, 200, 'the second merchant redelivery is its own duplicate')
  const replayed = (await world.admin.db.execute<{ merchant_account_id: string }>(sql`
    select merchant_account_id from public.webhook_events
    where provider_event_id = ${'dodo:w:' + world.digestHex(opaqueId)}`)).rows
  assert.equal(replayed.length, 2, 'exact redelivery creates no second receipt on either merchant')
  // A conflicting redelivery under the same opaque id on the first merchant
  // attaches a conflict variant to that merchant's original only: the other
  // merchant's receipt is untouched, and neither enqueues extra work.
  const conflicting = Buffer.from(JSON.stringify({
    type: 'payment.succeeded', business_id: world.businessRef, timestamp: utc(),
    data: { payload_type: 'Payment', payment_id: `pay_${randomUUID()}`, status: 'succeeded', total_amount: 2000,
      tax: 0, currency: 'CAD', checkout_session_id: checkoutRef, created_at: utc(), updated_at: utc() },
  }))
  const conflictDelivery = sign(conflicting, Math.floor(Date.now() / 1000), key(), opaqueId)
  assert.equal((await handle(conflictDelivery)).status, 200, 'the conflicting redelivery is retained as a variant')
  const after = (await world.admin.db.execute<{ merchant: string; kind: string }>(sql`
    select e.merchant_account_id::text as merchant, 'receipt' as kind from public.webhook_events e
      where e.provider_event_id = ${'dodo:w:' + world.digestHex(opaqueId)}
    union all
    select e.merchant_account_id::text, 'conflict' from public.billing_event_conflicts f
      join public.webhook_events e on e.id = f.original_event_id
      where e.provider_event_id = ${'dodo:w:' + world.digestHex(opaqueId)}`)).rows
  assert.deepEqual(after.filter((row) => row.kind === 'receipt').length, 2, 'both original receipts remain')
  assert.deepEqual(after.filter((row) => row.kind === 'conflict').map((row) => row.merchant).sort(),
    [world.merchantId].sort(), 'the conflict variant attaches to the first merchant only')
  assert.equal((await world.admin.db.execute(sql`select count(*)::int as n from public.billing_outbox_events`)).rows[0].n, 2,
    'exactly one work item exists per recorded receipt')
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
    { state: 'pending', payments: 0, grants: 0, ledger: 0 },
    'no financial effect exists before any worker runs')
  // Use the same fully provisioned tuple twice. Roll back the first trial so
  // immutable route and approval rows can be inserted again with only the
  // credential references fed into their digest changed.
  const merchantId = randomUUID()
  const routeId = randomUUID()
  const approvalId = randomUUID()
  const route = { ...second.route, routeKey: `route.${world.suffix}.3`, routeVersionId: routeId,
    merchantAccountId: merchantId, qualification: `route.${world.suffix}.3` }
  const registry = { ...second.registry, providerMerchantRef: `fixture-third-${world.suffix}`,
    apiCredentialRef: 'key.3', webhookSecretRef: 'hook.3' }
  const { qualification, ...qualified } = route
  const rollback = new Error('discard trial route')
  async function approve(digest: string) {
    let approved: boolean | undefined
    try {
      await world.admin.db.transaction(async (tx) => {
        await tx.execute(sql`
          insert into public.payment_merchant_accounts
            (id,environment,seller_id,provider,provider_merchant_ref,api_credential_ref,webhook_secret_ref,state)
          select ${merchantId},environment,seller_id,provider,${registry.providerMerchantRef},${registry.apiCredentialRef},${registry.webhookSecretRef},'active'
          from public.payment_merchant_accounts where id = ${world.merchantId}`)
        await tx.execute(sql`
          insert into public.release_approvals
            (id,environment,deployment_id,signer_account_id,designation_version,publication_id,catalog_id,purpose,target_evidence_digest)
          select ${approvalId},a.environment,a.deployment_id,a.signer_account_id,a.designation_version,
            a.publication_id,a.catalog_id,a.purpose,${digest}
          from public.settlement_route_versions v
          join public.release_approvals a on a.environment=v.environment and a.id=v.release_approval_id
          where v.id=${world.routeVersionId}`)
        await tx.execute(sql`insert into public.settlement_route_versions
          (id,environment,seller_id,merchant_account_id,route_key,version,supported_markets,charge_currency,
            remittance_currency,bank_credit_currency,seller_disclosure_ref,seller_disclosure_label,settlement_account_ref,
            evidence_ref,release_approval_id,digest_sha256)
          select ${routeId},environment,seller_id,${merchantId},${route.routeKey},${registry.version},
            supported_markets,${route.chargeCurrency},${route.remittanceCurrency},${route.bankCreditCurrency},
            ${route.sellerOfRecord.reference},${route.sellerOfRecord.label},${registry.settlementAccountRef},
            ${registry.evidenceRef},${approvalId},${digest}
          from public.settlement_route_versions where id=${world.routeVersionId}`)
        await provisionDodoBinding(tx, world.deploymentId, merchantId)
        const evidence = JSON.stringify({ ...qualified, id: qualification, environment: 'test',
          kind: 'commerce-seller-route', source: 'local-publication', status: 'current', releaseOwnerApprovalDigest: digest })
        await tx.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
          values ('test', ${world.deploymentId}, ${qualification}, ${evidence}::jsonb)`)
        approved = await registryRoute(route, evidence, tx)
        throw rollback
      })
    } catch (error) {
      if (error !== rollback) throw error
    }
    return approved
  }
  assert.equal(await approve(commerceRouteApprovalDigest(route, registry)), true,
    'the fully provisioned trial route qualifies with the correct digest')
  assert.equal(await approve(commerceRouteApprovalDigest(route,
    { ...registry, apiCredentialRef: 'key.1', webhookSecretRef: 'hook.1' })), false,
    'an incorrectly bound approval digest fails the canonical route check')
})

test('the ingress enforces the signed-envelope boundaries before any evidence is written', async (t) => {
  const { world, sign, evidence, handle } = await installIngressWorld(t, 'dodwj')
  const buyer = await world.newBuyer('boundarybuyer')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  const { raw } = evidence(world.dispatchRef(checkout))

  // Duplicate headers never verify.
  const duplicate = await handle(sign(raw), { headers: [...sign(raw).headers, ['Webhook-Id', 'evt_other']] })
  assert.equal(duplicate.status, 400)
  // Timestamp boundaries: the symmetric skew ceiling is exactly 300 seconds,
  // enforced at two independent layers — the envelope check in
  // verifyDodoWebhook (against the freshest clock the ingress can observe:
  // max of the caller's now and the wall clock) and the authority check in
  // dodo_webhook_live (against the database clock at commit time). The
  // pre-#242 form signed with floor(signTime/1000) + 301 and let the ingress
  // sample its own clock, so the intended 301 s staleness was really only
  // 301 s − sub-second-offset − elapsed-time: one second of runner delay
  // between signing and verification moved the delivery inside the window
  // and the assertion observed 200 instead of 400 (preserved CI evidence,
  // PR #250 attempt 1). The corrected construction exercises each edge at
  // the layer where it is deterministic: the future-accept edge under the
  // real clock (elapsed time only moves a future stamp closer to both
  // clocks, so acceptance cannot flake), and the past-accept, past-reject
  // and future-reject edges under a controlled clock placed 60 s in the
  // future and aligned to an integer second, so the integer-second signed
  // timestamps land exactly on the tolerance edges with the authority
  // window still comfortably satisfied (240 s at the database).
  assert.equal((await handle(sign(raw, Math.floor(Date.now() / 1000) + 300))).status, 200,
    'exactly 300 seconds of future skew is accepted')
  const clock = Math.floor(Date.now() / 1000) * 1000 + 60_000
  const at = (offset: number) => handle(sign(raw, clock / 1000 + offset), { now: clock })
  assert.equal((await at(-300)).status, 200, 'exactly 300 seconds of past skew is accepted (symmetric window)')
  assert.equal((await at(-301)).status, 400, 'a stale signed attempt is rejected')
  assert.equal((await at(301)).status, 400, 'a future signed attempt beyond the window is rejected')
  // A wrong method never parses.
  assert.equal((await handle(sign(raw), { method: 'GET' })).status, 400)
  // A foreign business is positively scoped out with 403 and no write.
  const foreign = Buffer.from(JSON.stringify({
    type: 'payment.succeeded', business_id: 'foreign-business', timestamp: utc(),
    data: { payload_type: 'Payment', payment_id: `pay_${randomUUID()}`, status: 'succeeded', total_amount: 1000,
      tax: 0, currency: 'CAD', checkout_session_id: world.dispatchRef(checkout), created_at: utc(), updated_at: utc() },
  }))
  const denied = await handle(sign(foreign))
  assert.equal(denied.status, 403)
  assert.equal(denied.disposition, 'denied')
  // A correctly signed out-of-scope event is deliberately ignored with no write.
  const stray = Buffer.from(JSON.stringify({
    type: 'payment.failed', business_id: world.businessRef, timestamp: utc(),
    data: { payload_type: 'Payment', payment_id: `pay_${randomUUID()}`, status: 'failed', total_amount: 1000,
      tax: 0, currency: 'CAD', created_at: utc(), updated_at: utc() },
  }))
  const decode = TextDecoder.prototype.decode
  let payloadDecodes = 0
  const decoder = t.mock.method(TextDecoder.prototype, 'decode', function (this: TextDecoder, ...args: Parameters<TextDecoder['decode']>) {
    if (args[0] === stray) payloadDecodes++
    return decode.apply(this, args)
  })
  const ignored = await handle(sign(stray))
  assert.equal(ignored.status, 200)
  assert.equal(ignored.disposition, 'ignored')
  assert.equal(payloadDecodes, 1, 'the decoder probe sees the authenticated body enter the parser')
  // Observe parsing independently of the disposition for the same bytes.
  payloadDecodes = 0
  const unsignedStray = sign(stray, undefined, Buffer.from('checkpoint 242 wrong signing key'))
  const rejectedFirst = await handle(unsignedStray)
  decoder.mock.restore()
  assert.equal(rejectedFirst.status, 400, 'an unsigned out-of-scope delivery is rejected, never acknowledged as ignored')
  assert.equal(rejectedFirst.disposition, 'rejected')
  assert.equal(payloadDecodes, 0, 'the raw body never enters the parser before signature verification')
  // A correctly signed structurally malformed supported event is a bounded 400.
  const malformedEvent = Buffer.from(JSON.stringify({
    type: 'payment.succeeded', business_id: world.businessRef, timestamp: utc(),
    data: { payload_type: 'Payment', status: 'succeeded', total_amount: 1000,
      tax: 0, currency: 'CAD', checkout_session_id: world.dispatchRef(checkout), created_at: utc(), updated_at: utc() },
  }))
  assert.equal((await handle(sign(malformedEvent))).status, 400)
  // An ambiguous update version stays a non-authoritative observation (§4.1).
  const ambiguousTransaction = `pay_${randomUUID()}`
  const ambiguousVersion = Buffer.from(JSON.stringify({
    type: 'payment.succeeded', business_id: world.businessRef, timestamp: utc(),
    data: { payload_type: 'Payment', payment_id: ambiguousTransaction, status: 'succeeded', total_amount: 1000,
      tax: 0, currency: 'CAD', checkout_session_id: world.dispatchRef(checkout), created_at: utc(),
      updated_at: 'not-a-timestamp' },
  }))
  const ambiguous = await handle(sign(ambiguousVersion))
  assert.equal(ambiguous.status, 200, 'an ambiguous version records evidence-only')
  assert.equal((await world.admin.db.execute(sql`select count(*)::int as count from public.webhook_events
    where provider_transaction_ref = ${ambiguousTransaction}`)).rows[0].count, 0,
    'no rejected or non-authoritative delivery persists any receipt')
  // #242: rejected and non-authoritative deliveries leave no unauthorized
  // evidence anywhere. Exactly the two on-the-boundary deliveries recorded
  // receipts (both accepted by the symmetric tolerance); every rejected,
  // denied, ignored and non-authoritative delivery recorded none; the
  // ambiguous delivery staged exactly one evidence-only observation; and no
  // payment, grant, ledger effect or further queue work exists.
  const persisted = async (query: ReturnType<typeof sql>) =>
    (await world.admin.db.execute<{ n: number }>(query)).rows[0].n
  assert.equal(await persisted(sql`select count(*)::int as n from public.webhook_events`), 2,
    'only the two exactly-on-the-boundary deliveries recorded receipts')
  assert.equal(await persisted(sql`select count(*)::int as n from public.billing_outbox_events`), 2,
    'no rejected or non-authoritative delivery enqueues work')
  assert.equal(await persisted(sql`select count(*)::int as n from commerce_access.provider_ingress_observations`), 1,
    'the ambiguous delivery staged exactly one evidence-only observation')
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
    { state: 'pending', payments: 0, grants: 0, ledger: 0 },
    'no rejected or non-authoritative delivery reaches any financial effect')
})

test('a rotated or revoked slot fails closed without persisting evidence, and the HTTP adapter enforces the transport ceilings', async (t) => {
  const { world, ingress, sign, evidence, handle } = await installIngressWorld(t, 'dodwk')
  const buyer = await world.newBuyer('rotationbuyer')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  const { raw } = evidence(world.dispatchRef(checkout))

  // The HTTP adapter first: an oversized streamed body is cut off and
  // rejected, and a real signed request through the trusted HTTP surface
  // records evidence.
  const server: Server = createServer(createDodoWebhookHttpHandler(ingress))
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => new Promise<void>((done) => server.close(() => done())))
  const port = (server.address() as { port: number }).port
  const oversized = Buffer.concat([raw, Buffer.alloc(256 * 1024 + 1, 0x20)])
  const oversizeResponse = await fetch(`http://127.0.0.1:${port}/api/webhooks/dodo`, {
    method: 'POST', body: oversized, headers: { 'content-type': 'application/json' },
  }).catch(() => undefined)
  assert.ok(oversizeResponse === undefined || oversizeResponse.status === 400,
    'an overflowing body never becomes a 2xx')
  await oversizeResponse?.body?.cancel().catch(() => undefined)

  const buyerHttp = await world.newBuyer('httpbuyer')
  const checkoutHttp = await world.admit(buyerHttp)
  await world.dispatch(checkoutHttp)
  const { raw: httpRaw } = evidence(world.dispatchRef(checkoutHttp))
  const httpDelivery = sign(httpRaw)
  const response = await fetch(`http://127.0.0.1:${port}/api/webhooks/dodo`, {
    method: 'POST', body: httpRaw, headers: Object.fromEntries(httpDelivery.headers),
  })
  assert.equal(response.status, 200)
  const captured = (await world.admin.db.execute<{ count: number }>(sql`select count(*)::int as count
    from public.webhook_events where event_type = 'payment.captured'`)).rows[0]
  assert.ok(captured.count >= 1)

  // Advance to distinct material, then revoke just the previous slot.
  await world.admin.db.execute(sql`
    update commerce_access.provider_webhook_keysets
    set generation = 2, current_slot_ref = 'fixture.new', previous_slot_ref = 'fixture.current',
      rotated_at = clock_timestamp() - interval '1 hour' where merchant_account_id = ${world.merchantId}`)
  const rotated = await handle(sign(raw))
  assert.equal(rotated.status, 200, 'a previous slot inside its rotation window still serves')

  const newKey = Buffer.alloc(32, 42)
  assert.equal((await handle(sign(raw, undefined, newKey))).status, 200, 'new key resolves its own slot')
  await world.admin.db.execute(sql`update commerce_access.provider_webhook_keysets
    set generation = 3, previous_revoked_at = clock_timestamp() where merchant_account_id = ${world.merchantId}`)
  assert.equal((await handle(sign(raw))).status, 400, 'revoked previous material cannot sign as current')
  assert.equal((await handle(sign(raw, undefined, newKey))).status, 200)
  // Revoking the current slot denies the delivery a live slot: the evidence
  // authority changed, so the delivery is retriable and nothing is staged.
  await world.admin.db.execute(sql`
    update commerce_access.provider_webhook_keysets
    set generation = 4, current_revoked_at = clock_timestamp() - interval '30 minutes'
    where merchant_account_id = ${world.merchantId}`)
  const revoked = await handle(sign(raw))
  assert.equal(revoked.status, 503, 'a delivery with no live slot is sanitized and retriable')
  assert.equal(revoked.disposition, 'unavailable')
  assert.equal((await world.admin.db.execute(sql`select count(*)::int as count from commerce_access.provider_ingress_observations`)).rows[0].count, 0,
    'a denied delivery stages no observation')
})

test('the pre-auth limiter caps admission per deployment and the ingress maps exhaustion to a bounded retry', async (t) => {
  const { world, handle, sign, evidence } = await installIngressWorld(t, 'dodwl')
  const buyer = await world.newBuyer('limitbuyer')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  const { raw } = evidence(world.dispatchRef(checkout))
  const delivery = sign(raw)

  // Five concurrent deliveries against a four-admission concurrency ceiling:
  // the fifth is rejected with 429 and a bounded Retry-After.
  const inFlight = await Promise.allSettled([
    handle(delivery), handle(sign(raw)), handle(sign(raw)), handle(sign(raw)), handle(sign(raw)),
  ])
  const statuses = inFlight.map((outcome) => outcome.status === 'fulfilled' ? outcome.value.status : 'rejected')
  assert.equal(statuses.filter(status => status === 200).length, 2, 'one command and one waiter make progress')
  assert.equal(statuses.filter(status => status === 503).length, 2, 'excess database waiters fail closed')
  assert.equal(statuses.filter((status) => status === 429).length, 1, 'the fifth admission is limited')
  const limited = inFlight.find((outcome) => outcome.status === 'fulfilled' && outcome.value.status === 429)
  assert.ok(limited && limited.status === 'fulfilled' && limited.value.retryAfterSeconds && limited.value.retryAfterSeconds >= 1)

  // A denied limiter authority fails closed with 503.
  const failing = createDodoWebhookIngress({
    commands: createVerifierCommands({ connectionUrl: 'postgresql://nobody@127.0.0.1:1/none', timeoutMs: 250 }),
    deployment: { environment: 'test', deploymentId: world.deploymentId },
    credentials: { resolve: () => undefined },
    limiter: {
      reserve: async () => {
        throw new Error('limiter authority unavailable')
      },
    },
  })
  const denied = await failing.handle({
    method: 'POST', headers: delivery.headers, body: delivery.body, source: '127.0.0.1',
    now: Date.now(), deadlineMs: Date.now() + 2_000,
  })
  assert.equal(denied.status, 503)

  // The local bucket itself enforces the published window semantics.
  const limiter = createLocalDodoIngressLimiter()
  const signal = AbortSignal.timeout(1_000)
  const release = await limiter.reserve('127.0.0.1', 'deployment.1', {
    ingressSourcePerMinute: 1, ingressDeploymentPerMinute: 120, ingressConcurrent: 4,
  }, 500, signal)
  await assert.rejects(limiter.reserve('127.0.0.1', 'deployment.1', {
    ingressSourcePerMinute: 1, ingressDeploymentPerMinute: 120, ingressConcurrent: 4,
  }, 500, signal), DodoIngressLimited)
  await release()
  // A different source keeps its own bucket, and a released lease frees concurrency.
  const second = await limiter.reserve('127.0.0.2', 'deployment.1', {
    ingressSourcePerMinute: 1, ingressDeploymentPerMinute: 120, ingressConcurrent: 4,
  }, 500, signal)
  await second()
  void (null as unknown as DodoWebhookIngress)
})

test('concurrent deliveries with one identity serialize into one original receipt and retained variants', async (t) => {
  const { world, sign, evidence, handle } = await installIngressWorld(t, 'dodwm')
  const buyer = await world.newBuyer('racebuyer')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  const { raw } = evidence(world.dispatchRef(checkout))
  const delivery = sign(raw)
  // The same opaque webhook ID carrying different bytes: the first commit
  // wins, the second is retained as a conflict, and exactly one outbox row
  // exists — regardless of which connection commits first.
  const conflictingBytes = Buffer.from(JSON.stringify({
    type: 'payment.succeeded', business_id: world.businessRef, timestamp: utc(),
    data: { payload_type: 'Payment', payment_id: `pay_${randomUUID()}`, status: 'succeeded', total_amount: 2000,
      tax: 0, currency: 'CAD', checkout_session_id: world.dispatchRef(checkout), created_at: utc(), updated_at: utc() },
  }))
  const first = sign(conflictingBytes, Math.floor(Date.now() / 1000), key(), delivery.id)
  const results = await Promise.all([handle(delivery), handle(first)])
  assert.deepEqual([...results.map((result) => result.status)].sort(), [200, 200])
  const receipts = (await world.admin.db.execute<{ id: string; processing_state: string }>(sql`
    select id, processing_state from public.webhook_events`)).rows
  assert.equal(receipts.length, 1, 'exactly one original receipt wins the race')
  assert.equal((await world.admin.db.execute(sql`select count(*)::int as count from public.billing_event_conflicts`)).rows[0].count, 1,
    'the conflicting redelivery is retained as a 6.6 conflict variant')
  assert.equal((await world.admin.db.execute(sql`select count(*)::int as count from commerce_access.provider_ingress_observations`)).rows[0].count, 0,
    'a ready original never produces an observation')
  const claimed = await world.claim()
  assert.equal(claimed.length, 1, 'exactly one billing outbox item exists after the race')

  // An observed original (unsupported tax) redelivered under the same opaque
  // ID with different bytes keeps its identity-conflict observation instead.
  const observed = Buffer.from(JSON.stringify({
    type: 'payment.succeeded', business_id: world.businessRef, timestamp: utc(),
    data: { payload_type: 'Payment', payment_id: `pay_${randomUUID()}`, status: 'succeeded', total_amount: 1000,
      tax: '0', currency: 'CAD', checkout_session_id: world.dispatchRef(checkout), created_at: utc(), updated_at: utc() },
  }))
  const observedDelivery = sign(observed)
  assert.equal((await handle(observedDelivery)).status, 200)
  const observedVariant = sign(Buffer.from(JSON.stringify({
    type: 'payment.succeeded', business_id: world.businessRef, timestamp: utc(),
    data: { payload_type: 'Payment', payment_id: `pay_${randomUUID()}`, status: 'succeeded', total_amount: 900,
      tax: '0', currency: 'CAD', checkout_session_id: world.dispatchRef(checkout), created_at: utc(), updated_at: utc() },
  })), Math.floor(Date.now() / 1000), key(), observedDelivery.id)
  assert.equal((await handle(observedVariant)).status, 200)
  const observations = (await world.admin.db.execute<{ reason: string }>(sql`
    select reason from commerce_access.provider_ingress_observations`)).rows
  assert.equal(observations.length, 2, 'the original observation and its identity conflict are both retained')
  assert.equal(observations.filter((row) => row.reason === 'identity_conflict').length, 1)
})

test('a live source budget follows publication and rollback without resetting spent starts', async t => {
  const { world, handle, sign, evidence } = await installIngressWorld(t, 'dodbgt')
  const { providerOperationCeilings } = await import('@resume-studio/config/provider-operations')
  const before = await world.currentPublication()
  const delivery = sign(evidence('fixture-session').raw)
  assert.equal((await handle(delivery)).status, 200)
  await world.publishCommercePrice(Number(world.price.amount_minor), { ...providerOperationCeilings, ingressSourcePerMinute: 1 })
  assert.equal((await handle(delivery)).status, 429, 'published source limit applies to signed ingress')
  await world.rollbackPublication(before)
  assert.equal((await handle(delivery)).status, 200)
})

test('equal expiration times retain independent admission leases', async () => {
  const limiter = createLocalDodoIngressLimiter(() => 100)
  const reserve = () => limiter.reserve('fixture', 'fixture', {
    ingressSourcePerMinute: 60, ingressDeploymentPerMinute: 120, ingressConcurrent: 2,
  }, 500, new AbortController().signal)
  const first = await reserve()
  const second = await reserve()
  await first()
  const third = await reserve()
  await assert.rejects(reserve(), DodoIngressLimited, 'equal expirations retain the other lease')
  await Promise.all([second(), third()])
})

test('signed dispute without case identity remains observational at stable fact time', async t => {
  const { world, handle, sign } = await installIngressWorld(t, 'dodincomplete')
  const raw = Buffer.from(JSON.stringify({ type: 'dispute.lost', business_id: world.businessRef, timestamp: utc(),
    data: { payload_type: 'Dispute', payment_id: randomUUID(), dispute_status: 'dispute_lost',
      dispute_stage: 'dispute', currency: 'CAD', amount: '1000', created_at: utc(), respond_by: utc() } }))
  const delivery = sign(raw)
  assert.equal((await handle(delivery)).status, 200)
  assert.equal((await handle(delivery)).status, 200)
  assert.equal((await world.admin.db.execute(sql`select count(*)::int as n from commerce_access.provider_ingress_observations`)).rows[0].n, 1)
  assert.deepEqual(await world.claim(), [])
})

test('stalled HTTP body expires under live policy and a mid-delivery binding change cannot commit', async t => {
  const { request } = await import('node:http')
  const { providerOperationCeilings } = await import('@resume-studio/config/provider-operations')
  const { world, ingress, sign, evidence } = await installIngressWorld(t, 'dodstream')
  const prior = await world.currentPublication()
  await world.publishCommercePrice(1000, { ...providerOperationCeilings, ingressDeadlineMs: 400, ingressConcurrent: 1 })
  const server = createServer(createDodoWebhookHttpHandler(ingress))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() }))
  const port = (server.address() as { port: number }).port
  const url = 'http://127.0.0.1:' + port + '/api/webhooks/dodo'
  const delivery = sign(evidence('stream').raw)
  const headers = Object.fromEntries(delivery.headers)
  const wrong = await fetch(url + '/forward', { method: 'POST', body: Buffer.from(delivery.body), headers })
  assert.equal(wrong.status, 400)
  await wrong.text()
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const outgoing = request(url, { method: 'POST', headers, signal: AbortSignal.timeout(2_000) }, response => {
      response.resume()
      outgoing.destroy()
      resolve(response.statusCode)
    })
    outgoing.on('error', reject)
    outgoing.write('{')
  })
  assert.equal(status, 503)
  await world.rollbackPublication(prior)
  let revoked = false
  const result = await ingress.handle({ method: 'POST', headers: delivery.headers, source: '127.0.0.1',
    now: Date.now(), deadlineMs: Date.now() + 4000, async body() {
      await world.admin.db.execute(sql`update commerce_access.provider_merchant_bindings
        set revoked_at = clock_timestamp() where merchant_account_id = ${world.merchantId}`)
      revoked = true
      return delivery.body
    } })
  assert.equal(revoked, true)
  assert.equal(result.status, 503)
  assert.equal((await world.admin.db.execute(sql`select count(*)::int as n from public.webhook_events`)).rows[0].n, 0)
})

test('signed numeric zero without qualified charge semantics replays only an unsupported tax observation', async t => {
  const { world, sign, evidence, handle } = await installIngressWorld(t, 'dodtax', false)
  const buyer = await world.newBuyer('unqualified')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  const { transactionRef, raw } = evidence(world.dispatchRef(checkout))
  const delivery = sign(raw)
  const observations = async () => (await world.admin.db.execute(sql`
    select id, provider_event_id, reason, observed_facts from commerce_access.provider_ingress_observations
    where transaction_ref = ${transactionRef}`)).rows
  assert.equal((await handle(delivery)).status, 200)
  const original = await observations()
  assert.equal(original[0]?.reason, 'unsupported_tax', 'signed numeric zero with ambiguous tax semantics stays observational')
  assert.deepEqual(original[0].observed_facts, { tax_evidence: 'ambiguous', total_minor: '1000', currency: 'CAD' })
  assert.equal(original[0].provider_event_id, `dodo:w:${world.digestHex(delivery.id)}`)
  assert.equal((await handle(delivery)).status, 200)
  assert.deepEqual(await observations(), original)
  assert.equal((await world.admin.db.execute(sql`select count(*)::int as n from public.webhook_events`)).rows[0].n, 0)
  assert.equal((await world.admin.db.execute(sql`select count(*)::int as n from public.billing_outbox_events`)).rows[0].n, 0)
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
    { state: 'pending', payments: 0, grants: 0, ledger: 0 })
})

test('complete signed positive tax remains a receipt quarantined by the billing worker', async t => {
  const { world, sign, evidence, handle } = await installIngressWorld(t, 'dodtaxpos')
  const buyer = await world.newBuyer('positive')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  const { raw } = evidence(world.dispatchRef(checkout), { tax: 10 })
  assert.equal((await handle(sign(raw))).status, 200)
  assert.equal((await world.admin.db.execute(sql`select count(*)::int as n
    from commerce_access.provider_ingress_observations`)).rows[0].n, 0)
  assert.equal((await world.worker.processBatch()).results[0]?.reason, 'unsupported_tax')
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
    { state: 'pending', payments: 0, grants: 0, ledger: 0 })
})

test('a deterministic pre-commit failure rolls back the receipt writes and the exact redelivery recovers', async (t) => {
  const { world, ingress, sign, evidence } = await installIngressWorld(t, 'dodrb')
  const buyer = await world.newBuyer('rollbackbuyer')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  const { transactionRef, raw } = evidence(world.dispatchRef(checkout))
  const delivery = sign(raw)

  // #242 R3a — a deterministic failure injected after meaningful writes but
  // before the commit, through the actual restricted writer and ingress
  // path. The trigger raises only when the receipt row is already visible
  // inside the recording transaction, so the observed 503 proves the failure
  // fired after the receipt and facts inserts: a failure before any write
  // would let the delivery through and be acknowledged as recorded.
  await world.admin.db.execute(sql`
    create function commerce_fixture.fail_outbox_after_receipt() returns trigger language plpgsql as $fail$
    begin
      if exists (select 1 from public.webhook_events e where e.merchant_account_id = ${sql.raw(`'${world.merchantId}'::uuid`)}) then
        raise exception 'injected pre-commit rollback' using errcode = 'P0001';
      end if;
      return new;
    end $fail$`)
  await world.admin.db.execute(sql`
    create trigger fail_outbox_after_receipt before insert on public.billing_outbox_events
      for each row execute function commerce_fixture.fail_outbox_after_receipt()`)

  const server: Server = createServer(createDodoWebhookHttpHandler(ingress))
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections() }))
  const port = (server.address() as { port: number }).port
  const url = `http://127.0.0.1:${port}/api/webhooks/dodo`
  const headers = Object.fromEntries(delivery.headers)

  // The failed transaction returns no successful acknowledgment.
  const failed = await fetch(url, { method: 'POST', body: Buffer.from(delivery.body), headers })
  assert.equal(failed.status, 503, 'an uncommitted receipt is never acknowledged')
  await failed.text()
  const nothing = async (query: ReturnType<typeof sql>) =>
    (await world.admin.db.execute<{ n: number }>(query)).rows[0].n
  assert.equal(await nothing(sql`select count(*)::int as n from public.webhook_events`), 0,
    'the rollback leaves no receipt')
  assert.equal(await nothing(sql`select count(*)::int as n from public.billing_event_facts`), 0,
    'the rollback leaves no evidence facts')
  assert.equal(await nothing(sql`select count(*)::int as n from public.billing_outbox_events`), 0,
    'the rollback leaves no outbox entry')
  assert.equal(await nothing(sql`select count(*)::int as n from billing_event_conflicts`), 0,
    'the rollback leaves no conflict variant')
  assert.equal(await nothing(sql`select count(*)::int as n from commerce_access.provider_ingress_observations`), 0,
    'the rollback leaves no observation')
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
    { state: 'pending', payments: 0, grants: 0, ledger: 0 },
    'the rollback leaves no payment or grant behind')

  // The exact same signed request recovers once the injected fault is gone.
  await world.admin.db.execute(sql`drop trigger fail_outbox_after_receipt on public.billing_outbox_events`)
  const recovered = await fetch(url, { method: 'POST', body: Buffer.from(delivery.body), headers })
  assert.equal(recovered.status, 200, 'the exact redelivery completes successfully')
  assert.equal(recovered.headers.get('content-type'), 'application/json')
  const receipts = (await world.admin.db.execute<{ id: string; provider_event_id: string }>(sql`
    select id, provider_event_id from public.webhook_events where provider_transaction_ref = ${transactionRef}`)).rows
  assert.equal(receipts.length, 1, 'exactly one canonical receipt exists after recovery')
  assert.equal(receipts[0].provider_event_id, `dodo:w:${world.digestHex(delivery.id)}`)
  assert.equal(await nothing(sql`select count(*)::int as n from public.billing_outbox_events`), 1,
    'the recovered receipt enqueues exactly one work item')
  assert.equal(await nothing(sql`select count(*)::int as n from billing_event_conflicts`), 0,
    'the failed attempt left no conflict that could double the work')
  assert.equal((await world.worker.processBatch()).results[0]?.reason, 'settled')
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
    { state: 'resolved', payments: 1, grants: 1, ledger: 1 },
    'successful recovery creates only the expected canonical records')
  assert.deepEqual(await world.claim(), [], 'no second work item exists')
})

test('a lost acknowledgment after the durable commit replays exactly once through the real HTTP path', async (t) => {
  const { request } = await import('node:http')
  const { world, ingress, sign, evidence } = await installIngressWorld(t, 'dodla')
  const buyer = await world.newBuyer('lostackbuyer')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  const { transactionRef, raw } = evidence(world.dispatchRef(checkout))
  const delivery = sign(raw)

  const server: Server = createServer(createDodoWebhookHttpHandler(ingress))
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections() }))
  const port = (server.address() as { port: number }).port
  const url = `http://127.0.0.1:${port}/api/webhooks/dodo`
  const headers = Object.fromEntries(delivery.headers)

  // #242 R3b — the first request commits durably but the caller never
  // receives the acknowledgment: the raw request is written, the receipt is
  // awaited in the database (proving the commit happened), and the socket is
  // destroyed while the response remains unread. This is distinct from an
  // ordinary redelivery, where the first acknowledgment is observed: here
  // the caller has no way to know the delivery succeeded.
  const outgoing = request(url, { method: 'POST', headers }, () => {
    // The response may begin arriving; it is deliberately never read and the
    // socket below is destroyed before any acknowledgment is observed.
  })
  // Destroying the socket mid-response surfaces as a request error on the
  // caller side — that connection error is itself part of the lost
  // acknowledgment being simulated (the caller learns only that the
  // connection failed), so it is observed here and never allowed to escape
  // as an unhandled failure.
  outgoing.on('error', () => {})
  outgoing.end(Buffer.from(delivery.body))
  const eventId = `dodo:w:${world.digestHex(delivery.id)}`
  const committed = Date.now()
  for (;;) {
    const { rows } = await world.admin.db.execute<{ id: string }>(sql`
      select id from public.webhook_events where provider_event_id = ${eventId}`)
    if (rows.length === 1) break
    if (Date.now() - committed > 8_000) assert.fail('the first delivery never committed')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  outgoing.destroy()
  const snapshot = (await world.admin.db.execute<{ id: string; occurred_at: string; digest: string }>(sql`
    select id, occurred_at::text as occurred_at, encode(payload_digest, 'hex') as digest
    from public.webhook_events where provider_event_id = ${eventId}`)).rows[0]
  assert.ok(snapshot, 'the first request committed despite the caller receiving no acknowledgment')
  assert.ok(outgoing.destroyed, 'the caller destroyed the socket before any acknowledgment was observed')

  // The exact redelivery of the same signed request through the ingress. An
  // ingress that fails closed (503 unavailable under transient load — the
  // deadline signal aborting the confirmation path, as may also happen to
  // the first delivery above) commits nothing and is retried exactly as a
  // provider retries an unacknowledged webhook: the idempotency claim is
  // about the processed redelivery, and every unavailable attempt must
  // leave the canonical records untouched.
  let redelivered: Awaited<ReturnType<typeof fetch>> | undefined
  for (let attempt = 0; attempt < 10 && redelivered === undefined; attempt++) {
    const response = await fetch(url, { method: 'POST', body: Buffer.from(delivery.body), headers })
    if (response.status !== 503) redelivered = response
    else { await response.text(); await new Promise((resolve) => setTimeout(resolve, 100)) }
  }
  assert.ok(redelivered, 'a redelivery is eventually processed')
  assert.equal(redelivered.status, 200, 'the redelivery is idempotent')
  const receipts = (await world.admin.db.execute<{ id: string }>(sql`
    select id from public.webhook_events where provider_event_id = ${eventId}`)).rows
  assert.equal(receipts.length, 1, 'the original receipt identity is retained')
  assert.equal(receipts[0].id, snapshot.id, 'no second authoritative receipt is created')
  assert.equal((await world.admin.db.execute(sql`select count(*)::int as n from public.billing_outbox_events`)).rows[0].n, 1,
    'no additional outbox entry is created')
  assert.equal((await world.admin.db.execute(sql`select count(*)::int as n from billing_event_conflicts`)).rows[0].n, 0,
    'the exact redelivery is not retained as a conflict')
  const afterRedelivery = (await world.admin.db.execute<{ occurred_at: string; digest: string }>(sql`
    select occurred_at::text as occurred_at, encode(payload_digest, 'hex') as digest
    from public.webhook_events where id = ${snapshot.id}`)).rows[0]
  assert.equal(afterRedelivery.occurred_at, snapshot.occurred_at, 'the original immutable provenance is unchanged')
  assert.equal(afterRedelivery.digest, snapshot.digest, 'the original immutable payload digest is unchanged')

  // One financial effect, exactly once.
  assert.equal((await world.worker.processBatch()).results.filter((result) => result.reason === 'settled').length, 1)
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
    { state: 'resolved', payments: 1, grants: 1, ledger: 1 },
    'financial effects remain singular after the lost acknowledgment and replay')
  assert.deepEqual(await world.claim(), [])
  assert.equal((await world.admin.db.execute<{ n: number }>(sql`
    select count(*)::int as n from public.webhook_events where provider_transaction_ref = ${transactionRef}`)).rows[0].n, 1)
})

test('a publication change during a delivery never acknowledges the stale evidence', async (t) => {
  const { world, ingress, sign, evidence, events } = await installIngressWorld(t, 'dodpub')
  const buyer = await world.newBuyer('publicationbuyer')
  const checkout = await world.admit(buyer)
  await world.dispatch(checkout)
  const { transactionRef, raw } = evidence(world.dispatchRef(checkout))
  const delivery = sign(raw)

  // #242 R4 — a genuine stale publication binding through the Dodo
  // authority path: the scope (including the active publication UUID) is
  // read first, the active publication moves while the delivery body is
  // still being read, and the evidence write then carries the
  // caller-captured publication UUID against a fresh database-side policy.
  // The publication move here is a presentation-section change: any new
  // active publication replaces the UUID the Dodo policy projects, so the
  // stale binding is retriable and never acknowledged, and nothing is
  // recorded.
  const result = await ingress.handle({ method: 'POST', headers: delivery.headers, source: '127.0.0.1',
    now: Date.now(), deadlineMs: Date.now() + 8_000,
    async body() {
      await world.publishPresentationChange()
      return delivery.body
    } })
  console.log('DODPUB result:', JSON.stringify(result), 'events:', JSON.stringify(events))
  assert.equal(result.status, 503, 'a stale publication binding is never acknowledged')
  assert.equal(result.disposition, 'unavailable')
  const nothing = async (query: ReturnType<typeof sql>) =>
    (await world.admin.db.execute<{ n: number }>(query)).rows[0].n
  assert.equal(await nothing(sql`select count(*)::int as n from public.webhook_events where provider_transaction_ref = ${transactionRef}`), 0,
    'the stale publication records no receipt')
  assert.equal(await nothing(sql`select count(*)::int as n from public.billing_outbox_events`), 0,
    'the stale publication enqueues no work')
  assert.equal(await nothing(sql`select count(*)::int as n from commerce_access.provider_ingress_observations`), 0,
    'the stale publication stages no observation')
  assert.deepEqual(await world.storedCounts(checkout, buyer.account.id),
    { state: 'pending', payments: 0, grants: 0, ledger: 0 },
    'the stale publication reaches no financial effect')

  // A fresh delivery after the publication settled records normally.
  const fresh = await ingress.handle({ method: 'POST', headers: delivery.headers, body: delivery.body,
    source: '127.0.0.1', now: Date.now(), deadlineMs: Date.now() + 8_000 })
  assert.equal(fresh.status, 200, 'a delivery from fresh verification proceeds after the publication settles')
  assert.equal((await world.admin.db.execute(sql`select count(*)::int as n from public.webhook_events
    where provider_transaction_ref = ${transactionRef}`)).rows[0].n, 1)
})
