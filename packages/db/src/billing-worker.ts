import { CommerceError } from './commerce.ts'
import type {
  BillingDeliveryCompletion, BillingDeliveryFailure, ClaimedBillingCommand, ClaimedBillingEvent,
  ClaimedBillingWork, CommerceStore, VerifiedDisputeStateResult, VerifiedRefundStateResult,
  VerifiedSettlementResult,
} from './commerce.ts'
import type { IdentityContext } from './identity.ts'

// Topic 6.6 §5 checkpoint 6.6.2 + the approved §3.1 amendment: the billing lease worker
// on the sixth commerce pool. Composition rule (§3.1): claim, lookup, application and
// completion or failure run as separate, short, deadline-bounded transactions on the
// existing commerce pool at READ COMMITTED — each store method owns its transaction, so
// the worker releases the connection between operations and never overlaps them on a
// size-one pool.
//
// The worker holds no provider I/O and no restoration authority: it maps the restricted
// claimed-receipt lookup to the matching application entry point, then completes, fails
// or defers delivery exactly per the approved contracts. A committed `authority_unavailable`
// for `dispute.won` is the durable won-dispute deferral — the worker issues neither
// completion nor failure, and the released lease means no further attempt is spent while
// the Topic 13.1 restoration authority is unavailable.

export type BillingWorkerItemResult = {
  webhookEventId: string
  attempt: number
  status: 'completed' | 'retrying' | 'dead' | 'deferred' | 'skipped'
  /** The terminal disposition, lookup outcome, delivery status or typed error that produced this result. */
  reason?: string
  /** The command class the lookup identified (telemetry only — no payload fields). */
  commandType?: ClaimedBillingCommand['type']
}

export type BillingWorkerBatchResult = {
  claimed: number
  completed: number
  retrying: number
  dead: number
  deferred: number
  skipped: number
  results: BillingWorkerItemResult[]
}

export type BillingWorkerOptions = {
  /** Fresh per-operation identity context (deadline + abort signal). */
  context?: () => IdentityContext
  /** Claim batch size, 1–100 (default 10). */
  batchLimit?: number
}

const defaultContext = (): IdentityContext => ({ deadline: Date.now() + 10_000, signal: AbortSignal.timeout(10_000) })

export function createBillingWorker(store: Pick<CommerceStore,
  | 'environment'
  | 'claimBillingOutbox'
  | 'readClaimedBillingEvent'
  | 'settleVerifiedEvent'
  | 'applyVerifiedRefundState'
  | 'applyVerifiedDisputeState'
  | 'completeBillingOutbox'
  | 'failBillingOutbox'
>, options: BillingWorkerOptions = {}) {
  const batchLimit = options.batchLimit ?? 10
  if (!Number.isInteger(batchLimit) || batchLimit < 1 || batchLimit > 100) {
    throw new Error('Invalid billing worker batch limit')
  }
  const context = options.context ?? defaultContext

  async function completeItem(work: ClaimedBillingWork, reason?: string): Promise<BillingWorkerItemResult> {
    const completed: BillingDeliveryCompletion = await store.completeBillingOutbox(context(), work.webhookEventId, work.attempt)
    if (completed.status === 'delivered') {
      return { webhookEventId: work.webhookEventId, attempt: work.attempt, status: 'completed', reason }
    }
    // not_ready (application witness not durably committed) and lost (fence gone) both
    // leave the row untouched: the lease expires or the next claim self-heals through the
    // terminal lookup path.
    return { webhookEventId: work.webhookEventId, attempt: work.attempt, status: 'skipped', reason: completed.status }
  }

  async function failItem(work: ClaimedBillingWork, reason?: string): Promise<BillingWorkerItemResult> {
    const failed: BillingDeliveryFailure = await store.failBillingOutbox(context(), work.webhookEventId, work.attempt)
    if (failed.status === 'lost') {
      return { webhookEventId: work.webhookEventId, attempt: work.attempt, status: 'skipped', reason: 'lost' }
    }
    return { webhookEventId: work.webhookEventId, attempt: work.attempt, status: failed.status, reason }
  }

  // After a committed application: terminal dispositions complete the delivery;
  // checkout_unresolved keeps the obligation open under bounded retries; the
  // won-dispute authority_unavailable deferral releases the lease without completion,
  // failure or any further attempt.
  async function finishApplication(
    work: ClaimedBillingWork,
    result: VerifiedSettlementResult | VerifiedRefundStateResult | VerifiedDisputeStateResult,
    wonDispute: boolean,
  ): Promise<BillingWorkerItemResult> {
    if (result.status === 'authority_unavailable') {
      if (wonDispute) {
        return { webhookEventId: work.webhookEventId, attempt: work.attempt, status: 'deferred' }
      }
      return failItem(work, 'authority_unavailable')
    }
    if (result.status === 'checkout_unresolved') {
      return failItem(work, 'checkout_unresolved')
    }
    return completeItem(work, result.status)
  }

  async function applyCommand(work: ClaimedBillingWork, command: ClaimedBillingCommand): Promise<BillingWorkerItemResult> {
    switch (command.type) {
      case 'payment.captured': {
        const result = await store.settleVerifiedEvent(context(), {
          merchantAccountId: command.merchantAccountId,
          providerEventId: command.providerEventId,
          expectedPaymentId: null,
          deliveryAttempt: work.attempt,
        })
        return finishApplication(work, result, false)
      }
      case 'payment.refunded': {
        // The stored cumulative total is passed through losslessly as canonical
        // decimal text — never converted through a JavaScript Number (§3.1).
        const result = await store.applyVerifiedRefundState(context(), {
          merchantAccountId: command.merchantAccountId,
          providerEventId: command.providerEventId,
          refundAmountMinor: command.refundAmountMinor,
          currency: command.refundCurrency,
          providerUpdatedAt: command.providerUpdatedAt,
          caseRef: command.caseRef,
          deliveryAttempt: work.attempt,
        })
        return finishApplication(work, result, false)
      }
      case 'dispute.opened':
      case 'dispute.lost': {
        const result = await store.applyVerifiedDisputeState(context(), {
          merchantAccountId: command.merchantAccountId,
          providerEventId: command.providerEventId,
          disputeOutcome: command.type === 'dispute.opened' ? 'opened' : 'lost',
          providerUpdatedAt: command.providerUpdatedAt,
          caseRef: command.caseRef,
          deliveryAttempt: work.attempt,
        })
        return finishApplication(work, result, false)
      }
      case 'dispute.won': {
        const result = await store.applyVerifiedDisputeState(context(), {
          merchantAccountId: command.merchantAccountId,
          providerEventId: command.providerEventId,
          disputeOutcome: 'won',
          providerUpdatedAt: command.providerUpdatedAt,
          caseRef: command.caseRef,
          deliveryAttempt: work.attempt,
        })
        return finishApplication(work, result, true)
      }
    }
  }

  async function processClaimed(work: ClaimedBillingWork): Promise<BillingWorkerItemResult> {
    try {
      const lookup: ClaimedBillingEvent = await store.readClaimedBillingEvent(
        context(), work.webhookEventId, work.attempt)
      switch (lookup.outcome) {
        case 'ready':
          return await applyCommand(work, lookup.command)
        case 'terminal':
          // Recovery: the application committed in a different top-level transaction
          // (a crashed worker's claim); complete with zero repeated financial effects.
          return await completeItem(work, lookup.terminalDisposition)
        case 'retry_required':
          // An earlier retryable application recorded the current fence: schedule the
          // next bounded attempt or dead-letter the exhausted item.
          return await failItem(work, 'retry_required')
        case 'authority_unavailable':
          // Malformed stored facts, an unknown event class or a recorded application
          // attempt beyond the current fence: bounded retries terminate it and the
          // obligation surface carries the reason.
          return await failItem(work, 'authority_unavailable')
        case 'lost':
        case 'not_ready':
        case 'not_found':
        case 'invalid_request':
          // No state change: the lease expires and the next claim re-evaluates.
          return { webhookEventId: work.webhookEventId, attempt: work.attempt,
            status: 'skipped', reason: lookup.outcome }
      }
    } catch (error) {
      if (error instanceof CommerceError) {
        if (error.status === 'lost') {
          return { webhookEventId: work.webhookEventId, attempt: work.attempt, status: 'skipped', reason: 'lost' }
        }
        if (error.status === 'authority_unavailable') {
          // Authority absence must not consume the remaining retry budget (the §3.1
          // deferral principle); the lease expiry re-evaluates with fresh state.
          return { webhookEventId: work.webhookEventId, attempt: work.attempt,
            status: 'skipped', reason: 'authority_unavailable' }
        }
        // A typed denial with no committed application: schedule the bounded retry —
        // a later terminal lookup self-heals any misclassified committed receipt.
        return await failItem(work, error.status)
      }
      throw error
    }
  }

  /** Process one claimed batch through the full claim → lookup → application → disposition cycle. */
  async function processBatch(): Promise<BillingWorkerBatchResult> {
    const claimed = await store.claimBillingOutbox(context(), batchLimit)
    const results: BillingWorkerItemResult[] = []
    for (const work of claimed) {
      results.push(await processClaimed(work))
    }
    const summary = { claimed: claimed.length, completed: 0, retrying: 0, dead: 0, deferred: 0, skipped: 0 }
    for (const result of results) summary[result.status]++
    return { ...summary, results }
  }

  return { environment: store.environment, batchLimit, processBatch }
}

export type BillingWorker = ReturnType<typeof createBillingWorker>
