import { oc } from '@orpc/contract'
import { z } from 'zod'
import { publicOffersProjectionSchema } from '@resume-studio/config/commerce-offers'
import { routes } from '@resume-studio/config/routes'

const canonicalMarketCode = z.string().min(2).max(32).regex(/^[A-Z0-9]{2,16}(?:-[A-Z0-9]{1,16})*$/)
const componentVersion = z.string().max(64).regex(/^[a-z0-9][a-z0-9.-]{0,63}$/)
const offerId = componentVersion
const uuid = z.uuid()

// Topic 12.1 §3 item 1 / §6: the pinned purchased-terms summary the commerce store returns
// from the frozen catalog_prices row. The allowances unit list mirrors the immutable v1
// allowance definitions (§2.2a): one entry per unit with its pinned definitionVersion.
export const passPurchasedTerms = z.strictObject({
  durationDays: z.literal(30),
  allowances: z.strictObject({
    allowancesSchemaVersion: z.literal(1),
    units: z.array(z.strictObject({
      unit: z.enum(['ai.completions.budget', 'exports.document.credits', 'assessments.runs']),
      definitionVersion: z.int().positive(),
      included: z.int().positive(),
    })).min(1).max(3),
  }),
  refundTermsRef: componentVersion,
  expiryTermsRef: componentVersion,
})
export type PassPurchasedTerms = z.output<typeof passPurchasedTerms>

// The early-resolution offer quote (Topic 12.1 §3 item 6, resolve_catalog_price). The
// resolved commercial identity of the offer at resolution time: the frozen price row, its
// route and originating merchant, and the pinned purchased terms. Advisory only — admission
// re-verifies the quote inside admit_checkout under the ordered locks (§1.4.10).
export const offerQuote = z.strictObject({
  status: z.literal('available'),
  priceId: uuid,
  routeVersionId: uuid,
  merchantAccountId: uuid,
  publicationVersion: z.int().positive(),
  amountMinor: z.int().positive(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  purchasedTerms: passPurchasedTerms,
})
export type OfferQuote = z.output<typeof offerQuote>

export const commerceOfferError = z.strictObject({
  status: z.enum([
    'invalid_request',
    'access_denied',
    'offer_unavailable',
    'active_pass',
    'pending_checkout',
    'commerce_unavailable',
  ]),
  trace: uuid.optional(),
})
export type CommerceOfferErrorBody = z.output<typeof commerceOfferError>

// Coverage and the unresolved-checkout flag come from the same authorized snapshot.
// The flag is independent of pass or quote expiry and does not authorize checkout.
export const passStatus = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('effective'),
    pendingCheckout: z.boolean(),
    accountId: uuid,
    grantId: uuid,
    startsAt: z.iso.datetime(),
    endsAt: z.iso.datetime(),
    purchasedTerms: passPurchasedTerms,
  }),
  z.strictObject({
    status: z.literal('no_effective_pass'),
    pendingCheckout: z.boolean(),
  }),
])
export type PassStatus = z.output<typeof passStatus>

// Topic 12.1 §2.3 / §5 12.1.4: the public offers projection endpoint (RS-006 data source).
// The allowlisted shape is exactly the published PublicOffersProjection — offerId, market,
// currency, amountMinor, durationDays, refundTermsRef, the published expiry-terms summary and
// the route's seller disclosure label. It never carries providerPriceRef, routeVersionId,
// merchant/seller internal identifiers, credential references or founder identity, and an
// unqualified or missing offers section projects nothing (status: 'unavailable').
export const publicOffersView = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('available'),
    version: publicOffersProjectionSchema.shape.version,
    offers: publicOffersProjectionSchema.shape.offers,
  }),
  z.strictObject({
    status: z.literal('unavailable'),
  }),
])
export type PublicOffersView = z.output<typeof publicOffersView>

// The pass-status endpoint error surface: the gateway/auth-layer outcomes every authenticated
// entry point shares, plus the commerce domain's access_denied (403) and commerce_unavailable
// (503) denials with zero pass fields (Topic 12.1 §1.4.9 — every ownership denial is a typed
// access_denied error, never a resolved view).
export const passStatusError = z.strictObject({
  status: z.enum([
    'sign_in_required',
    'session_expired',
    'access_denied',
    'invalid_request',
    'rate_limited',
    'unavailable',
    'commerce_unavailable',
  ]),
  trace: uuid.optional(),
})
export type PassStatusErrorBody = z.output<typeof passStatusError>

export const passStatusErrorHttpStatus: Readonly<Record<PassStatusErrorBody['status'], number>> = Object.freeze({
  sign_in_required: 401,
  session_expired: 401,
  access_denied: 403,
  invalid_request: 400,
  rate_limited: 429,
  unavailable: 503,
  commerce_unavailable: 503,
})

// Topic 12.3 §6 / §1.1 (checkpoint 12.3.1): the account-scoped read-only checkout-status
// view. The selected summary carries the closed S1–S7/S5′ buyer-state projection, the
// durable checkout lifecycle and dispatch phase, the verified financial disposition, the
// original expiry, the safe purchased terms, the pendingCheckout flag in read_pass_status
// parity, the required effectivePassForSelectedCheckout boolean and the optional validated
// polling projection. Never a provider reference, internal checkout/merchant/route
// identifier, session lifetime, URL, attempt count or publication identifier.
export const checkoutStatusState = z.enum([
  'pending_preparing',
  'pending_completing_verification',
  'pending_awaiting_confirmation',
  'pending_payment_received',
  'completed',
  'active',
  'refunded',
  'timed_out',
])
export type CheckoutStatusState = z.output<typeof checkoutStatusState>

// The §3.6 cross-field ordering (initial delay never above the delay cap nor the visit
// duration) is enforced at every TS parse boundary — the same rules the config draft
// schema and the SQL validator apply — so a malformed combination never passes any
// consumer of this contract.
export const checkoutStatusPolling = z.strictObject({
  initialMs: z.int().min(1000).max(30000),
  maxDelayMs: z.int().min(1000).max(30000),
  maxDurationMs: z.int().min(1000).max(300000),
}).superRefine((policy, ctx) => {
  if (policy.initialMs > policy.maxDelayMs) {
    ctx.addIssue({ code: 'custom', path: ['initialMs'], message: 'Initial delay must not exceed the maximum delay' })
  }
  if (policy.initialMs > policy.maxDurationMs) {
    ctx.addIssue({ code: 'custom', path: ['initialMs'], message: 'Initial delay must not exceed the visit duration' })
  }
})
export type CheckoutStatusPolling = z.output<typeof checkoutStatusPolling>

export const checkoutStatus = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('no_checkout'),
  }),
  z.strictObject({
    status: z.literal('selected'),
    selection: z.enum(['unresolved', 'latest_closed']),
    state: checkoutStatusState,
    checkoutLifecycle: z.enum(['pending', 'resolved', 'unfulfilled']),
    dispatchPhase: z.enum(['not_dispatched', 'dispatch_started_uncertain', 'dispatched']),
    paymentDisposition: z.enum(['settled', 'requires_resolution', 'disputed', 'refunded']).nullable(),
    expiresAt: z.iso.datetime(),
    purchasedTerms: passPurchasedTerms,
    pendingCheckout: z.boolean(),
    effectivePassForSelectedCheckout: z.boolean(),
    polling: checkoutStatusPolling.optional(),
  }),
])
export type CheckoutStatus = z.output<typeof checkoutStatus>

// Topic 12.1 §5 12.1.4 route contracts: the public offers projection (no identity input) and
// the account-scoped pass-status read (verified claims only — no client-supplied account).
// Topic 12.3 §6 adds the account-scoped read-only checkout-status read on the same
// authenticated gateway (no query or path selectors).
export const commerceContract = {
  publicOffers: oc.route({ method: 'GET', path: routes.apiPublicOffers }).output(publicOffersView),
  passStatus: oc.route({ method: 'GET', path: routes.apiPassStatus }).output(passStatus),
  checkoutStatus: oc.route({ method: 'GET', path: routes.apiCheckoutStatus }).output(checkoutStatus),
}

export const commercePassError = z.strictObject({
  status: z.enum([
    'invalid_request',
    'access_denied',
    'stale_policy',
    'acceptance_required',
    'eligibility_required',
    'market_unavailable',
    'policy_unavailable',
    'scope_unavailable',
    'scope_mismatch',
    'offer_unavailable',
    'active_pass',
    'pending_checkout',
    'conflict',
    'authority_unavailable',
    'not_found',
    'commerce_unavailable',
  ]),
  trace: uuid.optional(),
})
export type CommercePassErrorBody = z.output<typeof commercePassError>

// Admission receipt (Topic 12.1 §3 item 6, admit_checkout): the typed outcome plus the
// checkout identity. The admission input carries the verified request context and the
// quote to be verified against the active catalog (§1.4.10 contract 3).
export const checkoutAdmissionInput = z.strictObject({
  market: canonicalMarketCode,
  offerId,
  catalogPriceId: uuid,
  requestId: uuid,
  merchantAccountId: uuid,
  quotedAmountMinor: z.int().positive(),
  quotedCurrency: z.string().regex(/^[A-Z]{3}$/),
  quotedExpiresAt: z.iso.datetime(),
})
export type CheckoutAdmissionInput = z.output<typeof checkoutAdmissionInput>

export const checkoutAdmissionReceipt = z.strictObject({
  status: z.literal('admitted'),
  checkoutId: uuid,
  accountId: uuid,
  merchantAccountId: uuid,
  expiresAt: z.iso.datetime(),
})
export type CheckoutAdmissionReceipt = z.output<typeof checkoutAdmissionReceipt>

// Activation/revocation/restoration requests (Topic 12.1 §3 item 6). Activation takes the
// verified payment reference; revocation and restoration carry the durable verified record
// references the owning billing topics (12.5/13.1) supply — until those records exist both
// deny fail-closed with authority_unavailable (§1.4.6).
export const passActivationInput = z.strictObject({
  paymentId: uuid,
})
export type PassActivationInput = z.output<typeof passActivationInput>

export const passActivationReceipt = z.strictObject({
  status: z.literal('granted'),
  grantId: uuid,
  accountId: uuid,
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
})
export type PassActivationReceipt = z.output<typeof passActivationReceipt>

export const passRevocationInput = z.strictObject({
  paymentId: uuid,
  targetGrantId: uuid,
  verifiedEventId: uuid,
  caseRef: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
})
export type PassRevocationInput = z.output<typeof passRevocationInput>

export const passRestorationInput = z.strictObject({
  paymentId: uuid,
  grantId: uuid,
  revokedEventId: uuid,
  resolutionEventId: uuid,
})
export type PassRestorationInput = z.output<typeof passRestorationInput>

export const passTransitionReceipt = z.strictObject({
  status: z.enum(['revoked', 'restored']),
  grantId: uuid,
})
export type PassTransitionReceipt = z.output<typeof passTransitionReceipt>
