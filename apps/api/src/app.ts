import { randomUUID } from 'node:crypto'
import fastify from 'fastify'
import { readApiDeployment } from '@resume-studio/config/deployment'
import {
  legalProjectionSnapshot, safeLegalProjection, safePresentationProjection,
} from '@resume-studio/config/projection'
import type { LegalProjectionSnapshot, ProjectionSnapshot } from '@resume-studio/config/projection'
import { isAuthApiPath, routes } from '@resume-studio/config/routes'
import { registerAuthRoutes } from './auth.ts'
import type { AuthDependencies, PublishedRuntimeReader } from './auth.ts'
import { registerGovernanceRoutes } from './governance.ts'
import type { createGovernance } from '@resume-studio/db/governance'
import { registerPrivacyRoutes } from './privacy.ts'
import type { createPrivacyStore } from '@resume-studio/db/privacy'
import { registerEligibilityRoutes } from './eligibility.ts'
import type { EligibilityStoreApi } from './eligibility.ts'
import { registerPolicyRoutes } from './policy.ts'
import type { PolicyStoreApi } from './policy.ts'
import { registerCommerceRoutes } from './commerce.ts'
import type { CheckoutDispatchClient, CommerceStoreApi } from './commerce.ts'
import type { createCommerceStore } from '@resume-studio/db/commerce'
import type { PublicOffersProjection } from '@resume-studio/config/commerce-offers'

export type ApiCompositionOptions = {
  publishedRuntime?: PublishedRuntimeReader
  readPresentationSnapshot?: () => ProjectionSnapshot | undefined
  readLegalSnapshot?: () => LegalProjectionSnapshot | Promise<LegalProjectionSnapshot | undefined> | undefined
  readPublicOffers?: () => Promise<PublicOffersProjection | undefined>
  policy?: Pick<PolicyStoreApi, 'environment' | 'issuer' | 'checkReadiness' | 'read' | 'accept'>
  commerce?: Pick<ReturnType<typeof createCommerceStore>, 'readPublicRoutes'> & CommerceStoreApi
  /** Topic 12.3 §1.3: the private first-dispatch client toward the isolated verifier socket. */
  checkoutDispatchClient?: CheckoutDispatchClient
}

export function createApi(bindings: unknown, checkReadiness: () => Promise<void>, auth?: AuthDependencies,
  governance?: ReturnType<typeof createGovernance>, privacy?: ReturnType<typeof createPrivacyStore>,
  eligibility?: Pick<EligibilityStoreApi, 'environment' | 'issuer' | 'checkReadiness' | 'read' | 'attest' | 'revoke'>,
  options?: ApiCompositionOptions) {
  const deployment = readApiDeployment(bindings)
  const runtimeReader = options?.publishedRuntime ?? governance?.readPublishedRuntime
  const policy = options?.policy
  if (auth && (auth.deployment.origin !== deployment.origin || auth.deployment.environment !== deployment.environment ||
      auth.runtimeContext.environment !== deployment.environment)) {
    throw new Error('Identity deployment mismatch')
  }
  if (runtimeReader && (!auth || (deployment.environment !== 'test' && deployment.environment !== 'development'))) {
    throw new Error('Published runtime requires matching verification identity deployment')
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
  if (policy && (!auth || (deployment.environment !== 'test' && deployment.environment !== 'development') ||
      policy.environment !== deployment.environment || policy.issuer !== auth.deployment.issuer)) {
    throw new Error('Policy HTTP requires matching identity deployment')
  }
  if ((options?.commerce?.readPassStatus || options?.commerce?.readCheckoutStatus) && (!auth ||
      (deployment.environment !== 'test' && deployment.environment !== 'development') ||
      options.commerce.environment !== deployment.environment ||
      options.commerce.issuer !== auth.deployment.issuer)) {
    throw new Error('Commerce HTTP requires matching identity deployment')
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

  if (options?.readPresentationSnapshot) {
    app.get(routes.apiPresentation, async (_request, reply) => {
      const snapshot = options.readPresentationSnapshot!()
      const projection = safePresentationProjection(snapshot, deployment.environment)
      const safeSnapshot: ProjectionSnapshot = {
        environment: deployment.environment,
        scope: 'public.presentation',
        publicationVersion: projection.publicationVersion,
        componentVersion: projection.presentation.version,
        projection,
      }
      return reply.send(safeSnapshot)
    })
  }

  if (options?.readLegalSnapshot) {
    app.get(routes.apiPublicLegal, async (_request, reply) => {
      reply.header('cache-control', 'no-store')
      const snapshot = await options.readLegalSnapshot!()
      const projection = safeLegalProjection(snapshot, deployment.environment)
      return reply.send(legalProjectionSnapshot(deployment.environment, projection))
    })
  }

  app.get(routes.apiPublicCommerce, async (_request, reply) => {
    reply.header('cache-control', 'no-store')
    try {
      return await options?.commerce?.readPublicRoutes() ?? { status: 'unavailable' }
    } catch {
      return { status: 'unavailable' }
    }
  })

  // Topic 12.1 §2.3 / §5 12.1.4: the allowlisted public offers projection endpoint (RS-006
  // data source). It takes no caller input; the sole authoritative projection comes from the
  // publication store's readPublicOffers, and any failure or unqualified section projects
  // nothing — safe public content stays usable while checkout stays closed.
  app.get(routes.apiPublicOffers, async (_request, reply) => {
    reply.header('cache-control', 'no-store')
    try {
      const projected = await options?.readPublicOffers?.()
      if (!projected) return { status: 'unavailable' }
      return { status: 'available', ...projected }
    } catch {
      return { status: 'unavailable' }
    }
  })

  if (auth) {
    app.register(async (identityApi) => {
      identityApi.setErrorHandler((_error, _request, reply) => {
        void reply.code(400).send({ status: 'invalid_request' })
      })
      registerAuthRoutes(identityApi, auth, runtimeReader)
    })
  }

  if (governance && auth) app.register(async (operatorApi) => registerGovernanceRoutes(operatorApi, auth, governance))

  if (privacy && auth) {
    app.register(async (privacyApi) => registerPrivacyRoutes(privacyApi, auth, privacy, runtimeReader))
  }

  if (eligibility && auth) {
    app.register(async (eligibilityApi) => registerEligibilityRoutes(eligibilityApi, auth, eligibility, runtimeReader))
  }

  if (policy && auth) {
    app.register(async (policyApi) => registerPolicyRoutes(policyApi, auth, policy, runtimeReader))
  }

  if ((options?.commerce?.readPassStatus || options?.commerce?.readCheckoutStatus) && auth) {
    app.register(async (commerceApi) =>
      registerCommerceRoutes(commerceApi, auth, options.commerce!, runtimeReader, options.checkoutDispatchClient))
  }

  return { app, deployment }
}
