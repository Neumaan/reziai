import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { commerceContract, passStatus, passStatusError } from '@resume-studio/api-contract/commerce'
import type { createCommerceStore } from '@resume-studio/db/commerce'
import { CommerceError } from '@resume-studio/db/commerce'
import { ProtectedDomainError } from '@resume-studio/db/identity'
import type { Identity, IdentityContext } from '@resume-studio/db/identity'
import { authenticatedHandler } from './auth.ts'
import type { AuthDependencies, PublishedRuntimeReader } from './auth.ts'

export type CommerceStoreApi = Pick<
  ReturnType<typeof createCommerceStore>,
  'environment' | 'issuer' | 'checkReadiness' | 'effectivePass'
>

// The verified actor the authenticated handler resolves: the claim pair, the claims-resolved
// account and the request deadline context (the VerifiedPolicyActor shape — the store binds
// ownership inside commerce_access.effective_pass, never from the client).
export type VerifiedCommerceActor = IdentityContext & {
  accountId: string
  identity: Identity
  identityPolicyVersion: string
  sessionExpiresAt: number
  noteMarketPolicyVersion?: (version: string | undefined) => void
}

const commerceErrorStatuses = {
  invalid_request: 400,
  access_denied: 403,
  commerce_unavailable: 503,
} as const

// Topic 12.1 §1.4.9 / §5 12.1.4: every ownership denial is the typed access_denied error with
// zero pass fields (HTTP 403), and infrastructure failures fail closed to the typed
// commerce_unavailable error (HTTP 503, redacted to the request trace) — the policyFailure
// discipline. No internal error detail, driver message or store state can reach a response.
export function commerceFailure(reply: FastifyReply, request: FastifyRequest, error: unknown) {
  if (reply.sent) return
  if (error instanceof CommerceError && error.status in commerceErrorStatuses) {
    const status = error.status as keyof typeof commerceErrorStatuses
    const code = commerceErrorStatuses[status]
    if (code === 503) {
      return reply.code(503).send(passStatusError.parse({ status, trace: request.id }))
    }
    return reply.code(code).send(passStatusError.parse({ status }))
  }
  if (error instanceof ProtectedDomainError) {
    return reply.code(error.httpStatus).send({ status: error.status })
  }
  return reply.code(503).send(passStatusError.parse({ status: 'unavailable', trace: request.id }))
}

// Topic 12.1 §5 12.1.4: the account-scoped pass-status read through the existing gateway
// pattern — verified claims and deployment context only, never a client-supplied account id;
// the ownership binding runs inside commerce_access.effective_pass (§1.4.9) and the response
// is exactly the approved passStatus contract (§2.3: effective window + purchased terms,
// or no_effective_pass — nothing else).
export function registerCommerceRoutes(
  app: FastifyInstance,
  auth: AuthDependencies,
  commerce: CommerceStoreApi,
  publishedRuntime?: PublishedRuntimeReader,
) {
  if (commerce.environment !== auth.deployment.environment || commerce.issuer !== auth.deployment.issuer) {
    throw new Error('Commerce HTTP requires matching identity deployment')
  }
  const authenticate = authenticatedHandler(auth, publishedRuntime)

  app.addHook('onReady', async () => commerce.checkReadiness())
  app.setErrorHandler((_error, _request, reply) => {
    void reply.code(400).send(passStatusError.parse({ status: 'invalid_request' }))
  })
  app.addHook('onRequest', (_request, reply, done) => {
    reply.header('cache-control', 'no-store')
    reply.header('x-robots-tag', 'noindex, nofollow')
    reply.header('content-security-policy', "frame-ancestors 'none'; object-src 'none'; base-uri 'none'")
    done()
  })

  const wrap = (run: (request: FastifyRequest, reply: FastifyReply, actor: VerifiedCommerceActor) => Promise<unknown>) =>
    (request: FastifyRequest, reply: FastifyReply) =>
      authenticate(request, reply, 'protected', async (req, res, actor) => {
        try {
          return await run(req, res, actor)
        } catch (error) {
          return commerceFailure(res, req, error)
        }
      })

  app.get(commerceContract.passStatus['~orpc'].route.path!, { exposeHeadRoute: false },
    wrap(async (request, reply, actor) => {
      // Strict input discipline: the read accepts no parameters at all — the account is
      // resolved from the verified claim pair, so any query input rejects invalid_request.
      if (Object.keys(request.query ?? {}).length > 0) {
        return reply.code(400).send(passStatusError.parse({ status: 'invalid_request' }))
      }
      const view = await commerce.effectivePass(actor, actor)
      return reply.send(passStatus.parse(view))
    }))
}
