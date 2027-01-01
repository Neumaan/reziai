import type { CheckoutStatus } from '@resume-studio/api-contract/commerce'

export type PollingTimer = ReturnType<typeof setTimeout>

export type PollingClock = {
  now: () => number
  elapsed: () => number
  setTimer: (handler: () => void, delayMs: number) => PollingTimer
  clearTimer: (handle: PollingTimer) => void
}

const hostClock: PollingClock = {
  now: () => Date.now(),
  elapsed: () => performance.now(),
  setTimer: (handler, delayMs) => setTimeout(handler, delayMs),
  clearTimer: (handle) => clearTimeout(handle),
}

type ReadKind = 'automatic' | 'manual'

export type CheckoutPollingController = {
  active(): boolean
  stop(): void
  cancel(): void
  schedule(generation: number, view: CheckoutStatus): void
  beginRead(generation: number, kind: ReadKind): AbortSignal | undefined
  finishRead(signal: AbortSignal): boolean
}

export function createCheckoutPolling(
  onFire: (generation: number) => void,
  isLive: (generation: number) => boolean = () => true,
  clock: PollingClock = hostClock,
): CheckoutPollingController {
  // A controller lasts for one visit. Stopping its schedule discards the current
  // backoff but must not reset the original visit budget or a tighter deadline.
  let startedAt: number | undefined
  let stopAt = Infinity
  let quote: { expiresAt: number; stopAt: number } | undefined
  let nextDelayMs: number | undefined
  let timer: PollingTimer | undefined
  let request: AbortController | undefined

  function clearTimer() {
    if (timer !== undefined) clock.clearTimer(timer)
    timer = undefined
  }

  function stop() {
    clearTimer()
    nextDelayMs = undefined
  }

  function cancel() {
    stop()
    request?.abort()
  }

  function beginRead(generation: number, kind: ReadKind) {
    if (!isLive(generation) || (kind === 'automatic' && request)) return
    // A manual request takes over the pending schedule and any older request.
    // The automatic path cannot preempt a request already being served.
    clearTimer()
    request?.abort()
    request = new AbortController()
    return request.signal
  }

  function finishRead(signal: AbortSignal) {
    if (request?.signal !== signal) return false
    request = undefined
    return true
  }

  function schedule(generation: number, view: CheckoutStatus) {
    if (!isLive(generation)) return
    if (view.status !== 'selected' || view.selection !== 'unresolved' || !view.polling) {
      stop()
      return
    }
    const elapsed = clock.elapsed()
    const expiresAt = Date.parse(view.expiresAt)
    startedAt ??= elapsed
    stopAt = Math.min(stopAt, startedAt + view.polling.maxDurationMs)
    const observedQuoteStopAt = elapsed + (expiresAt - clock.now())
    // A fresh response for the same quote can tighten its elapsed-time bound.
    // Manual refresh and visibility cancellation do not discard that bound.
    const quoteStopAt = quote?.expiresAt === expiresAt
      ? Math.min(quote.stopAt, observedQuoteStopAt)
      : observedQuoteStopAt
    quote = { expiresAt, stopAt: quoteStopAt }
    const remaining = Math.min(stopAt, quoteStopAt) - elapsed
    if (remaining <= 0) {
      stop()
      return
    }

    const delay = Math.min(nextDelayMs ?? view.polling.initialMs, view.polling.maxDelayMs)
    nextDelayMs = Math.min(delay * 2, view.polling.maxDelayMs)
    clearTimer()
    const handle = clock.setTimer(() => {
      if (timer !== handle) return
      clock.clearTimer(handle)
      timer = undefined
      // The timer can run late. An expiry wake only stops the schedule, even if
      // wall time moved back since it was armed.
      if (!isLive(generation)) {
        stop()
        return
      }
      const firedAt = clock.elapsed()
      const wallExpired = clock.now() >= expiresAt
      if (wallExpired) quote = { expiresAt, stopAt: Math.min(quoteStopAt, firedAt) }
      if (wallExpired || firedAt >= quoteStopAt || firedAt >= stopAt || delay >= remaining) {
        stop()
        return
      }
      if (!request) onFire(generation)
    }, Math.min(delay, remaining))
    timer = handle
  }

  return {
    active: () => nextDelayMs !== undefined,
    stop,
    cancel,
    schedule,
    beginRead,
    finishRead,
  }
}
