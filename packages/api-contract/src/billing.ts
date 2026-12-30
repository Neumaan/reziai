import { z } from 'zod'

// Topic 6.6 §3 items 1/7/9 + §3.1 (approved amendment): the INTERNAL billing-event,
// worker and obligation contracts consumed later by Topics 7.8 (provider adapter),
// 12.3 (dispatch), 12.4 (billing history) and 12.6/13.1 (reconciliation). These shapes
// are deliberately NOT wired into the gateway registry: Topic 6.6 adds no public HTTP
// surface, so nothing here is served over HTTP — the api server, Worker and marketing
// client never import this module (scripts/boundaries.test.mjs client scope).
//
// Financial discipline (§3.1): every monetary value is an exact integer number of
// minor units carried as canonical decimal text. Values must survive the
// database -> application -> database round trip losslessly — including amounts above
// the JavaScript safe-integer range — so no shape in this module converts billing
// money through a JavaScript Number. Provider update instants are exact UTC text
// (microsecond precision) bound to timestamptz at the apply ABI.

export const billingEventType = z.enum([
  'payment.captured', 'payment.refunded', 'dispute.opened', 'dispute.won', 'dispute.lost',
])
export type BillingEventType = z.output<typeof billingEventType>

// The closed evidence label from verified ingress. `unqualified` is the explicit
// representation for missing classification — never a zero-tax default (§1.4.6).
export const billingTaxTreatment = z.enum(['zero_tax', 'additive', 'inclusive', 'unqualified'])
export type BillingTaxTreatment = z.output<typeof billingTaxTreatment>

// Exact integer minor units: non-negative canonical decimal text within the
// PostgreSQL bigint range (never a float, never a lossy Number).
export const billingMinorUnits = z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/)
  .refine((value) => value.length < 19 || value <= '9223372036854775807', 'Amount exceeds PostgreSQL bigint')
export type BillingMinorUnits = z.output<typeof billingMinorUnits>

// Provider update instants normalized by the SQL evidence layer to exact
// `YYYY-MM-DDTHH:MM:SS.ffffffZ` UTC text (always six fractional digits).
export const billingProviderTimestamp = z.string().regex(
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$/,
)
export type BillingProviderTimestamp = z.output<typeof billingProviderTimestamp>

export const billingCurrency = z.string().regex(/^[A-Z]{3}$/)
export const billingProviderEventId = z.string().min(1).max(256)
export const billingProviderTransactionRef = z.string().min(1).max(256)
export const billingCaseRef = z.string().min(1).max(256)
export const billingPayloadDigestHex = z.string().regex(/^[0-9a-f]{64}$/)

// §3 item 1: the allowlisted normalized facts per event class. Amount fields arrive as
// canonical decimal text and are bound to jsonb numbers server-side without any
// JavaScript numeric conversion.
export const billingCaptureFields = z.strictObject({
  providerCheckoutRef: billingProviderTransactionRef.nullable(),
  subtotalMinor: billingMinorUnits,
  taxMinor: billingMinorUnits,
  totalMinor: billingMinorUnits,
  currency: billingCurrency,
  providerUpdatedAt: billingProviderTimestamp,
  taxTreatment: billingTaxTreatment,
})
export type BillingCaptureFields = z.output<typeof billingCaptureFields>

export const billingRefundFields = z.strictObject({
  // §3.1 cumulative refunds: the verified cumulative refunded total for the originating
  // merchant and provider transaction at this update version — never an observed delta.
  refundAmountMinor: billingMinorUnits,
  currency: billingCurrency,
  caseRef: billingCaseRef,
  providerUpdatedAt: billingProviderTimestamp,
})
export type BillingRefundFields = z.output<typeof billingRefundFields>

export const billingDisputeFields = z.strictObject({
  caseRef: billingCaseRef,
  providerUpdatedAt: billingProviderTimestamp,
})
export type BillingDisputeFields = z.output<typeof billingDisputeFields>

export const billingEventFields = z.discriminatedUnion('eventType', [
  z.strictObject({ eventType: z.literal('payment.captured'), fields: billingCaptureFields }),
  z.strictObject({ eventType: z.literal('payment.refunded'), fields: billingRefundFields }),
  z.strictObject({
    eventType: z.enum(['dispute.opened', 'dispute.won', 'dispute.lost']),
    fields: billingDisputeFields,
  }),
])
export type BillingEventFields = z.output<typeof billingEventFields>

// §3 item 7: verified-evidence receipt ingress (owner-controlled until the Topic 7.8
// verified ingress contract is approved). The digest is 32 bytes as 64 hex characters.
export const billingReceiptIngress = z.strictObject({
  merchantAccountId: z.uuid(),
  providerEventId: billingProviderEventId,
  event: billingEventFields,
  providerTransactionRef: billingProviderTransactionRef.nullable(),
  occurredAt: z.iso.datetime(),
  payloadDigestHex: billingPayloadDigestHex,
})
export type BillingReceiptIngress = z.output<typeof billingReceiptIngress>

// §3 item 7 outcomes: `duplicate` is an idempotent success (the original receipt and
// queue row already exist); `conflict` durably quarantines the mismatched variant.
export const billingReceiptOutcome = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('recorded'), eventId: z.uuid(), conflictId: z.null() }),
  z.strictObject({ status: z.literal('duplicate'), eventId: z.uuid(), conflictId: z.null() }),
  z.strictObject({ status: z.literal('conflict'), eventId: z.null(), conflictId: z.uuid() }),
])
export type BillingReceiptOutcome = z.output<typeof billingReceiptOutcome>

// §3.1: the restricted claimed-receipt lookup result. All outcomes carry no protected
// fields except `ready`, which identifies the applicable command without conveying any
// settlement or re-drive authority.
export const billingCommandType = billingEventType
export type BillingCommandType = z.output<typeof billingCommandType>

export const claimedBillingCommand = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('payment.captured'),
    merchantAccountId: z.uuid(),
    providerEventId: billingProviderEventId,
  }),
  z.strictObject({
    type: z.literal('payment.refunded'),
    merchantAccountId: z.uuid(),
    providerEventId: billingProviderEventId,
    refundAmountMinor: billingMinorUnits,
    refundCurrency: billingCurrency,
    caseRef: billingCaseRef,
    providerUpdatedAt: billingProviderTimestamp,
  }),
  z.strictObject({
    type: z.enum(['dispute.opened', 'dispute.won', 'dispute.lost']),
    merchantAccountId: z.uuid(),
    providerEventId: billingProviderEventId,
    caseRef: billingCaseRef,
    providerUpdatedAt: billingProviderTimestamp,
  }),
])
export type ClaimedBillingCommand = z.output<typeof claimedBillingCommand>

export const claimedBillingEvent = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('invalid_request') }),
  z.strictObject({ outcome: z.literal('not_found') }),
  z.strictObject({ outcome: z.literal('lost') }),
  z.strictObject({ outcome: z.literal('not_ready') }),
  z.strictObject({ outcome: z.literal('retry_required') }),
  z.strictObject({ outcome: z.literal('authority_unavailable') }),
  z.strictObject({
    outcome: z.literal('terminal'),
    terminalDisposition: z.enum(['processed', 'ignored', 'quarantined']),
  }),
  z.strictObject({ outcome: z.literal('ready'), command: claimedBillingCommand }),
])
export type ClaimedBillingEvent = z.output<typeof claimedBillingEvent>

// §3 item 7: application results. `settled` / `requires_resolution` / `processed`
// commit a durable terminal receipt; the quarantine statuses commit durable evidence
// with zero financial effects; `checkout_unresolved` records the fence while the
// obligation stays open; `authority_unavailable` is the committed won-dispute
// deferral (§3.1) — no completion, failure or automatic retry follows it.
export const verifiedSettlementOutcome = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('settled'), paymentId: z.uuid(), grantId: z.uuid(), checkoutState: z.literal('resolved'),
  }),
  z.strictObject({
    status: z.literal('requires_resolution'), paymentId: z.uuid(), grantId: z.null(),
    checkoutState: z.enum(['pending', 'resolved']),
  }),
  z.strictObject({ status: z.literal('ignored') }),
  z.strictObject({ status: z.literal('event_quarantined') }),
  z.strictObject({ status: z.literal('financial_conflict') }),
  z.strictObject({ status: z.literal('unsupported_tax') }),
  z.strictObject({ status: z.literal('legacy_payment') }),
  z.strictObject({ status: z.literal('binding_conflict') }),
])
export type VerifiedSettlementOutcome = z.output<typeof verifiedSettlementOutcome>

export const verifiedRefundStateOutcome = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('processed'), paymentId: z.uuid(), refundMinor: billingMinorUnits,
    paymentStatus: z.enum(['settled', 'disputed', 'requires_resolution', 'refunded']),
  }),
  z.strictObject({
    status: z.literal('duplicate'), paymentId: z.uuid(), refundMinor: billingMinorUnits,
    paymentStatus: z.enum(['settled', 'disputed', 'requires_resolution', 'refunded']),
  }),
  z.strictObject({ status: z.literal('ignored') }),
  z.strictObject({ status: z.literal('checkout_unresolved') }),
  z.strictObject({ status: z.literal('authority_unavailable') }),
  z.strictObject({ status: z.literal('event_quarantined') }),
  z.strictObject({ status: z.literal('financial_conflict') }),
  z.strictObject({ status: z.literal('binding_conflict') }),
  z.strictObject({ status: z.literal('legacy_payment') }),
])
export type VerifiedRefundStateOutcome = z.output<typeof verifiedRefundStateOutcome>

export const verifiedDisputeStateOutcome = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('processed'), paymentId: z.uuid(),
    paymentStatus: z.enum(['settled', 'disputed', 'requires_resolution', 'refunded']),
  }),
  z.strictObject({
    status: z.literal('duplicate'), paymentId: z.uuid(),
    paymentStatus: z.enum(['settled', 'disputed', 'requires_resolution', 'refunded']),
  }),
  z.strictObject({ status: z.literal('ignored') }),
  z.strictObject({ status: z.literal('checkout_unresolved') }),
  z.strictObject({ status: z.literal('authority_unavailable') }),
  z.strictObject({ status: z.literal('event_quarantined') }),
  z.strictObject({ status: z.literal('financial_conflict') }),
  z.strictObject({ status: z.literal('binding_conflict') }),
  z.strictObject({ status: z.literal('legacy_payment') }),
])
export type VerifiedDisputeStateOutcome = z.output<typeof verifiedDisputeStateOutcome>

// §3 item 7: dispatch-evidence transitions (the only writer of checkout_dispatch_state
// after seeding; Topic 12.3 owns dispatch behavior).
export const billingDispatchTransition = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('recorded'),
    dispatchState: z.enum(['not_dispatched', 'dispatch_started_uncertain', 'dispatched']),
  }),
  z.strictObject({
    status: z.literal('duplicate'),
    dispatchState: z.enum(['not_dispatched', 'dispatch_started_uncertain', 'dispatched']),
  }),
  z.strictObject({
    status: z.literal('unfulfilled'), dispatchState: z.literal('not_dispatched'),
  }),
  z.strictObject({
    status: z.literal('provider_unavailable'),
    dispatchState: z.enum(['not_dispatched', 'dispatch_started_uncertain', 'dispatched']),
  }),
  z.strictObject({
    status: z.literal('checkout_unresolved'),
    dispatchState: z.enum(['not_dispatched', 'dispatch_started_uncertain', 'dispatched']),
  }),
])
export type BillingDispatchTransition = z.output<typeof billingDispatchTransition>

// §3 item 7: the read-only obligation and comparison surfaces (internal only).
export const billingObligationKind = z.enum(['payment', 'receipt', 'conflict', 'delivery', 'checkout'])
export const billingObligation = z.strictObject({
  kind: billingObligationKind,
  recordId: z.uuid(),
  firstObservedAt: z.iso.datetime(),
  reason: z.string().min(1).max(64),
})
export type BillingObligation = z.output<typeof billingObligation>

const ledgerComparisonFields = z.strictObject({
  merchantAccountId: z.uuid(),
  eventId: z.uuid(),
  providerEventId: billingProviderEventId,
  providerTransactionRef: billingProviderTransactionRef.nullable(),
  eventType: billingEventType,
  paymentId: z.uuid().nullable(),
  observedAt: z.iso.datetime(),
  disposition: z.string().min(1).max(64),
})
export const ledgerComparisonRow = z.union([
  ledgerComparisonFields,
  ledgerComparisonFields.extend({
    providerEventId: z.string().regex(/^dodo:[wr]:[0-9a-f]{64}$/),
    providerTransactionRef: billingProviderTransactionRef,
    eventType: z.literal('provider.observation'),
    paymentId: z.null(),
    disposition: z.enum([
      'unsupported_tax', 'refund_total_unverified', 'dispute_outcome_unverified', 'provider_version_unverified',
      'identity_conflict', 'equivalent_dispute_version', 'dispute_version_conflict',
    ]),
  }),
])
export type LedgerComparisonRow = z.output<typeof ledgerComparisonRow>

// §3 item 2: billing-only delivery fencing outcomes.
export const billingDeliveryOutcome = z.enum(['delivered', 'not_ready', 'retrying', 'dead', 'lost'])
export type BillingDeliveryOutcome = z.output<typeof billingDeliveryOutcome>
