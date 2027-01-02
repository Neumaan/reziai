import { ClerkFailed, ClerkLoaded, ClerkLoading, ClerkProvider, SignIn, UserProfile, useAuth, useClerk } from '@clerk/react'
import { useEffect, useRef, useState } from 'react'
import { accountLink as link, IdentityFrame, Notice } from './auth-frame.tsx'
import { PrivacyScreen } from './privacy.tsx'
import { EligibilityGate } from './eligibility.tsx'
import { CheckoutStatusScreen } from './checkout-status.tsx'
import { checkoutVisitFor, discardCheckoutVisitSchedule } from './checkout-visit.ts'
import type { CheckoutVisit } from './checkout-visit.ts'
import { PolicyAcceptanceGate, PolicyChangeBanner } from './policy.tsx'
import { authError, authIngress, sessionResult } from '@resume-studio/api-contract/auth'
import type { authPresentationSchema } from '@resume-studio/config/auth-presentation'
import { authContinuation, routes } from '@resume-studio/config/routes'

type AuthView = Awaited<ReturnType<typeof readAccess>>
const button = 'rounded-md bg-primary px-5 py-3 font-semibold text-white focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary disabled:opacity-60'

async function readAccess(signal: AbortSignal, setup = false) {
  try {
    const response = await fetch(setup ? routes.authAccount : routes.authSession, {
      method: setup ? 'POST' : 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
      ...(setup ? {
        headers: { 'content-type': 'application/json', [authIngress.action]: authIngress.setup },
        body: '{}',
      } : {}),
    })
    if (response.ok) return sessionResult.parse(await response.json())
    return authError.parse(await response.json())
  } catch {
    return { status: 'unavailable' } as const
  }
}

function SessionAccess({ signInTitle }: { signInTitle: string }) {
  const { sessionId, getToken } = useAuth()
  const { signOut } = useClerk()
  const [view, setView] = useState<{ sessionId: string; result: AuthView; checkout?: CheckoutVisit }>()
  const [attempt, setAttempt] = useState(0)
  const [operation, setOperation] = useState<'setup' | 'signout' | 'signout_failed'>()
  const [operationController, setOperationController] = useState<AbortController>()
  // One bounded in-memory checkout visit survives same-session revalidation but is
  // discarded on sign-out, session replacement, revocation or account change.
  const accessRead = useRef<AbortController | undefined>(undefined)
  const visitRef = useRef<CheckoutVisit | undefined>(undefined)
  const path = window.location.pathname
  const continuation = authContinuation(window.location.search)
  function retry() {
    accessRead.current?.abort()
    setView(undefined)
    setAttempt((value) => value + 1)
  }

  function applyAccess(verifiedSession: string, result: AuthView) {
    let checkout: CheckoutVisit | undefined
    if (result.status === 'verified') {
      if (path === routes.checkoutStatus) checkout = checkoutVisitFor(visitRef.current, verifiedSession, result.accountId)
      visitRef.current = checkout
    } else if (result.status === 'setup_required' || result.status === 'access_denied' ||
        result.status === 'enrollment_closed' || result.status === 'sign_in_required' ||
        result.status === 'session_expired') {
      visitRef.current = undefined
    } else if (visitRef.current) {
      // A transient auth failure retains the caps but discards the automatic schedule.
      discardCheckoutVisitSchedule(visitRef.current)
    }
    setView({ sessionId: verifiedSession, result, checkout })
  }

  // §3.6: the shell owns the retained checkout visit, so it observes visibility
  // loss across the visit's complete lifetime — including authentication-revalidation
  // windows where the checkout screen is unmounted and its own visibility listener
  // is gone. Actual visibility loss discards the retained schedule at the visit
  // level (idempotent with the mounted screen's discard); authentication
  // revalidation alone conceals and permits eligible restoration. A later show
  // cannot erase the recorded discard, and a manual recheck's response may still
  // schedule a fresh recheck within the original visit budget.
  useEffect(() => {
    if (path !== routes.checkoutStatus) return
    const discardRetainedVisit = () => {
      if (document.visibilityState !== 'hidden') return
      const visit = visitRef.current
      if (visit) discardCheckoutVisitSchedule(visit)
    }
    document.addEventListener('visibilitychange', discardRetainedVisit)
    return () => document.removeEventListener('visibilitychange', discardRetainedVisit)
  }, [path])
  useEffect(() => {
    if (!sessionId) return
    const controller = new AbortController()
    accessRead.current = controller
    const refresh = () => {
      if (document.visibilityState === 'visible') retry()
    }
    window.addEventListener('focus', refresh)
    void (async () => {
      let result = await readAccess(controller.signal)
      if (result.status === 'session_expired' && !controller.signal.aborted) {
        try {
          if (await getToken({ skipCache: true })) result = await readAccess(controller.signal)
        } catch {
          result = { status: 'unavailable' }
        }
      }
      if (!controller.signal.aborted) applyAccess(sessionId, result)
    })()
    return () => {
      window.removeEventListener('focus', refresh)
      controller.abort()
    }
  }, [sessionId, path, attempt, getToken])
  useEffect(() => () => operationController?.abort(), [operationController, sessionId])

  async function setup() {
    if (!sessionId || operation) return
    const controller = new AbortController()
    setOperationController(controller)
    setOperation('setup')
    const result = await readAccess(controller.signal, true)
    if (!controller.signal.aborted) {
      applyAccess(sessionId, result)
      setOperation(undefined)
    }
  }

  async function endSession() {
    operationController?.abort()
    accessRead.current?.abort()
    visitRef.current = undefined
    setView(undefined)
    setOperation('signout')
    try {
      await signOut({ redirectUrl: routes.signIn })
    } catch {
      setOperation('signout_failed')
    }
  }

  if (operation === 'signout' || operation === 'signout_failed') return (
    <Notice title={operation === 'signout' ? 'Signing out' : 'Sign-out unavailable'}>
      {operation === 'signout_failed' && <button type="button" className={button} onClick={() => void endSession()}>Retry sign-out</button>}
    </Notice>
  )
  if (!sessionId) return path === routes.signIn ? (
    <>
      <h1 className="sr-only">{signInTitle}</h1>
      <SignIn routing="hash" withSignUp={false} forceRedirectUrl={routes.workspace + continuation} />
    </>
  ) : <Notice title={signInTitle}><a href={routes.signIn + continuation} className={link}>Sign in</a></Notice>

  const result = view?.sessionId === sessionId ? view.result : undefined
  const checkoutVisit = view?.sessionId === sessionId ? view.checkout : undefined
  return (
    <>
      {!result && <Notice title="Checking your session">Verifying account access.</Notice>}
      {result?.status === 'setup_required' && (
        <Notice title="Finish account setup">
          <p>Create your Resume Studio account for this verified sign-in.</p>
          <button type="button" className={`${button} mt-4`} disabled={operation === 'setup'}
            onClick={() => void setup()}>{operation === 'setup' ? 'Setting up account…' : 'Set up account'}</button>
        </Notice>
      )}
      {result?.status === 'verified' && (
        path === routes.account ? (
          <>
            <PolicyChangeBanner sessionId={sessionId} />
            <h1 className="mb-5 font-editorial text-3xl">Account settings</h1>
            <UserProfile routing="hash" />
            <nav aria-label="Workspace and privacy links" className="mt-4 flex flex-wrap gap-4">
              <a href={routes.workspace} className={link}>Workspace eligibility</a>
              <a href={routes.privacySettings} className={link}>Privacy settings</a>
              <a href={routes.policySettings} className={link}>Policy &amp; terms</a>
            </nav>
          </>
        ) : path === routes.privacySettings ? (
          <>
            <PolicyChangeBanner sessionId={sessionId} />
            <PrivacyScreen sessionId={sessionId} />
            <nav aria-label="Workspace and account links" className="mt-4 flex flex-wrap gap-4">
              <a href={routes.workspace} className={link}>Workspace eligibility</a>
              <a href={routes.account} className={link}>Account settings</a>
              <a href={routes.policySettings} className={link}>Policy &amp; terms</a>
            </nav>
          </>
        ) : path === routes.policySettings ? (
          <>
            <PolicyAcceptanceGate sessionId={sessionId} onSessionLost={retry} />
            <nav aria-label="Workspace, privacy and account links" className="mt-6 flex flex-wrap gap-4 border-t border-slate-200 pt-4 text-sm">
              <a href={routes.workspace} className={link}>Workspace eligibility</a>
              <a href={routes.privacySettings} className={link}>Privacy settings</a>
              <a href={routes.account} className={link}>Account settings</a>
              <a href={routes.terms} className={link}>Terms</a>
              <a href={routes.privacyPage} className={link}>Privacy Notice</a>
            </nav>
          </>
        ) : checkoutVisit ? (
          <>
            <PolicyChangeBanner sessionId={sessionId} />
            <CheckoutStatusScreen key={checkoutVisit.accountId} visit={checkoutVisit} />
            <nav aria-label="Workspace and account links" className="mt-6 flex flex-wrap gap-4 border-t border-slate-200 pt-4 text-sm">
              <a href={routes.workspace} className={link}>Workspace</a>
              <a href={routes.account} className={link}>Account settings</a>
              <a href={routes.policySettings} className={link}>Policy &amp; terms</a>
            </nav>
          </>
        ) : (
          <>
            <PolicyChangeBanner sessionId={sessionId} />
            <EligibilityGate sessionId={sessionId} onSessionLost={retry} />
            <nav aria-label="Account and privacy links" className="mt-6 flex flex-wrap gap-4 border-t border-slate-200 pt-4 text-sm">
              <a href={routes.account} className={link}>Account settings</a>
              <a href={routes.privacySettings} className={link}>Privacy settings</a>
              <a href={routes.policySettings} className={link}>Policy &amp; terms</a>
            </nav>
          </>
        )
      )}
      {(result?.status === 'access_denied' || result?.status === 'enrollment_closed') &&
        <Notice title="Account access unavailable">Use an account admitted to this environment.</Notice>}
      {(result?.status === 'sign_in_required' || result?.status === 'session_expired') &&
        <Notice title="Sign in again">End this session and sign in again to continue.</Notice>}
      {(result?.status === 'unavailable' || result?.status === 'rate_limited' || result?.status === 'invalid_request') &&
        <Notice title={result.status === 'rate_limited' ? 'Too many requests' : 'Account access unavailable'}>
          <p>{result.status === 'rate_limited' ? 'Wait a moment before trying again.' : 'Try again in a moment.'}</p>
          <button type="button" className={`${button} mt-4`} onClick={retry}>Try again</button>
        </Notice>}
      <button type="button" className={`${link} mt-5`} onClick={() => void endSession()}>Sign out</button>
    </>
  )
}

function CurrentSession({ signInTitle }: { signInTitle: string }) {
  const { sessionId } = useAuth()
  return <SessionAccess key={sessionId ?? 'signed-out'} signInTitle={signInTitle} />
}

const appearance = {
  elements: {
    cardBox: { width: '100%', maxWidth: '100%', boxShadow: 'none' },
  },
}

export default function IdentityScreen({ config, primaryColor }: {
  config: ReturnType<typeof authPresentationSchema.parse>
  primaryColor: string
}) {
  return (
    <IdentityFrame>
      <ClerkProvider publishableKey={config.publishableKey} allowedRedirectOrigins={[window.location.origin]}
        signInUrl={routes.signIn} signUpUrl={routes.signUp} afterSignOutUrl={routes.signIn}
        appearance={{ ...appearance, variables: { colorPrimary: primaryColor } }} telemetry={false}>
        <ClerkLoading><Notice title="Opening account access">Loading sign-in.</Notice></ClerkLoading>
        <ClerkFailed><Notice title="Sign-in unavailable">
          <a href={routes.signIn} className={link}>Reload sign-in</a>
        </Notice></ClerkFailed>
        <ClerkLoaded><CurrentSession signInTitle={config.copy.signIn} /></ClerkLoaded>
      </ClerkProvider>
    </IdentityFrame>
  )
}
