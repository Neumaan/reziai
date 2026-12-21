import {
  authError, authIngress, clerkSessionCookie, sessionResult, setupInput, verifiedAccount,
} from '@resume-studio/api-contract/auth'
import { consentInput, consentReceipt, privacyError, privacyView } from '@resume-studio/api-contract/privacy'
import {
  eligibilityError, eligibilityInput, eligibilityReceipt, eligibilityView,
} from '@resume-studio/api-contract/eligibility'
import { readGatewayAuthDeployment } from '@resume-studio/config/deployment'
import { routes } from '@resume-studio/config/routes'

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
    const setup = url.pathname === routes.authAccount
    const privacy = url.pathname === routes.privacy
    const consent = url.pathname === routes.privacyConsent
    const eligibility = url.pathname === routes.eligibility
    const attestation = url.pathname === routes.eligibilityAttestation
    const known = setup || privacy || consent || eligibility || attestation || url.pathname === routes.authSession
    if (url.origin !== deployment.origin || !known) {
      return response({ status: 'access_denied' }, 403)
    }
    const mutation = setup || consent || attestation
    if (request.method !== (mutation ? 'POST' : 'GET')) return response({ status: 'invalid_request' }, 405)
    const source = request.headers.get('origin')
    const fetchSite = request.headers.get('sec-fetch-site')
    if ((source !== null && source !== deployment.origin) || (fetchSite !== null && fetchSite !== 'same-origin')) {
      return response({ status: 'access_denied' }, 403)
    }
    const action = setup
      ? authIngress.setup
      : consent
        ? authIngress.privacy
        : attestation
          ? authIngress.eligibility
          : undefined
    if (action && (source !== deployment.origin || request.headers.get(authIngress.action) !== action)) {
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
    if (setup) {
      const parsedBody = setupInput.safeParse(await readJsonBody(request, authIngress.setupBodyLimit))
      if (!parsedBody.success) return response({ status: 'invalid_request' }, 400)
      body = JSON.stringify(parsedBody.data)
      headers.set('content-type', 'application/json')
      headers.set(authIngress.action, authIngress.setup)
    }
    if (consent) {
      const parsedBody = consentInput.safeParse(await readJsonBody(request, authIngress.privacyBodyLimit))
      if (!parsedBody.success) return response({ status: 'invalid_request' }, 400)
      body = JSON.stringify(parsedBody.data)
      headers.set('content-type', 'application/json')
      headers.set(authIngress.action, authIngress.privacy)
    }
    if (attestation) {
      const parsedBody = eligibilityInput.safeParse(await readJsonBody(request, authIngress.eligibilityBodyLimit))
      if (!parsedBody.success) return response({ status: 'invalid_request' }, 400)
      body = JSON.stringify(parsedBody.data)
      headers.set('content-type', 'application/json')
      headers.set(authIngress.action, authIngress.eligibility)
    }
    const upstream = await transport(new URL(url.pathname, deployment.apiOrigin), {
      method: request.method, headers, body, signal: request.signal, redirect: 'error',
    })
    const successSchema = setup
      ? verifiedAccount
      : consent
        ? consentReceipt
        : privacy
          ? privacyView
          : attestation
            ? eligibilityReceipt
            : eligibility
              ? eligibilityView
              : sessionResult
    const parsed = (upstream.status === 200
      ? successSchema
      : (eligibility || attestation)
        ? eligibilityError
        : (privacy || consent)
          ? privacyError
          : authError).parse(await upstream.json())
    return response(parsed, upstream.status, upstream.status === 429 ? upstream.headers.get('retry-after') : null)
  } catch {
    return response({ status: 'unavailable' }, 503)
  }
}
