import { createHash } from 'node:crypto'
import { canonicalDodoTime, dodoText, dodoWireMinor, jsonObject, type StrictJsonObject } from './dodo-webhook.ts'
import { normalizeDodoCumulativeRefund, normalizeDodoDispute } from './dodo-vocabulary.ts'

// Supplied by the verifier's qualified fixture composition, never by the
// provider payload or private caller. Each capability is business-specific.
export type DodoProof = {
  businessRef: string
  comparablePaymentVersion: boolean
  taxInclusiveCharge: boolean
  completeCumulativeRefund: boolean
  comparableDisputeTransition: boolean
}

const currency = (value: unknown) => typeof value === 'string' && /^[A-Z]{3}$/.test(value) ? value : undefined

export function paymentProof(data: StrictJsonObject, qualification?: DodoProof) {
  const transaction = data.payment_id
  const session = data.checkout_session_id
  if (!dodoText(transaction) || !dodoText(session) || !dodoText(data.business_id) || data.status !== 'succeeded') return
  const trusted = qualification?.businessRef === data.business_id ? qualification : undefined
  const updated = canonicalDodoTime(data.updated_at)
  const originalTime = updated ?? canonicalDodoTime(data.created_at)
  const version = trusted?.comparablePaymentVersion ? updated : undefined
  const total = dodoWireMinor(data.total_amount)
  const tax = dodoWireMinor(data.tax)
  const code = currency(data.currency)
  if (data.refund != null && data.dispute != null) return
  const adjustment = data.refund ?? data.dispute
  if (adjustment != null && (!jsonObject(adjustment) || adjustment.payment_id !== transaction ||
      adjustment.business_id !== data.business_id)) return
  const detail = jsonObject(adjustment) ? adjustment : undefined
  const transition = canonicalDodoTime(detail?.updated_at)
  const factTime = detail ? transition ?? canonicalDodoTime(detail.created_at) : originalTime
  if (!factTime) return
  const amount = dodoWireMinor(detail?.amount)
  const cumulative = dodoWireMinor(detail?.cumulative_amount)
  const unit = currency(detail?.currency)
  const caseRef = detail?.case_id
  if (caseRef != null && !dodoText(caseRef)) return
  const observed = {
    ...(caseRef ? { case_ref: caseRef } : {}), ...(unit ? { currency: unit } : {}),
    ...(amount === undefined ? {} : { reported_amount_minor: amount }),
  }
  const map = () => {
    if (detail && data.refund != null) {
      if (detail.status !== 'succeeded' || !caseRef) return
      if (trusted?.completeCumulativeRefund && version && transition && total && code && unit && cumulative) {
        const facts = normalizeDodoCumulativeRefund({ transactionRef: transaction, caseRef, verifiedVersion: transition,
          originalCurrency: code, cumulativeCurrency: unit, cumulativeMinor: cumulative, originalTotalMinor: total })
        if (facts) return facts
      }
      return { provider_type: 'refund.succeeded', disposition: 'observed', reason: 'refund_total_unverified',
        observed_facts: { ...observed, status: 'succeeded' } } as const
    }
    if (detail) {
      const outcome = detail.status
      const stage = detail.stage
      if (typeof stage !== 'string' || !['pre_dispute','dispute','pre_arbitration'].includes(stage) ||
          typeof outcome !== 'string' || !['opened','won','lost','accepted','expired','challenged','cancelled'].includes(outcome)) return
      if (trusted?.comparableDisputeTransition && version && transition && total && code && caseRef &&
          (outcome === 'lost' || outcome === 'won' || outcome === 'opened')) {
        const facts = normalizeDodoDispute({ transactionRef: transaction, caseRef, verifiedVersion: transition,
          originalCurrency: code, originalTotalMinor: total, stage, outcome, disputedMinor: amount, disputedCurrency: unit })
        if (facts) return facts
      }
      return { provider_type: 'dispute.' + outcome, disposition: 'observed', reason: 'dispute_outcome_unverified',
        observed_facts: { ...observed, stage, status: 'dispute_' + outcome } } as const
    }
    const provider_type = 'payment.succeeded'
    if (tax === undefined || !trusted?.taxInclusiveCharge || (total && BigInt(tax) > BigInt(total))) {
      return { provider_type, disposition: 'observed', reason: 'unsupported_tax',
        observed_facts: { tax_evidence: data.tax == null ? 'missing' :
          tax !== undefined && total && BigInt(tax) > BigInt(total) ? 'inconsistent' : 'ambiguous',
          ...(total ? { total_minor: total } : {}), ...(code ? { currency: code } : {}) } } as const
    }
    if (!version || !total || !code) {
      return { provider_type, disposition: 'observed', reason: 'provider_version_unverified',
        observed_facts: { status: 'succeeded', ...(total ? { reported_amount_minor: total } : {}),
          ...(code ? { currency: code } : {}) } } as const
    }
    return { provider_type, disposition: 'ready', event_type: 'payment.captured', verified_version: version,
      event_fields: { provider_checkout_ref: session, provider_updated_at: version, currency: code, total_minor: total,
        tax_minor: tax, subtotal_minor: String(BigInt(total) - BigInt(tax)), tax_treatment: tax === '0' ? 'zero_tax' : 'unqualified' } } as const
  }
  const mapped = map()
  if (!mapped) return
  const state = mapped.provider_type.startsWith('dispute.') ? mapped.provider_type.slice(8) : 'succeeded'
  // Closed, sorted projection. Transport, retrieval clock and credentials never
  // participate. Preserve numeric spelling for unsupported and ambiguous facts.
  const wire = (value: unknown) => value == null ? null : typeof value === 'string' ? ['quoted', value] :
    typeof value === 'object' && 'token' in value && !jsonObject(value) ? ['numeric', value.token] : ['invalid']
  const projection = {
    adjustmentAmount: wire(detail?.amount), adjustmentCurrency: unit ?? null, business: data.business_id,
    caseRef: caseRef ?? null, cumulative: wire(detail?.cumulative_amount), currency: code ?? null,
    disposition: mapped.disposition, factTime, payment: transaction, paymentVersion: updated ?? null,
    providerType: mapped.provider_type, reason: mapped.disposition === 'observed' ? mapped.reason : null,
    session, stage: detail?.stage ?? null, state, tax: wire(data.tax), total: wire(data.total_amount),
  }
  const payload_digest = createHash('sha256').update(JSON.stringify(projection)).digest('hex')
  return { ...mapped, transaction_ref: transaction, observed_state: state, occurred_at: factTime,
    ...(caseRef ? { case_ref: caseRef } : {}), payload_digest,
    ...(mapped.disposition === 'observed' ? { provider_fact_time: factTime } : {}) }
}
