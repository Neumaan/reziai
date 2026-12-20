import { clerkAuthContentSecurityPolicy, readBrowserAuthDeployment, readSiteDeployment } from '@resume-studio/config/deployment'
import { seedPresentationProjection } from '@resume-studio/config/projection'
import { authPresentation } from '@resume-studio/config/auth-presentation'
import { isAuthShellPath, isWorkspacePath, routes } from '@resume-studio/config/routes'

type Bindings = {
  APP_ENVIRONMENT: string
  PUBLIC_ORIGIN: string
  AUTH_MODE?: string
  CLERK_PUBLISHABLE_KEY?: string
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

export default {
  async fetch(request: Request, env: Bindings) {
    const url = new URL(request.url)
    let deployment: ReturnType<typeof readBrowserAuthDeployment>
    try {
      if (url.origin !== readSiteDeployment(env).origin || !isWorkspacePath(url.pathname)) {
        return privateResponse('Not found', 404)
      }
      deployment = readBrowserAuthDeployment(env)
    } catch {
      return privateResponse('Workspace unavailable', 503)
    }
    if (!['GET', 'HEAD'].includes(request.method)) {
      return privateResponse('Method not allowed', 405, new Headers({ Allow: 'GET, HEAD' }))
    }

    if (url.pathname === routes.workspacePresentation) {
      return privateResponse(request.method === 'HEAD' ? null : JSON.stringify(seedPresentationProjection),
        200, new Headers({ 'content-type': 'application/json' }))
    }
    if (url.pathname === routes.authPresentation) {
      return deployment ?
        privateResponse(request.method === 'HEAD' ? null : JSON.stringify(authPresentation(deployment)),
          200, new Headers({ 'content-type': 'application/json' })) :
        privateResponse(null, 503)
    }
    const assetPrefix = `${routes.workspace}/assets/`
    if (url.pathname.startsWith(assetPrefix)) {
      url.pathname = url.pathname.slice(routes.workspace.length)
      return env.ASSETS.fetch(new Request(url, { method: request.method }))
    }

    // The workspace shell carries no account data. Unsupported candidate and operator routes remain closed.
    const shell = await env.ASSETS.fetch(new Request(new URL('/index.html', url), { method: request.method }))
    const enabled = Boolean(deployment && isAuthShellPath(url.pathname))
    const csp = deployment && enabled && url.pathname !== routes.signUp ? clerkAuthContentSecurityPolicy(deployment) : undefined
    return privateResponse(request.method === 'HEAD' ? null : shell.body,
      shell.ok && enabled ? 200 : 503, shell.headers, csp)
  },
}
