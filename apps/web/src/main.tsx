import { lazy, Suspense, useEffect, useState } from 'react'
import type { CSSProperties } from 'react'
import { createRoot } from 'react-dom/client'
import { authPresentationSchema } from '@resume-studio/config/auth-presentation'
import { isAuthShellPath, routes } from '@resume-studio/config/routes'
import {
  admitPresentationProjection, presentationProjectionSchema, seedPresentationProjection,
} from '@resume-studio/config/projection'
import { presentationStyle } from '@resume-studio/config/presentation'
import { accountLink, IdentityFrame, Notice } from './auth-frame.tsx'
import '@resume-studio/ui/theme.css'

const IdentityScreen = lazy(() => import('./auth.tsx'))

function App() {
  const [presentation, setPresentation] = useState(seedPresentationProjection)
  useEffect(() => {
    const controller = new AbortController()
    void fetch(routes.workspacePresentation, { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) return
        const parsed = presentationProjectionSchema.safeParse(await response.json())
        if (!parsed.success || controller.signal.aborted) return
        setPresentation((current) => {
          const admitted = admitPresentationProjection(current, parsed.data)
          return admitted.status === 'admitted' ? admitted.current : current
        })
      })
      .catch(() => undefined)
    return () => controller.abort()
  }, [])
  const [config, setConfig] = useState<unknown>()
  const [loading, setLoading] = useState(isAuthShellPath(window.location.pathname))
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!isAuthShellPath(window.location.pathname)) return
    const controller = new AbortController()
    void fetch(routes.authPresentation, { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        if (response.ok) setConfig(authPresentationSchema.parse(await response.json()))
      })
      .catch(() => undefined)
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [attempt])
  const effective = authPresentationSchema.safeParse(config)
  const active = presentation.presentation
  return (
    <div style={presentationStyle(active) as CSSProperties} data-presentation-version={active.version}
      data-publication-version={presentation.publicationVersion}>
      {effective.success ? (
        window.location.pathname === routes.signUp ?
          <IdentityFrame><Notice title={effective.data.copy.signupClosed}>
            <a href={routes.signIn} className={accountLink}>{effective.data.copy.existingAccount}</a>
          </Notice></IdentityFrame> :
          <Suspense fallback={<IdentityFrame><Notice title="Opening account access">Loading sign-in.</Notice></IdentityFrame>}>
            <IdentityScreen config={effective.data} primaryColor={active.brand['--rs-brand-primary']} />
          </Suspense>
      ) :
        <IdentityFrame>
          {loading ? <Notice title="Opening account access">Checking availability.</Notice> :
            <Notice title="Workspace unavailable">
              <p>The Resume Studio workspace is currently unavailable.</p>
              {isAuthShellPath(window.location.pathname) && (
                <button className="mt-4 underline" type="button" onClick={() => {
                  setLoading(true)
                  setAttempt((current) => current + 1)
                }}>Try again</button>
              )}
            </Notice>}
        </IdentityFrame>}
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
