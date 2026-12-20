import type { ReactNode } from 'react'
import { routes } from '@resume-studio/config/routes'

export const accountLink = 'text-primary font-semibold underline underline-offset-4'
export function IdentityFrame({ children }: { children: ReactNode }) {
  return (
    <main className="grid min-h-dvh place-items-center bg-canvas px-4 py-12 text-ink">
      <div className="w-full max-w-md">
        <a href={routes.home} className={accountLink}>Resume Studio</a>
        <section className="mt-6 rounded-xl border border-slate-200 bg-white p-5 shadow-sm sm:p-8" aria-label="Account access">
          {children}
        </section>
      </div>
    </main>
  )
}

export function Notice({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div role="status" aria-live="polite">
      <h1 className="font-editorial text-3xl">{title}</h1>
      <div className="mt-3 text-muted">{children}</div>
    </div>
  )
}
