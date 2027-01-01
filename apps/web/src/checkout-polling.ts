import type { CheckoutStatus, CheckoutStatusPolling } from '@resume-studio/api-contract/commerce'

// Topic 12.3 §3.6 (checkpoint 12.3.1, P1-1 remediation): the bounded automatic-recheck
// schedule of the checkout-status screen, extracted verbatim so its lifecycle is
// deterministically testable. Exactly one live timer exists at any moment: a response
// arriving while a previously scheduled recheck is still pending (manual recheck while
// an automatic timeout is pending, repeated manual rechecks, an automatic read racing a
// manual one) REPLACES the pending timer instead of adding a second one — two live
// timers would duplicate every scheduled read. A stale response (an old generation, a
// response after navigation/unmount) can never recreate or disturb the live schedule.
// The visit budget is request-scoped: it starts at the first response that supplies a
// polling projection, a later response can only shorten it, and no last-good schedule
// is retained after a stop.
export type PollingTimer = ReturnType<typeof setTimeout>

export type PollingClock = {
  now: () => number
  setTimer: (handler: () => void, delayMs: number) => PollingTimer
  clearTimer: (handle: PollingTimer) => void
}

const hostClock: PollingClock = {
  now: () => Date.now(),
  setTimer: (handler, delayMs) => setTimeout(handler, delayMs),
  clearTimer: (handle) => clearTimeout(handle),
}

export type CheckoutPollingState = {
  startedAt: number
  stopAt: number
  nextDelayMs: number
  timer: PollingTimer | null
  polling: CheckoutStatusPolling
}

export type CheckoutPollingController = {
  active(): boolean
  stop(): void
  schedule(generation: number, view: CheckoutStatus): void
}

export function createCheckoutPolling(
  onFire: (generation: number) => void,
  isLive: (generation: number) => boolean = () => true,
  clock: PollingClock = hostClock,
): CheckoutPollingController {
  let state: CheckoutPollingState | null = null

  function stop() {
    const current = state
    state = null
    if (current?.timer != null) clock.clearTimer(current.timer)
  }

  // §3.6 stop rules: the automatic recheck stops by the earliest of the original visit
  // budget, the latest response's tighter budget, quote expiry, terminal or no-checkout
  // response, unavailable policy/read, cancellation, navigation or visibility loss. A
  // response without a polling projection stops the schedule without impairing the
  // manual recheck.
  function schedule(generation: number, view: CheckoutStatus) {
    // A stale response never recreates a cancelled schedule nor disturbs the live one.
    if (!isLive(generation)) return
    if (view.status !== 'selected' || view.selection !== 'unresolved' || !view.polling) {
      stop()
      return
    }
    const now = clock.now()
    if (state == null) {
      state = {
        startedAt: now,
        stopAt: now + view.polling.maxDurationMs,
        nextDelayMs: view.polling.initialMs,
        timer: null,
        polling: view.polling,
      }
    } else {
      // A later response may shorten the visit budget; it cannot renew it.
      state.stopAt = Math.min(state.stopAt, state.startedAt + view.polling.maxDurationMs)
      state.polling = view.polling
    }
    const current = state
    // P1-1: exactly one live timer. Replacing any still-pending timer here is what
    // keeps manual rechecks, automatic reads and their overlap from scheduling two
    // concurrent rechecks.
    if (current.timer != null) clock.clearTimer(current.timer)
    current.timer = null
    if (Date.parse(view.expiresAt) <= now || current.stopAt <= now) {
      stop()
      return
    }
    const delay = Math.min(current.nextDelayMs, current.polling.maxDelayMs)
    current.nextDelayMs = Math.min(current.nextDelayMs * 2, current.polling.maxDelayMs)
    const handle = clock.setTimer(() => {
      // The handle has fired: release it so pending-timer bookkeeping stays truthful.
      clock.clearTimer(handle)
      if (current.timer === handle) current.timer = null
      if (state !== current) return
      if (!isLive(generation)) {
        stop()
        return
      }
      if (clock.now() >= current.stopAt) {
        stop()
        return
      }
      onFire(generation)
    }, delay)
    current.timer = handle
  }

  return {
    active: () => state != null,
    stop,
    schedule,
  }
}
