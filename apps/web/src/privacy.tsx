import { useEffect, useRef, useState } from 'react'
import { authIngress } from '@resume-studio/api-contract/auth'
import { consentReceipt, privacyError, privacyView } from '@resume-studio/api-contract/privacy'
import type { PrivacyView } from '@resume-studio/api-contract/privacy'
import { routes } from '@resume-studio/config/routes'
import { accountLink, Notice } from './auth-frame.tsx'

type AvailableView = Extract<PrivacyView, { status: 'available' }>
type LoadState =
  | { kind: 'loading' }
  | { kind: 'available'; view: AvailableView }
  | { kind: 'unavailable' }
  | { kind: 'rate_limited' }
  | { kind: 'error' }
  | { kind: 'signed_out' }

const button = 'rounded-md bg-primary px-5 py-3 font-semibold text-white focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary disabled:opacity-60'

function newRequestId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID()
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function PrivacyScreen({ sessionId }: { sessionId?: string }) {
  const [state, setState] = useState<LoadState>({ kind: 'loading' })
  const [pending, setPending] = useState<'granted' | 'withdrawn'>()
  const [message, setMessage] = useState<string>()
  const generation = useRef(0)
  const controllerRef = useRef<AbortController | null>(null)
  const requestIdRef = useRef<{ key: string; id: string } | null>(null)

  async function load(gen: number): Promise<LoadState['kind'] | undefined> {
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    try {
      const response = await fetch(routes.privacy, {
        credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
      })
      if (controller.signal.aborted || generation.current !== gen) return
      if (response.status === 401 || response.status === 403) { setState({ kind: 'signed_out' }); return 'signed_out' }
      if (response.status === 429) { setState({ kind: 'rate_limited' }); return 'rate_limited' }
      if (response.status === 503) { setState({ kind: 'unavailable' }); return 'unavailable' }
      if (!response.ok) { setState({ kind: 'error' }); return 'error' }
      const parsed = privacyView.safeParse(await response.json())
      if (controller.signal.aborted || generation.current !== gen) return
      if (!parsed.success) { setState({ kind: 'error' }); return 'error' }
      const next: LoadState = parsed.data.status === 'available'
        ? { kind: 'available', view: parsed.data } : { kind: 'unavailable' }
      setState(next)
      return next.kind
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
    setState({ kind: 'loading' })
    void load(generation.current)
  }

  useEffect(() => {
    generation.current += 1
    const gen = generation.current
    setState({ kind: 'loading' })
    setMessage(undefined)
    setPending(undefined)
    requestIdRef.current = null
    void load(gen)
    return () => {
      generation.current += 1
      controllerRef.current?.abort()
    }
    // Load on mount and whenever the signed-in session changes; late responses
    // from a previous session are ignored through the generation guard.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId])

  async function decide(decision: 'granted' | 'withdrawn') {
    if (pending) return
    const view = state.kind === 'available' ? state.view : undefined
    if (decision === 'granted' && !view) return
    const key = decision === 'granted' ? `granted:${view!.policy.version}` : 'withdrawn'
    if (!requestIdRef.current || requestIdRef.current.key !== key) {
      requestIdRef.current = { key, id: newRequestId() }
    }
    generation.current += 1
    const gen = generation.current
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setPending(decision)
    setMessage(undefined)
    try {
      const response = await fetch(routes.privacyConsent, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
        headers: { 'content-type': 'application/json', [authIngress.action]: authIngress.privacy },
        body: JSON.stringify(decision === 'granted'
          ? { requestId: requestIdRef.current.id, purpose: 'optional-analytics', decision, expectedPolicyVersion: view!.policy.version }
          : { requestId: requestIdRef.current.id, purpose: 'optional-analytics', decision }),
      })
      if (controller.signal.aborted || generation.current !== gen) return
      if (response.ok) {
        if (!consentReceipt.safeParse(await response.json()).success) {
          setPending(undefined)
          setState({ kind: 'error' })
          return
        }
        requestIdRef.current = null
        setPending(undefined)
        const loaded = await load(gen)
        if (loaded === 'unavailable' && decision === 'withdrawn') {
          setMessage('Your withdrawal was recorded.')
        }
        return
      }
      const failure = privacyError.safeParse(await response.json().catch(() => undefined))
      if (controller.signal.aborted || generation.current !== gen) return
      setPending(undefined)
      if (response.status === 401 || response.status === 403) { setState({ kind: 'signed_out' }); return }
      if (response.status === 429) { setState({ kind: 'rate_limited' }); return }
      if (response.status === 503) {
        if (decision === 'granted') {
          requestIdRef.current = null
          setMessage('The privacy notice or policy is currently unavailable. You can still withdraw optional analytics.')
        } else {
          setMessage('Withdrawal could not be saved right now. Try again in a moment.')
        }
        setState({ kind: 'unavailable' })
        return
      }
      if (response.status === 409 && failure.success && failure.data.status === 'stale_policy') {
        requestIdRef.current = null
        setMessage('The privacy notice changed. Review the current notice and choose again.')
        await load(gen)
        return
      }
      if (response.status === 409) {
        requestIdRef.current = null
        setMessage('That choice was already recorded or conflicts with a newer choice. Review the current status.')
        await load(gen)
        return
      }
      setState({ kind: 'error' })
    } catch {
      if (controller.signal.aborted || generation.current !== gen) return
      setPending(undefined)
      setState({ kind: 'error' })
    }
  }

  if (state.kind === 'loading') return <Notice title="Privacy settings">Loading privacy controls…</Notice>
  if (state.kind === 'signed_out') return (
    <Notice title="Sign in again">
      <p>Your session ended or changed. Sign in again to view privacy settings.</p>
      <a href={routes.signIn} className={`${accountLink} mt-4 block`}>Sign in</a>
    </Notice>
  )
  if (state.kind === 'rate_limited') return (
    <Notice title="Too many requests">
      <p>Wait a moment before trying again.</p>
      <button type="button" className={`${button} mt-4`} onClick={reload}>Try again</button>
    </Notice>
  )
  if (state.kind === 'error') return (
    <Notice title="Privacy settings unavailable">
      <p>Privacy controls could not be loaded. Try again in a moment.</p>
      <button type="button" className={`${button} mt-4`} onClick={reload}>Try again</button>
    </Notice>
  )
  if (state.kind === 'unavailable') return (
    <>
      <h1 className="font-editorial text-3xl">Privacy settings</h1>
      <div className="mt-3 text-muted" role="status" aria-live="polite">
        <p>The privacy notice or policy is currently unavailable. Optional analytics remains off.</p>
        {message && <p className="mt-2">{message}</p>}
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-4">
        <button type="button" className={button} disabled={pending !== undefined}
          onClick={() => void decide('withdrawn')}>
          {pending === 'withdrawn' ? 'Saving…' : 'Withdraw optional analytics'}
        </button>
        <button type="button" className={accountLink} disabled={pending !== undefined} onClick={reload}>
          Try again
        </button>
      </div>
    </>
  )

  const { view } = state
  const granted = view.consent.status === 'granted'
  return (
    <>
      <h1 className="font-editorial text-3xl">Privacy settings</h1>
      <p className="mt-3 text-muted">Notice version {view.policy.notice.version}</p>
      <p className="mt-3 whitespace-pre-wrap">{view.policy.notice.text}</p>
      <div className="mt-4 text-muted" role="status" aria-live="polite">
        <p>
          {granted ? 'Optional analytics is on.'
            : view.consent.status === 'withdrawn' ? 'Optional analytics is off. Your withdrawal was recorded.'
              : 'Optional analytics is off by default.'}
        </p>
        {view.consent.recordedAt && <p className="mt-1">Recorded {view.consent.recordedAt}</p>}
        <p className="mt-2">This choice applies only to optional analytics. It does not control hosted AI or other processing.</p>
        {message && <p className="mt-2">{message}</p>}
      </div>
      <button type="button" className={`${button} mt-4`} disabled={pending !== undefined}
        onClick={() => void decide(granted ? 'withdrawn' : 'granted')}>
        {pending ? 'Saving…' : granted ? 'Withdraw optional analytics' : 'Allow optional analytics'}
      </button>
    </>
  )
}
