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

// Topic 12.1 §3 item 6, effective_pass: the covering granted range with its pinned-terms
// summary, or the typed denial row with zero pass fields. Every normal entry point maps
// access_denied to HTTP 403 (§1.4.9).
// The pass read resolves only its coverage states; every §1.4.9 ownership denial
// (unresolved claims, foreign-account, foreign-environment, unapproved deployment) is a
// typed access_denied error mapped to HTTP 403 with zero pass fields — never a resolved
// view, so no pass data can attach to a denied actor.
export const passStatus = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('effective'),
    accountId: uuid,
    grantId: uuid,
    startsAt: z.iso.datetime(),
    endsAt: z.iso.datetime(),
    purchasedTerms: passPurchasedTerms,
  }),
  z.strictObject({
    status: z.literal('no_effective_pass'),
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

// Topic 12.1 §5 12.1.4 route contracts: the public offers projection (no identity input) and
// the account-scoped pass-status read (verified claims only — no client-supplied account).
export const commerceContract = {
  publicOffers: oc.route({ method: 'GET', path: routes.apiPublicOffers }).output(publicOffersView),
  passStatus: oc.route({ method: 'GET', path: routes.apiPassStatus }).output(passStatus),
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
