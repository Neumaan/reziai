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

// The authoritative continuation model for one checkout visit (§3.6). The visit is
// owned by the verified session, never by a mounted screen or controller; the
// controller owns exactly one continuation, which is live only while a recheck
// timer is armed or an automatic read is in flight. Two loss severities are
// explicit and must never silently swap:
//   visibility loss DISCARDS the automatic schedule — the §3.6 stop rule: stop,
//     then cancel; only manual reads remain, and a later response may schedule a
//     fresh recheck within the original visit budget. Observed by the mounted
//     screen (hide, pagehide, a response settling while hidden) AND by the auth
//     shell for the retained visit while the screen is unmounted during an
//     authentication revalidation — the observation never depends on the mounted
//     screen alone.
//   the revalidation unmount CONCEALS (cancel-only); the recreated controller
//     resumes the retained backoff cursor within the original deadlines.
// Transitions:
//
//   mount (visible)      idle → serving   (the eligible initial read, single-flight)
//                         concealed → scheduled (resume within the ORIGINAL deadlines)
//   visibility loss      any → discarded (stop + cancel: timer cleared, in-flight
//                         aborted, backoff dropped — no later show re-arms it)
//   timer fires          scheduled → serving (onFire) — or stopped at the natural
//                         cutoff (budget/quote/armed-deadline), which must notify the
//                         renderer because no response settles to re-render it
//   read settles          serving → scheduled (response re-arms, deadlines only
//                         tighten) or stopped (terminal/failure) — the state commit
//                         re-renders; a settlement of an aborted or replaced signal
//         releases nothing (signal identity is the only releaser's proof)
//   manual recheck       any → serving (manual): takes over the pending timer and
//                         any older request; never renews either deadline
//   replace session/     fresh idle visit; a stale generation or signal can never
//   account/generation   restart a request on the new visit
//
// Invariants: one continuation at most; manual reads have priority; deadlines are
// monotonic (startedAt+maxDuration only tightens, quote bounds are irreversible);
// terminal stops never restart; the reported status is the live continuation only.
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
  onContinuationChange?: () => void,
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
    if (!isLive(generation)) return
    // An aborted-but-unsettled request is not a live request: rapid visibility
    // restoration must be able to re-acquire the eligible initial read before the
    // canceled GET settles, or the visit is stranded in loading with no read at all.
    const serving = request !== undefined && !request.signal.aborted
    if (kind === 'automatic' && serving) return
    // A manual request takes over the pending schedule and any older request.
    // The automatic path cannot preempt a request already being served.
    clearTimer()
    visit.dueAt = undefined
    request?.abort()
    request = new AbortController()
    readKind = kind
    // Acquiring a read serves the visit: the controller is not suspended while a
    // read it owns is in flight (an automatic read is a live continuation).
    paused = false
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
      if (!isLive(generation)) {
        // The generation is gone: the continuation ends with it, and no response
        // will settle to re-render — the renderer must be told it ended.
        onContinuationChange?.()
        return
      }
      // A delayed callback must satisfy the original monotonic bounds as well as
      // the current wall clock. Observing a shorter quote bound is irreversible.
      const firedAt = clock.elapsed()
      const wallExpired = clock.now() >= expiresAt
      if (wallExpired) visit.quote = { expiresAt, stopAt: Math.min(quoteStopAt, firedAt) }
      if (wallExpired || firedAt >= quoteStopAt || firedAt >= visit.stopAt || dueAt >= cutoff) {
        stop()
        // Natural cutoff ends the continuation with no response settling and no
        // visibility event: without notifying the renderer the polling marker keeps
        // claiming active rechecks with no timer and no in-flight read.
        onContinuationChange?.()
        return
      }
      if (!request || request.signal.aborted) onFire(generation)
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
