import { createDodoOutbound, type DodoProviderTransport } from './dodo-outbound.ts'
export type { DodoProviderTransportRequest } from './dodo-outbound.ts'
import { paymentProof, type DodoProof } from './dodo-payment-proof.ts'
import type { VerifierCredentials } from '@resume-studio/config/commerce-deployment'
import { createHash } from 'node:crypto'
import { canonicalDodoTime, dodoText } from './dodo-webhook.ts'
import {
  createDodoPrivateServer, type PrivateSocketBinding, type PrivateOperation, type PrivateRequest, type PrivateResponse,
} from './dodo-private-invocation.ts'
import {
  type VerifierCommands, computeVerifierScopeDigest, readVerifierInvocationTarget, readVerifierScope,
  recordVerifierDispatchRequest, recordVerifierEvidence, verifierSigningCandidates, type VerifierScope,
} from './dodo-verifier.ts'

// Topic 7.8 §§3.3–3.5: the verifier service composition. It owns the private
// socket, holds the provider credentials and performs all provider I/O with
// short-lived database connections — one command at a time, no idle session,
// and no connection, lease or lock held across a provider call. The one-use
// checkout plan and its continuation travel on a single socket connection.
export type DodoVerifierServiceOptions = PrivateSocketBinding & {
  commands: VerifierCommands
  deployment: { environment: 'test' | 'development'; deploymentId: string }
  credentials: VerifierCredentials
  financialProof?: readonly DodoProof[]
  transport: DodoProviderTransport
  // The reviewed server policy for the checkout composition: the provider
  // origin and the exact approved return/cancel destinations. Arbitrary
  // caller URLs are never accepted.
  providerOrigin: string
  returnUrlBase: string
  // Affirmative, server-held fixture proof. Absence disables creation.
  products?: readonly {
    businessRef: string; merchantAccountId: string; routeVersionId: string; catalogPriceId: string
    providerProductRef: string; currency: string; amountMinor: string
    fixedOneTimeCharge: true; discounts: false; adaptivePricing: false; addOns: false; addedTax: false
  }[]
}

const minimumTtlMinutes = 15
const maximumTtlMinutes = 1_440
const maxSessionRefBytes = 256
const maxCheckoutUrlBytes = 2_048

type PreparedPlan = {
  invocationId: string
  checkoutId: string
  checkoutRequestId: string
  merchantAccountId: string
  routeVersionId: string
  catalogPriceId: string
  amountMinor: string
  currency: string
  providerProductRef: string
  quoteExpiresAtUtc: string
  preflightDispatchUpdatedAtUtc: string
  bindingGeneration: string
  sendByUtc: string
  ttlMinutes: number
  providerRequestDigest: string
  planDigest: string
}

const canonicalArray = (values: readonly string[]) => JSON.stringify(values)
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')

function checkoutRequestBody(plan: PreparedPlan, options: { returnUrlBase: string }): string {
  // The exact frozen request the provider receives: the frozen product and
  // quantity one, the eligible TTL and the allowlisted server-generated
  // metadata and destinations. No caller field reaches the provider body.
  return JSON.stringify({
    product_id: plan.providerProductRef,
    quantity: 1,
    confirm: false,
    ttl_minutes: plan.ttlMinutes,
    success_url: `${options.returnUrlBase}/checkout/${plan.checkoutId}/success`,
    cancel_url: `${options.returnUrlBase}/checkout/${plan.checkoutId}/cancel`,
    metadata: { checkout_id: plan.checkoutId },
  })
}

export function computeCheckoutPlan(input: {
  environment: string
  deploymentId: string
  invocationId: string
  checkoutId: string
  target: {
    checkoutRequestId: string
    merchantAccountId: string
    routeVersionId: string
    catalogPriceId: string
    amountMinor: string
    currency: string
    providerProductRef: string
    quoteExpiresAtUtc: string
    dispatchUpdatedAtUtc: string
    bindingGeneration: string
  }
  now: number
  creationBudgetMs: number
  providerOrigin: string
  returnUrlBase: string
}): { plan: PreparedPlan } | { refusal: 'checkout_unavailable' } {
  const quoteExpiry = canonicalDodoTime(input.target.quoteExpiresAtUtc)
  if (!quoteExpiry) return { refusal: 'checkout_unavailable' }
  const quoteExpiryMs = Date.parse(`${quoteExpiry.slice(0, 23)}Z`)
  // Fresh remaining quote time less the qualified creation budget and enough
  // start-transaction margin, floored to minutes and capped at 1,440.
  const remainingMs = quoteExpiryMs - input.now
  const ttlMinutes = Math.min(maximumTtlMinutes, Math.floor((remainingMs - input.creationBudgetMs - 10_000) / 60_000))
  if (ttlMinutes < minimumTtlMinutes || ttlMinutes > maximumTtlMinutes) return { refusal: 'checkout_unavailable' }
  const sendByUtc = new Date(quoteExpiryMs - ttlMinutes * 60_000 - input.creationBudgetMs).toISOString().replace('Z', '000Z')
  const idempotencyKey = `checkout:${input.checkoutId}`
  const encodedBody = checkoutRequestBody({
    invocationId: input.invocationId,
    checkoutId: input.checkoutId,
    checkoutRequestId: input.target.checkoutRequestId,
    merchantAccountId: input.target.merchantAccountId,
    routeVersionId: input.target.routeVersionId,
    catalogPriceId: input.target.catalogPriceId,
    amountMinor: input.target.amountMinor,
    currency: input.target.currency,
    providerProductRef: input.target.providerProductRef,
    quoteExpiresAtUtc: quoteExpiry,
    preflightDispatchUpdatedAtUtc: input.target.dispatchUpdatedAtUtc,
    bindingGeneration: input.target.bindingGeneration,
    sendByUtc, ttlMinutes,
    providerRequestDigest: '',
    planDigest: '',
  }, { returnUrlBase: input.returnUrlBase })
  // providerRequestDigest: SHA-256 over the UTF-8 canonical fixed-order
  // JSON array [origin, method, path, encodedBody, idempotencyKey].
  const providerRequestDigest = sha256(canonicalArray([input.providerOrigin, 'POST', '/checkouts', encodedBody, idempotencyKey]))
  const plan: PreparedPlan = {
    invocationId: input.invocationId,
    checkoutId: input.checkoutId,
    checkoutRequestId: input.target.checkoutRequestId,
    merchantAccountId: input.target.merchantAccountId,
    routeVersionId: input.target.routeVersionId,
    catalogPriceId: input.target.catalogPriceId,
    amountMinor: input.target.amountMinor,
    currency: input.target.currency,
    providerProductRef: input.target.providerProductRef,
    quoteExpiresAtUtc: quoteExpiry,
    preflightDispatchUpdatedAtUtc: input.target.dispatchUpdatedAtUtc,
    bindingGeneration: input.target.bindingGeneration,
    sendByUtc, ttlMinutes,
    providerRequestDigest,
    planDigest: '',
  }
  plan.planDigest = sha256(canonicalArray([input.environment, input.deploymentId, input.invocationId, plan.checkoutId,
    plan.checkoutRequestId, plan.merchantAccountId, plan.routeVersionId, plan.catalogPriceId, plan.amountMinor,
    plan.currency, plan.providerProductRef, plan.quoteExpiresAtUtc, plan.preflightDispatchUpdatedAtUtc,
    plan.bindingGeneration, plan.sendByUtc, plan.providerRequestDigest]))
  return { plan }
}

export function createDodoVerifierService(options: DodoVerifierServiceOptions) {
  const { commands, deployment, credentials } = options
  const outbound = createDodoOutbound(options)

  function refuse(request: PrivateRequest, status: string): PrivateResponse {
    return { version: 1, operation: request.operation, invocationId: request.invocationId,
      localId: request.localId, status }
  }

  async function readScope(): Promise<VerifierScope> {
    return commands.run({ deadlineMs: Date.now() + 8_000 }, readVerifierScope)
  }

  function qualified(target: NonNullable<Awaited<ReturnType<typeof readVerifierInvocationTarget>>>, business: string) {
    return options.providerOrigin === 'https://api.dodopayments.test' &&
      options.returnUrlBase === 'https://checkout.resume-studio.test' &&
      options.products?.some(product => product.businessRef === business &&
        product.merchantAccountId === target.merchantAccountId && product.routeVersionId === target.routeVersionId &&
        product.catalogPriceId === target.catalogPriceId && product.providerProductRef === target.providerProductRef &&
        product.amountMinor === target.amountMinor && product.currency === target.currency && product.fixedOneTimeCharge === true &&
        product.discounts === false && product.adaptivePricing === false && product.addOns === false && product.addedTax === false)
  }

  async function prepareCheckout(request: PrivateRequest): Promise<PrivateResponse> {
    // Preflight before start: no dispatch is persisted and no creation
    // request is sent. The deterministic refusal leaves not_dispatched
    // intact for the existing expiry path.
    let target: Awaited<ReturnType<typeof readVerifierInvocationTarget>>
    let scope: VerifierScope
    try {
      const result = await commands.run(request, async db => ({
        target: await readVerifierInvocationTarget(db, 'checkout_prepare', request.localId),
        scope: await readVerifierScope(db),
      }))
      target = result.target
      scope = result.scope
      request.limitDuration?.(scope.providerOperations.providerDeadlineMs)
      request.deadlineMs = Math.min(request.deadlineMs,
        (request.receivedMs ?? Date.now()) + scope.providerOperations.providerDeadlineMs)
      if (Date.now() >= request.deadlineMs) throw new Error('Operation expired')
      verifierSigningCandidates(scope, credentials)
      if (scope.candidates.some(c => c.environment !== deployment.environment || c.deploymentId !== deployment.deploymentId)) {
        return refuse(request, 'provider_unavailable')
      }
    } catch {
      return refuse(request, 'provider_unavailable')
    }
    if (!target) return refuse(request, 'checkout_unavailable')
    if (target.publicationId !== scope.publicationId ||
        target.bindingGeneration !== scope.candidates.find(c => c.merchantAccountId === target.merchantAccountId)?.bindingGeneration) {
      return refuse(request, 'binding_conflict')
    }
    const candidate = scope.candidates.find((entry) => entry.merchantAccountId === target.merchantAccountId)
    if (!candidate || !credentials.resolve(candidate)?.checkout || !qualified(target, candidate.providerMerchantRef)) {
      return refuse(request, 'provider_unavailable')
    }
    const planned = computeCheckoutPlan({
      environment: deployment.environment,
      deploymentId: deployment.deploymentId,
      invocationId: request.invocationId,
      checkoutId: request.localId,
      target: {
        checkoutRequestId: target.checkoutRequestId ?? '',
        merchantAccountId: target.merchantAccountId,
        routeVersionId: target.routeVersionId ?? '',
        catalogPriceId: target.catalogPriceId ?? '',
        amountMinor: target.amountMinor ?? '',
        currency: target.currency ?? '',
        providerProductRef: target.providerProductRef ?? '',
        quoteExpiresAtUtc: target.quoteExpiresAtUtc ?? '',
        dispatchUpdatedAtUtc: target.dispatchUpdatedAtUtc ?? '',
        bindingGeneration: target.bindingGeneration ?? '',
      },
      now: Date.now(),
      creationBudgetMs: scope.providerOperations.providerAttemptMs,
      providerOrigin: options.providerOrigin,
      returnUrlBase: options.returnUrlBase,
    })
    if ('refusal' in planned) return refuse(request, 'checkout_unavailable')
    const plan = planned.plan
    return {
      version: 1, operation: 'checkout_prepare', invocationId: request.invocationId, localId: request.localId,
      status: 'prepared', checkoutRequestId: plan.checkoutRequestId, merchantAccountId: plan.merchantAccountId,
      planDigest: plan.planDigest, sendByUtc: plan.sendByUtc, held: plan,
    }
  }

  async function createCheckout(request: PrivateRequest, held: unknown): Promise<PrivateResponse> {
    const plan = held as PreparedPlan | undefined
    if (!plan || plan.planDigest !== request.planDigest || plan.invocationId !== request.invocationId) {
      return refuse(request, 'invalid_request')
    }
    // Topic 12.3 §5.2 (checkpoint 12.3.2, approved D8): the continuation runs
    // in three isolated short-lived commands after the caller's committed
    // start — the committed-state read that derives the start instant and
    // rechecks the held plan, the one-use dispatch-evidence write under the
    // canonical §5.2 lock order, and the final locked checkout_send
    // authorization whose last validation statement linearizes database
    // authority — followed by the single provider send. Every failure between
    // them supplies zero send permits and retains uncertainty.
    let target: Awaited<ReturnType<typeof readVerifierInvocationTarget>>
    let scope: VerifierScope
    try {
      const result = await commands.run(request, async db => ({
        target: await readVerifierInvocationTarget(db, 'checkout_create', request.localId),
        scope: await readVerifierScope(db),
      }))
      target = result.target
      scope = result.scope
      request.limitDuration?.(scope.providerOperations.providerDeadlineMs)
      request.deadlineMs = Math.min(request.deadlineMs,
        (request.receivedMs ?? Date.now()) + scope.providerOperations.providerDeadlineMs)
      if (Date.now() >= request.deadlineMs) throw new Error('Operation expired')
      verifierSigningCandidates(scope, credentials)
      if (scope.candidates.some(c => c.environment !== deployment.environment || c.deploymentId !== deployment.deploymentId)) {
        return refuse(request, 'provider_unavailable')
      }
    } catch {
      // A post-start read failure retains uncertainty: the send may have
      // started, so the caller keeps the pending obligation.
      return refuse(request, 'dispatch_uncertain')
    }
    if (!target) return refuse(request, 'dispatch_uncertain')
    const startedAt = Date.parse(`${target.dispatchUpdatedAtUtc?.slice(0, 23) ?? ''}Z`)
    const preflightAt = Date.parse(`${plan.preflightDispatchUpdatedAtUtc.slice(0, 23)}Z`)
    if (target.publicationId !== scope.publicationId ||
        target.bindingGeneration !== scope.candidates.find(c => c.merchantAccountId === target.merchantAccountId)?.bindingGeneration ||
        target.bindingGeneration !== plan.bindingGeneration || request.localId !== plan.checkoutId ||
        target.quoteExpiresAtUtc !== plan.quoteExpiresAtUtc ||
        target.merchantAccountId !== plan.merchantAccountId ||
        target.checkoutRequestId !== plan.checkoutRequestId ||
        target.routeVersionId !== plan.routeVersionId || target.catalogPriceId !== plan.catalogPriceId ||
        target.amountMinor !== plan.amountMinor || target.currency !== plan.currency ||
        target.providerProductRef !== plan.providerProductRef ||
        target.providerCheckoutRef !== null || target.providerTransactionRef !== null ||
        !Number.isFinite(startedAt) || !Number.isFinite(preflightAt) || target.dispatchUpdatedAtUtc! <= plan.preflightDispatchUpdatedAtUtc ||
        Date.now() > Date.parse(`${plan.sendByUtc.slice(0, 23)}Z`)) {
      return refuse(request, 'binding_conflict')
    }
    const candidate = scope.candidates.find((entry) => entry.merchantAccountId === target.merchantAccountId)
    const resolved = candidate ? credentials.resolve(candidate) : undefined
    if (!candidate || !resolved?.checkout || !qualified(target, candidate.providerMerchantRef) ||
        request.signal?.aborted || Date.now() + scope.providerOperations.providerAttemptMs + plan.ttlMinutes * 60_000 >
        Date.parse(plan.quoteExpiresAtUtc)) return refuse(request, 'dispatch_uncertain')

    // Stage: the one-use dispatch-evidence record (§5.2). The closed 18-key
    // payload is built only from the held validated plan, the committed start
    // instant and the versioned digest of the validated complete scope. The
    // SQL writer recomputes the authoritative projection under the canonical
    // lock order and fail-closes on any divergence. The pinned deadline is
    // the original wire integer — the same value the start SQL pinned — never
    // the clipped execution cap.
    const scopeDigest = computeVerifierScopeDigest(scope)
    if (!scopeDigest || !Number.isSafeInteger(request.originalDeadlineMs)) {
      return refuse(request, 'invalid_request')
    }
    let evidence: Awaited<ReturnType<typeof recordVerifierDispatchRequest>>
    try {
      evidence = await commands.run(request, db => recordVerifierDispatchRequest(db, request.localId, {
        invocationId: request.invocationId,
        startAtUtc: target.dispatchUpdatedAtUtc!,
        planDigest: plan.planDigest,
        sendByUtc: plan.sendByUtc,
        deadlineMs: request.originalDeadlineMs!,
        publicationId: scope.publicationId,
        bindingGeneration: plan.bindingGeneration,
        scopeVersion: 1,
        scopeDigest,
        encodingVersion: 1,
        providerOrigin: options.providerOrigin,
        method: 'POST',
        path: '/checkouts',
        idempotencyKey: `checkout:${plan.checkoutId}`,
        providerProductRef: plan.providerProductRef,
        ttlMinutes: plan.ttlMinutes,
        returnUrlBase: options.returnUrlBase,
        providerRequestDigest: plan.providerRequestDigest,
      }))
    } catch {
      return refuse(request, 'dispatch_uncertain')
    }
    // The §5.2 boundary table: only 'recorded' supplies the single send
    // permit. An existing record is never a substitute permit for a later
    // attempt, and an expired window supplies none.
    if (evidence.outcome === 'invalid_request') return refuse(request, 'invalid_request')
    if (evidence.outcome === 'access_denied') return refuse(request, 'access_denied')
    if (evidence.outcome === 'binding_changed') return refuse(request, 'binding_conflict')
    if (evidence.outcome === 'expired' || evidence.outcome === 'already_recorded') {
      return refuse(request, 'dispatch_uncertain')
    }

    // Stage: the final locked authorization (§5.2). The VOLATILE checkout_send
    // branch recomputes the complete projection with a post-wait clock sample,
    // compares its digest with the immutable scope digest of the committed
    // evidence row and rechecks every start/evidence pin; the returned target
    // must still match the held plan before the send.
    let authorized: Awaited<ReturnType<typeof readVerifierInvocationTarget>>
    try {
      authorized = await commands.run(request,
        db => readVerifierInvocationTarget(db, 'checkout_send', request.localId))
    } catch {
      return refuse(request, 'dispatch_uncertain')
    }
    if (!authorized || authorized.providerCheckoutRef !== null || authorized.providerTransactionRef !== null ||
        authorized.checkoutRequestId !== plan.checkoutRequestId ||
        authorized.merchantAccountId !== plan.merchantAccountId ||
        authorized.routeVersionId !== plan.routeVersionId || authorized.catalogPriceId !== plan.catalogPriceId ||
        authorized.amountMinor !== plan.amountMinor || authorized.currency !== plan.currency ||
        authorized.providerProductRef !== plan.providerProductRef ||
        authorized.quoteExpiresAtUtc !== plan.quoteExpiresAtUtc ||
        authorized.bindingGeneration !== plan.bindingGeneration ||
        authorized.publicationId !== scope.publicationId) {
      return refuse(request, 'binding_conflict')
    }

    // Provider I/O holds no database connection, lease or lock. The retry
    // contract uses the exact same origin, method, path and encoded body
    // with the plan's idempotency key.
    const body = checkoutRequestBody(plan, { returnUrlBase: options.returnUrlBase })
    const key = `checkout:${plan.checkoutId}`
    if (sha256(canonicalArray([options.providerOrigin, 'POST', '/checkouts', body, key])) !== plan.providerRequestDigest ||
        request.signal?.aborted) {
      return refuse(request, 'dispatch_uncertain')
    }
    const earliestExpiry = Date.now() + plan.ttlMinutes * 60_000
    const session = await outbound(request, candidate)({ method: 'POST', path: '/checkouts',
      idempotencyKey: key, body }, Date.parse(plan.sendByUtc)).catch(() => undefined)
    if (!session) return refuse(request, 'dispatch_uncertain')
    const providerCheckoutRef = typeof session.id === 'string' ? session.id : undefined
    const sessionExpiresAtUtc = typeof session.expires_at === 'string' ? canonicalDodoTime(session.expires_at) : undefined
    const checkoutUrl = typeof session.url === 'string' ? session.url : undefined
    if (session.business_id !== candidate.providerMerchantRef || !dodoText(providerCheckoutRef) ||
        Buffer.byteLength(providerCheckoutRef) < 1 || Buffer.byteLength(providerCheckoutRef) > maxSessionRefBytes ||
        !sessionExpiresAtUtc || Date.parse(sessionExpiresAtUtc) < earliestExpiry ||
        sessionExpiresAtUtc > plan.quoteExpiresAtUtc || Date.parse(sessionExpiresAtUtc) > Date.now() + plan.ttlMinutes * 60_000 ||
        !checkoutUrl || Buffer.byteLength(checkoutUrl) > maxCheckoutUrlBytes ||
        !checkoutUrl.startsWith(`${options.providerOrigin}/`) || URL.parse(checkoutUrl)?.href !== checkoutUrl || !checkoutUrl.startsWith('https://')) {
      return refuse(request, 'dispatch_uncertain')
    }
    // Only the private result carries the reference; the caller must commit
    // record_dispatch_transition('dispatched', ref) before any exposure.
    return {
      version: 1, operation: 'checkout_create', invocationId: request.invocationId, localId: request.localId,
      status: 'verified_session', checkoutRequestId: plan.checkoutRequestId,
      merchantAccountId: plan.merchantAccountId, planDigest: plan.planDigest,
      providerCheckoutRef, sessionExpiresAtUtc, checkoutUrl,
    }
  }

  async function reconcile(request: PrivateRequest): Promise<PrivateResponse> {
    let target: Awaited<ReturnType<typeof readVerifierInvocationTarget>>
    let scope: VerifierScope
    try {
      const result = await commands.run(request, async db => ({
        target: await readVerifierInvocationTarget(db, request.operation, request.localId),
        scope: await readVerifierScope(db),
      }))
      target = result.target
      scope = result.scope
      request.limitDuration?.(scope.providerOperations.providerDeadlineMs)
      request.deadlineMs = Math.min(request.deadlineMs,
        (request.receivedMs ?? Date.now()) + scope.providerOperations.providerDeadlineMs)
      if (Date.now() >= request.deadlineMs) throw new Error('Operation expired')
      verifierSigningCandidates(scope, credentials)
      if (scope.candidates.some(c => c.environment !== deployment.environment || c.deploymentId !== deployment.deploymentId)) {
        return refuse(request, 'provider_unavailable')
      }
    } catch {
      return refuse(request, 'provider_unavailable')
    }
    if (!target) return refuse(request, 'access_denied')
    // Only prepared checkout targets pin the publication and binding
    // generation; the reconciliation targets intentionally carry none, so the
    // authoritative binding, publication and credential revalidation happens
    // inside record_dodo_evidence at write time.
    if (target.publicationId !== null && target.bindingGeneration !== null &&
        (target.publicationId !== scope.publicationId ||
        target.bindingGeneration !== scope.candidates.find(c => c.merchantAccountId === target.merchantAccountId)?.bindingGeneration)) {
      return refuse(request, 'binding_conflict')
    }
    const candidate = scope.candidates.find((entry) => entry.merchantAccountId === target.merchantAccountId)
    if (!candidate) return refuse(request, 'access_denied')
    const resolved = credentials.resolve(candidate)
    if (!resolved) return refuse(request, 'provider_unavailable')

    // The authenticated provider fetch: a known session uses the documented
    // known-ID lookup; a known transaction uses the merchant's authenticated
    // payment detail. The result is compared to the scoped target.
    const knownSession = target.providerCheckoutRef
    const knownTransaction = request.operation !== 'reconcile_checkout' ? target.providerTransactionRef : null
    if ((knownSession === null || knownSession === '') && (knownTransaction === null || knownTransaction === '')) {
      return refuse(request, 'access_denied')
    }
    const send = outbound(request, candidate)
    const get = (path: string) => send({ method: 'GET', path }).catch(() => undefined)
    let paymentId = knownTransaction
    if (request.operation === 'reconcile_checkout' && knownSession !== null) {
      const session = await get('/checkouts/' + encodeURIComponent(knownSession))
      if (!session) return refuse(request, 'provider_unavailable')
      const sessionRef = session.checkout_session_id
      if (session.business_id !== candidate.providerMerchantRef || sessionRef !== knownSession) {
        return refuse(request, 'binding_conflict')
      }
      if (!dodoText(session.payment_id)) return refuse(request, 'provider_unavailable')
      paymentId = session.payment_id
    }
    if (!paymentId) return refuse(request, 'access_denied')
    const payment = await get('/payments/' + encodeURIComponent(paymentId))
    if (!payment) return refuse(request, 'provider_unavailable')
    if (payment.business_id !== candidate.providerMerchantRef || payment.payment_id !== paymentId ||
        !dodoText(payment.checkout_session_id) || (knownSession && payment.checkout_session_id !== knownSession)) {
      return refuse(request, 'binding_conflict')
    }
    const proof = options.financialProof?.find(p => p.businessRef === candidate.providerMerchantRef)
    // A pre-capture comparison can report evidence but cannot authorize an
    // adjustment until the original payment has a canonical session pin.
    const facts = paymentProof(payment, proof && knownSession === null
      ? { ...proof, completeCumulativeRefund: false, comparableDisputeTransition: false }
      : proof)
    if (!facts) return refuse(request, 'provider_unavailable')
    const evidence = {
      ...facts, source: 'reconciliation', business_ref: candidate.providerMerchantRef,
      binding_generation: candidate.bindingGeneration, lookup_kind: request.operation,
      lookup_ref: request.operation === 'reconcile_checkout' ? knownSession : paymentId,
      ...(request.operation === 'reconcile_checkout' ? {} : { comparison_checkout_ref: payment.checkout_session_id }),
      api_credential_ref: candidate.apiCredentialRef,
    }
    let receipt: Awaited<ReturnType<typeof recordVerifierEvidence>>
    try {
      receipt = await commands.run(request, db =>
        recordVerifierEvidence(db, target.merchantAccountId, scope.publicationId, evidence))
    } catch {
      return refuse(request, 'provider_unavailable')
    }
    if (receipt.outcome === 'access_denied') return refuse(request, 'access_denied')
    if (receipt.outcome === 'invalid_request') return refuse(request, 'invalid_request')
    if (receipt.outcome === 'binding_conflict') return refuse(request, 'binding_conflict')
    if (receipt.outcome === 'binding_changed') return refuse(request, 'provider_unavailable')
    if (receipt.outcome === 'evidence_only') {
      return { version: 1, operation: request.operation, invocationId: request.invocationId,
        localId: request.localId, status: 'evidence_only', observationId: receipt.observationId ?? undefined }
    }
    if (receipt.outcome === 'conflict') {
      return { version: 1, operation: request.operation, invocationId: request.invocationId,
        localId: request.localId, status: 'conflict', conflictId: receipt.conflictId ?? undefined }
    }
    return { version: 1, operation: request.operation, invocationId: request.invocationId,
      localId: request.localId, status: receipt.outcome, eventId: receipt.eventId ?? undefined }
  }

  const server = createDodoPrivateServer({
    socketDirectory: options.socketDirectory, expectedVerifierUid: options.expectedVerifierUid,
    callerGid: options.callerGid, launcherUid: options.launcherUid,
    deployment,
    handlers: {
      async handleOperation(request: PrivateRequest, heldPlan?: unknown): Promise<PrivateResponse | 'close'> {
        const operation: PrivateOperation = request.operation
        if (operation === 'checkout_prepare') return prepareCheckout(request)
        if (operation === 'checkout_create') return createCheckout(request, heldPlan)
        return reconcile(request)
      },
    },
  })

  return {
    server,
    socketPath: server.socketPath,
    listen: () => server.listen(),
    close: () => server.close(),
    readScope,
    signingCandidates: () => readScope().then((scope) => verifierSigningCandidates(scope, credentials)),
  }
}
