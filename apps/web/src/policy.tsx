import { useEffect, useRef, useState } from 'react'
import { authIngress } from '@resume-studio/api-contract/auth'
import {
  policyAcceptanceReceipt, policyError, policyView,
} from '@resume-studio/api-contract/policy'
import type { PolicySourceContext, PolicyView } from '@resume-studio/api-contract/policy'
import { routes } from '@resume-studio/config/routes'
import { accountLink, Notice } from './auth-frame.tsx'

type AvailablePolicyView = Extract<PolicyView, { status: 'available' }>
type PolicyLoadState =
  | { kind: 'loading' }
  | { kind: 'available'; view: AvailablePolicyView }
  | { kind: 'unavailable' }
  | { kind: 'rate_limited'; retryAfterSeconds?: number }
  | { kind: 'error' }
  | { kind: 'signed_out' }

const primaryButton = 'rounded-md bg-primary px-5 py-3 font-semibold text-white focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary disabled:opacity-60'
const secondaryButton = 'rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-ink focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary disabled:opacity-60'

function newRequestId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID()
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function validRetryAfter(header: string | null) {
  if (!header) return undefined
  const parsed = Number(header.trim())
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 86_400 ? parsed : undefined
}

function bannerStorageKey(noticeVersion: string, contractualVersion: string) {
  return `resume_studio.policy_banner:${noticeVersion}:${contractualVersion}`
}

function readBannerDismissed(noticeVersion: string, contractualVersion: string) {
  try {
    return window.localStorage.getItem(bannerStorageKey(noticeVersion, contractualVersion)) === '1'
  } catch {
    return false
  }
}

function writeBannerDismissed(noticeVersion: string, contractualVersion: string) {
  try {
    window.localStorage.setItem(bannerStorageKey(noticeVersion, contractualVersion), '1')
  } catch {
    // Ignore storage unavailability; local dismissal remains best-effort only.
  }
}

function policyReadUrl(market?: string, offerId?: string) {
  const params = new URLSearchParams()
  if (market) params.set('market', market)
  if (offerId) params.set('offerId', offerId)
  const qs = params.toString()
  return qs ? `${routes.policy}?${qs}` : routes.policy
}

function formatScope(scope: AvailablePolicyView['policy']['contractual']['acceptanceScope']) {
  const markets = scope.marketScope.kind === 'all-qualified'
    ? 'All qualified markets'
    : scope.marketScope.markets.join(', ')
  const offers = scope.offerScope.kind === 'all-active'
    ? 'All active offers'
    : scope.offerScope.offerIds.join(', ')
  return `Markets: ${markets} · Offers: ${offers}`
}

export function PolicyChangeBanner({
  view,
  sessionId,
  includeSettingsLink = true,
}: {
  view?: AvailablePolicyView
  sessionId?: string
  includeSettingsLink?: boolean
}) {
  const [fetched, setFetched] = useState<
    | { kind: 'idle' }
    | { kind: 'hidden'; sessionId?: string }
    | { kind: 'unavailable'; sessionId?: string }
    | { kind: 'available'; sessionId?: string; view: AvailablePolicyView }
  >({ kind: 'idle' })
  const [dismissedKey, setDismissedKey] = useState<string | null>(null)
  const controllerRef = useRef<AbortController | null>(null)
  const current = fetched.kind !== 'idle' && fetched.sessionId === sessionId ? fetched : null
  const activeView = view ?? (current?.kind === 'available' ? current.view : null)

  useEffect(() => {
    if (view) {
      setFetched({ kind: 'idle' })
      return
    }
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    fetch(routes.policy, { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        if (controller.signal.aborted) return
        if (!response.ok) {
          const failure = policyError.safeParse(await response.json().catch(() => undefined))
          if (controller.signal.aborted) return
          const status = failure.success ? failure.data.status : undefined
          if (response.status === 401 || status === 'sign_in_required' || status === 'session_expired' ||
              status === 'access_denied' || status === 'enrollment_closed') {
            setFetched({ kind: 'hidden', sessionId })
            return
          }
          setFetched({ kind: 'unavailable', sessionId })
          return
        }
        const parsed = policyView.safeParse(await response.json().catch(() => undefined))
        if (controller.signal.aborted) return
        if (!parsed.success) {
          setFetched({ kind: 'unavailable', sessionId })
          return
        }
        if (parsed.data.status === 'unavailable') {
          setFetched({ kind: 'unavailable', sessionId })
          return
        }
        setFetched({ kind: 'available', sessionId, view: parsed.data })
      })
      .catch(() => {
        if (!controller.signal.aborted) setFetched({ kind: 'unavailable', sessionId })
      })
    return () => {
      controller.abort()
    }
  }, [view, sessionId])

  if (!view && current?.kind === 'unavailable') {
    return (
      <section
        aria-label="Legal policy unavailable"
        data-policy-banner-kind="policy-unavailable"
        className="mb-5 rounded-lg border border-amber-400 bg-amber-50 p-4 text-sm text-ink"
      >
        <p className="font-semibold">
          Contractual terms and checkout readiness are temporarily unavailable
        </p>
        <p className="mt-1">
          New purchases and checkout remain closed while existing purchased pass terms stay preserved.
        </p>
        <div className="mt-2 flex flex-wrap gap-4">
          <a href={routes.terms} className={accountLink}>Terms</a>
          <a href={routes.privacyPage} className={accountLink}>Privacy Notice</a>
          {includeSettingsLink && (
            <a href={routes.policySettings} className={accountLink}>Policy &amp; terms</a>
          )}
        </div>
      </section>
    )
  }

  if (!activeView) return null

  const { contractual, notice } = activeView.policy
  if (activeView.acceptanceStatus === 'acceptance_required') {
    return (
      <section
        aria-label="Contractual terms acceptance required"
        data-policy-banner-kind="acceptance-required"
        className="mb-5 rounded-lg border border-amber-400 bg-amber-50 p-4 text-sm text-ink"
      >
        <p className="font-semibold">
          Accept current contractual terms before purchase ({contractual.version})
        </p>
        <p className="mt-1">
          Review and accept the published terms of service and pass rules before starting checkout. {formatScope(contractual.acceptanceScope)}
        </p>
        <div className="mt-2 flex flex-wrap gap-4">
          <a href={routes.terms} className={accountLink}>Terms</a>
          <a href={routes.privacyPage} className={accountLink}>Privacy Notice</a>
          {includeSettingsLink && (
            <a href={routes.policySettings} className={accountLink}>Review and accept terms</a>
          )}
        </div>
      </section>
    )
  }

  if (activeView.acceptanceStatus === 'scope_mismatch') {
    return (
      <section
        aria-label="Policy scope acceptance update required"
        data-policy-banner-kind="scope-mismatch"
        className="mb-5 rounded-lg border border-amber-400 bg-amber-50 p-4 text-sm text-ink"
      >
        <p className="font-semibold">
          Additional scope confirmation needed for {contractual.version}
        </p>
        <p className="mt-1">
          Your prior acceptance does not cover this market or offer scope. Confirm updated scope before checkout. {formatScope(contractual.acceptanceScope)}
        </p>
        {includeSettingsLink && (
          <p className="mt-2">
            <a href={routes.policySettings} className={accountLink}>Review and confirm scope</a>
          </p>
        )}
      </section>
    )
  }

  if (activeView.acceptanceStatus === 'stale_version') {
    return (
      <section
        aria-label="Material policy update required"
        data-policy-banner-kind="material-required"
        className="mb-5 rounded-lg border border-amber-400 bg-amber-50 p-4 text-sm text-ink"
      >
        <p className="font-semibold">
          Updated contractual terms require acceptance ({contractual.version})
        </p>
        <p className="mt-1">
          {contractual.changeNotice.summaryPlainText} Any active 30-day passes keep their purchased terms; new purchases require accepting the updated terms.
        </p>
        {includeSettingsLink && (
          <p className="mt-2">
            <a href={routes.policySettings} className={accountLink}>Review and accept updated terms</a>
          </p>
        )}
      </section>
    )
  }

  const hasNonMaterialUpdate =
    activeView.acceptanceStatus === 'accepted_current' &&
    (activeView.appliesToClarification || notice.changeNotice.kind !== 'initial')
  if (!hasNonMaterialUpdate) return null

  const key = bannerStorageKey(notice.version, contractual.version)
  if (dismissedKey === key || readBannerDismissed(notice.version, contractual.version)) {
    return null
  }

  return (
    <section
      aria-label="Policy clarification and notice update"
      data-policy-banner-kind="non-material-notice"
      className="mb-5 rounded-lg border border-slate-300 bg-slate-50 p-4 text-sm text-ink"
    >
      <p className="font-semibold">
        Policy and notice update ({notice.version} · {contractual.version})
      </p>
      <p className="mt-1">
        {activeView.appliesToClarification
          ? contractual.changeNotice.summaryPlainText
          : notice.changeNotice.summaryPlainText}{' '}
        Your existing contractual acceptance remains active; dismissing this notice is browser-local only.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-4">
        <a href={routes.terms} className={accountLink}>Terms</a>
        <a href={routes.privacyPage} className={accountLink}>Privacy Notice</a>
        {includeSettingsLink && (
          <a href={routes.policySettings} className={accountLink}>Policy &amp; terms</a>
        )}
        <button
          type="button"
          className={secondaryButton}
          onClick={() => {
            writeBannerDismissed(notice.version, contractual.version)
            setDismissedKey(key)
          }}
        >
          Dismiss notice
        </button>
      </div>
    </section>
  )
}

export function PolicyAcceptanceGate({
  sessionId,
  sourceContext = 'settings',
  market,
  offerId,
  onSessionLost,
}: {
  sessionId?: string
  sourceContext?: PolicySourceContext
  market?: string
  offerId?: string
  onSessionLost?: () => void
}) {
  const [state, setState] = useState<PolicyLoadState>({ kind: 'loading' })
  const [confirmed, setConfirmed] = useState(false)
  const [pending, setPending] = useState(false)
  const [staleAlert, setStaleAlert] = useState(false)
  const [message, setMessage] = useState<string>()
  const generation = useRef(0)
  const controllerRef = useRef<AbortController | null>(null)
  const requestIdRef = useRef<{ key: string; id: string } | null>(null)

  async function load(gen: number): Promise<PolicyLoadState['kind'] | undefined> {
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    try {
      const response = await fetch(policyReadUrl(market, offerId), {
        credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
      })
      if (controller.signal.aborted || generation.current !== gen) return
      if (response.status === 401 || response.status === 403) {
        setState({ kind: 'signed_out' })
        onSessionLost?.()
        return 'signed_out'
      }
      if (response.status === 429) {
        setState({ kind: 'rate_limited', retryAfterSeconds: validRetryAfter(response.headers.get('retry-after')) })
        return 'rate_limited'
      }
      if (response.status === 503) {
        setState({ kind: 'unavailable' })
        return 'unavailable'
      }
      if (!response.ok) {
        setState({ kind: 'error' })
        return 'error'
      }
      const parsed = policyView.safeParse(await response.json().catch(() => undefined))
      if (controller.signal.aborted || generation.current !== gen) return
      if (!parsed.success) {
        setState({ kind: 'error' })
        return 'error'
      }
      if (parsed.data.status === 'unavailable') {
        setState({ kind: 'unavailable' })
        return 'unavailable'
      }
      setState({ kind: 'available', view: parsed.data })
      return 'available'
    } catch {
      if (controller.signal.aborted || generation.current !== gen) return
      setState({ kind: 'error' })
      return 'error'
    }
  }

  function reload() {
    generation.current += 1
    requestIdRef.current = null
    setConfirmed(false)
    setPending(false)
    setStaleAlert(false)
    setMessage(undefined)
    setState({ kind: 'loading' })
    void load(generation.current)
  }

  useEffect(() => {
    generation.current += 1
    const gen = generation.current
    requestIdRef.current = null
    setConfirmed(false)
    setPending(false)
    setStaleAlert(false)
    setMessage(undefined)
    setState({ kind: 'loading' })
    void load(gen)
    return () => {
      controllerRef.current?.abort()
    }
  }, [sessionId, market, offerId])

  async function submitAcceptance(view: AvailablePolicyView) {
    if (pending || !confirmed || !view.requestedScopeSupported) return
    const effectiveSourceContext: PolicySourceContext =
      view.acceptanceStatus === 'stale_version' ? 'reacceptance_notice' : sourceContext
    const key = [
      view.policy.contractual.version,
      view.policy.contractual.bundleDigestSha256,
      market ?? '',
      offerId ?? '',
      effectiveSourceContext,
    ].join(':')
    if (!requestIdRef.current || requestIdRef.current.key !== key) {
      requestIdRef.current = { key, id: newRequestId() }
    }
    generation.current += 1
    const gen = generation.current
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setPending(true)
    setMessage(undefined)
    try {
      const response = await fetch(routes.policyAcceptance, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
        headers: { 'content-type': 'application/json', [authIngress.action]: authIngress.policy },
        body: JSON.stringify({
          requestId: requestIdRef.current.id,
          expectedContractualVersion: view.policy.contractual.version,
          expectedBundleDigest: view.policy.contractual.bundleDigestSha256,
          ...(market ? { market } : {}),
          ...(offerId ? { offerId } : {}),
          sourceContext: effectiveSourceContext,
        }),
      })
      if (controller.signal.aborted || generation.current !== gen) return
      if (response.ok) {
        const parsedReceipt = policyAcceptanceReceipt.safeParse(await response.json().catch(() => undefined))
        if (!parsedReceipt.success) {
          setPending(false)
          setState({ kind: 'error' })
          return
        }
        requestIdRef.current = null
        setPending(false)
        setConfirmed(false)
        setStaleAlert(false)
        const nextKind = await load(gen)
        if (!nextKind || generation.current !== gen) return
        setMessage(
          nextKind === 'available'
            ? `Recorded acceptance (${parsedReceipt.data.acceptanceId}) for ${parsedReceipt.data.contractualVersion}.`
            : 'Policy acceptance was recorded.',
        )
        return
      }
      const failure = policyError.safeParse(await response.json().catch(() => undefined))
      if (controller.signal.aborted || generation.current !== gen) return
      setPending(false)
      const status = failure.success ? failure.data.status : undefined
      if (response.status === 401 || status === 'sign_in_required' || status === 'session_expired' ||
          status === 'access_denied' || status === 'enrollment_closed') {
        setState({ kind: 'signed_out' })
        onSessionLost?.()
        return
      }
      if (response.status === 429) {
        setState({ kind: 'rate_limited', retryAfterSeconds: validRetryAfter(response.headers.get('retry-after')) })
        return
      }
      if (response.status === 409 && status === 'stale_policy') {
        requestIdRef.current = null
        setConfirmed(false)
        setStaleAlert(true)
        setMessage('The published contractual terms or linked privacy notice changed. Review the updated terms and confirm acceptance again.')
        await load(gen)
        return
      }
      if (response.status === 409 || response.status === 422 || status === 'scope_unavailable') {
        requestIdRef.current = null
        setConfirmed(false)
        setMessage(
          status === 'scope_unavailable'
            ? 'The requested market or offer is not currently covered by published legal terms.'
            : 'Policy acceptance could not be matched to the current state. Reloading active policy.',
        )
        await load(gen)
        return
      }
      if (response.status === 503 || status === 'policy_unavailable' || status === 'unavailable') {
        requestIdRef.current = null
        setMessage('Legal policy acceptance records are currently unavailable. New checkouts remain closed.')
        setState({ kind: 'unavailable' })
        return
      }
      setState({ kind: 'error' })
    } catch {
      if (controller.signal.aborted || generation.current !== gen) return
      setPending(false)
      setState({ kind: 'error' })
    }
  }

  if (state.kind === 'loading') {
    return (
      <Notice title="Policy acceptance">
        <p>Checking legal policy acceptance status…</p>
      </Notice>
    )
  }

  if (state.kind === 'signed_out') {
    return (
      <Notice title="Sign in again">
        <p>Your session ended or is no longer active. Policy acceptance controls are unavailable while signed out.</p>
        <a href={routes.signIn} className={`${accountLink} mt-4 inline-block`}>Sign in</a>
      </Notice>
    )
  }

  if (state.kind === 'rate_limited') {
    return (
      <Notice title="Too many requests">
        <p>
          {state.retryAfterSeconds
            ? `Too many policy requests. Wait ${state.retryAfterSeconds} seconds before trying again.`
            : 'Too many policy requests. Wait a moment before trying again.'}
        </p>
        <button type="button" className={`${primaryButton} mt-4`} disabled={pending} onClick={reload}>
          Try again
        </button>
      </Notice>
    )
  }

  if (state.kind === 'unavailable') {
    return (
      <>
        <div role="status" aria-live="polite">
          <h1 className="font-editorial text-3xl text-ink">Legal policy unavailable</h1>
          <p className="mt-3 text-ink">
            Published legal terms and policy acceptance records are currently unavailable. New purchases and checkout remain closed while existing purchased pass terms stay preserved.
          </p>
          {message && <p className="mt-2 text-sm text-ink">{message}</p>}
        </div>
        <div className="mt-4">
          <button type="button" className={primaryButton} disabled={pending} onClick={reload}>
            Retry policy check
          </button>
        </div>
      </>
    )
  }

  if (state.kind === 'error') {
    return (
      <Notice title="Policy check unavailable">
        <p>We could not verify current legal policy acceptance status right now. New checkouts remain closed.</p>
        <button type="button" className={`${primaryButton} mt-4`} disabled={pending} onClick={reload}>
          Try again
        </button>
      </Notice>
    )
  }

  const { view } = state
  const { contractual, notice } = view.policy
  const heading = staleAlert || view.acceptanceStatus === 'stale_version'
    ? 'Review updated terms'
    : view.acceptanceStatus === 'accepted_current'
      ? 'Policy acceptance active'
      : view.acceptanceStatus === 'scope_mismatch'
        ? 'Confirm terms for requested scope'
        : 'Accept current contractual terms'

  return (
    <div className="space-y-6">
      <PolicyChangeBanner view={view} sessionId={sessionId} includeSettingsLink={false} />

      <div role="status" aria-live="polite">
        <h1 className="font-editorial text-3xl text-ink">{heading}</h1>
        <p className="mt-2 text-sm text-ink">
          Contractual version <strong className="font-semibold">{contractual.version}</strong> · Material baseline{' '}
          <span>{contractual.materialVersion}</span> · Policy section <span>{view.policy.policyVersion}</span>
        </p>
        <p className="mt-1 break-all font-mono text-xs text-slate-700">
          Bundle SHA-256: {contractual.bundleDigestSha256}
        </p>
        <p className="mt-2 text-sm text-ink">
          {view.acceptanceStatus === 'stale_version'
            ? 'Contractual terms have materially changed since your last acceptance. Any active 30-day passes retain their purchased terms; accepting the current terms is required for new checkouts.'
            : view.acceptanceStatus === 'scope_mismatch'
              ? 'Your previous acceptance was pinned to a different market or offer scope than requested. Review and accept the current scope before starting a checkout.'
              : view.acceptanceStatus === 'accepted_current'
                ? 'Your account holds a current contractual acceptance record for new checkouts under these terms.'
                : 'Review the contractual agreements below and confirm explicit acceptance before starting future purchases.'}
        </p>
        {message && (
          <p className="mt-3 rounded-md border border-slate-300 bg-slate-50 p-3 text-sm text-ink">{message}</p>
        )}
      </div>

      {view.latestAcceptance && (
        <section className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm text-ink" aria-labelledby="policy-provenance-heading">
          <h2 id="policy-provenance-heading" className="text-base font-semibold text-ink">Latest recorded acceptance</h2>
          <p className="mt-1">
            Acceptance ID <span className="break-all font-mono text-xs">{view.latestAcceptance.acceptanceId}</span> · Contractual{' '}
            <strong>{view.latestAcceptance.contractualVersion}</strong> · Recorded at {view.latestAcceptance.acceptedAt} ({view.latestAcceptance.sourceContext})
          </p>
          <p className="mt-1 text-xs text-slate-700">
            Preserved purchased terms remain attached to existing passes separately from new checkout acceptance requirements.
          </p>
        </section>
      )}

      <section className="rounded-lg border border-slate-200 bg-white p-4" aria-labelledby="policy-notice-heading">
        <h2 id="policy-notice-heading" className="text-base font-semibold text-ink">
          Informational Privacy Notice ({notice.version} · {notice.documentVersion})
        </h2>
        <p className="mt-1 text-xs text-slate-700">
          Informational disclosure only ({notice.changeNotice.kind}) — SHA-256{' '}
          <span className="break-all font-mono">{notice.digestSha256}</span>. Separate from contractual acceptance and optional analytics consent in{' '}
          <a href={routes.privacySettings} className={accountLink}>Privacy settings</a>.
        </p>
        <p className="mt-2 text-sm text-ink">{notice.summary}</p>
        <div className="mt-2 whitespace-pre-wrap rounded border border-slate-200 bg-slate-50 p-3 text-sm text-ink">
          {notice.bodyPlainText}
        </div>
      </section>

      <section className="space-y-4" aria-labelledby="policy-contractual-heading">
        <div>
          <h2 id="policy-contractual-heading" className="text-base font-semibold text-ink">
            Contractual Legal Agreements
          </h2>
          <p className="mt-1 text-xs text-slate-700">
            {formatScope(contractual.acceptanceScope)} · Effective {contractual.changeNotice.effectiveAt} ({contractual.changeNotice.kind}: {contractual.changeNotice.summaryPlainText})
          </p>
        </div>
        {(['terms-of-service', 'refund-pass-terms'] as const).map((key) => {
          const doc = contractual.documents[key]
          return (
            <article key={key} className="rounded-lg border border-slate-300 bg-white p-4" aria-labelledby={`ws-legal-${key}`}>
              <h3 id={`ws-legal-${key}`} className="text-sm font-semibold text-ink">
                {doc.title} ({doc.version})
              </h3>
              <p className="mt-1 break-all font-mono text-xs text-slate-700">SHA-256: {doc.digestSha256}</p>
              <p className="mt-2 text-sm text-ink">{doc.summary}</p>
              <div className="mt-2 whitespace-pre-wrap rounded border border-slate-200 bg-slate-50 p-3 text-sm text-ink">
                {doc.bodyPlainText}
              </div>
            </article>
          )
        })}
      </section>

      {view.acceptanceStatus !== 'accepted_current' && (
        <form
          className="space-y-4 rounded-lg border border-slate-300 bg-slate-50 p-4"
          onSubmit={(event) => {
            event.preventDefault()
            void submitAcceptance(view)
          }}
        >
          {!view.requestedScopeSupported && (
            <p className="text-sm font-semibold text-ink">
              The requested market or offer is outside the currently qualified acceptance scope.
            </p>
          )}
          <label htmlFor="policy-accept-checkbox" className="flex items-start gap-3 text-sm text-ink">
            <input
              id="policy-accept-checkbox"
              type="checkbox"
              checked={confirmed}
              disabled={pending || !view.requestedScopeSupported}
              onChange={(event) => setConfirmed(event.target.checked)}
              className="mt-1 h-4 w-4 accent-primary"
            />
            <span>
              I have read and accept {contractual.documents['terms-of-service'].title} ({contractual.documents['terms-of-service'].version}) and{' '}
              {contractual.documents['refund-pass-terms'].title} ({contractual.documents['refund-pass-terms'].version}) [{contractual.version}].
              This confirms contractual purchase terms only and is separate from adult eligibility attestation, optional analytics consent, and payment authorization.
            </span>
          </label>
          <button
            type="submit"
            className={primaryButton}
            disabled={!confirmed || pending || !view.requestedScopeSupported}
          >
            {pending ? 'Recording acceptance…' : 'Accept current terms'}
          </button>
        </form>
      )}
    </div>
  )
}
