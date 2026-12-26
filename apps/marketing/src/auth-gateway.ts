import { authIngress, clerkSessionCookie } from '@resume-studio/api-contract/auth'
import { matchGatewayRoute } from '@resume-studio/api-contract/gateway'
import { readGatewayAuthDeployment } from '@resume-studio/config/deployment'

const privateHeaders = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-robots-tag': 'noindex, nofollow',
  'content-security-policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
}

function response(body: unknown, status: number, retryAfter?: string | null) {
  const headers = new Headers(privateHeaders)
  if (retryAfter && /^[1-9]\d{0,3}$/.test(retryAfter)) headers.set('retry-after', retryAfter)
  return Response.json(body, { status, headers })
}

async function readJsonBody(request: Request, limit: number) {
  if (!request.body || request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return
  const reader = request.body.getReader()
  let length = 0
  let body = ''
  const decode = new TextDecoder('utf-8', { fatal: true })
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      length += chunk.value.byteLength
      if (length > limit) return
      body += decode.decode(chunk.value, { stream: true })
    }
    return JSON.parse(body + decode.decode()) as unknown
  } catch {
    return
  } finally {
    void reader.cancel().catch(() => undefined)
  }
}

export async function forwardAuth(request: Request, bindings: unknown, transport: typeof fetch = fetch) {
  try {
    const deployment = readGatewayAuthDeployment(bindings)
    if (!deployment) return response({ status: 'unavailable' }, 503)
    const url = new URL(request.url)
    const route = matchGatewayRoute(url.pathname)
    if (url.origin !== deployment.origin || !route) {
      return response({ status: 'access_denied' }, 403)
    }
    if (request.method !== route.method) return response({ status: 'invalid_request' }, 405)
    const source = request.headers.get('origin')
    const fetchSite = request.headers.get('sec-fetch-site')
    if ((source !== null && source !== deployment.origin) || (fetchSite !== null && fetchSite !== 'same-origin')) {
      return response({ status: 'access_denied' }, 403)
    }
    if (route.action && (source !== deployment.origin || request.headers.get(authIngress.action) !== route.action)) {
      return response({ status: 'access_denied' }, 403)
    }
    const token = clerkSessionCookie(request.headers.get('cookie'))
    if (!token) return response({ status: 'sign_in_required' }, 401)
    const ip = request.headers.get('cf-connecting-ip') ??
      (deployment.environment === 'staging' ? undefined : '127.0.0.1')
    if (!ip) return response({ status: 'unavailable' }, 503)
    const headers = new Headers({
      [authIngress.gateway]: deployment.gatewaySecret,
      [authIngress.clientIp]: ip,
      cookie: `__session=${token}`,
    })
    if (source) headers.set('origin', source)
    if (fetchSite) headers.set('sec-fetch-site', fetchSite)
    let body: string | undefined
    if (route.input && route.bodyLimit !== undefined && route.action) {
      const parsedBody = route.input.safeParse(await readJsonBody(request, route.bodyLimit))
      if (!parsedBody.success) return response({ status: 'invalid_request' }, 400)
      body = JSON.stringify(parsedBody.data)
      headers.set('content-type', 'application/json')
      headers.set(authIngress.action, route.action)
    }
    let targetUrl = new URL(url.pathname, deployment.apiOrigin)
    if (route.query) {
      const seenKeys = new Set<string>()
      const queryInput: Record<string, string> = {}
      for (const [key, value] of url.searchParams.entries()) {
        if (seenKeys.has(key)) return response({ status: 'invalid_request' }, 400)
        seenKeys.add(key)
        queryInput[key] = value
      }
      const parsedQuery = route.query.safeParse(queryInput)
      if (!parsedQuery.success) return response({ status: 'invalid_request' }, 400)
      for (const [key, value] of Object.entries(parsedQuery.data as Record<string, unknown>)) {
        if (value !== undefined) targetUrl.searchParams.set(key, String(value))
      }
    }
    const upstream = await transport(targetUrl, {
      method: request.method, headers, body, signal: request.signal, redirect: 'error',
    })
    const parsed = (upstream.status === 200 ? route.successSchema : route.errorSchema).parse(await upstream.json())
    if (upstream.status !== 200 && route.errorStatuses &&
        (!parsed || typeof parsed !== 'object' || !('status' in parsed) || typeof parsed.status !== 'string' ||
          !Object.hasOwn(route.errorStatuses, parsed.status) || route.errorStatuses[parsed.status] !== upstream.status)) {
      return response({ status: 'unavailable' }, 503)
    }
    return response(parsed, upstream.status, upstream.status === 429 ? upstream.headers.get('retry-after') : null)
  } catch {
    return response({ status: 'unavailable' }, 503)
  }
}
