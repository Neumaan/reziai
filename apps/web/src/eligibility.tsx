import { useEffect, useRef, useState } from 'react'
import { authIngress } from '@resume-studio/api-contract/auth'
import {
  eligibilityError, eligibilityReceipt, eligibilityView,
} from '@resume-studio/api-contract/eligibility'
import type { EligibilityView, ProjectedEligibilityMarket } from '@resume-studio/api-contract/eligibility'
import { routes } from '@resume-studio/config/routes'
import { accountLink, Notice } from './auth-frame.tsx'

type NeedsAttestationView = Extract<EligibilityView, { status: 'attestation_required' | 'market_unavailable' }>
type EligibleView = Extract<EligibilityView, { status: 'eligible' }>

type LoadState =
  | { kind: 'loading' }
  | { kind: 'eligible'; view: EligibleView }
  | { kind: 'needs_attestation'; view: NeedsAttestationView }
  | { kind: 'policy_unavailable' }
  | { kind: 'rate_limited'; retryAfterSeconds?: string }
  | { kind: 'error' }
  | { kind: 'signed_out' }

const primaryButton = 'rounded-md bg-primary px-5 py-3 font-semibold text-white focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary disabled:opacity-60'
const secondaryButton = 'rounded-md border border-slate-400 bg-white px-4 py-2.5 font-semibold text-ink focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary disabled:opacity-60'

function newRequestId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID()
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function validRetryAfter(value: string | null) {
  return value && /^[1-9]\d{0,3}$/.test(value.trim()) ? value.trim() : undefined
}

export function EligibilityGate({
  sessionId,
  onSessionLost,
}: {
  sessionId?: string
  onSessionLost?: () => void
}) {
  const [state, setState] = useState<LoadState>({ kind: 'loading' })
  const [selectedMarket, setSelectedMarket] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [pending, setPending] = useState<'attest' | 'revoke'>()
  const [confirmingRevoke, setConfirmingRevoke] = useState(false)
  const [stalePolicyNotice, setStalePolicyNotice] = useState(false)
  const [message, setMessage] = useState<string>()

  const generation = useRef(0)
  const controllerRef = useRef<AbortController | null>(null)
  const requestIdRef = useRef<{ key: string; id: string } | null>(null)
  const confirmRevokeButtonRef = useRef<HTMLButtonElement | null>(null)
  const revokeTriggerRef = useRef<HTMLButtonElement | null>(null)

  async function load(gen: number): Promise<LoadState['kind'] | undefined> {
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    try {
      const response = await fetch(routes.eligibility, {
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
      })
      if (controller.signal.aborted || generation.current !== gen) return
      if (response.status === 401 || response.status === 403) {
        setState({ kind: 'signed_out' })
        return 'signed_out'
      }
      if (response.status === 429) {
        setState({ kind: 'rate_limited', retryAfterSeconds: validRetryAfter(response.headers.get('retry-after')) })
        return 'rate_limited'
      }
      if (response.status === 503) {
        setState({ kind: 'policy_unavailable' })
        return 'policy_unavailable'
      }
      if (!response.ok) {
        setState({ kind: 'error' })
        return 'error'
      }
      const parsed = eligibilityView.safeParse(await response.json())
      if (controller.signal.aborted || generation.current !== gen) return
      if (!parsed.success) {
        setState({ kind: 'error' })
        return 'error'
      }
      const view = parsed.data
      if (view.status === 'eligible') {
        setState({ kind: 'eligible', view })
        return 'eligible'
      }
      if (view.status === 'policy_unavailable') {
        setState({ kind: 'policy_unavailable' })
        return 'policy_unavailable'
      }
      setSelectedMarket('')
      setConfirmed(false)
      setState({ kind: 'needs_attestation', view })
      return 'needs_attestation'
    } catch {
      if (controller.signal.aborted || generation.current !== gen) return
      setState({ kind: 'error' })
      return 'error'
    }
  }

  function reload() {
    generation.current += 1
    setMessage(undefined)
    setPending(undefined)
    setConfirmingRevoke(false)
    setStalePolicyNotice(false)
    setSelectedMarket('')
    setConfirmed(false)
    requestIdRef.current = null
    setState({ kind: 'loading' })
    void load(generation.current)
  }

  useEffect(() => {
    generation.current += 1
    const gen = generation.current
    setState({ kind: 'loading' })
    setSelectedMarket('')
    setConfirmed(false)
    setPending(undefined)
    setConfirmingRevoke(false)
    setStalePolicyNotice(false)
    setMessage(undefined)
    requestIdRef.current = null
    void load(gen)
    return () => {
      generation.current += 1
      controllerRef.current?.abort()
    }
    // Re-evaluate authoritative server eligibility whenever the authenticated session changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId])

  useEffect(() => {
    if (confirmingRevoke) {
      confirmRevokeButtonRef.current?.focus()
    }
  }, [confirmingRevoke])

  async function submitAttestation(market: ProjectedEligibilityMarket) {
    if (pending || !confirmed) return
    const key = `attest:${market.code}:${market.marketPolicyVersion}:${market.statement.version}`
    if (!requestIdRef.current || requestIdRef.current.key !== key) {
      requestIdRef.current = { key, id: newRequestId() }
    }
    generation.current += 1
    const gen = generation.current
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setPending('attest')
    setConfirmingRevoke(false)
    setMessage(undefined)
    try {
      const response = await fetch(routes.eligibilityAttestation, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
        headers: { 'content-type': 'application/json', [authIngress.action]: authIngress.eligibility },
        body: JSON.stringify({
          requestId: requestIdRef.current.id,
          action: 'attest',
          market: market.code,
          expectedMarketPolicyVersion: market.marketPolicyVersion,
          expectedStatementVersion: market.statement.version,
          confirm: true,
        }),
      })
      if (controller.signal.aborted || generation.current !== gen) return
      if (response.ok) {
        if (!eligibilityReceipt.safeParse(await response.json()).success) {
          setPending(undefined)
          setState({ kind: 'error' })
          return
        }
        requestIdRef.current = null
        setPending(undefined)
        setStalePolicyNotice(false)
        setSelectedMarket('')
        setConfirmed(false)
        setMessage('Self-attestation recorded. Checking current eligibility…')
        const nextKind = await load(gen)
        if (generation.current === gen && nextKind) {
          setMessage((prev) => (prev === 'Self-attestation recorded. Checking current eligibility…' ? undefined : prev))
        }
        return
      }
      const failure = eligibilityError.safeParse(await response.json().catch(() => undefined))
      if (controller.signal.aborted || generation.current !== gen) return
      setPending(undefined)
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
        setSelectedMarket('')
        setConfirmed(false)
        setStalePolicyNotice(true)
        setMessage('The market policy or statement changed. Review the updated terms and confirm again, or revoke your self-attestation below.')
        await load(gen)
        return
      }
      if (response.status === 409) {
        requestIdRef.current = null
        setSelectedMarket('')
        setConfirmed(false)
        setStalePolicyNotice(true)
        setMessage('That submission conflicted with an earlier choice. Review the current status below.')
        await load(gen)
        return
      }
      if (response.status === 403 && status === 'market_unavailable') {
        requestIdRef.current = null
        setSelectedMarket('')
        setConfirmed(false)
        setMessage('The selected market is currently unavailable. Choose another available market or revoke below.')
        await load(gen)
        return
      }
      if (response.status === 503 || status === 'eligibility_unavailable' || status === 'unavailable') {
        requestIdRef.current = null
        setMessage('Market and adult eligibility policy is currently unavailable. Candidate access remains closed.')
        setState({ kind: 'policy_unavailable' })
        return
      }
      setState({ kind: 'error' })
    } catch {
      if (controller.signal.aborted || generation.current !== gen) return
      setPending(undefined)
      setState({ kind: 'error' })
    }
  }

  async function submitRevoke() {
    if (pending) return
    if (!requestIdRef.current || requestIdRef.current.key !== 'revoke') {
      requestIdRef.current = { key: 'revoke', id: newRequestId() }
    }
    generation.current += 1
    const gen = generation.current
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setPending('revoke')
    setMessage(undefined)
    try {
      // Independent self-revocation commits without waiting for GET /api/eligibility or policy availability.
      const response = await fetch(routes.eligibilityAttestation, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
        headers: { 'content-type': 'application/json', [authIngress.action]: authIngress.eligibility },
        body: JSON.stringify({
          requestId: requestIdRef.current.id,
          action: 'revoke',
        }),
      })
      if (controller.signal.aborted || generation.current !== gen) return
      if (response.ok) {
        if (!eligibilityReceipt.safeParse(await response.json()).success) {
          setPending(undefined)
          setState({ kind: 'error' })
          return
        }
        requestIdRef.current = null
        setPending(undefined)
        setConfirmingRevoke(false)
        setStalePolicyNotice(false)
        setSelectedMarket('')
        setConfirmed(false)
        const nextKind = await load(gen)
        if (!nextKind || generation.current !== gen) return
        setMessage(nextKind === 'needs_attestation'
          ? 'Your self-attestation was revoked. Candidate features stay closed unless you submit a new self-attestation.'
          : 'Your self-attestation was revoked. Candidate access remains closed.')
        return
      }
      const failure = eligibilityError.safeParse(await response.json().catch(() => undefined))
      if (controller.signal.aborted || generation.current !== gen) return
      setPending(undefined)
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
      if (response.status === 409) {
        requestIdRef.current = null
        setConfirmingRevoke(false)
        setMessage('That revocation request overlapped with an earlier update. Reloading current status.')
        await load(gen)
        return
      }
      setMessage('Could not record revocation right now. Candidate features remain closed; try again in a moment.')
    } catch {
      if (controller.signal.aborted || generation.current !== gen) return
      setPending(undefined)
      setMessage('Could not record revocation right now. Candidate features remain closed; try again in a moment.')
    }
  }

  function renderRevokeSection() {
    return (
      <section className="mt-6 border-t border-slate-200 pt-5" aria-labelledby="eligibility-revoke-heading">
        <h2 id="eligibility-revoke-heading" className="text-base font-semibold text-ink">Self-attestation revocation</h2>
        <p className="mt-1 text-sm text-ink">
          You can revoke your market and adult self-attestation at any time, even when eligibility policy is stale or unavailable.
        </p>
        {!confirmingRevoke ? (
          <button
            ref={revokeTriggerRef}
            type="button"
            className={`${secondaryButton} mt-3`}
            disabled={pending !== undefined}
            aria-expanded={false}
            onClick={() => setConfirmingRevoke(true)}
          >
            Revoke self-attestation
          </button>
        ) : (
          <div className="mt-3 rounded-lg border border-slate-300 bg-slate-50 p-4" role="group" aria-labelledby="revoke-confirm-label">
            <p id="revoke-confirm-label" className="text-sm font-medium text-ink">
              Confirm immediate revocation of your self-attestation. Candidate access will close immediately.
            </p>
            <div className="mt-3 flex flex-wrap gap-3">
              <button
                ref={confirmRevokeButtonRef}
                type="button"
                className={primaryButton}
                disabled={pending !== undefined}
                onClick={() => void submitRevoke()}
              >
                {pending === 'revoke' ? 'Revoking…' : 'Confirm revocation'}
              </button>
              <button
                type="button"
                className={secondaryButton}
                disabled={pending !== undefined}
                onClick={() => {
                  setConfirmingRevoke(false)
                  revokeTriggerRef.current?.focus()
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </section>
    )
  }

  if (state.kind === 'loading') {
    return (
      <Notice title="Eligibility check">
        <p>Checking market and adult eligibility…</p>
      </Notice>
    )
  }

  if (state.kind === 'signed_out') {
    return (
      <Notice title="Sign in again">
        <p>Your session ended or is no longer active. Candidate access is hidden.</p>
        <a href={routes.signIn} className={`${accountLink} mt-4 inline-block`}>Sign in</a>
      </Notice>
    )
  }

  if (state.kind === 'rate_limited') {
    return (
      <>
        <Notice title="Too many requests">
          <p>
            {state.retryAfterSeconds
              ? `Too many eligibility requests. Wait ${state.retryAfterSeconds} seconds before trying again.`
              : 'Too many eligibility requests. Wait a moment before trying again.'}
          </p>
          {message && <p className="mt-2 text-ink">{message}</p>}
          <button type="button" className={`${primaryButton} mt-4`} disabled={pending !== undefined} onClick={reload}>
            Try again
          </button>
        </Notice>
        {renderRevokeSection()}
      </>
    )
  }

  if (state.kind === 'error') {
    return (
      <>
        <Notice title="Eligibility check unavailable">
          <p>We could not verify current market and adult eligibility right now. Candidate features remain closed.</p>
          {message && <p className="mt-2 text-ink">{message}</p>}
          <button type="button" className={`${primaryButton} mt-4`} disabled={pending !== undefined} onClick={reload}>
            Try again
          </button>
        </Notice>
        {renderRevokeSection()}
      </>
    )
  }

  if (state.kind === 'policy_unavailable') {
    return (
      <>
        <div role="status" aria-live="polite">
          <h1 className="font-editorial text-3xl text-ink">Eligibility unavailable</h1>
          <p className="mt-3 text-ink">
            Published market and adult eligibility is currently unavailable. Protected candidate features remain closed.
          </p>
          {message && <p className="mt-2 text-ink">{message}</p>}
        </div>
        <div className="mt-4">
          <button type="button" className={primaryButton} disabled={pending !== undefined} onClick={reload}>
            Retry eligibility check
          </button>
        </div>
        {renderRevokeSection()}
      </>
    )
  }

  if (state.kind === 'eligible') {
    const { view } = state
    return (
      <>
        <div role="status" aria-live="polite">
          <h1 className="font-editorial text-3xl text-ink">Workspace ready</h1>
          <p className="mt-3 text-ink">
            Active market: <strong className="font-semibold">{view.market}</strong> · Policy version{' '}
            <span>{view.marketPolicyVersion}</span> · Statement {view.statementVersion}
          </p>
          <p className="mt-2 text-sm text-ink">
            Recorded via candidate <strong>self-attestation</strong> only ({view.attestedAt}). This confirmation is not
            independent age or legal verification and does not unlock checkout or paid entitlements.
          </p>
          {message && <p className="mt-2 text-sm text-ink">{message}</p>}
        </div>
        <section className="mt-5 rounded-lg border border-slate-200 bg-slate-50 p-4" aria-labelledby="candidate-boundary-heading">
          <h2 id="candidate-boundary-heading" className="text-base font-semibold text-ink">Candidate workspace boundary</h2>
          <p className="mt-1 text-sm text-ink">
            Your session satisfies the published market self-attestation check. Protected workspace modules and billing are not active in this release.
          </p>
        </section>
        {renderRevokeSection()}
      </>
    )
  }

  const { view } = state
  const selected = view.markets.find(({ code }) => code === selectedMarket)
  const heading = stalePolicyNotice
    ? 'Review updated eligibility policy'
    : view.status === 'market_unavailable'
      ? 'Previous market unavailable'
      : 'Confirm market and adult eligibility'

  return (
    <>
      <div role="status" aria-live="polite">
        <h1 className="font-editorial text-3xl text-ink">{heading}</h1>
        <p className="mt-3 text-ink">
          {view.status === 'market_unavailable'
            ? 'Your earlier market attestation is no longer active under current published rules. Select an available market below and confirm its statement to continue.'
            : 'No current market and adult self-attestation is active for this account. Select an applicable published market and confirm its statement.'}
        </p>
        {message && <p className="mt-2 rounded-md border border-slate-300 bg-slate-50 p-3 text-sm text-ink">{message}</p>}
      </div>

      <form
        className="mt-5 space-y-5"
        onSubmit={(event) => {
          event.preventDefault()
          if (selected) void submitAttestation(selected)
        }}
      >
        <fieldset className="space-y-3">
          <legend className="text-base font-semibold text-ink">Available published markets</legend>
          {view.markets.map((market) => {
            const radioId = `elig-market-${market.code}`
            return (
              <label
                key={market.code}
                htmlFor={radioId}
                className="flex cursor-pointer items-start gap-3 rounded-lg border border-slate-300 bg-white p-3.5"
              >
                <input
                  id={radioId}
                  type="radio"
                  name="eligibility-market"
                  value={market.code}
                  checked={selectedMarket === market.code}
                  disabled={pending !== undefined}
                  onChange={() => {
                    setSelectedMarket(market.code)
                    setConfirmed(false)
                  }}
                  className="mt-1 h-4 w-4 accent-primary"
                />
                <span className="text-sm text-ink">
                  <span className="block font-semibold">{market.code} (Minimum age {market.minimumAgeYears}+)</span>
                  <span className="block text-xs text-slate-700">
                    Policy {market.marketPolicyVersion} · Statement {market.statement.version} · Self-attestation only
                  </span>
                </span>
              </label>
            )
          })}
        </fieldset>

        {selected && (
          <div className="rounded-lg border border-slate-300 bg-slate-50 p-4" aria-labelledby="selected-statement-heading">
            <h2 id="selected-statement-heading" className="text-base font-semibold text-ink">
              Statement for {selected.code} (Policy {selected.marketPolicyVersion})
            </h2>
            <p className="mt-2 whitespace-pre-wrap text-sm text-ink">{selected.statement.text}</p>
            <label htmlFor="eligibility-confirm-checkbox" className="mt-4 flex items-start gap-3 text-sm text-ink">
              <input
                id="eligibility-confirm-checkbox"
                type="checkbox"
                checked={confirmed}
                disabled={pending !== undefined}
                onChange={(event) => setConfirmed(event.target.checked)}
                className="mt-1 h-4 w-4 accent-primary"
              />
              <span>
                I confirm that I satisfy the minimum adult age ({selected.minimumAgeYears}+) and statement for{' '}
                {selected.code} via self-attestation.
              </span>
            </label>
          </div>
        )}

        <button
          type="submit"
          className={primaryButton}
          disabled={!selected || !confirmed || pending !== undefined}
        >
          {pending === 'attest' ? 'Confirming…' : 'Confirm and submit self-attestation'}
        </button>
      </form>

      {renderRevokeSection()}
    </>
  )
}
