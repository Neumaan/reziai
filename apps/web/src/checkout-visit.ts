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

// The §3.6 visibility-loss stop rule applied to a retained visit while no checkout
// screen is mounted to reconcile it: the authentication-revalidation window (the
// screen is unmounted, its visibility listener gone), a transient access failure,
// or the shell-level observation while the screen happens to be mounted (idempotent
// with the mounted screen's discard through restoreCheckoutVisit). No controller
// exists in that window, so the discard marks the visit's schedule state directly:
// stopped, no retained backoff cursor, no pending due time. A later visibility
// restoration cannot erase the recorded discard; a manual recheck's response may
// still schedule a fresh recheck within the original visit budget (schedule resets
// the stop). The eligible initial read is unaffected — beginRead never consults the
// stopped mark.
export function discardCheckoutVisitSchedule(visit: CheckoutVisit): void {
  visit.polling.stopped = true
  visit.polling.dueAt = undefined
  visit.polling.nextDelayMs = undefined
}

// The single reconcile decision for a mounted visit (P1/P2). Two severities are
// explicit and must never silently swap:
//   visibility loss (hidden at mount, visibilitychange→hidden, pagehide, a response
//     settling while hidden) DISCARDS the automatic schedule — the approved §3.6
//     stop rule: the timer is cleared, an in-flight read is aborted and the retained
//     backoff is dropped. Only manual rechecks remain, and a later response may
//     still schedule a fresh recheck within the original visit budget.
//   the revalidation unmount CONCEALS (cancel-only) — the controller is recreated
//     over the same visit and a visible restore re-arms the retained schedule only
//   within its original deadlines.
// Visible restore also starts the eligible initial read when no read has completed,
// and leaves failure states to their approved recovery controls. A terminal stop
// stays stopped, and repeated reconcile events cannot duplicate the initial read
// (the read guard rejects a second in-flight request).
export function restoreCheckoutVisit(
  polling: CheckoutPollingController,
  generation: number,
  visit: CheckoutVisit,
  visible: boolean,
): 'discard' | 'resume' | 'load' | 'none' {
  if (!visible) {
    // The approved visibility-loss stop rule: discard, not conceal — a later show
    // restores no automatic schedule (unlike the revalidation unmount's concealment).
    polling.stop()
    polling.cancel()
    return 'discard'
  }
  if (visit.state?.kind === 'view') {
    polling.resume(generation)
    return 'resume'
  }
  if (visit.state === undefined) return 'load'
  return 'none'
}
