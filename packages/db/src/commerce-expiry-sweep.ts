import { CommerceError } from './commerce.ts'
import type { CommerceStore, ExpirySweepCursor, ExpiredCheckoutCandidate } from './commerce.ts'
import type { IdentityContext } from './identity.ts'

// Topic 12.3 §2.7 (checkpoint 12.3.2): the bounded expiry pass owned by the
// ordinary-commerce reconciliation composition. The Fastify commerce runtime starts it
// after the sixth-pool readiness check and stops it with that runtime; it runs wherever
// this slice admits checkouts, including with no verifier configured, and is independent
// of the provider-enabled obligations branch.
//
// Composition (§2.7): selection and every candidate transition are separate, short,
// deadline-bounded transactions on the existing commerce pool — each store method owns
// its transaction, so a pass never overlaps its own commands and keeps aggregate
// concurrency within the existing deployment and pool budget. The scan is never
// authority: only the guarded `record_dispatch_transition('not_dispatched')` command
// resolves a checkout, with the existing #2/#7 locking, fresh database time and
// committed phase.

// The code-enforced safety limits (§3.6): they cannot be raised by a publication.
export const EXPIRY_SWEEP_MIN_INTERVAL_MS = 10_000
export const EXPIRY_SWEEP_MAX_INTERVAL_MS = 60_000
export const EXPIRY_SWEEP_MAX_CANDIDATES = 25
const EXPIRY_SWEEP_COMMAND_DEADLINE_MS = 10_000

export type ExpirySweepPolicy = { intervalMs: number; batchSize: number }

export type ExpirySweepPassResult = {
  /** Whether the pass ran on the effective typed policy or the bounded fallback. */
  mode: 'policy' | 'fallback'
  /** The candidates the bounded selector returned (never above the 25-row code cap). */
  selected: number
  /** The candidates this pass attempted (the cursor advanced past each of them). */
  attempted: number
  /** Candidates resolved to the committed unfulfilled state. */
  unfulfilled: number
  /** Typed transition denials that retained the existing evidence untouched. */
  denied: number
  /** Bounded failures (timeout, rollback, unconfirmed result): revisited after the wrap. */
  failed: number
  /** Whether the pass reached the end of the queue and wrapped its cursor. */
  wrapped: boolean
}

export type ExpirySweepOptions = {
  /**
   * The effective typed policy reader (the published runtime's isolated
   * `commerce.checkoutExpirySweep` slice). Undefined, an invalid value or a throw means
   * the degraded fallback: never infer a schedule from an unverified policy result.
   */
  readPolicy: () => Promise<ExpirySweepPolicy | undefined> | ExpirySweepPolicy | undefined
  /**
   * The validated database deployment poll interval. The degraded cadence is
   * `max(10_000, outboxPollIntervalMs)` with one candidate per pass (§3.6).
   */
  fallbackIntervalMs: number
  /** Redacted operational signal for the degraded mode: counts and mode only. */
  report?: (event: { type: 'commerce.expiry-sweep'; mode: 'policy' | 'fallback'; detail: string }) => void
  /** The established typed per-command deadline (default 10,000 ms). */
  commandDeadlineMs?: number
  /** Fresh per-command identity context; the pass-bound abort is composed in. */
  context?: (deadlineMs: number, signal: AbortSignal) => IdentityContext
}

const defaultContext = (deadlineMs: number, signal: AbortSignal): IdentityContext =>
  ({ deadline: Date.now() + deadlineMs, signal })

function clampInterval(intervalMs: unknown): number | undefined {
  return typeof intervalMs === 'number' && Number.isInteger(intervalMs)
    && intervalMs >= EXPIRY_SWEEP_MIN_INTERVAL_MS && intervalMs <= EXPIRY_SWEEP_MAX_INTERVAL_MS
    ? intervalMs : undefined
}

function clampBatch(batchSize: unknown): number | undefined {
  return typeof batchSize === 'number' && Number.isInteger(batchSize)
    && batchSize >= 1 && batchSize <= EXPIRY_SWEEP_MAX_CANDIDATES
    ? batchSize : undefined
}

export function createExpirySweep(store: Pick<CommerceStore,
  'readExpiredUndispatchedCheckouts' | 'recordDispatchTransition'
>, options: ExpirySweepOptions) {
  if (!Number.isInteger(options.fallbackIntervalMs) || options.fallbackIntervalMs < 1) {
    throw new Error('Invalid expiry sweep fallback interval')
  }
  const commandDeadlineMs = options.commandDeadlineMs ?? EXPIRY_SWEEP_COMMAND_DEADLINE_MS
  if (!Number.isInteger(commandDeadlineMs) || commandDeadlineMs < 1_000) {
    throw new Error('Invalid expiry sweep command deadline')
  }
  const context = options.context ?? defaultContext
  // §3.6: the degraded cadence is max(10,000, outboxPollIntervalMs) on the validated
  // deployment setting - a fast test poll interval never shortens the 10-second floor.
  const fallbackIntervalMs = Math.max(EXPIRY_SWEEP_MIN_INTERVAL_MS, options.fallbackIntervalMs)

  // One transient per-process cursor (§2.7): advanced past every attempted row, even
  // after a bounded failure, and wrapped after the end so failed rows are revisited.
  let cursor: ExpirySweepCursor = null
  let started = false
  let stopped = false
  let inFlightPass: Promise<ExpirySweepPassResult> | undefined
  let passAbort: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  async function readPolicy(): Promise<{ policy: ExpirySweepPolicy; mode: 'policy' | 'fallback' }> {
    try {
      const raw = await options.readPolicy()
      const intervalMs = clampInterval((raw as ExpirySweepPolicy | undefined)?.intervalMs)
      const batchSize = clampBatch((raw as ExpirySweepPolicy | undefined)?.batchSize)
      if (intervalMs !== undefined && batchSize !== undefined) {
        return { policy: { intervalMs, batchSize }, mode: 'policy' }
      }
    } catch {
      // An unverified or failed policy read never infers a schedule: the bounded
      // fallback below is the only degraded path.
    }
    options.report?.({ type: 'commerce.expiry-sweep', mode: 'fallback',
      detail: 'effective expiry sweep policy unavailable; bounded fallback cadence in force' })
    return { policy: { intervalMs: fallbackIntervalMs, batchSize: 1 }, mode: 'fallback' }
  }

  function nextCommandDeadline(passDeadlineAt: number): number {
    // The established typed database deadline, bounded by the earliest remaining tick.
    const remaining = passDeadlineAt - Date.now()
    return Math.max(1_000, Math.min(commandDeadlineMs, remaining))
  }

  // One bounded pass. The read transaction completes before the candidate loop; each
  // candidate is a separate guarded transition command. Only allowlisted counts and
  // outcome names are observed — no buyer, provider or payment fields.
  async function runPass(policy: ExpirySweepPolicy, mode: 'policy' | 'fallback',
    passDeadlineAt: number): Promise<ExpirySweepPassResult> {
    const abort = new AbortController()
    passAbort = abort
    const summary: ExpirySweepPassResult = {
      mode, selected: 0, attempted: 0, unfulfilled: 0, denied: 0, failed: 0, wrapped: false,
    }
    try {
      const candidates: ExpiredCheckoutCandidate[] = await store.readExpiredUndispatchedCheckouts(
        context(nextCommandDeadline(passDeadlineAt), abort.signal), cursor,
        Math.min(policy.batchSize, EXPIRY_SWEEP_MAX_CANDIDATES))
      summary.selected = candidates.length
      for (const candidate of candidates) {
        try {
          const transition = await store.recordDispatchTransition(
            context(nextCommandDeadline(passDeadlineAt), abort.signal), {
              checkoutId: candidate.checkoutId, targetState: 'not_dispatched', providerCheckoutRef: null,
            })
          // The allowlisted outcomes: the committed expiry resolution and the typed
          // denials that retain existing evidence (§2.7).
          if (transition.status === 'unfulfilled') summary.unfulfilled++
          else if (transition.status === 'checkout_unresolved' || transition.status === 'provider_unavailable'
            || transition.status === 'duplicate' || transition.status === 'recorded') summary.denied++
          else summary.failed++
        } catch (error) {
          // A typed denial, timeout, rollback or unconfirmed result: the row stays as
          // committed and is revisited after the wrap through the same idempotent
          // transition. The cursor still advances past the attempted row.
          if (error instanceof CommerceError) summary.denied++
          else summary.failed++
        }
        summary.attempted++
        cursor = { afterExpiresAt: candidate.expiresAt, afterCheckoutId: candidate.checkoutId }
      }
      if (candidates.length < policy.batchSize) {
        cursor = null
        summary.wrapped = true
      }
    } finally {
      if (passAbort === abort) passAbort = undefined
    }
    return summary
  }

  // One wake: skip while a pass is in flight, read the effective policy fresh, run one
  // bounded pass. A wake never throws: transient failures are monitored here and retried
  // on subsequent ticks (§2.7 Readiness).
  async function wake(): Promise<ExpirySweepPassResult | undefined> {
    if (stopped || inFlightPass) return undefined
    const { policy, mode } = await readPolicy()
    const passDeadlineAt = Date.now() + policy.intervalMs
    inFlightPass = runPass(policy, mode, passDeadlineAt)
    try {
      return await inFlightPass
    } catch {
      // The database or store could not perform the scoped read: leave rows pending
      // and resume on a later wake or restart (§3.6).
      options.report?.({ type: 'commerce.expiry-sweep', mode,
        detail: 'expiry pass failed before completion; rows remain pending' })
      return undefined
    } finally {
      inFlightPass = undefined
    }
  }

  function schedule(): void {
    if (stopped) return
    void readPolicy().then(({ policy }) => {
      if (stopped) return
      timer = setTimeout(() => {
        timer = undefined
        void wake().then(schedule, schedule)
      }, policy.intervalMs)
      timer.unref()
    }, () => {
      if (stopped) return
      timer = setTimeout(() => {
        timer = undefined
        void wake().then(schedule, schedule)
      }, fallbackIntervalMs)
      timer.unref()
    })
  }

  function start(): void {
    if (started) throw new Error('Expiry sweep already started')
    if (stopped) throw new Error('Expiry sweep already stopped')
    started = true
    // Run at startup, then on the effective typed cadence (§2.7 Schedule and limits).
    void wake().then(schedule, schedule)
  }

  async function stop(): Promise<void> {
    stopped = true
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    // Cancel outstanding work and await confirmed cleanup.
    passAbort?.abort()
    while (inFlightPass) {
      await inFlightPass.catch(() => undefined)
    }
  }

  return {
    start,
    stop,
    wake,
    /** The transient per-process cursor (test observation only). */
    readCursor: () => cursor,
  }
}

export type ExpirySweep = ReturnType<typeof createExpirySweep>
