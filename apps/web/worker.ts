import {
  clerkAuthContentSecurityPolicy,
  readBrowserAuthDeployment,
  readPresentationSourceDeployment,
  readPresentationSourceTimeoutMs,
  readSiteDeployment,
} from '@resume-studio/config/deployment'
import {
  createLegalProjectionCache,
  createPresentationCache,
  fetchLegalProjectionSnapshot,
  fetchPresentationSnapshot,
  publicLegalProjection,
} from '@resume-studio/config/projection'
import { authPresentation } from '@resume-studio/config/auth-presentation'
import { isAuthShellPath, isCheckoutReturnPath, isWorkspacePath, routes } from '@resume-studio/config/routes'

type Bindings = {
  APP_ENVIRONMENT: string
  PUBLIC_ORIGIN: string
  AUTH_MODE?: string
  CLERK_PUBLISHABLE_KEY?: string
  PRESENTATION_API_ORIGIN?: string
  PRESENTATION_TIMEOUT_MS?: string
  API?: { fetch(request: Request): Promise<Response> }
  ASSETS: { fetch(request: Request): Promise<Response> }
}

function privateResponse(body: BodyInit | null, status: number, initialHeaders?: Headers, csp?: string) {
  const headers = new Headers(initialHeaders)
  headers.set('Cache-Control', 'no-store')
  headers.set('X-Robots-Tag', 'noindex, nofollow')
  headers.set('X-Content-Type-Options', 'nosniff')
  headers.set('Content-Security-Policy', csp ?? "frame-ancestors 'none'; object-src 'none'; base-uri 'none'")
  return new Response(body, { status, headers })
}

export function createWorkspaceWorker(transport: typeof fetch = fetch) {
  const caches = new Map<string, ReturnType<typeof createPresentationCache>>()
  const legalCaches = new Map<string, ReturnType<typeof createLegalProjectionCache>>()

  function cacheFor(environment: ReturnType<typeof readSiteDeployment>['environment'], key: string) {
    const cacheKey = `${environment}:${key}`
    let entry = caches.get(cacheKey)
    if (!entry) {
      entry = createPresentationCache(environment)
      caches.set(cacheKey, entry)
    }
    return entry
  }

  function legalCacheFor(environment: ReturnType<typeof readSiteDeployment>['environment'], key: string) {
    const cacheKey = `${environment}:${key}`
    let entry = legalCaches.get(cacheKey)
    if (!entry) {
      entry = createLegalProjectionCache(environment)
      legalCaches.set(cacheKey, entry)
    }
    return entry
  }

  return {
    async fetch(request: Request, env: Bindings) {
      const url = new URL(request.url)
      let site: ReturnType<typeof readSiteDeployment>
      let deployment: ReturnType<typeof readBrowserAuthDeployment>
      let presentationSource: ReturnType<typeof readPresentationSourceDeployment>
      let presentationTimeoutMs: number
      try {
        site = readSiteDeployment(env)
        if (url.origin !== site.origin || !isWorkspacePath(url.pathname)) {
          return privateResponse('Not found', 404)
        }
        deployment = readBrowserAuthDeployment(env)
        presentationSource = readPresentationSourceDeployment(env)
        presentationTimeoutMs = presentationSource?.timeoutMs ?? readPresentationSourceTimeoutMs(env)
      } catch {
        return privateResponse('Workspace unavailable', 503)
      }
      if (!['GET', 'HEAD'].includes(request.method)) {
        return privateResponse('Method not allowed', 405, new Headers({ Allow: 'GET, HEAD' }))
      }

      if (url.pathname === routes.workspacePresentation) {
        const apiOrigin = presentationSource?.apiOrigin ?? (env.API ? 'http://api.internal' : undefined)
        const cache = cacheFor(site.environment, apiOrigin ?? 'seed')
        if (apiOrigin) {
          const fetcher: typeof fetch = env.API
            ? (input, init) => env.API!.fetch(new Request(input, init))
            : transport
          const snapshot = await fetchPresentationSnapshot(
            apiOrigin,
            site.environment,
            presentationTimeoutMs,
            fetcher,
            routes.apiPresentation,
          )
          if (snapshot) cache.admit(snapshot)
        }
        return privateResponse(
          request.method === 'HEAD' ? null : JSON.stringify(cache.safeFallback()),
          200,
          new Headers({ 'content-type': 'application/json' }),
        )
      }
      if (url.pathname === routes.workspaceLegal) {
        const apiOrigin = presentationSource?.apiOrigin ?? (env.API ? 'http://api.internal' : undefined)
        const legalCache = legalCacheFor(site.environment, apiOrigin ?? 'seed')
        let projection = publicLegalProjection(legalCache.read().publicationVersion)
        if (apiOrigin) {
          const fetcher: typeof fetch = env.API
            ? (input, init) => env.API!.fetch(new Request(input, init))
            : transport
          const snapshot = await fetchLegalProjectionSnapshot(
            apiOrigin,
            site.environment,
            presentationTimeoutMs,
            fetcher,
            routes.apiPublicLegal,
          )
          if (snapshot) {
            const admission = legalCache.admit(snapshot)
            if (admission.status === 'admitted' || admission.status === 'duplicate') {
              projection = admission.current
            }
          }
        }
        return privateResponse(
          request.method === 'HEAD' ? null : JSON.stringify(projection),
          200,
          new Headers({ 'content-type': 'application/json' }),
        )
      }
      if (url.pathname === routes.authPresentation) {
        return deployment
          ? privateResponse(request.method === 'HEAD' ? null : JSON.stringify(authPresentation(deployment)),
            200, new Headers({ 'content-type': 'application/json' }))
          : privateResponse(null, 503)
      }
      const assetPrefix = `${routes.workspace}/assets/`
      if (url.pathname.startsWith(assetPrefix)) {
        url.pathname = url.pathname.slice(routes.workspace.length)
        return env.ASSETS.fetch(new Request(url, { method: request.method }))
      }

      // Topic 12.3 §6 (checkpoint 12.3.1): the hosted-checkout success/cancel return
      // destinations are navigation only. The incoming checkout UUID, callback outcome
      // and any query data carry no authority and are discarded; the browser strips them
      // from navigation by redirecting to the canonical account-status page. The
      // redirect performs zero writes, zero settlement and zero grant effects.
      if (isCheckoutReturnPath(url.pathname)) {
        return privateResponse(null, 302, new Headers({ location: routes.checkoutStatus }))
      }

      // The workspace shell carries no account data. Unsupported candidate and operator routes remain closed.
      const shell = await env.ASSETS.fetch(new Request(new URL('/index.html', url), { method: request.method }))
      const enabled = Boolean(deployment && isAuthShellPath(url.pathname))
      const csp = deployment && enabled && url.pathname !== routes.signUp ? clerkAuthContentSecurityPolicy(deployment) : undefined
      return privateResponse(request.method === 'HEAD' ? null : shell.body,
        shell.ok && enabled ? 200 : 503, shell.headers, csp)
    },
  }
}

export default createWorkspaceWorker()
