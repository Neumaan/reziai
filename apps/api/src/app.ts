import { randomUUID } from 'node:crypto'
import fastify from 'fastify'
import { readApiDeployment } from '@resume-studio/config/deployment'
import { isAuthApiPath } from '@resume-studio/config/routes'
import { registerAuthRoutes } from './auth.ts'
import type { AuthDependencies } from './auth.ts'
import { registerGovernanceRoutes } from './governance.ts'
import type { createGovernance } from '@resume-studio/db/governance'
import { registerPrivacyRoutes } from './privacy.ts'
import type { createPrivacyStore } from '@resume-studio/db/privacy'
import { registerEligibilityRoutes } from './eligibility.ts'
import type { EligibilityStoreApi } from './eligibility.ts'

export function createApi(bindings: unknown, checkReadiness: () => Promise<void>, auth?: AuthDependencies,
  governance?: ReturnType<typeof createGovernance>, privacy?: ReturnType<typeof createPrivacyStore>,
  eligibility?: Pick<EligibilityStoreApi, 'environment' | 'issuer' | 'checkReadiness' | 'read' | 'attest' | 'revoke'>) {
  const deployment = readApiDeployment(bindings)
  if (auth && (auth.deployment.origin !== deployment.origin || auth.deployment.environment !== deployment.environment ||
      auth.runtimeContext.environment !== deployment.environment)) {
    throw new Error('Identity deployment mismatch')
  }
  if (governance && (!auth || deployment.environment !== 'test' || governance.environment !== deployment.environment ||
      governance.issuer !== auth.deployment.issuer)) throw new Error('Governance HTTP requires matching test identity')
  if (privacy && (!auth || (deployment.environment !== 'test' && deployment.environment !== 'development') ||
      privacy.environment !== deployment.environment || privacy.issuer !== auth.deployment.issuer)) {
    throw new Error('Privacy HTTP requires matching identity deployment')
  }
  if (eligibility && (!auth || (deployment.environment !== 'test' && deployment.environment !== 'development') ||
      eligibility.environment !== deployment.environment || eligibility.issuer !== auth.deployment.issuer)) {
    throw new Error('Eligibility HTTP requires matching identity deployment')
  }
  const app = fastify({ genReqId: () => randomUUID(), requestIdHeader: false })

  app.addHook('onRequest', (request, reply, done) => {
    reply.header('cache-control', 'no-store')
    reply.header('x-content-type-options', 'nosniff')
    if (isAuthApiPath(request.url.split('?')[0])) {
      reply.header('x-robots-tag', 'noindex, nofollow')
      reply.header('content-security-policy', "frame-ancestors 'none'; object-src 'none'; base-uri 'none'")
    }
    done()
  })

  app.get('/healthz', async () => ({ status: 'ok' }))
  app.get('/readyz', async (_request, reply) => {
    try {
      await checkReadiness()
      return { status: 'ready' }
    } catch {
      return reply.code(503).send({ status: 'unavailable' })
    }
  })

  if (auth) {
    app.register(async (identityApi) => {
      identityApi.setErrorHandler((_error, _request, reply) => {
        void reply.code(400).send({ status: 'invalid_request' })
      })
      registerAuthRoutes(identityApi, auth, governance?.readPublishedRuntime)
    })
  }

  if (governance && auth) app.register(async (operatorApi) => registerGovernanceRoutes(operatorApi, auth, governance))

  if (privacy && auth) {
    app.register(async (privacyApi) => registerPrivacyRoutes(privacyApi, auth, privacy, governance?.readPublishedRuntime))
  }

  if (eligibility && auth) {
    app.register(async (eligibilityApi) => registerEligibilityRoutes(eligibilityApi, auth, eligibility, governance?.readPublishedRuntime))
  }

  return { app, deployment }
}
