import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { commerceContract, passStatus, passStatusError, passStatusErrorHttpStatus } from '@resume-studio/api-contract/commerce'
import type { createCommerceStore } from '@resume-studio/db/commerce'
import { CommerceError } from '@resume-studio/db/commerce'
import { ProtectedDomainError } from '@resume-studio/db/identity'
import type { Identity, IdentityContext } from '@resume-studio/db/identity'
import { authenticatedHandler } from './auth.ts'
import type { AuthDependencies, PublishedRuntimeReader } from './auth.ts'

export type CommerceStoreApi = Pick<
  ReturnType<typeof createCommerceStore>,
  'environment' | 'issuer' | 'checkReadiness' | 'readPassStatus'
>

// The verified actor the authenticated handler resolves: the claim pair, the claims-resolved
// account and the request deadline context (the VerifiedPolicyActor shape — the store binds
// ownership inside commerce_access.read_pass_status, never from the client).
export type VerifiedCommerceActor = IdentityContext & {
  accountId: string
  identity: Identity
  identityPolicyVersion: string
  sessionExpiresAt: number
  noteMarketPolicyVersion?: (version: string | undefined) => void
}

export function commerceFailure(reply: FastifyReply, request: FastifyRequest, error: unknown) {
  if (reply.sent) return
  if (error instanceof CommerceError || error instanceof ProtectedDomainError) {
    const { status } = error
    if (status === 'invalid_request' || status === 'access_denied' || status === 'commerce_unavailable') {
      const code = passStatusErrorHttpStatus[status]
      if (error instanceof CommerceError || code === error.httpStatus) {
        return reply.code(code).send(passStatusError.parse(code === 503 ? { status, trace: request.id } : { status }))
      }
    }
  }
  return reply.code(503).send(passStatusError.parse({ status: 'unavailable', trace: request.id }))
}

// The verified account's coverage and pending state are read together on the commerce pool.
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
      authenticate(request, reply, 'pass-status', async (req, res, actor) => {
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
      const view = await commerce.readPassStatus(actor, actor)
      return reply.send(passStatus.parse(view))
    }))
}
