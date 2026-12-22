import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { authIngress } from '@resume-studio/api-contract/auth'
import {
  eligibilityContract, eligibilityError, eligibilityInput, eligibilityReceipt, eligibilityView,
} from '@resume-studio/api-contract/eligibility'
import { EligibilityError, ProtectedDomainError } from '@resume-studio/db/eligibility'
import type { createEligibilityStore, EligibleAccountGrant } from '@resume-studio/db/eligibility'
import type { Identity, IdentityContext, IdentityTransaction } from '@resume-studio/db/identity'
import { authenticatedHandler } from './auth.ts'
import type { AuthDependencies, PublishedRuntimeReader } from './auth.ts'

export type EligibilityStoreApi = Pick<
  ReturnType<typeof createEligibilityStore>,
  'environment' | 'issuer' | 'deploymentId' | 'checkReadiness' | 'read' | 'attest' | 'revoke' | 'withEligibleAccount'
>

export type VerifiedEligibilityActor = IdentityContext & {
  accountId: string
  identity: Identity
  identityPolicyVersion: string
  noteMarketPolicyVersion?: (version: string | undefined) => void
}

const eligibilityErrors = {
  stale_policy: 409,
  idempotency_conflict: 409,
  market_unavailable: 403,
  eligibility_required: 403,
  access_denied: 403,
} as const

export function eligibilityFailure(reply: FastifyReply, request: FastifyRequest, error: unknown) {
  if (reply.sent) return
  if (error instanceof EligibilityError && error.status in eligibilityErrors) {
    const status = error.status as keyof typeof eligibilityErrors
    return reply.code(eligibilityErrors[status]).send(eligibilityError.parse({ status }))
  }
  if (error instanceof ProtectedDomainError) {
    return reply.code(error.httpStatus).send({ status: error.status })
  }
  return reply.code(503).send(eligibilityError.parse({ status: 'eligibility_unavailable', trace: request.id }))
}

export type GuardReply = {
  code(statusCode: number): GuardReply
  header(name: string, value: string): GuardReply
  send(payload: unknown): symbol
}

export type EligibilityGuardOptions = {
  action?: string
  isDomainError?: (error: unknown) => boolean
  mapError?: (reply: FastifyReply, request: FastifyRequest, error: unknown) => unknown | undefined
}

export function eligibilityGuard(
  auth: AuthDependencies,
  eligibility: Pick<EligibilityStoreApi, 'withEligibleAccount'>,
  publishedRuntime?: PublishedRuntimeReader,
  actionOrOptions: string | EligibilityGuardOptions = authIngress.protected,
) {
  const options: EligibilityGuardOptions = typeof actionOrOptions === 'string'
    ? { action: actionOrOptions }
    : actionOrOptions
  const action = options.action ?? authIngress.protected
  const authenticate = authenticatedHandler(auth, publishedRuntime)
  const sent = Symbol('eligibility-guard-reply')
  return function guard(
    run: (
      request: FastifyRequest,
      reply: GuardReply,
      context: { actor: VerifiedEligibilityActor; tx: IdentityTransaction; grant: EligibleAccountGrant & { recheck: () => Promise<EligibleAccountGrant> } },
    ) => Promise<unknown>,
  ) {
    return (request: FastifyRequest, reply: FastifyReply) =>
      authenticate(request, reply, 'protected', async (req, res, actor) => {
        let staged: { code?: number; headers: [string, string][]; hasBody: boolean; body?: unknown } | undefined
        const buffer: GuardReply = {
          code(statusCode: number) {
            staged = { ...(staged ?? { headers: [], hasBody: false }), code: statusCode }
            return buffer
          },
          header(name: string, value: string) {
            staged = { ...(staged ?? { headers: [], hasBody: false }), headers: [...(staged?.headers ?? []), [name, value]] }
            return buffer
          },
          send(payload: unknown) {
            staged = { ...(staged ?? { headers: [], hasBody: false }), hasBody: true, body: payload }
            return sent
          },
        }
        try {
          const outcome = await eligibility.withEligibleAccount(actor, actor, async (tx, grant) => {
            staged = undefined
            actor.noteMarketPolicyVersion?.(grant.marketPolicyVersion)
            return await run(req, buffer, { actor, tx, grant })
          }, options.isDomainError ? { isDomainError: options.isDomainError } : undefined)
          // Emit HTTP response only after withEligibleAccount commit-boundary recheck and DB commit succeed.
          if (staged !== undefined) {
            const response: { code?: number; headers: [string, string][]; hasBody: boolean; body?: unknown } = staged
            for (const [k, v] of response.headers) res.header(k, v)
            if (response.code !== undefined) res.code(response.code)
            return response.hasBody ? res.send(response.body) : res.send(outcome === sent ? undefined : outcome)
          }
          return res.send(outcome === sent ? undefined : outcome)
        } catch (error) {
          if (!(error instanceof EligibilityError) && options.mapError) {
            const mapped = options.mapError(res, req, error)
            if (res.sent || mapped !== undefined) return mapped
          }
          return eligibilityFailure(res, req, error)
        }
      }, action)
  }
}

export function registerEligibilityRoutes(
  app: FastifyInstance,
  auth: AuthDependencies,
  eligibility: Pick<EligibilityStoreApi, 'environment' | 'issuer' | 'checkReadiness' | 'read' | 'attest' | 'revoke'>,
  publishedRuntime?: PublishedRuntimeReader,
) {
  if (eligibility.environment !== auth.deployment.environment || eligibility.issuer !== auth.deployment.issuer) {
    throw new Error('Eligibility HTTP requires matching identity deployment')
  }
  const authenticate = authenticatedHandler(auth, publishedRuntime)

  app.addHook('onReady', async () => eligibility.checkReadiness())
  app.setErrorHandler((_error, _request, reply) => {
    void reply.code(400).send(eligibilityError.parse({ status: 'invalid_request' }))
  })
  app.addHook('onRequest', (_request, reply, done) => {
    reply.header('cache-control', 'no-store')
    reply.header('x-robots-tag', 'noindex, nofollow')
    reply.header('content-security-policy', "frame-ancestors 'none'; object-src 'none'; base-uri 'none'")
    done()
  })

  const wrap = (run: (request: FastifyRequest, reply: FastifyReply, actor: VerifiedEligibilityActor) => Promise<unknown>) =>
    (request: FastifyRequest, reply: FastifyReply) => authenticate(request, reply, 'eligibility', async (req, res, actor) => {
      try {
        return await run(req, res, actor)
      } catch (error) {
        return eligibilityFailure(res, req, error)
      }
    })

  app.get(eligibilityContract.view['~orpc'].route.path!, { exposeHeadRoute: false }, wrap(async (_request, reply, actor) => {
    const view = await eligibility.read(actor, actor)
    if (view.status === 'eligible') actor.noteMarketPolicyVersion?.(view.marketPolicyVersion)
    return reply.send(eligibilityView.parse(view))
  }))

  app.post(eligibilityContract.attestation['~orpc'].route.path!, { bodyLimit: authIngress.eligibilityBodyLimit },
    wrap(async (request, reply, actor) => {
      const input = eligibilityInput.parse(request.body)
      const receipt = input.action === 'attest'
        ? await eligibility.attest(actor, input, actor)
        : await eligibility.revoke(actor, input, actor)
      if (receipt.decision === 'attested') actor.noteMarketPolicyVersion?.(receipt.marketPolicyVersion)
      return reply.send(eligibilityReceipt.parse(receipt))
    }))
}
