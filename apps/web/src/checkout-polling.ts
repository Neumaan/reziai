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

// The visit state is owned by the verified session, not by a mounted screen or
// controller. Controller recreation during same-session authentication
// revalidation therefore preserves the original monotonic deadlines, quote
// bounds, backoff and terminal automatic-polling stop state.
export type CheckoutPollingVisit = {
  startedAt?: number
  stopAt: number
  quote?: { expiresAt: number; stopAt: number }
  nextDelayMs?: number
  dueAt?: number
  stopped: boolean
}

export function createCheckoutPollingVisit(): CheckoutPollingVisit {
  return { stopAt: Infinity, stopped: false }
}

export type CheckoutPollingController = {
  active(): boolean
  stop(): void
  cancel(): void
  resume(generation: number): boolean
  schedule(generation: number, view: CheckoutStatus): void
  beginRead(generation: number, kind: ReadKind): AbortSignal | undefined
  finishRead(signal: AbortSignal): boolean
}

export function createCheckoutPolling(
  onFire: (generation: number) => void,
  isLive: (generation: number) => boolean = () => true,
  clock: PollingClock = hostClock,
  visit: CheckoutPollingVisit = createCheckoutPollingVisit(),
): CheckoutPollingController {
  let timer: PollingTimer | undefined
  let request: AbortController | undefined
  let readKind: ReadKind | undefined
  let paused = false

  function clearTimer() {
    if (timer !== undefined) clock.clearTimer(timer)
    timer = undefined
  }

  function stop() {
    clearTimer()
    visit.nextDelayMs = undefined
    visit.dueAt = undefined
    visit.stopped = true
  }

  function cancel() {
    clearTimer()
    paused = true
    if (visit.quote) observeQuote(visit.quote.expiresAt)
    request?.abort()
  }

  function beginRead(generation: number, kind: ReadKind) {
    if (!isLive(generation) || (kind === 'automatic' && request)) return
    // A manual request takes over the pending schedule and any older request.
    // The automatic path cannot preempt a request already being served.
    clearTimer()
    visit.dueAt = undefined
    request?.abort()
    request = new AbortController()
    readKind = kind
    return request.signal
  }

  function finishRead(signal: AbortSignal) {
    if (request?.signal !== signal) return false
    request = undefined
    readKind = undefined
    return true
  }

  function observeQuote(expiresAt: number) {
    const elapsed = clock.elapsed()
    const wallRemaining = expiresAt - clock.now()
    const observed = elapsed + wallRemaining
    const stopAt = visit.quote?.expiresAt === expiresAt
      ? Math.min(visit.quote.stopAt, observed)
      : observed
    visit.quote = { expiresAt, stopAt }
    return { elapsed, quoteStopAt: stopAt }
  }

  function arm(generation: number) {
    const dueAt = visit.dueAt
    const quote = visit.quote
    if (!isLive(generation) || visit.stopped || dueAt === undefined || !quote) return false
    const { expiresAt } = quote
    const { elapsed, quoteStopAt } = observeQuote(expiresAt)
    const cutoff = Math.min(visit.stopAt, quoteStopAt)
    if (elapsed >= cutoff) {
      stop()
      return false
    }

    clearTimer()
    paused = false
    const handle = clock.setTimer(() => {
      if (timer !== handle) return
      clock.clearTimer(handle)
      timer = undefined
      visit.dueAt = undefined
      if (!isLive(generation)) return
      // A delayed callback must satisfy the original monotonic bounds as well as
      // the current wall clock. Observing a shorter quote bound is irreversible.
      const firedAt = clock.elapsed()
      const wallExpired = clock.now() >= expiresAt
      if (wallExpired) visit.quote = { expiresAt, stopAt: Math.min(quoteStopAt, firedAt) }
      if (wallExpired || firedAt >= quoteStopAt || firedAt >= visit.stopAt || dueAt >= cutoff) {
        stop()
        return
      }
      if (!request) onFire(generation)
    }, Math.max(0, Math.min(dueAt, cutoff) - elapsed))
    timer = handle
    return true
  }

  function schedule(generation: number, view: CheckoutStatus) {
    if (!isLive(generation)) return
    if (view.status !== 'selected' || view.selection !== 'unresolved') {
      stop()
      return
    }
    const expiresAt = Date.parse(view.expiresAt)
    const { elapsed } = observeQuote(expiresAt)
    const polling = view.polling
    if (!polling) {
      stop()
      return
    }
    visit.startedAt ??= elapsed
    visit.stopAt = Math.min(visit.stopAt, visit.startedAt + polling.maxDurationMs)
    visit.stopped = false
    const delay = Math.min(visit.nextDelayMs ?? polling.initialMs, polling.maxDelayMs)
    visit.nextDelayMs = Math.min(delay * 2, polling.maxDelayMs)
    visit.dueAt = elapsed + delay
    arm(generation)
  }

  function resume(generation: number) {
    if (visit.quote) observeQuote(visit.quote.expiresAt)
    // P2: an interrupted in-flight automatic read left no pending timer. Restore the
    // continuation at the retained backoff cursor; arm() still bounds the recheck by
    // the original visit and quote deadlines, so this can never renew either budget.
    if (visit.dueAt === undefined && visit.nextDelayMs !== undefined && !visit.stopped) {
      visit.dueAt = clock.elapsed() + visit.nextDelayMs
    }
    return arm(generation)
  }

  return {
    // P2: a live automatic continuation exists only while a timer is armed or an
    // automatic read is in flight. The retained backoff cursor alone is not a
    // continuation, so the UI can never claim active rechecks with nothing running.
    active: () => !paused && !visit.stopped && (timer !== undefined || readKind === 'automatic'),
    stop,
    cancel,
    resume,
    schedule,
    beginRead,
    finishRead,
  }
}
