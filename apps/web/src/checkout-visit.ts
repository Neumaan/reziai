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

// On mount, a retained view is restored without an automatic GET and any live
// poll resumes under its original deadlines; a terminal or expired stop stays
// stopped. Only a visit with no retained state starts the initial automatic GET.
export function restoreCheckoutVisit(
  polling: CheckoutPollingController,
  generation: number,
  visit: CheckoutVisit,
): 'resume' | 'load' | 'none' {
  if (visit.state?.kind === 'view') {
    polling.resume(generation)
    return 'resume'
  }
  if (visit.state === undefined) return 'load'
  return 'none'
}
