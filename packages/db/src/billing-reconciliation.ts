import { CommerceError, type CommerceStore, type VerifiedBillingEventReceipt } from './commerce.ts'
import { isInfrastructureFailure, ProtectedDomainError, type IdentityContext } from './identity.ts'

export type BillingReconciliationTarget = { merchantAccountId: string } & (
  | { providerCheckoutRef: string; providerTransactionRef?: never }
  | { providerCheckoutRef?: never; providerTransactionRef: string }
)

type VerifiedEvent = Parameters<CommerceStore['recordVerifiedEvent']>[1]
type ProviderUnavailable = { status: 'provider_unavailable' }
const merchantIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

// Topic 7.8 §3.4: the ordinary-commerce store dependency supplies only the
// authorized reads and the settlement re-drive. The 7.8 composition drops
// recordVerifiedEvent — the verifier alone records evidence — so this type
// names exactly the members the driver needs.
export type BillingReconciliationStore = Pick<CommerceStore,
  'environment' | 'readBillingObligations' | 'readLedgerComparison' | 'settleVerifiedEvent'>

// The private §3.5 client: the verifier resolves the scoped target, performs
// the authenticated provider fetch and records evidence under its own
// authority. It returns only the committed disposition — never a verified
// facts DTO — and nothing in that result authorizes a new settlement or
// re-drive.
export type BillingReconciliationDisposition = {
  status: string
  eventId?: string
  conflictId?: string
  observationId?: string
}

export type BillingReconciliationPrivateClient = {
  fetchAndRecord(operation: 'reconcile_checkout' | 'reconcile_receipt' | 'reconcile_observation',
    localId: string, context: IdentityContext): Promise<BillingReconciliationDisposition>
}

export type BillingReconciliationOutcome = {
  obligation: { kind: string; recordId: string; reason: string }
} & BillingReconciliationDisposition

// Only the trusted, provider-verifying composition root may supply this dependency.
// Topic 6.6 ships no implementation of provider verification.
export type BillingReconciliationProvider = {
  fetchVerifiedEvent(
    context: IdentityContext,
    target: Readonly<BillingReconciliationTarget>,
  ): Promise<ProviderUnavailable | { status: 'verified'; event: VerifiedEvent }>
}

export function createBillingReconciliation(
  store: BillingReconciliationStore,
  provider?: BillingReconciliationProvider,
  privateClient?: BillingReconciliationPrivateClient,
) {
  // The 6.6 fetchAndRecord seam stays available to a store that still carries
  // the owner-only recorder; a §3.4 composition without it cannot record.
  const recordingStore = store as BillingReconciliationStore &
    Partial<Pick<CommerceStore, 'recordVerifiedEvent'>>
  const verifierEnabled = () =>
    Boolean(privateClient) && (store.environment === 'test' || store.environment === 'development')

  return {
    readObligations: store.readBillingObligations,
    readLedgerComparison: store.readLedgerComparison,

    redrive(context: IdentityContext, request: {
      merchantAccountId: string; providerEventId: string; paymentId: string
    }) {
      return store.settleVerifiedEvent(context, {
        merchantAccountId: request.merchantAccountId,
        providerEventId: request.providerEventId,
        expectedPaymentId: request.paymentId,
        deliveryAttempt: null,
      })
    },

    // Topic 7.8 §3.4: the checkout obligation pass. A committed dispatched
    // checkout is resolved from its local obligation identifier with no
    // webhook receipt required. Each pass reads the obligations in its own
    // completed transaction — no pool connection or lease is held across the
    // private call — and the verifier re-resolves the target binding before
    // any fetch or record.
    async reconcileObligations(context: IdentityContext, rowLimit: number): Promise<
      | { status: 'provider_unavailable'; handled: [] }
      | { status: 'ok'; handled: BillingReconciliationOutcome[] }
    > {
      if (!verifierEnabled()) return { status: 'provider_unavailable', handled: [] }
      const obligations = await store.readBillingObligations(context, rowLimit)
      const handled: BillingReconciliationOutcome[] = []
      for (const obligation of obligations) {
        if (obligation.kind !== 'checkout') continue
        const disposition = await privateClient!.fetchAndRecord('reconcile_checkout', obligation.recordId, context)
        handled.push({
          obligation: { kind: obligation.kind, recordId: obligation.recordId, reason: obligation.reason },
          status: disposition.status, eventId: disposition.eventId, conflictId: disposition.conflictId,
          observationId: disposition.observationId,
        })
      }
      return { status: 'ok', handled }
    },

    // Topic 7.8 §3.4: the ledger comparison pass. Actionable receipts and
    // evidence-only observations are kept separate: an observation is a lookup
    // hint only and never settlement evidence. Normal processing still reads
    // the committed receipt later under the existing 6.6 entry points.
    async reconcileComparison(context: IdentityContext, since: Date): Promise<
      | { status: 'provider_unavailable'; handled: [] }
      | { status: 'ok'; handled: BillingReconciliationOutcome[] }
    > {
      if (!verifierEnabled()) return { status: 'provider_unavailable', handled: [] }
      const rows = await store.readLedgerComparison(context, since)
      const handled: BillingReconciliationOutcome[] = []
      for (const row of rows) {
        if (row.eventType === 'provider.observation') {
          const disposition = await privateClient!.fetchAndRecord('reconcile_observation', row.eventId, context)
          handled.push({
            obligation: { kind: 'observation', recordId: row.eventId, reason: row.disposition },
            status: disposition.status, eventId: disposition.eventId, conflictId: disposition.conflictId,
            observationId: disposition.observationId,
          })
        } else if (row.disposition !== 'processed') {
          const disposition = await privateClient!.fetchAndRecord('reconcile_receipt', row.eventId, context)
          handled.push({
            obligation: { kind: 'receipt', recordId: row.eventId, reason: row.disposition },
            status: disposition.status, eventId: disposition.eventId, conflictId: disposition.conflictId,
            observationId: disposition.observationId,
          })
        }
      }
      return { status: 'ok', handled }
    },

    async fetchAndRecord(
      context: IdentityContext,
      target: BillingReconciliationTarget,
    ): Promise<ProviderUnavailable | VerifiedBillingEventReceipt> {
      if (!provider || (store.environment !== 'test' && store.environment !== 'development') ||
          typeof recordingStore.recordVerifiedEvent !== 'function') {
        return { status: 'provider_unavailable' }
      }
      const merchantAccountId = typeof target?.merchantAccountId === 'string' ? target.merchantAccountId.toLowerCase() : ''
      const { providerCheckoutRef, providerTransactionRef } = target ?? {}
      const reference = providerCheckoutRef ?? providerTransactionRef
      if (!merchantIdPattern.test(merchantAccountId) ||
          typeof reference !== 'string' || reference.length === 0 || Buffer.byteLength(reference) > 256 ||
          (providerCheckoutRef !== undefined && providerTransactionRef !== undefined)) {
        throw new CommerceError('invalid_request')
      }
      const scopedTarget = Object.freeze(typeof providerCheckoutRef === 'string'
        ? { merchantAccountId, providerCheckoutRef: reference }
        : { merchantAccountId, providerTransactionRef: reference })
      if (context.signal.aborted || !Number.isFinite(context.deadline) || Date.now() >= context.deadline) {
        throw new CommerceError('commerce_unavailable')
      }

      // Fetch holds no database connection. The store starts its own transaction
      // afterward and retains the owner-only, merchant-scoped ingress boundary.
      let result: Awaited<ReturnType<BillingReconciliationProvider['fetchVerifiedEvent']>>
      try {
        result = await provider.fetchVerifiedEvent(context, scopedTarget)
      } catch (error) {
        if (error instanceof ProtectedDomainError && !isInfrastructureFailure(error, context)) throw error
        throw new CommerceError('commerce_unavailable')
      }
      if (context.signal.aborted || Date.now() >= context.deadline) {
        throw new CommerceError('commerce_unavailable')
      }
      if (result?.status === 'provider_unavailable') return { status: result.status }
      if (result?.status !== 'verified' || !result.event?.eventFields) {
        throw new CommerceError('commerce_unavailable')
      }
      const { event } = result
      if (typeof event.merchantAccountId !== 'string' || event.merchantAccountId.toLowerCase() !== merchantAccountId ||
          (scopedTarget.providerCheckoutRef !== undefined &&
            (event.eventFields.eventType !== 'payment.captured' ||
              event.eventFields.providerCheckoutRef !== scopedTarget.providerCheckoutRef)) ||
          (scopedTarget.providerTransactionRef !== undefined &&
            event.providerTransactionRef !== scopedTarget.providerTransactionRef)) {
        throw new CommerceError('binding_conflict')
      }
      return recordingStore.recordVerifiedEvent(context, event)
    },
  }
}
