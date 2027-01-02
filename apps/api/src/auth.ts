import { timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  authError, authIngress, clerkSessionCookie, sessionResult, setupInput, verifiedAccount,
} from '@resume-studio/api-contract/auth'
import { authContract } from '@resume-studio/api-contract/auth-routes'
import { eligibilityInput } from '@resume-studio/api-contract/eligibility'
import { policyAcceptanceInput } from '@resume-studio/api-contract/policy'
import { consentInput } from '@resume-studio/api-contract/privacy'
import { readRuntime } from '@resume-studio/config/runtime'
import type { RuntimeContext } from '@resume-studio/config/runtime'
import { authProtocolLimits, readIdentityPolicy } from '@resume-studio/config/auth-policy'
import type { IdentityPolicy } from '@resume-studio/config/auth-policy'
import type { ServerAuthDeployment } from '@resume-studio/config/deployment'
import type { createClerkVerifier } from '@resume-studio/auth'
import { PublicationDeploymentDenied } from '@resume-studio/db/governance'
import type { createIdentityStore, Identity, IdentityContext } from '@resume-studio/db/identity'
import { AuthRateLimited } from '@resume-studio/rate-limit'
import type { AuthLimiter } from '@resume-studio/rate-limit'
import type { z } from 'zod'

export type AuthDependencies = {
  deployment: ServerAuthDeployment
  clerk: Pick<ReturnType<typeof createClerkVerifier>, 'verify' | 'hasRestrictedEnrollment'> & {
    preVerify?: ReturnType<typeof createClerkVerifier>['preVerify']
  }
  store: Pick<ReturnType<typeof createIdentityStore>, 'resolve' | 'provision'>
  limiter: AuthLimiter
  runtimeContext: RuntimeContext
  currentRuntime: () => unknown
  report?: (event: {
    outcome: string
    elapsedMs: number
    environment: string
    policyVersion?: string
    marketPolicyVersion?: string
    trace: string
  }) => void
}

type Status = z.output<typeof authError>['status']

function sendError(reply: FastifyReply, code: number, status: Status, trace?: string) {
  return reply.code(code).send(authError.parse({ status, trace }))
}

function matchesGateway(received: string | string[] | undefined, secret: string) {
  if (typeof received !== 'string') return false
  const supplied = Buffer.from(received)
  const expected = Buffer.from(secret)
  return supplied.length === expected.length && timingSafeEqual(supplied, expected)
}

// Topic 12.3 §1.3 (checkpoint 12.3.2): the request-scoped RS-002 observation surface.
// The recheck closure re-invokes the same RS-002 verifier with the request's current
// validated policy and existing limiter over the original authentication input, outside
// every database transaction, and rechecks the same identity; each observation binds the
// identity-policy version the gateway used. A denied, expired, timed-out or unavailable
// check fails closed at the calling boundary.
export type SessionRecheckResult = { status: 'verified'; expiresAtMs: number } | { status: string }

type VerifiedHandler = (request: FastifyRequest, reply: FastifyReply,
  actor: IdentityContext & {
    accountId: string
    identity: Identity
    identityPolicyVersion: string
    sessionExpiresAt: number
    noteMarketPolicyVersion?: (version: string | undefined) => void
    recheckSession?: () => Promise<SessionRecheckResult>
  }) => Promise<unknown>

export type PublishedRuntimeReader = () => Promise<ReturnType<typeof readRuntime>>

export function authenticatedHandler(deps: AuthDependencies, publishedRuntime?: PublishedRuntimeReader) {
  const { deployment, clerk, limiter, store, runtimeContext, currentRuntime } = deps

  function trustedClient(request: FastifyRequest) {
    if (!matchesGateway(request.headers[authIngress.gateway], deployment.gatewaySecret)) return undefined
    const ip = request.headers[authIngress.clientIp]
    return typeof ip === 'string' && isIP(ip) ? ip : undefined
  }

  return async function handle(request: FastifyRequest, reply: FastifyReply,
    mode: 'session' | 'setup' | 'governance' | 'privacy' | 'eligibility' | 'policy' | 'protected' | 'pass-status' | 'commerce', verified?: VerifiedHandler,
    protectedAction: string = authIngress.protected) {
    const provision = mode === 'setup'
    const started = Date.now()
    const releases: (() => void)[] = []
    let policy: IdentityPolicy | undefined
    let marketPolicyVersion: string | undefined
    let outcome = 'unavailable'
    function fail(code: number, status: Status, trace?: string) {
      outcome = status
      return sendError(reply, code, status, trace)
    }

    try {
      const ip = trustedClient(request)
      if (!ip) return fail(403, 'access_denied')
      const origin = request.headers.origin
      const fetchSite = request.headers['sec-fetch-site']
      if ((origin !== undefined && origin !== deployment.origin) ||
          (fetchSite !== undefined && fetchSite !== 'same-origin')) return fail(403, 'access_denied')
      const mutation = (provision || mode === 'governance' || mode === 'privacy' || mode === 'eligibility' ||
        mode === 'policy' || mode === 'protected' || mode === 'commerce') && request.method !== 'GET'
      if (mutation) {
        const action = provision
          ? authIngress.setup
          : mode === 'privacy'
            ? authIngress.privacy
            : mode === 'eligibility'
              ? authIngress.eligibility
              : mode === 'policy'
                ? authIngress.policy
                : mode === 'protected'
                  ? protectedAction
                  : mode === 'commerce'
                    ? authIngress.commerce
                    : authIngress.governance
        if (origin !== deployment.origin || request.headers[authIngress.action] !== action) {
          return fail(403, 'access_denied')
        }
        if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
            (provision && !setupInput.safeParse(request.body).success) ||
            (mode === 'privacy' && !consentInput.safeParse(request.body).success) ||
            (mode === 'eligibility' && !eligibilityInput.safeParse(request.body).success) ||
            (mode === 'policy' && !policyAcceptanceInput.safeParse(request.body).success)) return fail(400, 'invalid_request')
      }

      const token = clerkSessionCookie(request.headers.cookie)
      if (!token) return fail(401, 'sign_in_required')
      const disconnected = new AbortController()
      const abortOnClose = () => { if (!reply.raw.writableEnded) disconnected.abort() }
      reply.raw.once('close', abortOnClose)
      releases.push(() => { reply.raw.removeListener('close', abortOnClose) })

      // Enforce static protocol ingress rate limits and local JWT signature/claim verification before
      // consulting published PostgreSQL runtime policy so unauthenticated traffic cannot trigger DB reads.
      const preAuthSignal = AbortSignal.any([
        AbortSignal.timeout(Math.max(1, started + authProtocolLimits.preAuthDeadlineMs - Date.now())),
        disconnected.signal,
      ])
      const preAuthBucket = mode === 'eligibility' ? 'preauth.eligibility' : 'preauth.ingress'
      releases.push(await limiter.reserve(
        preAuthBucket,
        ip,
        authProtocolLimits.preAuthIngress,
        authProtocolLimits.preAuthDeadlineMs,
        preAuthSignal,
      ))
      if (clerk.preVerify) {
        const preliminary = await clerk.preVerify(token)
        if (preliminary.status !== 'verified') return fail(401, preliminary.status)
      }

      let runtime
      try {
        runtime = publishedRuntime ? await publishedRuntime() : readRuntime(await currentRuntime(), runtimeContext)
      } catch (error) {
        if (mode === 'pass-status' && error instanceof PublicationDeploymentDenied) return fail(403, 'access_denied')
        throw error
      }
      const identityConfig = runtime.identity
      if (!identityConfig) return fail(503, 'unavailable', request.id)
      policy = readIdentityPolicy(identityConfig.policy, deployment)
      const { rates, authRequestDeadlineMs, providerAttemptTimeoutMs } = policy
      const signal = AbortSignal.any([AbortSignal.timeout(Math.max(1, started + authRequestDeadlineMs - Date.now())), disconnected.signal])
      const ingressBucket = mode === 'eligibility' ? 'eligibility.ingress' : 'ingress'
      const releaseIngress = await limiter.reserve(ingressBucket, ip, rates.ingress, authRequestDeadlineMs, signal)
      releases.push(releaseIngress)
      async function callProvider<T>(read: (attempt: AbortSignal) => Promise<T>) {
        const release = await limiter.reserve('provider', 'clerk', rates.provider, authRequestDeadlineMs, signal)
        try {
          return await read(AbortSignal.any([signal, AbortSignal.timeout(providerAttemptTimeoutMs)]))
        } finally {
          release()
        }
      }
      const session = await clerk.verify(token, policy, signal, callProvider)
      if (session.status !== 'verified') return fail(401, session.status)
      if (Date.now() >= session.expiresAt) return fail(401, 'session_expired')
      const identity = session.identity
      if (provision) {
        if (!identityConfig.restrictedEnrollment) return fail(403, 'enrollment_closed')
        releases.push(await limiter.reserve('provisioning', identity.subject, rates.provisioning, authRequestDeadlineMs, signal))
        if (!await callProvider(clerk.hasRestrictedEnrollment)) return fail(403, 'enrollment_closed')
        if (Date.now() >= session.expiresAt) return fail(401, 'session_expired')
      }
      const deadline = Math.min(started + authRequestDeadlineMs, session.expiresAt)
      const context = { deadline, signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]) }
      const result = await (provision ? store.provision(identity, context) : store.resolve(identity, context))
      if (result.status === 'access_denied') return fail(403, 'access_denied')
      if (result.status === 'verified' && !provision) {
        const accountBucket = mode === 'eligibility' ? 'eligibility.account' : 'account'
        releases.push(await limiter.reserve(accountBucket, result.accountId, rates.account, authRequestDeadlineMs, signal))
      }
      signal.throwIfAborted()
      if (Date.now() >= session.expiresAt) return fail(401, 'session_expired')
      // Topic 12.3 §1.3 (checkpoint 12.3.2): the request-scoped recheck closure over the
      // original authentication input. It carries no reusable claim material out of this
      // request and is dropped with it.
      const recheckSession = async (): Promise<SessionRecheckResult> => {
        signal.throwIfAborted()
        const rechecked = await clerk.verify(token, policy!, signal, callProvider)
        if (rechecked.status !== 'verified') return { status: rechecked.status }
        if (Date.now() >= rechecked.expiresAt) return { status: 'session_expired' }
        if (rechecked.identity.provider !== identity.provider ||
            rechecked.identity.issuer !== identity.issuer ||
            rechecked.identity.subject !== identity.subject) return { status: 'access_denied' }
        return { status: 'verified', expiresAtMs: rechecked.expiresAt }
      }
      if (verified) {
        if (result.status !== 'verified') return fail(403, 'access_denied')
        const value = await verified(request, reply, {
          ...context,
          identity,
          accountId: result.accountId,
          identityPolicyVersion: policy.version,
          sessionExpiresAt: session.expiresAt,
          noteMarketPolicyVersion(version) {
            if (version) marketPolicyVersion = version
          },
          ...(mode === 'commerce' ? { recheckSession } : {}),
        })
        outcome = String(reply.statusCode)
        return value
      }
      outcome = result.status
      const response = { ...result, policyVersion: policy.version }
      return reply.send(provision ? verifiedAccount.parse(response) : sessionResult.parse(response))
    } catch (error) {
      if (error instanceof AuthRateLimited) {
        reply.header('Retry-After', error.retryAfterSeconds)
        return fail(429, 'rate_limited')
      }
      return fail(503, 'unavailable', request.id)
    } finally {
      for (const release of releases.reverse()) release()
      deps.report?.({
        outcome,
        elapsedMs: Date.now() - started,
        environment: deployment.environment,
        policyVersion: policy?.version,
        ...(marketPolicyVersion ? { marketPolicyVersion } : {}),
        trace: request.id,
      })
    }
  }

}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthDependencies, publishedRuntime?: PublishedRuntimeReader) {
  const handle = authenticatedHandler(deps, publishedRuntime)
  app.get(authContract.session['~orpc'].route.path!, { exposeHeadRoute: false }, (request, reply) => handle(request, reply, 'session'))
  app.post(authContract.account['~orpc'].route.path!, { bodyLimit: authIngress.setupBodyLimit }, (request, reply) => handle(request, reply, 'setup'))
}
