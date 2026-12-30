import { canonicalDodoTime, dodoMinor, dodoText, dodoWireMinor } from './dodo-webhook.ts'
import type { VerifiedDodoDelivery } from './dodo-webhook.ts'

const disputeTypes = new Set([
  'dispute.opened', 'dispute.won', 'dispute.lost', 'dispute.accepted',
  'dispute.expired', 'dispute.challenged', 'dispute.cancelled',
])
const disputeStages = new Set(['pre_dispute', 'dispute', 'pre_arbitration'])
const referenceCurrency = /^[A-Z]{3}$/

type ObservedReason = 'unsupported_tax' | 'refund_total_unverified' |
  'dispute_outcome_unverified' | 'provider_version_unverified'
type Observed = { disposition: 'observed'; reason: ObservedReason; observed_facts: Record<string, string> }
type Ready = {
  disposition: 'ready'
  event_type: 'payment.captured' | 'payment.refunded' | 'dispute.opened' | 'dispute.won' | 'dispute.lost'
  verified_version: string
  event_fields: Record<string, string>
  dispute_proof?: Record<string, string>
}
type Mapped = (Observed | Ready) & { provider_type: string; transaction_ref: string }
type Mapping = { status: 'ignored' | 'invalid_request' } | { status: 'mapped'; facts: Mapped }

// Qualification must originate in the isolated verifier through the approved
// fixture or separately qualified provider composition. It is never parsed
// from a webhook, ordinary commerce request, or provider metadata.
export type CaptureQualification = {
  transactionRef: string
  businessRef: string
  checkoutRef?: string
  comparableVersion?: string
  chargeTaxSemantics: 'qualified' | 'unqualified'
}

function currency(value: unknown): string | undefined {
  return typeof value === 'string' && referenceCurrency.test(value) ? value : undefined
}

function observedAmount(amount: string | undefined, currencyCode: string | undefined) {
  return {
    ...(amount === undefined ? {} : { reported_amount_minor: amount }),
    ...(currencyCode === undefined ? {} : { currency: currencyCode }),
  }
}

export function normalizeDodoWebhook(delivery: VerifiedDodoDelivery, capture?: CaptureQualification): Mapping {
  const { type, data } = delivery
  if (type !== 'payment.succeeded' && type !== 'refund.succeeded' && !disputeTypes.has(type)) {
    return { status: 'ignored' }
  }
  if (!dodoText(data.payment_id) || !canonicalDodoTime(data.created_at)) return { status: 'invalid_request' }
  const base = { provider_type: type, transaction_ref: data.payment_id }
  const result = (facts: Observed | Ready): Mapping => ({ status: 'mapped', facts: { ...base, ...facts } })
  if (type === 'refund.succeeded') {
    if (data.payload_type !== 'Refund' || data.status !== 'succeeded' || !dodoText(data.refund_id) ||
        typeof data.is_partial !== 'boolean') return { status: 'invalid_request' }
    const amount = dodoMinor(data.amount)
    const code = currency(data.currency)
    if ((data.amount != null && amount === undefined) || (data.currency != null && code === undefined)) {
      return { status: 'invalid_request' }
    }
    return result({ disposition: 'observed', reason: 'refund_total_unverified',
      observed_facts: { case_ref: data.refund_id, status: 'succeeded', ...observedAmount(amount, code) } })
  }
  if (disputeTypes.has(type)) {
    const amount = dodoMinor(data.amount)
    const code = currency(data.currency)
    if (data.payload_type !== 'Dispute' || (data.dispute_id != null && !dodoText(data.dispute_id)) || amount === undefined || code === undefined ||
        data.dispute_status !== type.replace('.', '_') || typeof data.dispute_stage !== 'string' ||
        !disputeStages.has(data.dispute_stage) || !canonicalDodoTime(data.respond_by)) return { status: 'invalid_request' }
    // Signed dispute messages do not establish the original charge or a
    // comparable transition version. A qualified fetch has its own identity.
    return result({ disposition: 'observed',
      reason: ['dispute.opened','dispute.won','dispute.lost'].includes(type)
        ? 'provider_version_unverified' : 'dispute_outcome_unverified',
      observed_facts: { ...(data.dispute_id ? { case_ref: data.dispute_id } : {}), status: data.dispute_status, stage: data.dispute_stage,
        ...observedAmount(amount, code) } })
  }
  // Only unquoted numeric JSON tokens can authorize an actionable charge: a
  // normalized decimal string ("total_amount": "1000" or "tax": "0") is ambiguous
  // wire evidence and never reaches a capture command (P1-4 wire-type discipline).
  const total = dodoWireMinor(data.total_amount)
  const code = currency(data.currency)
  if (data.payload_type !== 'Payment' || data.status !== 'succeeded' || total === undefined || code === undefined ||
      (data.checkout_session_id != null && !dodoText(data.checkout_session_id))) return { status: 'invalid_request' }
  // Only an unquoted numeric JSON token can authorize an actionable tax amount. A
  // normalized decimal string ("tax": "0") is ambiguous wire evidence and stays
  // non-authoritative (P1-4), so the capture maps to an unsupported_tax observation.
  const tax = dodoWireMinor(data.tax)
  const taxQualified = capture?.chargeTaxSemantics === 'qualified' &&
    capture.businessRef === delivery.candidate.businessRef && capture.transactionRef === data.payment_id
  const inconsistentTax = tax !== undefined && BigInt(tax) > BigInt(total)
  if (tax === undefined || inconsistentTax || !taxQualified) {
    return result({ disposition: 'observed', reason: 'unsupported_tax', observed_facts: {
      tax_evidence: data.tax == null ? 'missing' : inconsistentTax ? 'inconsistent' : 'ambiguous',
      total_minor: total, currency: code,
    } })
  }
  const version = canonicalDodoTime(data.updated_at)
  if (!capture || !version || version !== capture.comparableVersion || data.payment_id !== capture.transactionRef ||
      delivery.candidate.businessRef !== capture.businessRef || !dodoText(data.checkout_session_id) ||
      capture.checkoutRef !== data.checkout_session_id) {
    return result({ disposition: 'observed', reason: 'provider_version_unverified',
      observed_facts: { status: 'succeeded', ...observedAmount(total, code) } })
  }
  return result({
    disposition: 'ready', event_type: 'payment.captured', verified_version: version,
    event_fields: {
      provider_checkout_ref: data.checkout_session_id, provider_updated_at: version, currency: code,
      total_minor: total, tax_minor: tax, subtotal_minor: String(BigInt(total) - BigInt(tax)),
      tax_treatment: tax === '0' && capture.chargeTaxSemantics === 'qualified' ? 'zero_tax' : 'unqualified',
    },
  })
}

type QualifiedCumulativeRefund = {
  transactionRef: string; caseRef: string; verifiedVersion: string
  originalCurrency: string; cumulativeCurrency: string; cumulativeMinor: string; originalTotalMinor: string
}

type QualifiedDispute = {
  transactionRef: string; caseRef: string; verifiedVersion: string
  outcome: 'opened' | 'won' | 'lost'
  stage: string; originalCurrency: string; originalTotalMinor: string
  disputedCurrency?: string; disputedMinor?: string
}

// These functions accept only a separately authenticated, version-qualified
// snapshot. Individual signed amounts never enter the cumulative branch.
export function normalizeDodoCumulativeRefund(snapshot: QualifiedCumulativeRefund): Mapped | undefined {
  const total = dodoMinor(snapshot.originalTotalMinor)
  const cumulative = dodoMinor(snapshot.cumulativeMinor)
  const version = canonicalDodoTime(snapshot.verifiedVersion)
  if (!version || !dodoText(snapshot.transactionRef) || !dodoText(snapshot.caseRef) ||
      !currency(snapshot.originalCurrency) || snapshot.originalCurrency !== snapshot.cumulativeCurrency ||
      total === undefined || cumulative === undefined || BigInt(cumulative) > BigInt(total)) return undefined
  return {
    provider_type: 'refund.succeeded', transaction_ref: snapshot.transactionRef, disposition: 'ready',
    event_type: 'payment.refunded', verified_version: version, event_fields: {
      case_ref: snapshot.caseRef, provider_updated_at: version, currency: snapshot.originalCurrency, refund_amount_minor: cumulative,
    },
  }
}

export function normalizeDodoDispute(snapshot: QualifiedDispute): Mapped | undefined {
  const code = currency(snapshot.originalCurrency)
  const total = dodoMinor(snapshot.originalTotalMinor)
  const disputed = dodoMinor(snapshot.disputedMinor)
  const version = canonicalDodoTime(snapshot.verifiedVersion)
  if (!code || total === undefined || total === '0' || !version || !disputeStages.has(snapshot.stage) ||
      !['opened','won','lost'].includes(snapshot.outcome) || !dodoText(snapshot.transactionRef) || !dodoText(snapshot.caseRef) ||
      (snapshot.disputedMinor !== undefined || snapshot.disputedCurrency !== undefined) &&
        (disputed === undefined || !currency(snapshot.disputedCurrency))) return undefined
  const kind = `dispute.${snapshot.outcome}` as const
  if (snapshot.outcome === 'lost' && (disputed !== total || snapshot.disputedCurrency !== code)) {
    return {
      provider_type: kind, transaction_ref: snapshot.transactionRef, disposition: 'observed', reason: 'dispute_outcome_unverified',
      observed_facts: { case_ref: snapshot.caseRef, status: 'dispute_lost', stage: snapshot.stage,
        ...observedAmount(disputed, currency(snapshot.disputedCurrency)) },
    }
  }
  return {
    provider_type: kind, transaction_ref: snapshot.transactionRef, disposition: 'ready',
    event_type: kind, verified_version: version, event_fields: { case_ref: snapshot.caseRef, provider_updated_at: version },
    dispute_proof: { case_ref: snapshot.caseRef, stage: snapshot.stage, outcome: snapshot.outcome, total_minor: total, currency: code,
      ...(disputed !== undefined && snapshot.disputedCurrency ? {
        disputed_amount_minor: disputed, disputed_currency: snapshot.disputedCurrency,
      } : {}) },
  }
}

export function dodoWebhookEvidence(delivery: VerifiedDodoDelivery, capture?: CaptureQualification) {
  const mapping = normalizeDodoWebhook(delivery, capture)
  if (mapping.status !== 'mapped') return mapping
  const mapped = mapping.facts
  return { status: 'ready_to_record' as const, evidence: {
    source: 'webhook' as const, ...mapped, business_ref: delivery.candidate.businessRef,
    binding_generation: delivery.candidate.bindingGeneration, key_generation: delivery.candidate.keyGeneration,
    webhook_id: delivery.webhookId, delivery_time: delivery.deliveryTime, occurred_at: delivery.occurredAt,
    matched_slot_refs: delivery.matchedSlotRefs, payload_digest: delivery.payloadDigest,
  } }
}
