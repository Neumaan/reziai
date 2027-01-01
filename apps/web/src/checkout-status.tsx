import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { checkoutStatus } from '@resume-studio/api-contract/commerce'
import type { CheckoutStatus, CheckoutStatusPolling } from '@resume-studio/api-contract/commerce'
import { routes } from '@resume-studio/config/routes'
import { accountLink, Notice } from './auth-frame.tsx'

// Topic 12.3 §6 / §1.1 (checkpoint 12.3.1): the buyer-facing checkout-status screen.
//
// D9 NOTE: every heading, description, button and navigation label below is proposed
// buyer-facing copy pending explicit product-owner and legal approval (docs/v1.0/255-D9-COPY-INVENTORY.md).
// The truthful content follows Topic 12.3 §1.1 exactly: uncertainty is never payment
// failure, no message infers a charge outcome a durable record does not establish, and
// the S7 non-creation statement is the only permitted no-session claim (committed
// not_dispatched evidence with no stored provider reference). The success/cancel return
// destinations are navigation only and never carry authority here.
//
// The screen labels the result "Current checkout" or "Latest checkout" (§6): a historic
// return can select another purchase, so the displayed outcome is never attributed to
// the triggering link.

type SelectedStatus = Extract<CheckoutStatus, { status: 'selected' }>

type LoadState =
  | { kind: 'loading' }
  | { kind: 'view'; view: CheckoutStatus }
  | { kind: 'rate_limited'; retryAfterSeconds?: string }
  | { kind: 'unavailable' }
  | { kind: 'error' }
  | { kind: 'signed_out' }

const primaryButton = 'rounded-md bg-primary px-5 py-3 font-semibold text-white focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary disabled:opacity-60'
const secondaryButton = 'rounded-md border border-slate-400 bg-white px-4 py-2.5 font-semibold text-ink focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary disabled:opacity-60'

function validRetryAfter(value: string | null) {
  return value && /^[1-9]\d{0,3}$/.test(value.trim()) ? value.trim() : undefined
}

function formatExpiry(expiresAt: string) {
  return new Date(expiresAt).toUTCString()
}

// §1.1 headings (required truthful content). The state vocabulary is the closed
// S1–S7/S5′ projection the server returns; the screen never derives its own state.
const stateCopy: Record<SelectedStatus['state'], { heading: string; body: (view: SelectedStatus) => ReactNode }> = {
  pending_preparing: {
    heading: 'Pending — preparing',
    body: () => (
      <>
        <p>Your checkout is being prepared. Nothing is reported about any charge at this stage.</p>
        <p>Your quote is reserved until the window below closes.</p>
      </>
    ),
  },
  pending_completing_verification: {
    heading: 'Pending — completing verification',
    body: () => (
      <>
        <p>We cannot yet confirm this payment attempt’s outcome; we will not guess.</p>
        <p>This page rechecks the current status automatically. You can also recheck at any time below.</p>
        <p>If the outcome stays unresolved, contact support referencing this checkout window.</p>
      </>
    ),
  },
  pending_awaiting_confirmation: {
    heading: 'Pending — awaiting confirmation',
    body: () => (
      <>
        <p>A payment session was opened with the payment provider. Payment confirmation is still pending.</p>
        <p>This page rechecks the current status automatically. You can also recheck at any time below.</p>
      </>
    ),
  },
  pending_payment_received: {
    heading: 'Pending — payment received, completing',
    body: () => (
      <>
        <p>A verified payment exists and activation is completing. This is not a failure and not final.</p>
        <p>This page rechecks the current status automatically. You can also recheck at any time below.</p>
      </>
    ),
  },
  completed: {
    heading: 'Completed',
    body: () => (
      <>
        <p>Your purchase is complete.</p>
        <p>The pass from this purchase appears in your account’s pass status; continue to the workspace from there.</p>
      </>
    ),
  },
  active: {
    heading: 'Active',
    body: () => (
      <>
        <p>The pass from this purchase is active with its pinned window.</p>
        <p>Continue to your workspace to use your pass.</p>
      </>
    ),
  },
  refunded: {
    heading: 'Refunded',
    body: () => (
      <>
        <p>The purchase was refunded per the pinned refund terms.</p>
      </>
    ),
  },
  timed_out: {
    heading: 'Timed out',
    body: () => (
      <>
        <p>The quote window for this checkout passed with no payment session created for it. No payment can complete through this checkout.</p>
        <p>If you still want to purchase, start a new checkout from the workspace when you are ready.</p>
      </>
    ),
  },
}

export function CheckoutStatusScreen({
  sessionId,
  onSessionLost,
}: {
  sessionId?: string
  onSessionLost?: () => void
}) {
  const [state, setState] = useState<LoadState>({ kind: 'loading' })
  const [refreshing, setRefreshing] = useState(false)

  // §3.6 polling budget state (request-scoped, never persisted): the visit starts at the
  // first response that supplies a polling projection; a later response can only
  // shorten the in-progress visit budget, never renew it. No last-good schedule is
  // retained after a stop.
  const generation = useRef(0)
  const controllerRef = useRef<AbortController | null>(null)
  const pollingRef = useRef<{
    startedAt: number
    stopAt: number
    nextDelayMs: number
    timer: ReturnType<typeof setTimeout> | null
    polling: CheckoutStatusPolling
  } | null>(null)

  function stopPolling() {
    const polling = pollingRef.current
    if (polling?.timer != null) clearTimeout(polling.timer)
    pollingRef.current = null
  }

  async function load(gen: number): Promise<LoadState['kind'] | undefined> {
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    try {
      const response = await fetch(routes.apiCheckoutStatus, {
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
      })
      if (controller.signal.aborted || generation.current !== gen) return
      if (response.status === 401 || response.status === 403) {
        stopPolling()
        setState({ kind: 'signed_out' })
        return 'signed_out'
      }
      if (response.status === 429) {
        stopPolling()
        setState({ kind: 'rate_limited', retryAfterSeconds: validRetryAfter(response.headers.get('retry-after')) })
        return 'rate_limited'
      }
      if (!response.ok) {
        stopPolling()
        setState({ kind: response.status === 503 ? 'unavailable' : 'error' })
        return response.status === 503 ? 'unavailable' : 'error'
      }
      const parsed = checkoutStatus.safeParse(await response.json())
      if (controller.signal.aborted || generation.current !== gen) return
      if (!parsed.success) {
        stopPolling()
        setState({ kind: 'error' })
        return 'error'
      }
      const view = parsed.data
      setState({ kind: 'view', view })
      scheduleNextPoll(gen, view)
      return 'view'
    } catch {
      if (controller.signal.aborted || generation.current !== gen) return
      stopPolling()
      setState({ kind: 'error' })
      return 'error'
    }
  }

  // §3.6 stop rules: the automatic recheck stops by the earliest of the original visit
  // budget, the latest response's tighter budget, quote expiry, terminal or no-checkout
  // response, unavailable policy/read, cancellation, navigation or visibility loss. A
  // response without a polling projection stops the schedule without impairing the
  // manual recheck.
  function scheduleNextPoll(gen: number, view: CheckoutStatus) {
    if (view.status !== 'selected' || view.selection !== 'unresolved' || !view.polling) {
      stopPolling()
      return
    }
    const now = Date.now()
    const polling = pollingRef.current
    if (polling == null) {
      pollingRef.current = {
        startedAt: now,
        stopAt: now + view.polling.maxDurationMs,
        nextDelayMs: view.polling.initialMs,
        timer: null,
        polling: view.polling,
      }
    } else {
      // A later response may shorten the visit budget; it cannot renew it.
      polling.stopAt = Math.min(polling.stopAt, polling.startedAt + view.polling.maxDurationMs)
      polling.polling = view.polling
    }
    const current = pollingRef.current
    if (!current) return
    if (Date.parse(view.expiresAt) <= now || current.stopAt <= now) {
      stopPolling()
      return
    }
    const delay = Math.min(current.nextDelayMs, current.polling.maxDelayMs)
    current.nextDelayMs = Math.min(current.nextDelayMs * 2, current.polling.maxDelayMs)
    current.timer = setTimeout(() => {
      const active = pollingRef.current
      if (active && generation.current === gen) {
        if (Date.now() >= active.stopAt) stopPolling()
        else void load(gen)
      }
    }, delay)
  }

  function manualRecheck() {
    setRefreshing(true)
    void load(generation.current).finally(() => setRefreshing(false))
  }

  useEffect(() => {
    generation.current += 1
    const gen = generation.current
    setState({ kind: 'loading' })
    void load(gen)
    // Navigation and visibility loss stop the automatic recheck (§3.6): the timer and
    // any in-flight read are cancelled, and no last-good schedule is retained.
    function onHide() {
      if (document.visibilityState === 'hidden') {
        stopPolling()
        controllerRef.current?.abort()
      }
    }
    function onPageHide() {
      stopPolling()
      controllerRef.current?.abort()
    }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', onPageHide)
      generation.current += 1
      stopPolling()
      controllerRef.current?.abort()
    }
    // Re-evaluate the authoritative status whenever the authenticated session changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId])

  if (state.kind === 'loading') {
    return (
      <Notice title="Checkout status">
        <p>Checking your current checkout status…</p>
      </Notice>
    )
  }

  if (state.kind === 'signed_out') {
    return (
      <Notice title="Sign in again">
        <p>Your session ended or is no longer active. Checkout status is hidden.</p>
        <a href={routes.signIn} className={`${accountLink} mt-4 inline-block`}>Sign in</a>
      </Notice>
    )
  }

  if (state.kind === 'rate_limited') {
    return (
      <Notice title="Too many requests">
        <p>
          {state.retryAfterSeconds
            ? `Too many status requests. Wait ${state.retryAfterSeconds} seconds before trying again.`
            : 'Too many status requests. Wait a moment before trying again.'}
        </p>
        <button type="button" className={`${primaryButton} mt-4`} onClick={manualRecheck} disabled={refreshing}>
          Check status again
        </button>
      </Notice>
    )
  }

  if (state.kind === 'unavailable') {
    return (
      <Notice title="Checkout status unavailable">
        <p>Checkout status is temporarily unavailable. Automatic rechecks have stopped; you can recheck manually below.</p>
        <button type="button" className={`${primaryButton} mt-4`} onClick={manualRecheck} disabled={refreshing}>
          Check status again
        </button>
      </Notice>
    )
  }

  if (state.kind === 'error') {
    return (
      <Notice title="Checkout status unavailable">
        <p>We could not read your checkout status right now. Automatic rechecks have stopped.</p>
        <button type="button" className={`${primaryButton} mt-4`} onClick={manualRecheck} disabled={refreshing}>
          Check status again
        </button>
      </Notice>
    )
  }

  const { view } = state
  if (view.status === 'no_checkout') {
    return (
      <div role="status" aria-live="polite">
        <h1 className="font-editorial text-3xl text-ink">No checkout</h1>
        <p className="mt-3 text-ink">There is no checkout for this account yet.</p>
        <nav aria-label="Workspace links" className="mt-4 flex flex-wrap gap-4 text-sm">
          <a href={routes.workspace} className={accountLink}>Back to the workspace</a>
        </nav>
      </div>
    )
  }

  const { state: buyerState, selection, expiresAt, purchasedTerms, pendingCheckout, paymentDisposition, polling } = view
  const copy = stateCopy[buyerState]
  const automaticRechecks = pollingRef.current != null
  return (
    <div role="status" aria-live="polite">
      <h1 className="font-editorial text-3xl text-ink">{selection === 'unresolved' ? 'Current checkout' : 'Latest checkout'}</h1>
      <p className="mt-3 text-sm text-slate-700">
        {selection === 'unresolved'
          ? 'Your most recent unresolved checkout.'
          : 'The most recent closed purchase for this account.'}
      </p>
      <section className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-4" aria-labelledby="checkout-state-heading">
        <h2 id="checkout-state-heading" className="text-lg font-semibold text-ink">{copy.heading}</h2>
        <div className="mt-2 text-sm text-ink">{copy.body(view)}</div>
        <dl className="mt-3 grid gap-1 text-sm text-ink">
          <div className="flex gap-2">
            <dt className="font-semibold">Quote window closes:</dt>
            <dd><time dateTime={expiresAt}>{formatExpiry(expiresAt)}</time></dd>
          </div>
          <div className="flex gap-2">
            <dt className="font-semibold">Pass:</dt>
            <dd>{purchasedTerms.durationDays}-day pass</dd>
          </div>
          <div className="flex gap-2">
            <dt className="font-semibold">Included per pass:</dt>
            <dd>{purchasedTerms.allowances.units.map(({ unit, included }) => `${unit.replace(/\./g, ' ')}: ${included}`).join(' · ')}</dd>
          </div>
        </dl>
        {paymentDisposition === 'disputed' && (
          <p className="mt-3 text-sm text-ink" data-checkout-disposition="disputed">
            A dispute process is open on this purchase. Refund and dispute outcomes are handled through the published refund terms and support.
          </p>
        )}
        {pendingCheckout && selection === 'unresolved' && (
          <p className="mt-3 text-sm text-ink">A checkout for this account is still in progress.</p>
        )}
        <p className="mt-3 text-xs text-slate-700" data-checkout-polling={automaticRechecks ? 'automatic' : 'manual'}>
          {automaticRechecks
            ? 'Automatic rechecks run in the background while this window is open. You can also recheck at any time.'
            : 'Automatic rechecks are off for this status. Use the manual recheck below.'}
        </p>
      </section>
      <div className="mt-4 flex flex-wrap gap-3">
        <button type="button" className={secondaryButton} onClick={manualRecheck} disabled={refreshing}>
          {refreshing ? 'Checking…' : 'Recheck status'}
        </button>
        {(buyerState === 'completed' || buyerState === 'active' || buyerState === 'refunded' || buyerState === 'timed_out') && (
          <a href={routes.workspace} className={`${secondaryButton} inline-flex items-center`}>Continue to the workspace</a>
        )}
        {buyerState === 'refunded' && (
          <a href={routes.policySettings} className={`${secondaryButton} inline-flex items-center`}>Review refund terms</a>
        )}
      </div>
    </div>
  )
}
