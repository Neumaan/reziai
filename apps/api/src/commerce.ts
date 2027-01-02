import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { authIngress } from '@resume-studio/api-contract/auth'
import {
  checkoutAdmissionRequest, checkoutAdmissionView, checkoutDispatchRequest, checkoutDispatchView,
  checkoutQuoteQuery, checkoutQuoteView, checkoutStatus, checkoutWriteError, checkoutWriteErrorHttpStatus,
  commerceContract, passStatus, passStatusError, passStatusErrorHttpStatus,
} from '@resume-studio/api-contract/commerce'
import type { CheckoutStatus, CheckoutStatusState, CheckoutWriteErrorBody } from '@resume-studio/api-contract/commerce'
import { routes } from '@resume-studio/config/routes'
import type { AccountCheckoutStatusView, createCommerceStore } from '@resume-studio/db/commerce'
import { CommerceError, createCheckoutDispatchSeam } from '@resume-studio/db/commerce'
import type { createDodoPrivateClient } from '@resume-studio/db/dodo-private-invocation'
import { ProtectedDomainError } from '@resume-studio/db/identity'
import type { Identity, IdentityContext } from '@resume-studio/db/identity'
import { authenticatedHandler } from './auth.ts'
import type { AuthDependencies, PublishedRuntimeReader } from './auth.ts'

export type CommerceStoreApi = Pick<
  ReturnType<typeof createCommerceStore>,
  'environment' | 'issuer' | 'checkReadiness' | 'readPassStatus' | 'readCheckoutStatus'
> & Partial<Pick<ReturnType<typeof createCommerceStore>,
  'resolveCatalogPrice' | 'admitCheckout' | 'startCheckoutDispatch' | 'recordDispatchTransition'
>>

// Topic 12.3 §§1.3/5.3 (checkpoint 12.3.2): the private first-dispatch client the
// commerce runtime holds toward the isolated provider-verifier socket. The HTTP
// boundary contributes only the verified actor and the request-scoped session
// context; every mode, lock and one-use authorization stays behind the seam.
export type CheckoutDispatchClient = Pick<ReturnType<typeof createDodoPrivateClient>, 'checkoutSession'>

// The verified actor the authenticated handler resolves: the claim pair, the claims-resolved
// account and the request deadline context (the VerifiedPolicyActor shape — the store binds
// ownership inside commerce_access.read_pass_status, never from the client). The commerce
// write mode additionally carries the request-scoped RS-002 recheck closure (§1.3).
export type VerifiedCommerceActor = IdentityContext & {
  accountId: string
  identity: Identity
  identityPolicyVersion: string
  sessionExpiresAt: number
  noteMarketPolicyVersion?: (version: string | undefined) => void
  recheckSession?: () => Promise<{ status: 'verified'; expiresAtMs: number } | { status: string }>
}

export function commerceFailure(reply: FastifyReply, request: FastifyRequest, error: unknown) {
  if (reply.sent) return
  if (error instanceof CommerceError || error instanceof ProtectedDomainError) {
    const { status } = error
    if (status === 'invalid_request' || status === 'access_denied' || status === 'commerce_unavailable') {
      const code = passStatusErrorHttpStatus[status]
      if (error instanceof CommerceError || code === error.httpStatus) {
        return reply.code(code).send(passStatusError.parse(code === 503 ? { status, trace: request.id } : { status }))
      }
    }
  }
  return reply.code(503).send(passStatusError.parse({ status: 'unavailable', trace: request.id }))
}

// Topic 12.3 §§1.2–1.3 (checkpoint 12.3.2): the closed checkout write failure envelope.
// A typed commerce denial maps to its exact HTTP code with zero checkout fields; every
// other failure — infrastructure, an out-of-vocabulary status or a malformed projection —
// fails closed as the traced 503 unavailable.
export function checkoutWriteFailure(reply: FastifyReply, request: FastifyRequest, error: unknown) {
  if (reply.sent) return
  if (error instanceof CommerceError || error instanceof ProtectedDomainError) {
    const { status } = error
    if (Object.hasOwn(checkoutWriteErrorHttpStatus, status)) {
      const code = checkoutWriteErrorHttpStatus[status as CheckoutWriteErrorBody['status']]
      if (error instanceof CommerceError || code === error.httpStatus) {
        return reply.code(code).send(checkoutWriteError.parse(code >= 500 ? { status, trace: request.id } : { status }))
      }
    }
  }
  return reply.code(503).send(checkoutWriteError.parse({ status: 'unavailable', trace: request.id }))
}

// Topic 12.3 §1.1 mapping rules (checkpoint 12.3.1): the closed S1–S7/S5′ buyer-state
// projection is derived server-side from the durable reader fields only. Uncertainty,
// delayed confirmation and verified-but-unresolved money (S2/S3/S4) are never payment
// failure; no state infers a charge outcome a durable record does not establish; a
// disputed purchase reports its verified disposition while the owning refund/dispute
// surfaces display the rest; completion (S5) and activation (S5′) stay separate reads;
// an unfulfilled checkout is the one permitted non-creation statement (S7), established
// by committed not_dispatched evidence with no stored provider reference.
function projectCheckoutBuyerState(view: Extract<AccountCheckoutStatusView, { status: 'selected' }>): CheckoutStatusState {
  if (view.checkoutState === 'unfulfilled') return 'timed_out'
  if (view.checkoutState === 'resolved') {
    if (view.paymentStatus === 'refunded') return 'refunded'
    // Resolution requires verified financial evidence (migration 0014 guard_checkout_resolution):
    // a resolved checkout without a settled, disputed or refunded payment row fails closed.
    if (view.paymentStatus === null || view.paymentStatus === 'requires_resolution') {
      throw new CommerceError('commerce_unavailable')
    }
    return view.effectivePassForSelectedCheckout ? 'active' : 'completed'
  }
  // Pending: S1 (preparing), S2 (completing verification), S3 (awaiting confirmation) and
  // S4 (verified payment received, completing) follow the dispatch evidence and the
  // payment row. Pending refunds/disputes cannot coexist with the shipped state machine
  // and fail closed rather than render an invented state.
  if (view.paymentStatus === 'refunded' || view.paymentStatus === 'disputed') {
    throw new CommerceError('commerce_unavailable')
  }
  if (view.dispatchState === 'not_dispatched') return 'pending_preparing'
  if (view.dispatchState === 'dispatch_started_uncertain') return 'pending_completing_verification'
  return view.paymentStatus === 'requires_resolution' || view.paymentStatus === 'settled'
    ? 'pending_payment_received'
    : 'pending_awaiting_confirmation'
}

// Topic 12.3 §6: the closed response projection — selection class, checkout lifecycle,
// dispatch phase, verified financial disposition, original expiry, the safe purchased
// terms, pendingCheckout parity, the required effectivePassForSelectedCheckout boolean
// and the optional validated polling projection. Never a provider reference, internal
// checkout/merchant/route identifier, session lifetime, URL, attempt count or
// publication identifier.
function projectCheckoutStatus(view: AccountCheckoutStatusView): CheckoutStatus {
  if (view.status === 'no_checkout') return { status: 'no_checkout' as const }
  // A response that fails the contract (including the §3.6 cross-field polling
  // ordering enforced by the schema) fails closed with the typed denial — no
  // internal field of the malformed projection is exposed.
  const parsed = checkoutStatus.safeParse({
    status: 'selected' as const,
    selection: view.selection,
    state: projectCheckoutBuyerState(view),
    checkoutLifecycle: view.checkoutState,
    dispatchPhase: view.dispatchState,
    paymentDisposition: view.paymentStatus,
    expiresAt: view.expiresAt,
    purchasedTerms: view.purchasedTerms,
    pendingCheckout: view.pendingCheckout,
    effectivePassForSelectedCheckout: view.effectivePassForSelectedCheckout,
    ...(view.polling ? { polling: view.polling } : {}),
  })
  if (!parsed.success) throw new CommerceError('commerce_unavailable')
  return parsed.data
}

// The verified account's coverage and pending state are read together on the commerce pool.
export function registerCommerceRoutes(
  app: FastifyInstance,
  auth: AuthDependencies,
  commerce: CommerceStoreApi,
  publishedRuntime?: PublishedRuntimeReader,
  dispatchClient?: CheckoutDispatchClient,
) {
  if (commerce.environment !== auth.deployment.environment || commerce.issuer !== auth.deployment.issuer) {
    throw new Error('Commerce HTTP requires matching identity deployment')
  }
  const authenticate = authenticatedHandler(auth, publishedRuntime)

  app.addHook('onReady', async () => commerce.checkReadiness())
  app.setErrorHandler((_error, _request, reply) => {
    void reply.code(400).send(passStatusError.parse({ status: 'invalid_request' }))
  })
  app.addHook('onRequest', (_request, reply, done) => {
    reply.header('cache-control', 'no-store')
    reply.header('x-robots-tag', 'noindex, nofollow')
    reply.header('content-security-policy', "frame-ancestors 'none'; object-src 'none'; base-uri 'none'")
    done()
  })

  const wrap = (run: (request: FastifyRequest, reply: FastifyReply, actor: VerifiedCommerceActor) => Promise<unknown>) =>
    (request: FastifyRequest, reply: FastifyReply) =>
      authenticate(request, reply, 'pass-status', async (req, res, actor) => {
        try {
          return await run(req, res, actor)
        } catch (error) {
          return commerceFailure(res, req, error)
        }
      })

  // Topic 12.3 §§1.2–1.3 (checkpoint 12.3.2): the checkout quote/admission/dispatch entry
  // points use the authenticated commerce write mode — the same verified gateway, limiter
  // and origin rules, with the explicit commerce action header on every write (CSRF) and
  // the request-scoped RS-002 recheck closure on the actor.
  const wrapCommerce = (run: (request: FastifyRequest, reply: FastifyReply, actor: VerifiedCommerceActor) => Promise<unknown>) =>
    (request: FastifyRequest, reply: FastifyReply) =>
      authenticate(request, reply, 'commerce', async (req, res, actor) => {
        try {
          return await run(req, res, actor)
        } catch (error) {
          return checkoutWriteFailure(res, req, error)
        }
      })

  const invalidRequest = (reply: FastifyReply) =>
    reply.code(400).send(checkoutWriteError.parse({ status: 'invalid_request' }))

  app.get(commerceContract.passStatus['~orpc'].route.path!, { exposeHeadRoute: false },
    wrap(async (request, reply, actor) => {
      // Strict input discipline: the read accepts no parameters at all — the account is
      // resolved from the verified claim pair, so any query input rejects invalid_request.
      if (Object.keys(request.query ?? {}).length > 0) {
        return reply.code(400).send(passStatusError.parse({ status: 'invalid_request' }))
      }
      const view = await commerce.readPassStatus(actor, actor)
      return reply.send(passStatus.parse(view))
    }))

  // Topic 12.3 §6 (checkpoint 12.3.1): the read-only checkout-status read. The same
  // verified commerce gateway, authenticated limiter, no-store/noindex/CSP headers and
  // typed trace-error envelope as the pass-status read; no query or path selectors —
  // the success/cancel return destinations are navigation only and carry no authority.
  app.get(commerceContract.checkoutStatus['~orpc'].route.path!, { exposeHeadRoute: false },
    wrap(async (request, reply, actor) => {
      if (Object.keys(request.query ?? {}).length > 0) {
        return reply.code(400).send(passStatusError.parse({ status: 'invalid_request' }))
      }
      const view = await commerce.readCheckoutStatus(actor, actor)
      return reply.send(projectCheckoutStatus(view))
    }))

  // Topic 12.3 §1.2 (checkpoint 12.3.2): the authenticated read-only quote handler. The
  // closed market/SKU/currency query resolves through the existing advisory resolver with
  // the server-verified account; the response carries only the market, SKU, the opaque
  // frozen price UUID, the amount, the currency and the safe display terms — never a
  // route, merchant, publication or provider identifier. Advisory only: admission
  // re-verifies the tuple inside admit_checkout under the ordered locks.
  if (commerce.resolveCatalogPrice) {
    const resolveCatalogPrice = commerce.resolveCatalogPrice
    app.get(routes.apiCheckoutQuote, { exposeHeadRoute: false },
      wrapCommerce(async (request, reply, actor) => {
        const parsed = checkoutQuoteQuery.safeParse(request.query)
        if (!parsed.success) return invalidRequest(reply)
        const quote = await resolveCatalogPrice(actor, actor, {
          market: parsed.data.market, sku: parsed.data.offerId, currency: parsed.data.currency,
        })
        const view = checkoutQuoteView.safeParse({
          status: 'available',
          market: parsed.data.market,
          offerId: parsed.data.offerId,
          priceId: quote.priceId,
          amountMinor: quote.amountMinor,
          currency: quote.currency,
          purchasedTerms: quote.purchasedTerms,
        })
        if (!view.success) throw new CommerceError('commerce_unavailable')
        return reply.code(200).send(view.data)
      }))
  }

  // Topic 12.3 §1.2 (checkpoint 12.3.2): the authenticated admission and receipt-recovery
  // command. The closed request carries the original tuple only; the restricted command
  // resolves the merchant from the immutable price, derives the quote window from the
  // active publication, and returns the frozen receipt for both an inserted checkout and
  // an exact recovery. An authorized tuple mismatch is the typed 409 conflict; the
  // response starts no dispatch and carries no URL, merchant or entitlement claim.
  if (commerce.admitCheckout) {
    const admitCheckout = commerce.admitCheckout
    app.post(routes.apiCheckoutAdmission, { bodyLimit: authIngress.commerceBodyLimit },
      wrapCommerce(async (request, reply, actor) => {
        const parsed = checkoutAdmissionRequest.safeParse(request.body)
        if (!parsed.success) return invalidRequest(reply)
        const receipt = await admitCheckout(actor, actor, {
          market: parsed.data.market, offerId: parsed.data.offerId,
          catalogPriceId: parsed.data.catalogPriceId, requestId: parsed.data.requestId,
          quotedAmountMinor: parsed.data.quotedAmountMinor, quotedCurrency: parsed.data.quotedCurrency,
        })
        const view = checkoutAdmissionView.safeParse({
          status: 'admitted', checkoutId: receipt.checkoutId,
          requestId: parsed.data.requestId, expiresAt: receipt.expiresAt,
        })
        if (!view.success) throw new CommerceError('commerce_unavailable')
        return reply.code(200).send(view.data)
      }))
  }

  // Topic 12.3 §1.3 (checkpoint 12.3.2): the explicit first-dispatch action. The closed
  // request carries only the original checkout and request identifiers; this server —
  // the commerce socket owner — allocates the invocation and original deadline, runs the
  // zero-write prepare gate, the two request-scoped RS-002 rechecks, the committed
  // authorized start, the same-connection continuation, the confirmed reference
  // persistence and the zero-write exposure gate through the seam. Only the original
  // validated private result can carry the URL; every post-start failure reports
  // dispatch_uncertain and never a partial reference. The route registers wherever this
  // slice admits checkouts: with no verifier socket configured the action answers with
  // the deterministic pre-start checkout_unavailable refusal.
  if (commerce.startCheckoutDispatch && commerce.recordDispatchTransition) {
    const startCheckoutDispatch = commerce.startCheckoutDispatch
    const recordDispatchTransition = commerce.recordDispatchTransition
    app.post(routes.apiCheckoutDispatch, { bodyLimit: authIngress.commerceBodyLimit },
      wrapCommerce(async (request, reply, actor) => {
        const parsed = checkoutDispatchRequest.safeParse(request.body)
        if (!parsed.success) return invalidRequest(reply)
        if (!dispatchClient) {
          return reply.code(checkoutWriteErrorHttpStatus.checkout_unavailable)
            .send(checkoutWriteError.parse({ status: 'checkout_unavailable' }))
        }
        const seam = createCheckoutDispatchSeam(
          { startCheckoutDispatch, recordDispatchTransition },
          { identity: actor.identity, accountId: actor.accountId },
        )
        // Fail closed without the request-scoped recheck closure: no live observation
        // means no start and no disclosure (§1.3).
        const recheck = () => actor.recheckSession
          ? actor.recheckSession()
          : Promise.resolve({ status: 'session_expired' } as const)
        const result = await dispatchClient.checkoutSession(
          { checkoutId: parsed.data.checkoutId, checkoutRequestId: parsed.data.requestId },
          seam,
          {
            deadline: actor.deadline, signal: actor.signal,
            sessionExpiresAtMs: actor.sessionExpiresAt,
            identityPolicyVersion: actor.identityPolicyVersion,
            recheckBeforeStart: recheck, recheckBeforeExposure: recheck,
          },
        )
        // A pre-start refusal is deterministic: zero start transitions, zero provider
        // calls, zero references. The typed status surfaces verbatim from the closed
        // vocabulary; an out-of-vocabulary observation fails closed as the §5.1
        // checkout_unavailable refusal.
        if (result.operation === 'checkout_prepare') {
          const status = (Object.hasOwn(checkoutWriteErrorHttpStatus, result.status)
            ? result.status : 'checkout_unavailable') as CheckoutWriteErrorBody['status']
          const code = checkoutWriteErrorHttpStatus[status]
          return reply.code(code).send(checkoutWriteError.parse(code >= 500
            ? { status, trace: request.id } : { status }))
        }
        if (result.status === 'verified_session') {
          const view = checkoutDispatchView.safeParse({ status: 'redirect', checkoutUrl: result.checkoutUrl })
          if (!view.success) throw new CommerceError('commerce_unavailable')
          // The one URL exposure: private to the calling buyer, no-store (the hook), and
          // never persisted or logged by this server.
          return reply.code(200).send(view.data)
        }
        return reply.code(503).send(checkoutWriteError.parse({ status: 'dispatch_uncertain', trace: request.id }))
      }))
  }
}
