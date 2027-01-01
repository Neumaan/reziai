import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { checkoutStatus, commerceContract, passStatus, passStatusError, passStatusErrorHttpStatus } from '@resume-studio/api-contract/commerce'
import type { CheckoutStatus, CheckoutStatusState } from '@resume-studio/api-contract/commerce'
import type { AccountCheckoutStatusView, createCommerceStore } from '@resume-studio/db/commerce'
import { CommerceError } from '@resume-studio/db/commerce'
import { ProtectedDomainError } from '@resume-studio/db/identity'
import type { Identity, IdentityContext } from '@resume-studio/db/identity'
import { authenticatedHandler } from './auth.ts'
import type { AuthDependencies, PublishedRuntimeReader } from './auth.ts'

export type CommerceStoreApi = Pick<
  ReturnType<typeof createCommerceStore>,
  'environment' | 'issuer' | 'checkReadiness' | 'readPassStatus' | 'readCheckoutStatus'
>

// The verified actor the authenticated handler resolves: the claim pair, the claims-resolved
// account and the request deadline context (the VerifiedPolicyActor shape — the store binds
// ownership inside commerce_access.read_pass_status, never from the client).
export type VerifiedCommerceActor = IdentityContext & {
  accountId: string
  identity: Identity
  identityPolicyVersion: string
  sessionExpiresAt: number
  noteMarketPolicyVersion?: (version: string | undefined) => void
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
}
