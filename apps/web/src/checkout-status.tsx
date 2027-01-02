import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { checkoutStatus } from '@resume-studio/api-contract/commerce'
import type { CheckoutStatus } from '@resume-studio/api-contract/commerce'
import { routes } from '@resume-studio/config/routes'
import { createCheckoutPolling } from './checkout-polling.ts'
import type { CheckoutPollingController } from './checkout-polling.ts'
import { restoreCheckoutVisit } from './checkout-visit.ts'
import type { CheckoutVisit, LoadState } from './checkout-visit.ts'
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
  visit: record,
}: {
  visit: CheckoutVisit
}) {
  const [state, setState] = useState<LoadState>(() => record.state ?? { kind: 'loading' })
  const [refreshing, setRefreshing] = useState(false)
  const [, setPollingRevision] = useState(0)

  function commitState(next: LoadState) {
    record.state = next
    setState(next)
  }

  // §3.6 polling state (session-scoped in memory, never persisted): the visit starts at
  // the first response that supplies a polling projection; a later response or a
  // same-session authentication revalidation can only preserve or shorten the
  // in-progress visit budget, never renew it. The controller keeps at most ONE live
  // timer (P1-1): a manual recheck arriving while an automatic recheck is pending
  // replaces that timer instead of duplicating it, and a stale response can never
  // recreate a cancelled schedule.
  const generation = useRef(0)
  const pollingRef = useRef<CheckoutPollingController | null>(null)

  function stopPolling() {
    pollingRef.current?.stop()
  }

  async function load(gen: number, kind: 'automatic' | 'manual') {
    const polling = pollingRef.current
    const signal = polling?.beginRead(gen, kind)
    if (!polling || !signal) return
    if (kind === 'manual') setRefreshing(true)
    try {
      const response = await fetch(routes.apiCheckoutStatus, {
        credentials: 'same-origin',
        cache: 'no-store',
        signal,
      })
      if (signal.aborted || generation.current !== gen) return
      if (response.status === 401 || response.status === 403) {
        stopPolling()
        commitState({ kind: 'signed_out' })
        return
      }
      if (response.status === 429) {
        stopPolling()
        commitState({ kind: 'rate_limited', retryAfterSeconds: validRetryAfter(response.headers.get('retry-after')) })
        return
      }
      if (!response.ok) {
        stopPolling()
        commitState({ kind: response.status === 503 ? 'unavailable' : 'error' })
        return
      }
      const parsed = checkoutStatus.safeParse(await response.json())
      if (signal.aborted || generation.current !== gen) return
      if (!parsed.success) {
        stopPolling()
        commitState({ kind: 'error' })
        return
      }
      const view = parsed.data
      commitState({ kind: 'view', view })
      // Record the response's deadlines even while hidden, but leave no pending
      // timer or in-flight request while the page is not visible.
      polling.schedule(gen, view)
      if (document.visibilityState === 'hidden') {
        polling.stop()
        polling.cancel()
      }
    } catch {
      if (signal.aborted || generation.current !== gen) return
      stopPolling()
      commitState({ kind: 'error' })
    } finally {
      if (polling.finishRead(signal) && kind === 'manual' && generation.current === gen) setRefreshing(false)
    }
  }

  // §3.6 stop rules (see checkout-polling.ts): the automatic recheck stops by the
  // earliest of the original visit budget, the latest response's tighter budget, quote
  // expiry, terminal or no-checkout response, unavailable policy/read, cancellation,
  // navigation or visibility loss. A response without a polling projection stops the
  // schedule without impairing the manual recheck.

  // The one reconcile entry point for mount and both visibility directions: hidden
  // discards every continuation (the §3.6 visibility-loss stop rule); visible
  // restores whatever a revalidation concealment retained within its original
  // deadlines, or starts the eligible initial read when none has completed. Repeated
  // events cannot duplicate the initial read — load's read guard rejects a second
  // in-flight request — and the revision bump keeps the polling marker truthful.
  function reconcile(gen: number) {
    const polling = pollingRef.current
    if (!polling || generation.current !== gen) return
    const restored = restoreCheckoutVisit(polling, gen, record, document.visibilityState === 'visible')
    if (restored === 'load') void load(gen, 'automatic')
    setPollingRevision((value) => value + 1)
  }

  function manualRecheck() {
    void load(generation.current, 'manual')
  }

  useEffect(() => {
    generation.current += 1
    const gen = generation.current
    setRefreshing(false)
    // The bounded recheck schedule for this visit: at most one live timer, replaced
    // (never duplicated) on overlapping responses, and stale responses (an old
    // generation, or an arrival after navigation/unmount) cannot recreate it.
    const polling = createCheckoutPolling(
      (fireGen) => {
        if (document.visibilityState !== 'hidden') void load(fireGen, 'automatic')
      },
      (liveGen) => generation.current === liveGen,
      undefined,
      record.polling,
      // P2: a natural cutoff (or a generation-ended timer) ends the continuation
      // with no response settling and no visibility event — notify React so the
      // rendered polling status re-reads the live continuation.
      () => setPollingRevision((value) => value + 1),
    )
    pollingRef.current = polling
    // P1: mount and every visibility restoration run the same reconcile decision, so
    // authentication completing while hidden can never strand the visit in loading —
    // becoming visible starts the eligible initial read. P2: reconcile also restores
    // an automatic continuation interrupted by a revalidation concealment within its
    // original deadlines (a visibility-loss discard restores nothing by design).
    reconcile(gen)
    // Visibility loss discards the automatic schedule while retaining the original
    // bounds for any later authorized manual read; pagehide does the same. Both
    // visibility directions run the one reconcile decision — hidden discards
    // (§3.6 stop rule), visible restores the eligible initial read or whatever the
    // revalidation concealment retained.
    function discardForVisibility() {
      polling.stop()
      polling.cancel()
    }
    function onVisibility() {
      reconcile(gen)
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', discardForVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', discardForVisibility)
      generation.current += 1
      pollingRef.current?.cancel()
      pollingRef.current = null
    }
    // Re-evaluate the authoritative status whenever the authenticated session changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [record])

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
  const automaticRechecks = pollingRef.current?.active() ?? false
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
