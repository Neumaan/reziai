import { sql } from 'drizzle-orm'
import { checkoutStatusPollingSchema, commerceCurrency, commerceRouteSchema, publicCommerceRoute } from '@resume-studio/config/commerce-route'
import type { readCommerceCredentials } from '@resume-studio/config/commerce-deployment'
import { canonicalMarketCode } from '@resume-studio/config/eligibility-policy'
import type { RuntimeContext } from '@resume-studio/config/runtime'
import type { connectDatabase } from './client.ts'
import type { CheckoutDispatchSeam, CheckoutDispatchGateOutcome } from './dodo-private-invocation.ts'
import { assertBoundIdentityDeployment, isInfrastructureFailure, ProtectedDomainError, scopeTransaction } from './identity.ts'
import type { Identity, IdentityContext } from './identity.ts'

export { ProtectedDomainError } from './identity.ts'

type CommerceDatabase = ReturnType<typeof connectDatabase>['db']
type Transaction = Parameters<Parameters<CommerceDatabase['transaction']>[0]>[0]
type Database = CommerceDatabase | Transaction
type RouteRow = {
  route: unknown
  publication_version: number
  api_credential_ref: string
  webhook_secret_ref: string
}
type MerchantRow = {
  merchant_id: string
  seller_profile_id: string
  provider: string
  provider_merchant_ref: string
  api_credential_ref: string
  webhook_secret_ref: string
  state: 'active' | 'drain_only'
}

// Topic 12.1 §1.4.10: the commerce store is not an authorization engine. The typed
// outcomes below mirror the SQL entry points exactly (OUTCOME-MATRIX.md, derived from
// migration 0012 plus the 0009 Gate 1 vocabulary surfacing through admit_checkout);
// admission authority stays inside commerce_access.admit_checkout under the ordered
// locks. The store only maps SQL outcome rows to typed commerce errors — every unknown
// outcome, malformed row and unexpected cardinality fails closed — and buffers receipts
// until the store-owned transaction commits.
export type CommerceStatus =
  | 'invalid_request'
  | 'access_denied'
  | 'stale_policy'
  | 'acceptance_required'
  | 'eligibility_required'
  | 'market_unavailable'
  | 'policy_unavailable'
  | 'scope_unavailable'
  | 'scope_mismatch'
  | 'offer_unavailable'
  | 'active_pass'
  | 'pending_checkout'
  | 'conflict'
  | 'authority_unavailable'
  | 'not_found'
  | 'commerce_unavailable'
  // Topic 6.6 §3 item 9: the extended billing vocabulary. These surface through the
  // billing store methods below and never broaden the 12.1 admission surface.
  | 'duplicate'
  | 'provider_unavailable'
  | 'event_quarantined'
  | 'checkout_unresolved'
  | 'legacy_payment'
  | 'unsupported_tax'
  | 'financial_conflict'
  | 'binding_conflict'
  // The claimed billing fence is gone (reclaimed, expired or foreign): the caller
  // holds no authority and must neither complete, fail nor reapply (§3.1).
  | 'lost'
  // Topic 12.3 §§1.3/2.4/5.1-5.2 (checkpoint 12.3.2): the first-dispatch surface
  // vocabulary. checkout_unavailable is the deterministic pre-start refusal (no
  // verifier configured, an ineligible or expired checkout, a refused preflight);
  // binding_changed is the evidence writer's closed scope/generation denial; both
  // commit no start, evidence or reference and never broaden the admission surface.
  | 'checkout_unavailable'
  | 'binding_changed'

// SQL-to-domain outcome translation tables (authoritative sources: migration 0012
// resolve_catalog_price / admit_checkout / activate_pass / revoke_pass / restore_pass /
// effective_pass bodies; migration 0009 Gate 1 verifier vocabulary surfacing through
// admit_checkout; policy.ts admissionErrorMap precedent for setup_required and
// unavailable). Exported for the vocabulary-consistency assertion in the store tests.
export const commerceAdmissionErrorMap: Readonly<Record<string, CommerceStatus>> = Object.freeze({
  invalid_request: 'invalid_request',
  setup_required: 'access_denied',
  access_denied: 'access_denied',
  eligibility_required: 'eligibility_required',
  market_unavailable: 'market_unavailable',
  policy_unavailable: 'policy_unavailable',
  scope_unavailable: 'scope_unavailable',
  acceptance_required: 'acceptance_required',
  stale_policy: 'stale_policy',
  scope_mismatch: 'scope_mismatch',
  offer_unavailable: 'offer_unavailable',
  active_pass: 'active_pass',
  pending_checkout: 'pending_checkout',
  // Topic 12.3 §1.2 (checkpoint 12.3.2): an authorized replay whose immutable
  // tuple mismatches the frozen row is the typed 409 conflict with zero checkout
  // fields and zero writes.
  conflict: 'conflict',
  unavailable: 'commerce_unavailable',
})
const resolutionErrorMap: Readonly<Record<string, CommerceStatus>> = Object.freeze({
  invalid_request: 'invalid_request',
  access_denied: 'access_denied',
  offer_unavailable: 'offer_unavailable',
  active_pass: 'active_pass',
  pending_checkout: 'pending_checkout',
})
const activationErrorMap: Readonly<Record<string, CommerceStatus>> = Object.freeze({
  invalid_request: 'invalid_request',
  access_denied: 'access_denied',
  not_found: 'not_found',
  conflict: 'conflict',
  authority_unavailable: 'authority_unavailable',
  active_pass: 'active_pass',
})
const transitionErrorMap: Readonly<Record<string, CommerceStatus>> = Object.freeze({
  invalid_request: 'invalid_request',
  access_denied: 'access_denied',
  not_found: 'not_found',
  conflict: 'conflict',
  authority_unavailable: 'authority_unavailable',
})

const effectivePassErrorMap = Object.freeze({ access_denied: 'access_denied' } as const)

// Topic 6.6 §3 item 7 / §3.1: SQL-to-domain translation tables for the billing entry
// points. Only outcomes that commit no durable receipt state throw; every committed
// application disposition (including typed quarantine and the won-dispute deferral)
// returns as a typed result so the worker can complete, retry or defer delivery from
// the same discriminated vocabulary the SQL emitted. Exported for the vocabulary
// consistency assertion in the store tests.
export const billingReceiptErrorMap: Readonly<Record<string, CommerceStatus>> = Object.freeze({
  invalid_request: 'invalid_request',
  access_denied: 'access_denied',
})
export const billingApplicationErrorMap: Readonly<Record<string, CommerceStatus>> = Object.freeze({
  invalid_request: 'invalid_request',
  not_found: 'not_found',
  access_denied: 'access_denied',
  lost: 'lost',
})
export const billingSettlementErrorMap: Readonly<Record<string, CommerceStatus>> = Object.freeze({
  ...billingApplicationErrorMap,
  conflict: 'conflict',
  active_pass: 'active_pass',
  authority_unavailable: 'authority_unavailable',
  checkout_unresolved: 'checkout_unresolved',
})
export const billingDispatchErrorMap: Readonly<Record<string, CommerceStatus>> = Object.freeze({
  invalid_request: 'invalid_request',
  access_denied: 'access_denied',
})

function hasOutcomePayload(row: Record<string, unknown>): boolean {
  return Object.entries(row).some(([key, value]) => key !== 'outcome' && value != null)
}

function typedDenial(map: Readonly<Record<string, CommerceStatus>>, row: Record<string, unknown> & { outcome: string }) {
  if (!Object.hasOwn(map, row.outcome)) return undefined
  if (hasOutcomePayload(row)) throw new CommerceError('commerce_unavailable')
  return new CommerceError(map[row.outcome])
}

export class CommerceError extends Error {
  readonly status: CommerceStatus

  constructor(status: CommerceStatus) {
    super(status)
    this.name = 'CommerceError'
    this.status = status
  }
}

// The exported commerce transaction boundary (the transactPolicy/transactPrivacy pattern):
// ProtectedDomainError (and caller-recognized domain errors through preserveDomainError)
// survives with PG rollback; any infrastructure failure maps to the typed
// commerce_unavailable outcome — the F-02 domain-error parity contract.
export async function transactCommerce<T>(
  db: Database,
  context: IdentityContext,
  run: (tx: Transaction) => Promise<T>,
  preserveDomainError?: (error: unknown) => boolean,
) {
  // Legacy route reads accept a parent transaction. The six lifecycle methods
  // require the pool so they cannot mistake releasing a savepoint for COMMIT.
  if (!('$client' in db)) throw new CommerceError('commerce_unavailable')
  let preservedError: { error: unknown } | undefined
  try {
    return await scopeTransaction(db, context, async (tx) => {
      context.signal.throwIfAborted()
      if (Date.now() >= context.deadline) throw new CommerceError('commerce_unavailable')
      try {
        const result = await run(tx)
        context.signal.throwIfAborted()
        if (Date.now() >= context.deadline) throw new CommerceError('commerce_unavailable')
        return result
      } catch (error) {
        if (error instanceof CommerceError) throw error
        if (!isInfrastructureFailure(error, context) &&
            (error instanceof ProtectedDomainError || preserveDomainError?.(error) === true)) {
          preservedError = { error }
        }
        throw error
      }
    })
  } catch (error) {
    if (!isInfrastructureFailure(error, context) &&
        (error instanceof CommerceError || (preservedError && error === preservedError.error))) {
      throw error
    }
    throw new CommerceError('commerce_unavailable')
  }
}

export type CommerceActor = IdentityContext & { identity: Identity; accountId: string }

export type OfferQuote = {
  status: 'available'
  priceId: string
  routeVersionId: string
  merchantAccountId: string
  publicationVersion: number
  amountMinor: number
  currency: string
  purchasedTerms: unknown
}

export type PassStatusView =
  | { status: 'effective'; accountId: string; grantId: string; startsAt: string; endsAt: string; purchasedTerms: unknown }
  | { status: 'no_effective_pass' }

export type AccountPassStatusView = PassStatusView & { pendingCheckout: boolean }

// Topic 12.3 §6 (checkpoint 12.3.1): the read-only checkout-status view the store
// projects from commerce_access.read_checkout_status. The durable fields only — the
// S1–S7/S5′ buyer-state projection is derived by the API layer from exactly these
// fields. No provider reference, internal checkout/merchant/route identifier, session
// lifetime, URL, attempt count or publication identifier is ever carried.
export type CheckoutStatusPollingView = {
  initialMs: number
  maxDelayMs: number
  maxDurationMs: number
}
export type AccountCheckoutStatusView =
  | { status: 'no_checkout' }
  | {
      status: 'selected'
      selection: 'unresolved' | 'latest_closed'
      checkoutState: 'pending' | 'resolved' | 'unfulfilled'
      dispatchState: 'not_dispatched' | 'dispatch_started_uncertain' | 'dispatched'
      paymentStatus: 'settled' | 'requires_resolution' | 'disputed' | 'refunded' | null
      expiresAt: string
      purchasedTerms: unknown
      pendingCheckout: boolean
      effectivePassForSelectedCheckout: boolean
      polling: CheckoutStatusPollingView | null
    }

export type CheckoutAdmissionReceipt = {
  status: 'admitted'
  checkoutId: string
  accountId: string
  merchantAccountId: string
  expiresAt: string
}

// Topic 12.3 §5.1 (checkpoint 12.3.2): the authorized-start ABI's closed results.
// The zero-write prepare gate resolves only the originating merchant UUID for the
// trusted server-side caller (matching the Topic 7.8 prepared result); the
// committed start pins the complete provenance and is the only transition into
// dispatch_started_uncertain; the zero-write exposure gate authorizes the one URL
// disclosure after the confirmed reference persistence. Typed denials carry zero
// payload fields and commit zero writes.
export type CheckoutDispatchPrepare = { outcome: 'allowed'; dispatchState: 'not_dispatched'; merchantAccountId: string }
export type CheckoutDispatchStart = { outcome: 'recorded'; dispatchState: 'dispatch_started_uncertain' }
export type CheckoutDispatchExposure = { outcome: 'allowed'; dispatchState: 'dispatched' }
export type CheckoutDispatchGate =
  | CheckoutDispatchPrepare
  | CheckoutDispatchStart
  | CheckoutDispatchExposure
  | { outcome: CommerceStatus }

// Topic 12.3 §5.1: the store fixes the mode; no browser selector reaches it.
export type CheckoutDispatchOperation = 'check_prepare' | 'start' | 'check_exposure'

export type CheckoutDispatchRequest = {
  checkoutId: string
  checkoutRequestId: string
  invocationId: string
  operation: CheckoutDispatchOperation
  identityPolicyVersion: string
  sessionExpiresAtMs: number
  deadlineMs: number
  planDigest?: string
  sendByUtc?: string
  expectedMerchantAccountId?: string
  expectedProviderCheckoutRef?: string
  providerSessionExpiresAtUtc?: string
}

// The dispatch-surface denial translation: the closed 12.3 vocabulary maps to the
// commerce error statuses; unknown outcomes fail closed as commerce_unavailable.
const dispatchGateErrorMap: Readonly<Record<string, CommerceStatus>> = Object.freeze({
  invalid_request: 'invalid_request',
  access_denied: 'access_denied',
  unavailable: 'commerce_unavailable',
  offer_unavailable: 'offer_unavailable',
  active_pass: 'active_pass',
  pending_checkout: 'pending_checkout',
  stale_policy: 'stale_policy',
  acceptance_required: 'acceptance_required',
  eligibility_required: 'eligibility_required',
  market_unavailable: 'market_unavailable',
  policy_unavailable: 'policy_unavailable',
  scope_unavailable: 'scope_unavailable',
  scope_mismatch: 'scope_mismatch',
  authority_unavailable: 'authority_unavailable',
  checkout_unavailable: 'checkout_unavailable',
  checkout_unresolved: 'checkout_unresolved',
  binding_changed: 'binding_conflict',
  binding_conflict: 'binding_conflict',
  conflict: 'conflict',
  not_found: 'not_found',
})

// Topic 12.3 §2.7: the bounded expiry sweep's keyset cursor and candidate row.
export type ExpiredCheckoutCandidate = { checkoutId: string; expiresAt: string }
export type ExpirySweepCursor = { afterExpiresAt: string; afterCheckoutId: string } | null

export type PassActivationReceipt = {
  status: 'granted'
  grantId: string
  accountId: string
  startsAt: string
  endsAt: string
}

export type PassTransitionReceipt = {
  status: 'revoked' | 'restored'
  grantId: string
}

// Topic 6.6 §3 item 7 / §3.1: typed billing facts and results. These mirror the SQL
// entry points exactly; every unknown outcome, malformed row and unexpected cardinality
// fails closed. Money is canonical decimal text (§3.1 — never a JavaScript Number) and
// provider instants are exact UTC text with microsecond precision.
export type BillingCaptureEventFields = {
  eventType: 'payment.captured'
  providerCheckoutRef: string | null
  subtotalMinor: string
  taxMinor: string
  totalMinor: string
  currency: string
  providerUpdatedAt: string
  taxTreatment: 'zero_tax' | 'additive' | 'inclusive' | 'unqualified'
}

export type BillingRefundEventFields = {
  eventType: 'payment.refunded'
  refundAmountMinor: string
  currency: string
  caseRef: string
  providerUpdatedAt: string
}

export type BillingDisputeEventFields = {
  eventType: 'dispute.opened' | 'dispute.won' | 'dispute.lost'
  caseRef: string
  providerUpdatedAt: string
}

export type BillingEventFields = BillingCaptureEventFields | BillingRefundEventFields | BillingDisputeEventFields

export type VerifiedBillingEventReceipt =
  | { status: 'recorded'; eventId: string; conflictId: null }
  // §3 item 9: an exact replay is an idempotent success — the original receipt, facts
  // and queue row already exist, so the caller acknowledges on the original identity.
  | { status: 'duplicate'; eventId: string; conflictId: null }
  | { status: 'conflict'; eventId: null; conflictId: string }

export type ClaimedBillingCommand =
  | { type: 'payment.captured'; merchantAccountId: string; providerEventId: string }
  | {
      type: 'payment.refunded'; merchantAccountId: string; providerEventId: string
      refundAmountMinor: string; refundCurrency: string; caseRef: string; providerUpdatedAt: string
    }
  | {
      type: 'dispute.opened' | 'dispute.won' | 'dispute.lost'
      merchantAccountId: string; providerEventId: string; caseRef: string; providerUpdatedAt: string
    }

export type ClaimedBillingEvent =
  | { outcome: 'invalid_request' }
  | { outcome: 'not_found' }
  | { outcome: 'lost' }
  | { outcome: 'not_ready' }
  | { outcome: 'retry_required' }
  | { outcome: 'authority_unavailable' }
  | { outcome: 'terminal'; terminalDisposition: 'processed' | 'ignored' | 'quarantined' }
  | { outcome: 'ready'; command: ClaimedBillingCommand }

export type VerifiedSettlementResult =
  | { status: 'settled'; paymentId: string; grantId: string; checkoutState: 'resolved' }
  | { status: 'requires_resolution'; paymentId: string; grantId: null; checkoutState: 'pending' | 'resolved' }
  | { status: 'ignored' }
  | { status: 'event_quarantined' | 'financial_conflict' | 'unsupported_tax' | 'legacy_payment' | 'binding_conflict' }

export type VerifiedRefundStateResult =
  | { status: 'processed'; paymentId: string; refundMinor: string; paymentStatus: string }
  | { status: 'duplicate'; paymentId: string; refundMinor: string; paymentStatus: string }
  | { status: 'ignored' }
  | { status: 'checkout_unresolved' }
  | { status: 'authority_unavailable' }
  | { status: 'event_quarantined' | 'financial_conflict' | 'binding_conflict' | 'legacy_payment' }

export type VerifiedDisputeStateResult =
  | { status: 'processed'; paymentId: string; paymentStatus: string }
  | { status: 'duplicate'; paymentId: string; paymentStatus: string }
  | { status: 'ignored' }
  | { status: 'checkout_unresolved' }
  // §3.1 won-dispute deferral: the application committed the fence, kept the receipt
  // `received` with last_error_code authority_unavailable and released the lease. The
  // worker issues neither completion nor failure and consumes no further attempts.
  | { status: 'authority_unavailable' }
  | { status: 'event_quarantined' | 'financial_conflict' | 'binding_conflict' | 'legacy_payment' }

export type BillingDispatchTransitionResult =
  | { status: 'recorded' | 'duplicate' | 'unfulfilled' | 'provider_unavailable' | 'checkout_unresolved'; dispatchState: string }

export type ClaimedBillingWork = { webhookEventId: string; attempt: number; leaseUntil: string }

export type BillingDeliveryCompletion = { status: 'delivered' | 'not_ready' | 'lost' }
export type BillingDeliveryFailure = { status: 'retrying' | 'dead' | 'lost' }

export type BillingObligation = {
  kind: 'payment' | 'receipt' | 'conflict' | 'delivery' | 'checkout'
  recordId: string
  firstObservedAt: string
  reason: string
}

export type BillingLedgerComparisonRow = {
  merchantAccountId: string
  eventId: string
  providerEventId: string
  providerTransactionRef: string | null
  eventType: string
  paymentId: string | null
  observedAt: string
  disposition: string
}

type ResolveRow = {
  outcome: string
  price_id: string | null
  route_version_id: string | null
  merchant_account_id: string | null
  publication_version: number | null
  amount_minor: string | null
  currency_code: string | null
  purchased_terms: unknown
}

type AdmissionRow = {
  outcome: string
  checkout_id: string | null
  account_id: string | null
  merchant_account_id: string | null
  expires_at: Date | null
}

type DispatchGateRow = {
  outcome: string
  dispatch_state: string | null
  merchant_account_id: string | null
}

type ActivationRow = {
  outcome: string
  grant_id: string | null
  account_id: string | null
  starts_at: Date | null
  ends_at: Date | null
}

type TransitionRow = {
  outcome: string
  grant_id: string | null
}

type EffectiveRow = {
  outcome: string
  account_id: string | null
  grant_id: string | null
  starts_at: Date | null
  ends_at: Date | null
  purchased_terms: unknown
}

// Topic 12.3 §6 reader row: the selected summary fields, the denial/no-checkout
// variants carry every payload column as SQL NULL, and the optional polling
// projection is only present for a live pending checkout under valid policy.
type CheckoutStatusRow = {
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

// Topic 6.6 §3 item 7 / §3.1 row shapes (exact SQL signatures delivered by 0014).
type BillingReceiptRow = {
  outcome: string
  event_id: string | null
  conflict_id: string | null
}

type BillingSettlementRow = {
  outcome: string
  payment_id: string | null
  grant_id: string | null
  checkout_state: string | null
}

type BillingProviderStateRow = {
  outcome: string
  payment_id: string | null
  refund_minor: string | null
  status: string | null
}

type BillingDispatchRow = {
  outcome: string
  dispatch_state: string | null
}

type BillingClaimRow = {
  webhook_event_id: string
  attempt: number
  lease_until: Date | null
}

type ClaimedLookupRow = {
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

type BillingDeliveryRow = { outcome: string }

type BillingObligationRow = {
  kind: string
  record_id: string
  first_observed_at: Date | null
  reason: string
}

type LedgerComparisonRow = {
  merchant_account_id: string
  event_id: string
  provider_event_id: string
  provider_transaction_ref: string | null
  event_type: string
  payment_id: string | null
  observed_at: Date | null
  disposition: string
}

// §3.1: exact integer minor units as canonical decimal text, bounded to the PostgreSQL
// bigint range. The billing store never converts money through a JavaScript Number, so
// values above the safe-integer range survive the database round trip losslessly.
const minorUnitsPattern = /^(?:0|[1-9][0-9]{0,18})$/
const bigintMax = 9223372036854775807n

function requireMinorUnits(value: string, status: CommerceStatus = 'commerce_unavailable'): string {
  if (typeof value !== 'string' || !minorUnitsPattern.test(value) || BigInt(value) > bigintMax) {
    throw new CommerceError(status)
  }
  return value
}

// §3.1: provider update instants normalized by the SQL evidence layer to exact UTC text
// with always six fractional digits. The store binds the text back to timestamptz at the
// apply ABI, preserving microseconds — it never converts through a JavaScript Date.
const providerTimestampPattern = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$/
// Ingress accepts the SQL evidence layer's full input shape (optional 1–6 fraction
// digits); the SQL normalizes to the canonical six-digit form on storage.
const providerIngressTimestampPattern = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?Z$/

function requireProviderTimestamp(value: string): string {
  if (typeof value !== 'string' || !providerTimestampPattern.test(value)) {
    throw new CommerceError('commerce_unavailable')
  }
  return value
}

const providerObservationReasons = new Set([
  'unsupported_tax', 'refund_total_unverified', 'dispute_outcome_unverified', 'provider_version_unverified',
  'identity_conflict', 'equivalent_dispute_version', 'dispute_version_conflict',
])

const billingEventTypeValues = new Set([
  'payment.captured', 'payment.refunded', 'dispute.opened', 'dispute.won', 'dispute.lost',
])
const billingTerminalDispositions = new Set(['processed', 'ignored', 'quarantined'])
const billingPaymentStatuses = new Set(['settled', 'requires_resolution', 'disputed', 'refunded'])
const billingQuarantineOutcomes = new Set([
  'event_quarantined', 'financial_conflict', 'unsupported_tax', 'legacy_payment', 'binding_conflict',
])
const billingDispatchStates = new Set(['not_dispatched', 'dispatch_started_uncertain', 'dispatched'])
const billingObligationKinds = new Set(['payment', 'receipt', 'conflict', 'delivery', 'checkout'])

const offerIdPattern = /^[a-z0-9][a-z0-9.-]{0,63}$/
const currencyPattern = /^[A-Z]{3}$/
const caseRefPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

// Malformed caller input must produce invalid_request, never an infrastructure failure:
// PostgreSQL casts (`${value}::uuid`) reject malformed values with 22P02, which the F-02
// boundary would surface as commerce_unavailable. Every UUID-typed request field is
// validated before any SQL runs (the actor's server-established accountId equally).
function requireUuid(value: string, invalid: () => CommerceError): string {
  if (typeof value !== 'string' || !uuidPattern.test(value)) throw invalid()
  return value
}

// Monetary amounts validate for canonical representation, safe conversion and positivity:
// the SQL CHECK (> 0) plus the bigint column mean a value outside the safe-integer range
// cannot be converted without silent truncation or rounding, so it rejects as
// invalid_request instead of being coerced.
function requirePositiveAmountMinor(value: number, invalid: () => CommerceError): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw invalid()
  return value
}

const invalidRequest = () => new CommerceError('invalid_request')

function parsePurchasedTerms(raw: unknown) {
  // The frozen purchased-terms JSON comes from the immutable catalog_prices row; the store
  // keeps it opaque (the config contract owns the shape) and only asserts it is a present
  // object so a malformed row fails closed instead of passing null upward.
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new CommerceError('commerce_unavailable')
  return raw
}

function iso(value: Date | null, status: CommerceStatus) {
  if (!value || !Number.isFinite(new Date(value).getTime())) throw new CommerceError(status)
  return new Date(value).toISOString()
}

// The verified financial dispositions the durable payment record carries (migration
// 0014 payments_status_state). An absent row projects as null.
const checkoutStatusPaymentStatuses = new Set(['settled', 'requires_resolution', 'disputed', 'refunded'])

// The optional validated polling projection (§3.6): present only as a complete,
// in-range integral triple for a live pending checkout under valid active policy;
// absent or partial values never project (the SQL validator guarantees shape, the
// store fails closed on anything malformed reaching this boundary anyway).
function readCheckoutPollingRow(row: Pick<CheckoutStatusRow, 'polling_initial_ms' | 'polling_max_delay_ms' | 'polling_max_duration_ms'>) {
  const initialMs = row.polling_initial_ms
  const maxDelayMs = row.polling_max_delay_ms
  const maxDurationMs = row.polling_max_duration_ms
  if (initialMs == null && maxDelayMs == null && maxDurationMs == null) return null
  const parsed = checkoutStatusPollingSchema.safeParse({ initialMs, maxDelayMs, maxDurationMs })
  if (!parsed.success) throw new CommerceError('commerce_unavailable')
  return parsed.data
}

function readEffectiveRow(row: EffectiveRow, actor: Pick<CommerceActor, 'accountId'>): PassStatusView {
  const denial = typedDenial(effectivePassErrorMap, row)
  if (denial) throw denial
  if (row.outcome === 'no_effective_pass') {
    if (hasOutcomePayload(row)) throw new CommerceError('commerce_unavailable')
    return { status: 'no_effective_pass' as const }
  }
  if (row.outcome !== 'effective' || row.account_id !== actor.accountId ||
      !row.grant_id || !uuidPattern.test(row.grant_id) ||
      !row.starts_at || !row.ends_at) {
    throw new CommerceError('commerce_unavailable')
  }
  const startsAt = iso(row.starts_at, 'commerce_unavailable')
  const endsAt = iso(row.ends_at, 'commerce_unavailable')
  if (Date.parse(startsAt) >= Date.parse(endsAt)) throw new CommerceError('commerce_unavailable')
  return {
    status: 'effective' as const,
    accountId: row.account_id,
    grantId: row.grant_id,
    startsAt,
    endsAt,
    purchasedTerms: parsePurchasedTerms(row.purchased_terms),
  }
}

// Topic 6.6 §3 item 7: the shared refund/dispute application-row parser. Committed
// dispositions (processed, duplicate, ignored, quarantine, checkout_unresolved and the
// won-dispute authority_unavailable deferral) become typed results; outcomes that
// commit nothing throw through billingApplicationErrorMap. `refundMinor` is carried as
// canonical decimal text — never converted through a JavaScript Number.
function readProviderStateRow(rows: BillingProviderStateRow[], kind: 'refund'): VerifiedRefundStateResult
function readProviderStateRow(rows: BillingProviderStateRow[], kind: 'dispute'): VerifiedDisputeStateResult
function readProviderStateRow(rows: BillingProviderStateRow[], kind: 'refund' | 'dispute'):
  VerifiedRefundStateResult | VerifiedDisputeStateResult {
  if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
  const row = rows[0]
  const denial = typedDenial(billingApplicationErrorMap, row)
  if (denial) throw denial
  if (row.outcome === 'processed' || row.outcome === 'duplicate') {
    if (!row.payment_id || !billingPaymentStatuses.has(row.status ?? '')) {
      throw new CommerceError('commerce_unavailable')
    }
    const paymentStatus = row.status as string
    const paymentId = row.payment_id
    if (kind === 'refund') {
      if (row.refund_minor == null) throw new CommerceError('commerce_unavailable')
      const refundMinor = requireMinorUnits(row.refund_minor)
      return row.outcome === 'processed'
        ? { status: 'processed' as const, paymentId, refundMinor, paymentStatus }
        : { status: 'duplicate' as const, paymentId, refundMinor, paymentStatus }
    }
    // The dispute wrapper omits the refund column entirely (absent key, not SQL NULL).
    if (row.refund_minor != null) throw new CommerceError('commerce_unavailable')
    return row.outcome === 'processed'
      ? { status: 'processed' as const, paymentId, paymentStatus }
      : { status: 'duplicate' as const, paymentId, paymentStatus }
  }
  if (row.outcome === 'ignored' || row.outcome === 'checkout_unresolved' ||
      row.outcome === 'authority_unavailable') {
    if (hasOutcomePayload(row)) throw new CommerceError('commerce_unavailable')
    return { status: row.outcome as 'ignored' | 'checkout_unresolved' | 'authority_unavailable' }
  }
  if (billingQuarantineOutcomes.has(row.outcome)) {
    if (hasOutcomePayload(row)) throw new CommerceError('commerce_unavailable')
    return { status: row.outcome as 'event_quarantined' | 'financial_conflict' |
      'binding_conflict' | 'legacy_payment' }
  }
  throw new CommerceError('commerce_unavailable')
}

// §3.1: the strict discriminated parser for read_claimed_billing_event. Each outcome
// binds exactly the fields the approved table lists; any unexpected outcome, missing
// field, foreign payload or malformed money/timestamp fails closed.
function readClaimedLookupRow(row: ClaimedLookupRow): ClaimedBillingEvent {
  const payloadFree = (row: ClaimedLookupRow, permitted: readonly string[] = []) => {
    for (const [key, value] of Object.entries(row)) {
      if (key !== 'outcome' && !permitted.includes(key) && value != null) {
        throw new CommerceError('commerce_unavailable')
      }
    }
  }
  switch (row.outcome) {
    case 'invalid_request':
    case 'not_found':
    case 'lost':
    case 'not_ready':
    case 'retry_required':
    case 'authority_unavailable':
      payloadFree(row)
      return { outcome: row.outcome }
    case 'terminal': {
      // terminal_disposition is the one permitted payload field for this outcome.
      payloadFree(row, ['terminal_disposition'])
      if (!billingTerminalDispositions.has(row.terminal_disposition ?? '')) {
        throw new CommerceError('commerce_unavailable')
      }
      if (row.terminal_disposition === null) throw new CommerceError('commerce_unavailable')
      return { outcome: 'terminal' as const,
        terminalDisposition: row.terminal_disposition as 'processed' | 'ignored' | 'quarantined' }
    }
    case 'ready': {
      if (row.terminal_disposition !== null || !row.merchant_account_id || !uuidPattern.test(row.merchant_account_id) ||
          typeof row.provider_event_id !== 'string' || row.provider_event_id.length < 1 ||
          !billingEventTypeValues.has(row.event_type ?? '')) {
        throw new CommerceError('commerce_unavailable')
      }
      const merchantAccountId = row.merchant_account_id
      const providerEventId = row.provider_event_id
      const eventType = row.event_type as NonNullable<ClaimedLookupRow['event_type']>
      if (eventType === 'payment.captured') {
        if (row.refund_amount_minor !== null || row.refund_currency !== null ||
            row.case_ref !== null || row.provider_updated_at_utc !== null) {
          throw new CommerceError('commerce_unavailable')
        }
        return { outcome: 'ready' as const,
          command: { type: 'payment.captured' as const, merchantAccountId, providerEventId } }
      }
      const providerUpdatedAt = requireProviderTimestamp(row.provider_updated_at_utc ?? '')
      const caseRef = row.case_ref ?? ''
      if (typeof caseRef !== 'string' || caseRef.length < 1 || caseRef.length > 256) {
        throw new CommerceError('commerce_unavailable')
      }
      if (eventType === 'payment.refunded') {
        const refundAmountMinor = requireMinorUnits(row.refund_amount_minor ?? '')
        const refundCurrency = row.refund_currency ?? ''
        if (!currencyPattern.test(refundCurrency)) throw new CommerceError('commerce_unavailable')
        return { outcome: 'ready' as const, command: { type: 'payment.refunded' as const,
          merchantAccountId, providerEventId, refundAmountMinor, refundCurrency, caseRef, providerUpdatedAt } }
      }
      if (row.refund_amount_minor !== null || row.refund_currency !== null) {
        throw new CommerceError('commerce_unavailable')
      }
      return { outcome: 'ready' as const, command: { type: eventType as
        'dispute.opened' | 'dispute.won' | 'dispute.lost',
        merchantAccountId, providerEventId, caseRef, providerUpdatedAt } }
    }
    default:
      throw new CommerceError('commerce_unavailable')
  }
}

export function createCommerceStore(db: Database, deployment: {
  environment: 'development' | 'test'
  deploymentId: string
  issuer: string
  runtimeContext: RuntimeContext
}, credentials?: ReturnType<typeof readCommerceCredentials>) {
  const { environment, deploymentId, issuer, runtimeContext } = deployment
  const identity = assertBoundIdentityDeployment(runtimeContext, environment, issuer, 'Commerce deployment mismatch')
  const binding = sql`${environment}, ${deploymentId}, ${issuer}, ${identity.providerMaxSessionAgeMs}::bigint,
    ${identity.providerActivityQualified}, ${identity.providerTokenLifetimeMs}::bigint`

  function parseRoute(row: RouteRow) {
    const route = commerceRouteSchema.parse(row.route)
    if (route.provider !== 'dodo' && !credentials?.matches(route.provider, row.api_credential_ref, row.webhook_secret_ref)) {
      throw new Error('Commerce credential binding unavailable')
    }
    return route
  }

  // The single transaction wrapper for every commerce entry point (Topic 12.1 §1.4.10):
  // statement/lock timeout follow the caller deadline, ProtectedDomainError survives with
  // PG rollback, and any infrastructure failure maps to the typed commerce_unavailable
  // outcome — the F-02 domain-error parity contract (policy.ts/privacy.ts discipline,
  // including the preserveDomainError hook the policy pool exposes for composition).
  const transact = <T>(ctx: IdentityContext, run: (tx: Transaction) => Promise<T>) =>
    transactCommerce(db, ctx, run)

  return {
    environment,
    issuer,
    deploymentId,

    async checkReadiness() {
      const { rows } = await db.execute<{ restricted: boolean }>(sql`
        select pg_has_role(current_user, 'resume_commerce_runtime', 'USAGE')
          and exists (select from pg_roles where rolname = 'resume_commerce_runtime' and not rolcanlogin and not rolinherit)
          and not exists (
            select from pg_roles where pg_has_role(current_user, oid, 'MEMBER') and
            (rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication or rolname in
              ('resume_governance_runtime', 'resume_governance_bootstrap', 'resume_governance_publish',
               'resume_governance_authority', 'resume_identity_runtime',
               'resume_privacy_runtime', 'resume_eligibility_runtime', 'resume_policy_runtime'))
          )
          and has_schema_privilege(current_user, 'commerce_access', 'USAGE')
          and not has_schema_privilege(current_user, 'commerce_access', 'CREATE')
          and not exists (
            select from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p', 'v', 'm', 'f')
              and has_table_privilege(current_user, oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          )
          and has_function_privilege(current_user,
            'commerce_access.read_active_routes(public.governance_environment, text, text, bigint, boolean, bigint)', 'EXECUTE')
          and has_function_privilege(current_user,
            'commerce_access.resolve_active_route(public.governance_environment, text, text, bigint, boolean, bigint, text, text)', 'EXECUTE')
          and has_function_privilege(current_user,
            'commerce_access.resolve_originating_merchant(public.governance_environment, uuid)', 'EXECUTE')
          and has_function_privilege(current_user,
            'commerce_access.required_credentials(public.governance_environment, text)', 'EXECUTE')
          and has_function_privilege(current_user,
            'commerce_access.resolve_catalog_price(public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, char, uuid)', 'EXECUTE')
          -- Checkpoint 12.3.2: the replacement admission ABI and the new dispatch
          -- and expiry entry points are required only once 0020 is applied. On a
          -- database still carrying an earlier migration state the signature
          -- lookups must not raise, so the whole block is guarded by
          -- to_regprocedure and fails closed through the later provider probe.
          and (to_regprocedure('commerce_access.admit_checkout(public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, uuid, uuid, uuid, bigint, char)') is null
            or (
              has_function_privilege(current_user,
                'commerce_access.admit_checkout(public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, uuid, uuid, uuid, bigint, char)', 'EXECUTE')
              and to_regprocedure('commerce_access.admit_checkout(public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, uuid, uuid, uuid, uuid, bigint, char, timestamptz)') is null
              and has_function_privilege(current_user,
                'commerce_access.start_checkout_dispatch(public.governance_environment, text, text, bigint, boolean, bigint, text, uuid, uuid, uuid, uuid, text, text, bigint, bigint, timestamptz, text, uuid, text, timestamptz)', 'EXECUTE')
              and has_function_privilege(current_user,
                'commerce_access.read_expired_undispatched_checkouts(public.governance_environment, text, timestamptz, uuid, integer)', 'EXECUTE')
              and not has_function_privilege(current_user,
                'commerce_access.start_checkout_dispatch(public.governance_environment, text, text, bigint, boolean, bigint, text, uuid, uuid, uuid, uuid, text, text, bigint, bigint, timestamptz, text, uuid, text, timestamptz)', 'EXECUTE WITH GRANT OPTION')
              and not has_function_privilege(to_regrole('resume_provider_verifier'),
                'commerce_access.start_checkout_dispatch(public.governance_environment, text, text, bigint, boolean, bigint, text, uuid, uuid, uuid, uuid, text, text, bigint, bigint, timestamptz, text, uuid, text, timestamptz)', 'EXECUTE')
              and not has_function_privilege(to_regrole('resume_provider_verifier'),
                'commerce_access.read_expired_undispatched_checkouts(public.governance_environment, text, timestamptz, uuid, integer)', 'EXECUTE')
              and not has_function_privilege(current_user,
                'commerce_access.record_dodo_dispatch_request(uuid, jsonb)', 'EXECUTE')
            ))
          and has_function_privilege(current_user,
            'commerce_access.effective_pass(public.governance_environment, text, text, text, uuid)', 'EXECUTE')
          and has_function_privilege(current_user,
            'commerce_access.read_pass_status(public.governance_environment, text, text, text, uuid)', 'EXECUTE')
          and (to_regprocedure('commerce_access.read_checkout_status(public.governance_environment, text, text, text, uuid)') is null
            or has_function_privilege(current_user,
              'commerce_access.read_checkout_status(public.governance_environment, text, text, text, uuid)', 'EXECUTE'))
          and has_function_privilege(current_user,
            'commerce_access.activate_pass(public.governance_environment, uuid)', 'EXECUTE')
          and has_function_privilege(current_user,
            'commerce_access.revoke_pass(public.governance_environment, text, uuid, uuid, uuid, text)', 'EXECUTE')
          and has_function_privilege(current_user,
            'commerce_access.restore_pass(public.governance_environment, text, uuid, uuid, uuid, uuid)', 'EXECUTE')
          and not has_function_privilege(current_user,
            'commerce_access.is_authorized_deployment(public.governance_environment, text)', 'EXECUTE')
          and not has_function_privilege(current_user,
            'commerce_access.activation_settlement(public.governance_environment, uuid)', 'EXECUTE')
          and not has_function_privilege(current_user,
            'commerce_access.activation_controls_allow(public.governance_environment, uuid)', 'EXECUTE')
          and (to_regprocedure('commerce_access.checkout_status_polling_valid(jsonb)') is null
            or not has_function_privilege(current_user,
              'commerce_access.checkout_status_polling_valid(jsonb)', 'EXECUTE')) as restricted
      `)
      if (rows[0]?.restricted !== true) throw new Error('Commerce database role unavailable or overprivileged')
      // Topic 6.6 §3.1 requires every billing entry point on the sixth pool.
      const { rows: billing } = await db.execute<{ restricted: boolean }>(sql`
        select not exists (
          select from unnest(array[
            'commerce_access.settle_verified_event(public.governance_environment, uuid, text, uuid, integer)',
            'commerce_access.apply_verified_refund_state(public.governance_environment, uuid, text, bigint, char, timestamptz, text, integer)',
            'commerce_access.apply_verified_dispute_state(public.governance_environment, uuid, text, text, timestamptz, text, integer)',
            'commerce_access.record_dispatch_transition(public.governance_environment, uuid, text, text)',
            'commerce_access.claim_billing_outbox(public.governance_environment, integer)',
            'commerce_access.read_claimed_billing_event(public.governance_environment, uuid, integer)',
            'commerce_access.complete_billing_outbox(public.governance_environment, uuid, integer)',
            'commerce_access.fail_billing_outbox(public.governance_environment, uuid, integer)',
            'commerce_access.read_billing_obligations(public.governance_environment, integer)',
            'commerce_access.read_ledger_comparison(public.governance_environment, timestamptz)'
          ]) as required(signature)
          where has_function_privilege(current_user, to_regprocedure(required.signature), 'EXECUTE') is not true
        ) and to_regprocedure('commerce_access.record_verified_event(public.governance_environment, uuid, text, text, text, timestamptz, bytea, jsonb)') is not null
        and not exists (
          select from pg_proc p
          where p.pronamespace = 'commerce_access'::regnamespace
            and (starts_with(p.proname, 'billing_') or p.proname in
              ('record_verified_event', 'guard_checkout_resolution', 'guard_dispatch_evidence'))
            and has_function_privilege(current_user, p.oid, 'EXECUTE')
        ) as restricted
      `)
      if (billing[0]?.restricted !== true) throw new Error('Commerce database role unavailable or overprivileged')
      const { rows: provider } = await db.execute<{ restricted: boolean }>(sql`
        with expected(signature, allowed, allowed_role, required_volatility) as (values
          -- pg_proc.provolatile is the one-byte "char" code: s = stable, v = volatile.
          ('commerce_access.has_provisioned_merchant_binding(public.governance_environment,text,uuid)', true,
            'resume_commerce_runtime', 's'),
          ('commerce_access.read_dodo_verifier_candidates()', false, 'resume_provider_verifier', 's'),
          ('commerce_access.record_dodo_evidence(uuid,uuid,jsonb)', false, 'resume_provider_verifier', 'v'),
          ('commerce_access.read_dodo_invocation_target(text,uuid)', false, 'resume_provider_verifier', 'v'),
          ('commerce_access.record_dodo_dispatch_request(uuid,jsonb)', false, 'resume_provider_verifier', 'v')
        )
        select not exists (
          select from expected left join pg_proc p on p.oid = to_regprocedure(expected.signature)
          join pg_namespace n on n.nspname = 'commerce_access'
          where p.oid is null or p.proowner <> n.nspowner or not p.prosecdef
            or p.proconfig is distinct from array['search_path=pg_catalog, pg_temp']
            or p.provolatile <> expected.required_volatility
            or has_function_privilege(current_user, p.oid, 'EXECUTE') is distinct from expected.allowed
            or has_function_privilege(to_regrole(expected.allowed_role), p.oid, 'EXECUTE') is not true
            or has_function_privilege(to_regrole(expected.allowed_role), p.oid, 'EXECUTE WITH GRANT OPTION') is distinct from false
            or exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) grant_row
              where grant_row.grantee = 0 and grant_row.privilege_type = 'EXECUTE')
            or exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) grant_row
              where grant_row.grantee <> p.proowner
                and grant_row.grantee <> to_regrole(expected.allowed_role)::oid
                and grant_row.privilege_type = 'EXECUTE')
        )
        and not pg_has_role(current_user, to_regrole('resume_provider_verifier'), 'MEMBER')
        and (select count(*) from pg_class c
          where c.relnamespace = 'commerce_access'::regnamespace and c.relkind in ('r','p','v','m','f')
            and c.relname in ('provider_verifier_logins','provider_merchant_bindings','provider_webhook_keysets',
              'provider_webhook_slot_history','provider_ingress_observations','provider_dispute_versions')) = 6
        and not exists (select from pg_class c
          where c.relnamespace = 'commerce_access'::regnamespace and c.relkind in ('r','p','v','m','f')
            and (has_table_privilege(current_user, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
              or has_any_column_privilege(current_user, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
              or exists (select from aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) grant_row
                where grant_row.grantee <> c.relowner)))
        and not exists (select from pg_attribute a
          join pg_class c on c.oid = a.attrelid
          where c.relnamespace = 'commerce_access'::regnamespace and c.relkind in ('r','p','v','m','f')
            and c.relname in ('provider_verifier_logins','provider_merchant_bindings','provider_webhook_keysets',
              'provider_webhook_slot_history','provider_ingress_observations','provider_dispute_versions')
            and a.attacl is not null
            and exists (select from aclexplode(a.attacl) grant_row
              where grant_row.grantee <> c.relowner))
        and not exists (select from pg_proc p where p.pronamespace = 'commerce_access'::regnamespace
          and starts_with(p.proname, 'dodo_')
          and (has_function_privilege(current_user, p.oid, 'EXECUTE')
            or exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) grant_row
              where grant_row.grantee <> p.proowner and grant_row.privilege_type = 'EXECUTE')))
        as restricted
      `)
      if (provider[0]?.restricted !== true) throw new Error('Commerce provider database boundary unavailable')
      const { rows: required } = await db.execute<Pick<MerchantRow, 'provider' | 'api_credential_ref' | 'webhook_secret_ref'>>(sql`
        select * from commerce_access.required_credentials(${environment}, ${deploymentId})
      `)
      if (required.some((row) => row.provider !== 'dodo' && !credentials?.matches(row.provider, row.api_credential_ref, row.webhook_secret_ref))) {
        throw new Error('Commerce credential binding unavailable')
      }
    },

    async readPublicRoutes() {
      const { rows } = await db.execute<RouteRow>(sql`select * from commerce_access.read_active_routes(${binding})`)
      if (!rows.length) return { status: 'unavailable' as const }
      return { status: 'available' as const, publicationVersion: rows[0].publication_version,
        routes: rows.map((row) => publicCommerceRoute(parseRoute(row))) }
    },

    async resolveActiveRoute(market: string, currency: string) {
      const { rows } = await db.execute<RouteRow>(sql`
        select * from commerce_access.resolve_active_route(${binding},
          ${canonicalMarketCode.parse(market)}, ${commerceCurrency.parse(currency)})
      `)
      if (rows.length !== 1) return undefined
      return { route: parseRoute(rows[0]), publicationVersion: rows[0].publication_version }
    },

    async resolveOriginatingMerchant(merchantId: string) {
      const { rows } = await db.execute<MerchantRow>(sql`
        select * from commerce_access.resolve_originating_merchant(${environment}, ${merchantId}::uuid)
      `)
      const merchant = rows[0]
      if (!merchant) return undefined
      if (merchant.provider !== 'dodo') {
        return credentials?.matches(merchant.provider, merchant.api_credential_ref, merchant.webhook_secret_ref) ? merchant : undefined
      }
      const binding = await db.execute<{ provisioned: boolean }>(sql`
        select commerce_access.has_provisioned_merchant_binding(${environment}, ${deploymentId}, ${merchant.merchant_id}::uuid)
          as provisioned
      `)
      return binding.rows[0]?.provisioned === true ? merchant : undefined
    },

    // The early-resolution fast path (Topic 12.1 §3 item 6): advisory only — it can reject
    // earlier, never admit. The authoritative checks stay inside admit_checkout.
    async resolveCatalogPrice(actor: CommerceActor, context: IdentityContext, request: {
      market: string; sku: string; currency: string
    }): Promise<OfferQuote> {
      if (actor.identity.provider !== 'clerk' || actor.identity.issuer !== issuer) {
        throw new CommerceError('access_denied')
      }
      if (!canonicalMarketCode.safeParse(request.market).success ||
          !offerIdPattern.test(request.sku) ||
          typeof request.currency !== 'string' || !currencyPattern.test(request.currency)) {
        throw new CommerceError('invalid_request')
      }
      requireUuid(actor.accountId, () => new CommerceError('access_denied'))
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<ResolveRow>(sql`
          select * from commerce_access.resolve_catalog_price(
            ${binding}, ${actor.identity.subject}, ${request.market}, ${request.sku}, ${request.currency}, ${actor.accountId}::uuid)
        `)
        if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
        const row = rows[0]
        const denial = typedDenial(resolutionErrorMap, row)
        if (denial) throw denial
        if (row.outcome !== 'available' || !row.price_id || !row.route_version_id ||
            !row.merchant_account_id || !row.publication_version || !row.amount_minor ||
            !row.currency_code) {
          throw new CommerceError('commerce_unavailable')
        }
        const amountMinor = Number(row.amount_minor)
        if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new CommerceError('commerce_unavailable')
        return {
          status: 'available' as const,
          priceId: row.price_id,
          routeVersionId: row.route_version_id,
          merchantAccountId: row.merchant_account_id,
          publicationVersion: row.publication_version,
          amountMinor,
          currency: row.currency_code,
          purchasedTerms: parsePurchasedTerms(row.purchased_terms),
        }
      })
    },

    // Pass-status read (Topic 12.1 §1.4.9): ownership binding is executable inside
    // effective_pass; the store passes the verified claim pair and deployment context.
    async effectivePass(actor: CommerceActor, context: IdentityContext): Promise<PassStatusView> {
      if (actor.identity.provider !== 'clerk' || actor.identity.issuer !== issuer) {
        throw new CommerceError('access_denied')
      }
      requireUuid(actor.accountId, () => new CommerceError('access_denied'))
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<EffectiveRow>(sql`
          select * from commerce_access.effective_pass(
            ${environment}, ${deploymentId}, ${issuer}, ${actor.identity.subject}, ${actor.accountId}::uuid)
        `)
        if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
        const row = rows[0]
        // §1.4.9 denial parity: the ownership-binding denials (unresolved claims,
        // foreign-account, foreign-environment, unapproved deployment) are typed
        // access_denied rejections mapped to HTTP 403 — never a resolved view.
        return readEffectiveRow(row, actor)
      })
    },

    async readPassStatus(actor: CommerceActor, context: IdentityContext): Promise<AccountPassStatusView> {
      if (actor.identity.provider !== 'clerk' || actor.identity.issuer !== issuer) {
        throw new CommerceError('access_denied')
      }
      requireUuid(actor.accountId, () => new CommerceError('access_denied'))
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<EffectiveRow & { pending_checkout: boolean | null }>(sql`
          select * from commerce_access.read_pass_status(
            ${environment}, ${deploymentId}, ${issuer}, ${actor.identity.subject}, ${actor.accountId}::uuid)
        `)
        if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
        const row = rows[0]
        const denial = typedDenial(effectivePassErrorMap, row)
        if (denial) throw denial
        const { pending_checkout, ...coverage } = row
        if (typeof pending_checkout !== 'boolean') throw new CommerceError('commerce_unavailable')
        return { ...readEffectiveRow(coverage, actor), pendingCheckout: pending_checkout }
      })
    },

    // Topic 12.3 §6 (checkpoint 12.3.1): the read-only checkout-status read. Ownership
    // binding is executable inside commerce_access.read_checkout_status (verified claim
    // pair, claims-resolved account equality, consumed deployment approval and the
    // catalog-environment binding including historical rows); the store maps the
    // durable projection and fails closed on every malformed row, exactly as the
    // pass-status read does. This read never performs a write, takes no row locks and
    // cannot resolve, dispatch, settle or extend anything.
    async readCheckoutStatus(actor: CommerceActor, context: IdentityContext): Promise<AccountCheckoutStatusView> {
      if (actor.identity.provider !== 'clerk' || actor.identity.issuer !== issuer) {
        throw new CommerceError('access_denied')
      }
      requireUuid(actor.accountId, () => new CommerceError('access_denied'))
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<CheckoutStatusRow>(sql`
          select * from commerce_access.read_checkout_status(
            ${environment}, ${deploymentId}, ${issuer}, ${actor.identity.subject}, ${actor.accountId}::uuid)
        `)
        if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
        const row = rows[0]
        const denial = typedDenial(effectivePassErrorMap, row)
        if (denial) throw denial
        if (row.outcome === 'no_checkout') {
          if (hasOutcomePayload(row)) throw new CommerceError('commerce_unavailable')
          return { status: 'no_checkout' as const }
        }
        if (row.outcome !== 'selected'
          || row.selection !== 'unresolved' && row.selection !== 'latest_closed'
          || row.checkout_state !== 'pending' && row.checkout_state !== 'resolved' && row.checkout_state !== 'unfulfilled'
          || row.dispatch_state !== 'not_dispatched' && row.dispatch_state !== 'dispatch_started_uncertain'
            && row.dispatch_state !== 'dispatched'
          || row.payment_status !== null && !checkoutStatusPaymentStatuses.has(row.payment_status)
          || typeof row.pending_checkout !== 'boolean'
          || typeof row.effective_pass_for_selected !== 'boolean') {
          throw new CommerceError('commerce_unavailable')
        }
        type SelectedCheckoutView = Extract<AccountCheckoutStatusView, { status: 'selected' }>
        const paymentStatus = row.payment_status as SelectedCheckoutView['paymentStatus']
        const expiresAt = iso(row.expires_at, 'commerce_unavailable')
        const polling = readCheckoutPollingRow(row)
        return {
          status: 'selected' as const,
          selection: row.selection,
          checkoutState: row.checkout_state,
          dispatchState: row.dispatch_state,
          paymentStatus,
          expiresAt,
          purchasedTerms: parsePurchasedTerms(row.purchased_terms),
          pendingCheckout: row.pending_checkout,
          effectivePassForSelectedCheckout: row.effective_pass_for_selected,
          polling,
        }
      })
    },

    // Checkout admission and receipt recovery (Topic 12.3 §1.2/§5.1, checkpoint
    // 12.3.2): the replacement admit_checkout runs as the final SQL operation before
    // commit inside the store-owned transaction; the receipt is returned only after
    // the transaction commits. The caller supplies the original closed tuple only -
    // no expiry and no merchant; SQL resolves the merchant from the immutable price,
    // derives the quote window from the active commerce.checkout publication and pins
    // that publication. An exact replay of a known (account, requestId) returns the
    // frozen receipt unchanged with zero writes; an authorized tuple mismatch is the
    // typed conflict. Every typed denial aborts the transaction with zero rows.
    admitCheckout(actor: CommerceActor, context: IdentityContext, request: {
      market: string
      offerId: string
      catalogPriceId: string
      requestId: string
      quotedAmountMinor: number
      quotedCurrency: string
    }): Promise<CheckoutAdmissionReceipt> {
      if (actor.identity.provider !== 'clerk' || actor.identity.issuer !== issuer) {
        return Promise.reject(new CommerceError('access_denied'))
      }
      if (!canonicalMarketCode.safeParse(request.market).success ||
          !offerIdPattern.test(request.offerId)) {
        return Promise.reject(new CommerceError('invalid_request'))
      }
      // Pre-SQL input discipline: malformed UUIDs reject invalid_request before the
      // PostgreSQL casts can fail as infrastructure (22P02); canonical monetary amounts
      // must be safe integers (no silent bigint truncation or rounding).
      try {
        requireUuid(actor.accountId, () => new CommerceError('access_denied'))
        requireUuid(request.catalogPriceId, invalidRequest)
        requireUuid(request.requestId, invalidRequest)
        requirePositiveAmountMinor(request.quotedAmountMinor, invalidRequest)
      } catch (error) {
        return Promise.reject(error)
      }
      if (typeof request.quotedCurrency !== 'string' || !currencyPattern.test(request.quotedCurrency)) {
        return Promise.reject(new CommerceError('invalid_request'))
      }
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<AdmissionRow>(sql`
          select * from commerce_access.admit_checkout(
            ${binding}, ${actor.identity.subject},
            ${request.market}, ${request.offerId}, ${actor.accountId}::uuid,
            ${request.catalogPriceId}::uuid, ${request.requestId}::uuid,
            ${request.quotedAmountMinor}::bigint, ${request.quotedCurrency})
        `)
        if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
        const row = rows[0]
        // Gate 1 verifier outcomes surface verbatim through admit_checkout (0012: the
        // verifier's own typed outcome — acceptance_required, eligibility_required,
        // market_unavailable, policy_unavailable, scope_unavailable, scope_mismatch,
        // stale_policy — with setup_required mapping to access_denied and the SQL's own
        // unavailable mapping to commerce_unavailable, the policy.ts precedent); the
        // 12.3.2 conflict and every other typed denial aborts with zero insert
        // attempts, zero writes and zero receipts.
        const denial = typedDenial(commerceAdmissionErrorMap, row)
        if (denial) throw denial
        if (row.outcome !== 'admitted' || !row.checkout_id || !row.account_id ||
            !row.merchant_account_id || !row.expires_at) {
          throw new CommerceError('commerce_unavailable')
        }
        if (row.account_id !== actor.accountId) throw new CommerceError('access_denied')
        return {
          status: 'admitted' as const,
          checkoutId: row.checkout_id,
          accountId: row.account_id,
          merchantAccountId: row.merchant_account_id,
          expiresAt: iso(row.expires_at, 'commerce_unavailable'),
        }
      })
    },

    // Topic 12.3 §1.3/§5.1 (checkpoint 12.3.2): the authorized-start ABI. One
    // narrowly scoped grant carries the three modes - the zero-write check-only
    // prepare gate (before the private socket), the committed start transition
    // that pins the complete provenance, and the zero-write check-only exposure
    // gate (after the confirmed reference persistence). The store fixes the mode;
    // every typed denial commits zero writes and surfaces with zero payload
    // fields. The original deadline and the verified gateway session expiry are
    // exact safe-integer UTC milliseconds, and the current verified
    // identity-policy version binds the observation to the authoritative policy
    // under #1.
    async startCheckoutDispatch(actor: Pick<CommerceActor, 'identity' | 'accountId'>, context: IdentityContext,
      request: CheckoutDispatchRequest): Promise<CheckoutDispatchGate> {
      if (actor.identity.provider !== 'clerk' || actor.identity.issuer !== issuer) {
        throw new CommerceError('access_denied')
      }
      if (request.operation !== 'check_prepare' && request.operation !== 'start' && request.operation !== 'check_exposure') {
        throw new CommerceError('invalid_request')
      }
      // The caller asserts the exact buyer account the SQL re-resolves from the
      // verified identity (requested_account_id): any divergence is access_denied.
      requireUuid(actor.accountId, () => { throw new CommerceError('access_denied') })
      const prepare = request.operation === 'check_prepare'
      const start = request.operation === 'start'
      // Pre-SQL input discipline for the closed mode shape (§5.1): check_prepare
      // requires NULL plan digest, cutoff, expected merchant, reference and
      // provider expiry; start requires the digest, cutoff and exact prepared
      // merchant with NULL reference and provider expiry; check_exposure requires
      // all of them from the held invocation and the exact private result.
      try {
        requireUuid(request.checkoutId, invalidRequest)
        requireUuid(request.checkoutRequestId, invalidRequest)
        requireUuid(request.invocationId, invalidRequest)
        if (typeof request.identityPolicyVersion !== 'string' || !request.identityPolicyVersion ||
            !Number.isSafeInteger(request.sessionExpiresAtMs) || request.sessionExpiresAtMs <= 0 ||
            !Number.isSafeInteger(request.deadlineMs) || request.deadlineMs <= 0 ||
            request.deadlineMs > request.sessionExpiresAtMs) {
          throw invalidRequest()
        }
        if (prepare) {
          if (request.planDigest !== undefined || request.sendByUtc !== undefined ||
              request.expectedMerchantAccountId !== undefined ||
              request.expectedProviderCheckoutRef !== undefined ||
              request.providerSessionExpiresAtUtc !== undefined) throw invalidRequest()
        } else {
          if (typeof request.planDigest !== 'string' || !/^[0-9a-f]{64}$/.test(request.planDigest) ||
              typeof request.sendByUtc !== 'string' || !Number.isFinite(Date.parse(request.sendByUtc)) ||
              typeof request.expectedMerchantAccountId !== 'string') throw invalidRequest()
          requireUuid(request.expectedMerchantAccountId, invalidRequest)
          if (start) {
            if (request.expectedProviderCheckoutRef !== undefined ||
                request.providerSessionExpiresAtUtc !== undefined) throw invalidRequest()
          } else {
            if (typeof request.expectedProviderCheckoutRef !== 'string' ||
                request.expectedProviderCheckoutRef.length < 1 || request.expectedProviderCheckoutRef.length > 256 ||
                typeof request.providerSessionExpiresAtUtc !== 'string' ||
                !Number.isFinite(Date.parse(request.providerSessionExpiresAtUtc))) throw invalidRequest()
          }
        }
      } catch (error) {
        throw error instanceof CommerceError ? error : invalidRequest()
      }
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<DispatchGateRow>(sql`
          select * from commerce_access.start_checkout_dispatch(
            ${binding}, ${actor.identity.subject}, ${actor.accountId}::uuid,
            ${request.checkoutId}::uuid,
            ${request.checkoutRequestId}::uuid, ${request.invocationId}::uuid,
            ${request.planDigest ?? null}::text, ${request.identityPolicyVersion}::text,
            ${request.sessionExpiresAtMs}::bigint, ${request.deadlineMs}::bigint,
            ${request.sendByUtc ? new Date(request.sendByUtc) : null}::timestamptz, ${request.operation}::text,
            ${request.expectedMerchantAccountId ? request.expectedMerchantAccountId : null}::uuid,
            ${request.expectedProviderCheckoutRef ?? null}::text,
            ${request.providerSessionExpiresAtUtc ? new Date(request.providerSessionExpiresAtUtc) : null}::timestamptz)
        `)
        if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
        const row = rows[0]
        // Typed denials carry zero payload fields (§5.1: both payload columns NULL)
        // and never broaden the surface; the three success shapes are closed.
        if (row.outcome !== 'allowed' && row.outcome !== 'recorded') {
          const denial = typedDenial(dispatchGateErrorMap, row)
          if (denial) throw denial
          throw new CommerceError('commerce_unavailable')
        }
        if (request.operation === 'check_prepare') {
          if (row.outcome !== 'allowed' || row.dispatch_state !== 'not_dispatched' || !row.merchant_account_id) {
            throw new CommerceError('commerce_unavailable')
          }
          return { outcome: 'allowed' as const, dispatchState: 'not_dispatched' as const, merchantAccountId: row.merchant_account_id }
        }
        if (request.operation === 'start') {
          if (row.outcome !== 'recorded' || row.dispatch_state !== 'dispatch_started_uncertain' ||
              row.merchant_account_id !== null) {
            throw new CommerceError('commerce_unavailable')
          }
          return { outcome: 'recorded' as const, dispatchState: 'dispatch_started_uncertain' as const }
        }
        if (row.outcome !== 'allowed' || row.dispatch_state !== 'dispatched' || row.merchant_account_id !== null) {
          throw new CommerceError('commerce_unavailable')
        }
        return { outcome: 'allowed' as const, dispatchState: 'dispatched' as const }
      })
    },

    // Topic 12.3 §2.7 (checkpoint 12.3.2): the commerce-only expiry selector for
    // the bounded sweep. Read-only, keyset-paginated, capped in SQL at the 25-row
    // code-enforced ceiling, projecting only (checkout_id, expires_at) ordered
    // ascending by (expires_at, checkout_id). The store requires the bound local
    // deployment; no buyer, provider or payment fields cross this boundary.
    async readExpiredUndispatchedCheckouts(context: IdentityContext, cursor: ExpirySweepCursor,
      rowLimit: number): Promise<ExpiredCheckoutCandidate[]> {
      if (!Number.isInteger(rowLimit) || rowLimit < 1 || rowLimit > 25) {
        throw new CommerceError('invalid_request')
      }
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<{ checkout_id: string; expires_at: Date | string }>(sql`
          select checkout_id, expires_at from commerce_access.read_expired_undispatched_checkouts(
            ${environment}, ${deploymentId},
            ${cursor ? new Date(cursor.afterExpiresAt) : null}, ${cursor ? cursor.afterCheckoutId : null}::uuid,
            ${rowLimit})
        `)
        return rows.map((row) => {
          // The shared iso() discipline parses the instant tolerantly (pg transports
          // timestamptz text) and fails closed on anything malformed reaching here.
          if (typeof row.checkout_id !== 'string' || !row.expires_at ||
              !Number.isFinite(new Date(row.expires_at).getTime())) {
            throw new CommerceError('commerce_unavailable')
          }
          return { checkoutId: row.checkout_id, expiresAt: iso(new Date(row.expires_at), 'commerce_unavailable') }
        })
      })
    },

    // Pass activation (Topic 12.1 §3 item 6): the exclusive #2 lock, rechecks and the
    // grant + ledger writes all run inside activate_pass; idempotent on payment_id.
    activatePass(actor: CommerceActor, context: IdentityContext, request: {
      paymentId: string
    }): Promise<PassActivationReceipt> {
      if (actor.identity.provider !== 'clerk' || actor.identity.issuer !== issuer) {
        return Promise.reject(new CommerceError('access_denied'))
      }
      try {
        requireUuid(actor.accountId, () => new CommerceError('access_denied'))
        requireUuid(request.paymentId, invalidRequest)
      } catch (error) {
        return Promise.reject(error)
      }
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<ActivationRow>(sql`
          select * from commerce_access.activate_pass(${environment}, ${request.paymentId}::uuid)
        `)
        if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
        const row = rows[0]
        // active_pass is an activation outcome (0012): the one-active-pass recheck before
        // the write denies a second concurrent grant with the typed outcome.
        const denial = typedDenial(activationErrorMap, row)
        if (denial) throw denial
        if (row.outcome !== 'granted' || !row.grant_id || !row.account_id || !row.starts_at || !row.ends_at) {
          throw new CommerceError('commerce_unavailable')
        }
        if (row.account_id !== actor.accountId) throw new CommerceError('access_denied')
        return {
          status: 'granted' as const,
          grantId: row.grant_id,
          accountId: row.account_id,
          startsAt: iso(row.starts_at, 'commerce_unavailable'),
          endsAt: iso(row.ends_at, 'commerce_unavailable'),
        }
      })
    },

    // Revocation (Topic 12.1 §1.4.6): fail-closed until the Topics 12.5/13.1 authority
    // records exist; every attempt denies with a typed outcome and zero state changes.
    revokePass(actor: CommerceActor, context: IdentityContext, request: {
      paymentId: string; targetGrantId: string; verifiedEventId: string; caseRef: string
    }): Promise<PassTransitionReceipt> {
      if (actor.identity.provider !== 'clerk' || actor.identity.issuer !== issuer) {
        return Promise.reject(new CommerceError('access_denied'))
      }
      if (!caseRefPattern.test(request.caseRef)) {
        return Promise.reject(new CommerceError('invalid_request'))
      }
      try {
        requireUuid(request.paymentId, invalidRequest)
        requireUuid(request.targetGrantId, invalidRequest)
        requireUuid(request.verifiedEventId, invalidRequest)
      } catch (error) {
        return Promise.reject(error)
      }
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<TransitionRow>(sql`
          select * from commerce_access.revoke_pass(
            ${environment}, ${deploymentId}, ${request.paymentId}::uuid, ${request.targetGrantId}::uuid,
            ${request.verifiedEventId}::uuid, ${request.caseRef})
        `)
        if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
        const row = rows[0]
        const denial = typedDenial(transitionErrorMap, row)
        if (denial) throw denial
        if (row.outcome !== 'revoked' || !row.grant_id) {
          throw new CommerceError('commerce_unavailable')
        }
        return { status: 'revoked' as const, grantId: row.grant_id }
      })
    },

    // Restoration (Topic 12.1 §1.4.6): fail-closed until the Topics 12.5/13.1 authority
    // records exist; every attempt denies with a typed outcome and zero state changes.
    restorePass(actor: CommerceActor, context: IdentityContext, request: {
      paymentId: string; grantId: string; revokedEventId: string; resolutionEventId: string
    }): Promise<PassTransitionReceipt> {
      if (actor.identity.provider !== 'clerk' || actor.identity.issuer !== issuer) {
        return Promise.reject(new CommerceError('access_denied'))
      }
      try {
        requireUuid(request.paymentId, invalidRequest)
        requireUuid(request.grantId, invalidRequest)
        requireUuid(request.revokedEventId, invalidRequest)
        requireUuid(request.resolutionEventId, invalidRequest)
      } catch (error) {
        return Promise.reject(error)
      }
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<TransitionRow>(sql`
          select * from commerce_access.restore_pass(
            ${environment}, ${deploymentId}, ${request.paymentId}::uuid, ${request.grantId}::uuid,
            ${request.revokedEventId}::uuid, ${request.resolutionEventId}::uuid)
        `)
        if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
        const row = rows[0]
        const denial = typedDenial(transitionErrorMap, row)
        if (denial) throw denial
        if (row.outcome !== 'restored' || !row.grant_id) {
          throw new CommerceError('commerce_unavailable')
        }
        return { status: 'restored' as const, grantId: row.grant_id }
      })
    },

    // ---------------------------------------------------------------------------------
    // Topic 6.6 §3 items 7/9 + the approved §3.1 amendment (#228): the internal billing
    // seam on the sixth pool. These entry points are worker/adapter seams, not user
    // surfaces — there is no verified actor and no public HTTP route. Every method runs
    // inside transactCommerce with commit-buffered results, deadline-bounded lock waits
    // and ProtectedDomainError parity (F-02). Money is canonical decimal text and
    // provider instants exact UTC text (§3.1), never converted through Number or Date.
    // ---------------------------------------------------------------------------------

    // §3 item 7: verified-evidence receipt ingress. Owner-only until the Topic 7.8
    // verified ingress contract is approved: the sixth-pool login lacks EXECUTE, so a
    // call through this store fails closed as commerce_unavailable (permission denied
    // is an infrastructure failure at this seam, F-02 discipline).
    async recordVerifiedEvent(context: IdentityContext, request: {
      merchantAccountId: string
      providerEventId: string
      eventFields: BillingEventFields
      providerTransactionRef: string | null
      occurredAt: Date
      payloadDigestHex: string
    }): Promise<VerifiedBillingEventReceipt> {
      let checked: {
        merchantAccountId: string; providerEventId: string; eventFields: BillingEventFields
        providerTransactionRef: string | null; occurredAt: Date; payloadDigestHex: string
      }
      try {
        checked = {
          ...request,
          merchantAccountId: requireUuid(request.merchantAccountId, invalidRequest),
        }
      } catch (error) {
        return Promise.reject(error)
      }
      const fields = checked.eventFields
      if (typeof checked.providerEventId !== 'string' || checked.providerEventId.length < 1 ||
          checked.providerEventId.length > 256 || !billingEventTypeValues.has(fields.eventType) ||
          (checked.providerTransactionRef !== null &&
            (typeof checked.providerTransactionRef !== 'string' ||
              checked.providerTransactionRef.length < 1 || checked.providerTransactionRef.length > 256)) ||
          !(checked.occurredAt instanceof Date) || !Number.isFinite(checked.occurredAt.getTime()) ||
          typeof checked.payloadDigestHex !== 'string' || !/^[0-9a-f]{64}$/.test(checked.payloadDigestHex)) {
        return Promise.reject(new CommerceError('invalid_request'))
      }
      // The normalized facts are built server-side (jsonb_build_object with ::numeric
      // casts) so amounts above the JavaScript safe-integer range never round-trip
      // through a JavaScript Number (§3.1 lossless binding).
      let evidence: ReturnType<typeof sql>
      try {
        evidence = (() => {
          if (fields.eventType === 'payment.captured') {
            if (typeof fields.providerCheckoutRef === 'string' &&
                (fields.providerCheckoutRef.length < 1 || fields.providerCheckoutRef.length > 256)) {
              throw invalidRequest()
            }
            if (!currencyPattern.test(fields.currency) ||
                !['zero_tax', 'additive', 'inclusive', 'unqualified'].includes(fields.taxTreatment) ||
                !providerIngressTimestampPattern.test(fields.providerUpdatedAt)) throw invalidRequest()
            requireMinorUnits(fields.subtotalMinor, 'invalid_request')
            requireMinorUnits(fields.taxMinor, 'invalid_request')
            requireMinorUnits(fields.totalMinor, 'invalid_request')
            return sql`jsonb_build_object(
              'provider_checkout_ref', to_jsonb(${fields.providerCheckoutRef}::text),
              'subtotal_minor', to_jsonb(${fields.subtotalMinor}::numeric),
              'tax_minor', to_jsonb(${fields.taxMinor}::numeric),
              'total_minor', to_jsonb(${fields.totalMinor}::numeric),
              'currency', to_jsonb(${fields.currency}::text),
              'provider_updated_at', to_jsonb(${fields.providerUpdatedAt}::text),
              'tax_treatment', to_jsonb(${fields.taxTreatment}::text))`
          }
          if (fields.eventType === 'payment.refunded') {
            if (!currencyPattern.test(fields.currency) || !caseRefPattern.test(fields.caseRef) ||
                !providerIngressTimestampPattern.test(fields.providerUpdatedAt)) throw invalidRequest()
            requireMinorUnits(fields.refundAmountMinor, 'invalid_request')
            return sql`jsonb_build_object(
              'refund_amount_minor', to_jsonb(${fields.refundAmountMinor}::numeric),
              'currency', to_jsonb(${fields.currency}::text),
              'case_ref', to_jsonb(${fields.caseRef}::text),
              'provider_updated_at', to_jsonb(${fields.providerUpdatedAt}::text))`
          }
          if (!caseRefPattern.test(fields.caseRef) ||
              !providerIngressTimestampPattern.test(fields.providerUpdatedAt)) {
            throw invalidRequest()
          }
          return sql`jsonb_build_object(
            'case_ref', to_jsonb(${fields.caseRef}::text),
            'provider_updated_at', to_jsonb(${fields.providerUpdatedAt}::text))`
        })()
      } catch (error) {
        return Promise.reject(error)
      }
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<BillingReceiptRow>(sql`
          select * from commerce_access.record_verified_event(
            ${environment}, ${checked.merchantAccountId}::uuid, ${checked.providerEventId},
            ${fields.eventType}, ${checked.providerTransactionRef}, ${checked.occurredAt},
            decode(${checked.payloadDigestHex}, 'hex'), ${evidence})
        `)
        if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
        const row = rows[0]
        const denial = typedDenial(billingReceiptErrorMap, row)
        if (denial) throw denial
        if (row.outcome === 'recorded' || row.outcome === 'duplicate') {
          if (!row.event_id || !uuidPattern.test(row.event_id) || row.conflict_id !== null) {
            throw new CommerceError('commerce_unavailable')
          }
          return { status: row.outcome, eventId: row.event_id, conflictId: null }
        }
        if (row.outcome === 'conflict') {
          if (!row.conflict_id || !uuidPattern.test(row.conflict_id) || row.event_id !== null) {
            throw new CommerceError('commerce_unavailable')
          }
          return { status: 'conflict' as const, eventId: null, conflictId: row.conflict_id }
        }
        throw new CommerceError('commerce_unavailable')
      })
    },

    // §3 item 7: settlement composition through activate_pass. Committed dispositions
    // (including typed quarantine) return as results; outcomes that commit nothing
    // throw the typed billing vocabulary.
    async settleVerifiedEvent(context: IdentityContext, request: {
      merchantAccountId: string
      providerEventId: string
      expectedPaymentId: string | null
      deliveryAttempt: number | null
    }): Promise<VerifiedSettlementResult> {
      const merchantAccountId = requireUuid(request.merchantAccountId, invalidRequest)
      if (typeof request.providerEventId !== 'string' || request.providerEventId.length < 1 ||
          request.providerEventId.length > 256 ||
          (request.expectedPaymentId !== null && typeof request.expectedPaymentId !== 'string') ||
          (request.deliveryAttempt !== null &&
            (!Number.isInteger(request.deliveryAttempt) || request.deliveryAttempt < 1 ||
              request.deliveryAttempt > 10))) {
        throw invalidRequest()
      }
      const expectedPaymentId = request.expectedPaymentId === null
        ? null
        : requireUuid(request.expectedPaymentId, invalidRequest)
      const providerEventId = request.providerEventId
      const deliveryAttempt = request.deliveryAttempt
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<BillingSettlementRow>(sql`
          select * from commerce_access.settle_verified_event(
            ${environment}, ${merchantAccountId}::uuid, ${providerEventId},
            ${expectedPaymentId}::uuid, ${deliveryAttempt}::integer)
        `)
        if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
        const row = rows[0]
        const denial = typedDenial(billingSettlementErrorMap, row)
        if (denial) throw denial
        if (row.outcome === 'settled') {
          if (!row.payment_id || !row.grant_id || row.checkout_state !== 'resolved') {
            throw new CommerceError('commerce_unavailable')
          }
          return { status: 'settled' as const, paymentId: row.payment_id, grantId: row.grant_id,
            checkoutState: 'resolved' as const }
        }
        if (row.outcome === 'requires_resolution') {
          if (!row.payment_id || row.grant_id !== null ||
              (row.checkout_state !== 'pending' && row.checkout_state !== 'resolved')) {
            throw new CommerceError('commerce_unavailable')
          }
          return { status: 'requires_resolution' as const, paymentId: row.payment_id, grantId: null,
            checkoutState: row.checkout_state as 'pending' | 'resolved' }
        }
        if (row.outcome === 'ignored') {
          if (hasOutcomePayload(row)) throw new CommerceError('commerce_unavailable')
          return { status: 'ignored' as const }
        }
        if (billingQuarantineOutcomes.has(row.outcome)) {
          if (hasOutcomePayload(row)) throw new CommerceError('commerce_unavailable')
          return { status: row.outcome as 'event_quarantined' | 'financial_conflict' |
            'unsupported_tax' | 'legacy_payment' | 'binding_conflict' }
        }
        throw new CommerceError('commerce_unavailable')
      })
    },

    // §3 item 7 / §3.1 cumulative refunds: `refundAmountMinor` is the verified
    // cumulative refunded total, carried losslessly as canonical decimal text.
    async applyVerifiedRefundState(context: IdentityContext, request: {
      merchantAccountId: string
      providerEventId: string
      refundAmountMinor: string
      currency: string
      providerUpdatedAt: string
      caseRef: string
      deliveryAttempt: number
    }): Promise<VerifiedRefundStateResult> {
      const merchantAccountId = requireUuid(request.merchantAccountId, invalidRequest)
      if (typeof request.providerEventId !== 'string' || request.providerEventId.length < 1 ||
          request.providerEventId.length > 256 || !currencyPattern.test(request.currency) ||
          !caseRefPattern.test(request.caseRef) ||
          !Number.isInteger(request.deliveryAttempt) || request.deliveryAttempt < 1 ||
          request.deliveryAttempt > 10) {
        throw invalidRequest()
      }
      const refundAmountMinor = requireMinorUnits(request.refundAmountMinor, 'invalid_request')
      const providerUpdatedAt = requireProviderTimestamp(request.providerUpdatedAt)
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<BillingProviderStateRow>(sql`
          select * from commerce_access.apply_verified_refund_state(
            ${environment}, ${merchantAccountId}::uuid, ${request.providerEventId},
            ${refundAmountMinor}::bigint, ${request.currency}, ${providerUpdatedAt}::timestamptz,
            ${request.caseRef}, ${request.deliveryAttempt}::integer)
        `)
        return readProviderStateRow(rows, 'refund')
      })
    },

    // §3 item 7 / §3.1 won-dispute deferral: `authority_unavailable` is a committed
    // deferral result — the lease is released and the obligation preserved for Topic 13.1.
    async applyVerifiedDisputeState(context: IdentityContext, request: {
      merchantAccountId: string
      providerEventId: string
      disputeOutcome: 'opened' | 'won' | 'lost'
      providerUpdatedAt: string
      caseRef: string
      deliveryAttempt: number
    }): Promise<VerifiedDisputeStateResult> {
      const merchantAccountId = requireUuid(request.merchantAccountId, invalidRequest)
      if (typeof request.providerEventId !== 'string' || request.providerEventId.length < 1 ||
          request.providerEventId.length > 256 ||
          !['opened', 'won', 'lost'].includes(request.disputeOutcome) ||
          !caseRefPattern.test(request.caseRef) ||
          !Number.isInteger(request.deliveryAttempt) || request.deliveryAttempt < 1 ||
          request.deliveryAttempt > 10) {
        throw invalidRequest()
      }
      const providerUpdatedAt = requireProviderTimestamp(request.providerUpdatedAt)
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<BillingProviderStateRow>(sql`
          select * from commerce_access.apply_verified_dispute_state(
            ${environment}, ${merchantAccountId}::uuid, ${request.providerEventId},
            ${request.disputeOutcome}, ${providerUpdatedAt}::timestamptz,
            ${request.caseRef}, ${request.deliveryAttempt}::integer)
        `)
        return readProviderStateRow(rows, 'dispute')
      })
    },

    // §3 item 7: the only writer of checkout_dispatch_state after seeding. Topic 12.3
    // owns dispatch behavior; durable answers (including the provider_unavailable
    // fail-closed reset) return as typed results.
    async recordDispatchTransition(context: IdentityContext, request: {
      checkoutId: string
      targetState: 'not_dispatched' | 'dispatched'
      providerCheckoutRef: string | null
    }): Promise<BillingDispatchTransitionResult> {
      const checkoutId = requireUuid(request.checkoutId, invalidRequest)
      if (!billingDispatchStates.has(request.targetState) ||
          (request.providerCheckoutRef !== null &&
            (typeof request.providerCheckoutRef !== 'string' ||
              request.providerCheckoutRef.length < 1 || request.providerCheckoutRef.length > 256))) {
        throw invalidRequest()
      }
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<BillingDispatchRow>(sql`
          select * from commerce_access.record_dispatch_transition(
            ${environment}, ${checkoutId}::uuid, ${request.targetState}, ${request.providerCheckoutRef})
        `)
        if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
        const row = rows[0]
        const denial = typedDenial(billingDispatchErrorMap, row)
        if (denial) throw denial
        if (row.outcome === 'recorded' || row.outcome === 'duplicate' || row.outcome === 'unfulfilled' ||
            row.outcome === 'provider_unavailable' || row.outcome === 'checkout_unresolved') {
          if (!row.dispatch_state || !billingDispatchStates.has(row.dispatch_state)) {
            throw new CommerceError('commerce_unavailable')
          }
          return { status: row.outcome as 'recorded' | 'duplicate' | 'unfulfilled' |
            'provider_unavailable' | 'checkout_unresolved', dispatchState: row.dispatch_state }
        }
        throw new CommerceError('commerce_unavailable')
      })
    },

    // §3 item 2 / §3.1: billing-only claim fencing. The claim transaction commits and
    // releases the connection before any lookup or application.
    async claimBillingOutbox(context: IdentityContext, batchLimit: number): Promise<ClaimedBillingWork[]> {
      if (!Number.isInteger(batchLimit) || batchLimit < 1 || batchLimit > 100) {
        throw invalidRequest()
      }
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<BillingClaimRow>(sql`
          select * from commerce_access.claim_billing_outbox(${environment}, ${batchLimit}::integer)
        `)
        return rows.map((row) => {
          if (!uuidPattern.test(row.webhook_event_id) ||
              !Number.isInteger(row.attempt) || row.attempt < 1 || row.attempt > 10 ||
              !row.lease_until || !Number.isFinite(new Date(row.lease_until).getTime())) {
            throw new CommerceError('commerce_unavailable')
          }
          return { webhookEventId: row.webhook_event_id, attempt: row.attempt,
            leaseUntil: new Date(row.lease_until).toISOString() }
        })
      })
    },

    // §3.1: the restricted claimed-receipt lookup — strict discriminated result
    // parsing with exact money and timestamp bindings. The lookup supplies no
    // settlement or re-drive authority and changes no rows.
    async readClaimedBillingEvent(
      context: IdentityContext, receiptId: string, attempt: number,
    ): Promise<ClaimedBillingEvent> {
      const eventId = requireUuid(receiptId, invalidRequest)
      if (!Number.isInteger(attempt) || attempt < 1 || attempt > 10) throw invalidRequest()
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<ClaimedLookupRow>(sql`
          select * from commerce_access.read_claimed_billing_event(
            ${environment}, ${eventId}::uuid, ${attempt}::integer)
        `)
        if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
        return readClaimedLookupRow(rows[0])
      })
    },

    // §3 item 2: fenced completion — requires the durable terminal application
    // committed by a different top-level transaction.
    async completeBillingOutbox(
      context: IdentityContext, webhookEventId: string, attempt: number,
    ): Promise<BillingDeliveryCompletion> {
      const eventId = requireUuid(webhookEventId, invalidRequest)
      if (!Number.isInteger(attempt) || attempt < 1 || attempt > 10) throw invalidRequest()
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<BillingDeliveryRow>(sql`
          select commerce_access.complete_billing_outbox(
            ${environment}, ${eventId}::uuid, ${attempt}::integer) as outcome
        `)
        if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
        const outcome = rows[0].outcome
        if (outcome !== 'delivered' && outcome !== 'not_ready' && outcome !== 'lost') {
          throw new CommerceError('commerce_unavailable')
        }
        return { status: outcome }
      })
    },

    // §3 item 2: fenced failure — schedules the bounded §1.4.5 backoff or dead-letters.
    async failBillingOutbox(
      context: IdentityContext, webhookEventId: string, attempt: number,
    ): Promise<BillingDeliveryFailure> {
      const eventId = requireUuid(webhookEventId, invalidRequest)
      if (!Number.isInteger(attempt) || attempt < 1 || attempt > 10) throw invalidRequest()
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<BillingDeliveryRow>(sql`
          select commerce_access.fail_billing_outbox(
            ${environment}, ${eventId}::uuid, ${attempt}::integer) as outcome
        `)
        if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
        const outcome = rows[0].outcome
        if (outcome !== 'retrying' && outcome !== 'dead' && outcome !== 'lost') {
          throw new CommerceError('commerce_unavailable')
        }
        return { status: outcome }
      })
    },

    // §3 item 7: the read-only unresolved-obligation surface (internal only).
    async readBillingObligations(context: IdentityContext, rowLimit: number): Promise<BillingObligation[]> {
      if (!Number.isInteger(rowLimit) || rowLimit < 1 || rowLimit > 100) throw invalidRequest()
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<BillingObligationRow>(sql`
          select * from commerce_access.read_billing_obligations(${environment}, ${rowLimit}::integer)
        `)
        return rows.map((row) => {
          if (!billingObligationKinds.has(row.kind) || !uuidPattern.test(row.record_id) ||
              !row.first_observed_at || !Number.isFinite(new Date(row.first_observed_at).getTime()) ||
              typeof row.reason !== 'string' || row.reason.length < 1 || row.reason.length > 64) {
            throw new CommerceError('commerce_unavailable')
          }
          return { kind: row.kind as BillingObligation['kind'], recordId: row.record_id,
            firstObservedAt: new Date(row.first_observed_at).toISOString(), reason: row.reason }
        })
      })
    },

    // §3 item 7: the read-only provider-to-ledger comparison query (internal only).
    async readLedgerComparison(context: IdentityContext, since: Date): Promise<BillingLedgerComparisonRow[]> {
      if (!(since instanceof Date) || !Number.isFinite(since.getTime())) throw invalidRequest()
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<LedgerComparisonRow>(sql`
          select * from commerce_access.read_ledger_comparison(${environment}, ${since})
        `)
        return rows.map((row) => {
          const observation = row.event_type === 'provider.observation'
          if (!uuidPattern.test(row.merchant_account_id) || !uuidPattern.test(row.event_id) ||
              (!observation && !billingEventTypeValues.has(row.event_type)) ||
              (observation && (row.payment_id !== null ||
                !/^dodo:[wr]:[0-9a-f]{64}$/.test(row.provider_event_id) ||
                typeof row.provider_transaction_ref !== 'string' ||
                Buffer.byteLength(row.provider_transaction_ref) < 1 || Buffer.byteLength(row.provider_transaction_ref) > 256 ||
                !providerObservationReasons.has(row.disposition))) ||
              (row.payment_id !== null && !uuidPattern.test(row.payment_id)) ||
              typeof row.provider_event_id !== 'string' || row.provider_event_id.length < 1 ||
              !row.observed_at || !Number.isFinite(new Date(row.observed_at).getTime()) ||
              typeof row.disposition !== 'string' || row.disposition.length < 1 || row.disposition.length > 64) {
            throw new CommerceError('commerce_unavailable')
          }
          return {
            merchantAccountId: row.merchant_account_id,
            eventId: row.event_id,
            providerEventId: row.provider_event_id,
            providerTransactionRef: row.provider_transaction_ref,
            eventType: row.event_type,
            paymentId: row.payment_id,
            observedAt: new Date(row.observed_at).toISOString(),
            disposition: row.disposition,
          }
        })
      })
    },
  }
}

// Topic 12.3 §§1.3/5.1-5.3 (checkpoint 12.3.2, approved D8): the commerce-side seam
// adapter for the first-dispatch orchestration. The private client drives the four
// commerce-owned stages through these narrowly scoped store calls; the verified
// actor is fixed at construction and no browser selector reaches any mode. Every
// typed denial maps to the closed dispatch vocabulary with zero writes.
export function createCheckoutDispatchSeam(
  store: Pick<CommerceStore, 'startCheckoutDispatch' | 'recordDispatchTransition'>,
  actor: Pick<CommerceActor, 'identity' | 'accountId'>,
): CheckoutDispatchSeam {
  const gateOutcome = (gate: CheckoutDispatchGate): CheckoutDispatchGateOutcome => {
    if (gate.outcome === 'allowed' && gate.dispatchState === 'not_dispatched' && 'merchantAccountId' in gate) {
      return { outcome: 'allowed', merchantAccountId: gate.merchantAccountId }
    }
    if (gate.outcome === 'recorded') return { outcome: 'recorded' }
    return { outcome: gate.outcome }
  }
  // Typed denials surface as gate outcomes with zero writes; only an
  // infrastructure failure escapes as an exception.
  const dispatchGate = async (run: () => Promise<CheckoutDispatchGate>): Promise<CheckoutDispatchGateOutcome> => {
    try {
      return gateOutcome(await run())
    } catch (error) {
      if (error instanceof CommerceError) return { outcome: error.status }
      throw error
    }
  }
  return {
    async prepare(context, input) {
      return dispatchGate(() => store.startCheckoutDispatch(actor, context, {
        checkoutId: input.checkoutId, checkoutRequestId: input.checkoutRequestId,
        invocationId: input.invocationId, operation: 'check_prepare',
        identityPolicyVersion: input.identityPolicyVersion,
        sessionExpiresAtMs: input.sessionExpiresAtMs, deadlineMs: input.deadlineMs,
      }))
    },
    async start(context, input) {
      return dispatchGate(() => store.startCheckoutDispatch(actor, context, {
        checkoutId: input.checkoutId, checkoutRequestId: input.checkoutRequestId,
        invocationId: input.invocationId, operation: 'start',
        identityPolicyVersion: input.identityPolicyVersion,
        sessionExpiresAtMs: input.sessionExpiresAtMs, deadlineMs: input.deadlineMs,
        planDigest: input.planDigest, sendByUtc: input.sendByUtc,
        expectedMerchantAccountId: input.expectedMerchantAccountId,
      }))
    },
    async saveReference(context, { checkoutId, providerCheckoutRef }) {
      try {
        const saved = await store.recordDispatchTransition(context, {
          checkoutId, targetState: 'dispatched', providerCheckoutRef,
        })
        if (saved.status === 'recorded' && saved.dispatchState === 'dispatched') return { outcome: 'recorded' }
        return { outcome: saved.status }
      } catch (error) {
        if (error instanceof CommerceError) return { outcome: error.status }
        throw error
      }
    },
    async expose(context, input) {
      return dispatchGate(() => store.startCheckoutDispatch(actor, context, {
        checkoutId: input.checkoutId, checkoutRequestId: input.checkoutRequestId,
        invocationId: input.invocationId, operation: 'check_exposure',
        identityPolicyVersion: input.identityPolicyVersion,
        sessionExpiresAtMs: input.sessionExpiresAtMs, deadlineMs: input.deadlineMs,
        planDigest: input.planDigest, sendByUtc: input.sendByUtc,
        expectedMerchantAccountId: input.expectedMerchantAccountId,
        expectedProviderCheckoutRef: input.expectedProviderCheckoutRef,
        providerSessionExpiresAtUtc: input.providerSessionExpiresAtUtc,
      }))
    },
  }
}

export type CommerceStore = ReturnType<typeof createCommerceStore>
