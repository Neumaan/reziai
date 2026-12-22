import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { authIngress } from '@resume-studio/api-contract/auth'
import { consentInput, consentReceipt, privacyContract, privacyError, privacyView } from '@resume-studio/api-contract/privacy'
import { PrivacyError, ProtectedDomainError } from '@resume-studio/db/privacy'
import type { createPrivacyStore } from '@resume-studio/db/privacy'
import type { Identity, IdentityContext } from '@resume-studio/db/identity'
import { authenticatedHandler } from './auth.ts'
import type { AuthDependencies, PublishedRuntimeReader } from './auth.ts'

type Modules = ReturnType<typeof createPrivacyStore>
type Actor = IdentityContext & { accountId: string; identity: Identity; identityPolicyVersion: string }

const conflicts = { stale_policy: 409, idempotency_conflict: 409 } as const

export function registerPrivacyRoutes(app: FastifyInstance, auth: AuthDependencies, privacy: Modules,
  publishedRuntime?: PublishedRuntimeReader) {
  if (privacy.environment !== auth.deployment.environment || privacy.issuer !== auth.deployment.issuer) {
    throw new Error('Privacy HTTP requires matching identity deployment')
  }
  const authenticate = authenticatedHandler(auth, publishedRuntime)

  app.addHook('onReady', async () => privacy.checkReadiness())
  app.setErrorHandler((_error, _request, reply) => {
    void reply.code(400).send(privacyError.parse({ status: 'invalid_request' }))
  })
  app.addHook('onRequest', (_request, reply, done) => {
    reply.header('cache-control', 'no-store')
    reply.header('x-robots-tag', 'noindex, nofollow')
    reply.header('content-security-policy', "frame-ancestors 'none'; object-src 'none'; base-uri 'none'")
    done()
  })

  function privacyFailure(reply: FastifyReply, request: FastifyRequest, error: unknown) {
    if (error instanceof PrivacyError && error.status in conflicts) {
      return reply.code(conflicts[error.status as keyof typeof conflicts])
        .send(privacyError.parse({ status: error.status }))
    }
    if (error instanceof PrivacyError && error.status === 'access_denied') {
      return reply.code(403).send(privacyError.parse({ status: 'access_denied' }))
    }
    if (error instanceof ProtectedDomainError) {
      return reply.code(error.httpStatus).send({ status: error.status })
    }
    return reply.code(503).send(privacyError.parse({ status: 'unavailable', trace: request.id }))
  }

  const wrap = (run: (request: FastifyRequest, reply: FastifyReply, actor: Actor) => Promise<unknown>) =>
    (request: FastifyRequest, reply: FastifyReply) => authenticate(request, reply, 'privacy', async (req, res, actor) => {
      try {
        return await run(req, res, actor)
      } catch (error) {
        return privacyFailure(res, req, error)
      }
    })

  app.get(privacyContract.view['~orpc'].route.path!, { exposeHeadRoute: false }, wrap(async (request, reply, actor) => {
    const view = await privacy.read(actor, actor)
    if (view.status === 'unavailable') {
      return reply.code(503).send(privacyError.parse({ status: 'unavailable', trace: request.id }))
    }
    return reply.send(privacyView.parse(view))
  }))
  app.post(privacyContract.consent['~orpc'].route.path!, { bodyLimit: authIngress.privacyBodyLimit },
    wrap(async (request, reply, actor) => {
      const input = consentInput.parse(request.body)
      const receipt = input.decision === 'granted'
        ? await privacy.grant(actor, input, actor)
        : await privacy.withdraw(actor, input, actor)
      return reply.send(consentReceipt.parse(receipt))
    }))
}
