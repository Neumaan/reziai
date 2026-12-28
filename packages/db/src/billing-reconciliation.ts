import { CommerceError, type CommerceStore, type VerifiedBillingEventReceipt } from './commerce.ts'
import { isInfrastructureFailure, ProtectedDomainError, type IdentityContext } from './identity.ts'

export type BillingReconciliationTarget = { merchantAccountId: string } & (
  | { providerCheckoutRef: string; providerTransactionRef?: never }
  | { providerCheckoutRef?: never; providerTransactionRef: string }
)

type VerifiedEvent = Parameters<CommerceStore['recordVerifiedEvent']>[1]
type ProviderUnavailable = { status: 'provider_unavailable' }
const merchantIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

// Only the trusted, provider-verifying composition root may supply this dependency.
// Topic 6.6 ships no implementation of provider verification.
export type BillingReconciliationProvider = {
  fetchVerifiedEvent(
    context: IdentityContext,
    target: Readonly<BillingReconciliationTarget>,
  ): Promise<ProviderUnavailable | { status: 'verified'; event: VerifiedEvent }>
}

export function createBillingReconciliation(
  store: Pick<CommerceStore,
    'environment' | 'readBillingObligations' | 'readLedgerComparison' | 'recordVerifiedEvent' | 'settleVerifiedEvent'>,
  provider?: BillingReconciliationProvider,
) {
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

    async fetchAndRecord(
      context: IdentityContext,
      target: BillingReconciliationTarget,
    ): Promise<ProviderUnavailable | VerifiedBillingEventReceipt> {
      if (!provider || (store.environment !== 'test' && store.environment !== 'development')) {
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
      return store.recordVerifiedEvent(context, event)
    },
  }
}
