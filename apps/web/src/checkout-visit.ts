import type { CheckoutStatus } from '@resume-studio/api-contract/commerce'
import { createCheckoutPollingVisit } from './checkout-polling.ts'
import type { CheckoutPollingController, CheckoutPollingVisit } from './checkout-polling.ts'

export type LoadState =
  | { kind: 'loading' }
  | { kind: 'view'; view: CheckoutStatus }
  | { kind: 'rate_limited'; retryAfterSeconds?: string }
  | { kind: 'unavailable' }
  | { kind: 'error' }
  | { kind: 'signed_out' }

// One bounded in-memory visit belongs to the verified session/account, not to a
// mounted screen or a single polling controller. Same-session authentication
// revalidation may recreate the controller and screen while retaining the
// original deadlines, visit budget and terminal automatic-polling stop state.
export type CheckoutVisit = {
  sessionId: string
  accountId: string
  polling: CheckoutPollingVisit
  state?: LoadState
}

export function createCheckoutVisit(sessionId: string, accountId: string): CheckoutVisit {
  return {
    sessionId,
    accountId,
    polling: createCheckoutPollingVisit(),
  }
}

export function checkoutVisitFor(
  previous: CheckoutVisit | undefined,
  sessionId: string,
  accountId: string,
): CheckoutVisit {
  return previous && previous.sessionId === sessionId && previous.accountId === accountId
    ? previous
    : createCheckoutVisit(sessionId, accountId)
}

// The single reconcile decision for a mounted visit (P1/P2): hidden suspends every
// continuation without discarding the eligible initial read; visible restores a live
// schedule within its original deadlines, starts the eligible initial read when no
// read has ever completed, and leaves failure states to their approved recovery
// controls. A terminal stop stays stopped, and repeated reconcile events cannot
// duplicate the initial read (the read guard rejects a second in-flight request).
export function restoreCheckoutVisit(
  polling: CheckoutPollingController,
  generation: number,
  visit: CheckoutVisit,
  visible: boolean,
): 'suspend' | 'resume' | 'load' | 'none' {
  if (!visible) {
    polling.cancel()
    return 'suspend'
  }
  if (visit.state?.kind === 'view') {
    polling.resume(generation)
    return 'resume'
  }
  if (visit.state === undefined) return 'load'
  return 'none'
}
