import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { authIngress } from '@resume-studio/api-contract/auth'
import {
  policyAcceptanceInput, policyAcceptanceReceipt, policyContract, policyError, policyQueryInput, policyView,
} from '@resume-studio/api-contract/policy'
import { canonicalMarketCode } from '@resume-studio/config/legal-policy'
import { componentVersion } from '@resume-studio/config/versions'
import type { Identity, IdentityContext, IdentityTransaction } from '@resume-studio/db/identity'
import { createPolicyStore, PolicyError, ProtectedDomainError } from '@resume-studio/db/policy'
import type { PurchaseAdmission } from '@resume-studio/db/policy'
import { authenticatedHandler } from './auth.ts'
import type { AuthDependencies, PublishedRuntimeReader } from './auth.ts'

export type PolicyStoreApi = Pick<
  ReturnType<typeof createPolicyStore>,
  'environment' | 'issuer' | 'checkReadiness' | 'read' | 'accept' | 'withPurchaseAdmission'
>

export type VerifiedPolicyActor = IdentityContext & {
  accountId: string
  identity: Identity
  identityPolicyVersion: string
  noteMarketPolicyVersion?: (version: string | undefined) => void
}

const admissionScopeSchema = z.strictObject({
  market: canonicalMarketCode,
  offerId: componentVersion,
})

const policyErrorStatuses = {
  invalid_request: 400,
  access_denied: 403,
  eligibility_required: 403,
  market_unavailable: 403,
  scope_unavailable: 422,
  stale_policy: 409,
  idempotency_conflict: 409,
  scope_mismatch: 409,
  acceptance_required: 409,
  policy_unavailable: 503,
  unavailable: 503,
} as const

export function policyFailure(reply: FastifyReply, request: FastifyRequest, error: unknown) {
  if (reply.sent) return
  if (error instanceof PolicyError && error.status in policyErrorStatuses) {
    const status = error.status as keyof typeof policyErrorStatuses
    const code = policyErrorStatuses[status]
    if (code === 503) {
      return reply.code(503).send(policyError.parse({ status, trace: request.id }))
    }
    return reply.code(code).send(policyError.parse({ status }))
  }
  if (error instanceof ProtectedDomainError) {
    return reply.code(error.httpStatus).send({ status: error.status })
  }
  return reply.code(503).send(policyError.parse({ status: 'unavailable', trace: request.id }))
}

export type PolicyGuardReply = {
  code(statusCode: number): PolicyGuardReply
  header(name: string, value: string): PolicyGuardReply
  send(payload: unknown): symbol
}

export type PurchaseAdmissionGuardOptions = {
  action?: string
  selectScope?: (request: FastifyRequest) => unknown
  isDomainError?: (error: unknown) => boolean
  mapError?: (reply: FastifyReply, request: FastifyRequest, error: unknown) => unknown
}

function defaultPurchaseScope(request: FastifyRequest) {
  if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) return undefined
  const body = request.body as Record<string, unknown>
  return { market: body.market, offerId: body.offerId }
}

export function purchaseAdmissionGuard(
  auth: AuthDependencies,
  policy: Pick<PolicyStoreApi, 'withPurchaseAdmission'>,
  publishedRuntime?: PublishedRuntimeReader,
  options: PurchaseAdmissionGuardOptions = {},
) {
  const action = options.action ?? authIngress.protected
  const authenticate = authenticatedHandler(auth, publishedRuntime)
  const sent = Symbol('policy-guard-reply')

  return function guard(
    run: (
      request: FastifyRequest,
      reply: PolicyGuardReply,
      context: {
        actor: VerifiedPolicyActor
        tx: IdentityTransaction
        admission: PurchaseAdmission & { recheck: () => Promise<PurchaseAdmission> }
      },
    ) => Promise<unknown>,
  ) {
    return (request: FastifyRequest, reply: FastifyReply) =>
      authenticate(request, reply, 'protected', async (req, res, actor) => {
        const scope = admissionScopeSchema.safeParse((options.selectScope ?? defaultPurchaseScope)(req))
        if (!scope.success) {
          return res.code(400).send(policyError.parse({ status: 'invalid_request' }))
        }
        let staged: { code?: number; headers: [string, string][]; hasBody: boolean; body?: unknown } | undefined
        const buffer: PolicyGuardReply = {
          code(statusCode: number) {
            staged = { ...(staged ?? { headers: [], hasBody: false }), code: statusCode }
            return buffer
          },
          header(name: string, value: string) {
            staged = {
              ...(staged ?? { headers: [], hasBody: false }),
              headers: [...(staged?.headers ?? []), [name, value]],
            }
            return buffer
          },
          send(payload: unknown) {
            staged = { ...(staged ?? { headers: [], hasBody: false }), hasBody: true, body: payload }
            return sent
          },
        }
        try {
          const outcome = await policy.withPurchaseAdmission(actor, actor, scope.data, async (tx, admission) => {
            staged = undefined
            return await run(req, buffer, { actor, tx, admission })
          }, options.isDomainError ? { isDomainError: options.isDomainError } : undefined)
          // Emit HTTP response only after withPurchaseAdmission commit-boundary recheck and PG COMMIT succeed.
          if (staged !== undefined) {
            const response: { code?: number; headers: [string, string][]; hasBody: boolean; body?: unknown } = staged
            for (const [k, v] of response.headers) res.header(k, v)
            if (response.code !== undefined) res.code(response.code)
            return response.hasBody ? res.send(response.body) : res.send(outcome === sent ? undefined : outcome)
          }
          return res.send(outcome === sent ? undefined : outcome)
        } catch (error) {
          if (!(error instanceof PolicyError) && options.mapError) {
            const mapped = options.mapError(res, req, error)
            if (res.sent || mapped !== undefined) return mapped
          }
          return policyFailure(res, req, error)
        }
      }, action)
  }
}

export function registerPolicyRoutes(
  app: FastifyInstance,
  auth: AuthDependencies,
  policy: Pick<PolicyStoreApi, 'environment' | 'issuer' | 'checkReadiness' | 'read' | 'accept'>,
  publishedRuntime?: PublishedRuntimeReader,
) {
  if (policy.environment !== auth.deployment.environment || policy.issuer !== auth.deployment.issuer) {
    throw new Error('Policy HTTP requires matching identity deployment')
  }
  const authenticate = authenticatedHandler(auth, publishedRuntime)

  app.addHook('onReady', async () => policy.checkReadiness())
  app.setErrorHandler((_error, _request, reply) => {
    void reply.code(400).send(policyError.parse({ status: 'invalid_request' }))
  })
  app.addHook('onRequest', (_request, reply, done) => {
    reply.header('cache-control', 'no-store')
    reply.header('x-robots-tag', 'noindex, nofollow')
    reply.header('content-security-policy', "frame-ancestors 'none'; object-src 'none'; base-uri 'none'")
    done()
  })

  const wrap = (run: (request: FastifyRequest, reply: FastifyReply, actor: VerifiedPolicyActor) => Promise<unknown>) =>
    (request: FastifyRequest, reply: FastifyReply) => authenticate(request, reply, 'policy', async (req, res, actor) => {
      try {
        return await run(req, res, actor)
      } catch (error) {
        return policyFailure(res, req, error)
      }
    })

  app.get(policyContract.view['~orpc'].route.path!, { exposeHeadRoute: false }, wrap(async (request, reply, actor) => {
    const query = policyQueryInput.safeParse(request.query ?? {})
    if (!query.success) {
      return reply.code(400).send(policyError.parse({ status: 'invalid_request' }))
    }
    const view = await policy.read(actor, actor, query.data)
    return reply.send(policyView.parse(view))
  }))

  app.post(policyContract.acceptance['~orpc'].route.path!, { bodyLimit: authIngress.policyBodyLimit },
    wrap(async (request, reply, actor) => {
      const input = policyAcceptanceInput.parse(request.body)
      const receipt = await policy.accept(actor, input, actor)
      return reply.send(policyAcceptanceReceipt.parse(receipt))
    }))
}
