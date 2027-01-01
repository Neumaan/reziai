import { createClerkVerifier } from '../../auth/src/clerk.ts'
import { readCommerceCredentials } from '@resume-studio/config/commerce-deployment'
import { readServerAuthDeployment, readServerDatabaseDeployments } from '@resume-studio/config/deployment'
import { verificationRuntimeContext } from '@resume-studio/config/runtime'
import { sql } from 'drizzle-orm'
import { createApi } from '../../../apps/api/src/app.ts'
import { connectDatabase } from '../src/client.ts'
import { createCommerceStore } from '../src/commerce.ts'
import { createPublicationGovernance } from '../src/governance.ts'
import { createIdentityStore } from '../src/identity.ts'

// The historical witness tests compose the HTTP app on 0013. Deployed startup
// uses createConfiguredApiServer and must verify the entire billing SQL surface.
export async function startCommerceBaselineApi(bindings: unknown, transport: typeof fetch) {
  const databases = readServerDatabaseDeployments(bindings)
  const deployment = readServerAuthDeployment(bindings)
  if (!databases.governance || !databases.commerce || !databases.deploymentId || !deployment ||
      (deployment.environment !== 'development' && deployment.environment !== 'test')) {
    throw new Error('Historical commerce fixture requires restricted database bindings')
  }
  const credentials = readCommerceCredentials(bindings)
  const runtimeContext = verificationRuntimeContext(deployment)
  const config = {
    environment: deployment.environment,
    issuer: deployment.issuer,
    deploymentId: databases.deploymentId,
    runtimeContext: { ...runtimeContext, supportedCapabilities: [
      ...runtimeContext.supportedCapabilities, 'commerce.seller-routes' as const, 'commerce.offers' as const,
    ] },
    commerceCredentials: credentials,
  }
  const identityPool = connectDatabase(databases.identity)
  const governancePool = connectDatabase(databases.governance)
  const commercePool = connectDatabase(databases.commerce)
  const closePools = async () => {
    await Promise.all([identityPool.close(), governancePool.close(), commercePool.close()])
  }

  let app: ReturnType<typeof createApi>['app'] | undefined
  try {
    const identity = createIdentityStore(identityPool.db)
    const governance = createPublicationGovernance(governancePool.db, config)
    const historicalStore = createCommerceStore(commercePool.db, config, credentials)
    const commerce = {
      environment: historicalStore.environment,
      issuer: historicalStore.issuer,
      readPublicRoutes: historicalStore.readPublicRoutes,
      readPassStatus: historicalStore.readPassStatus,
      readCheckoutStatus: historicalStore.readCheckoutStatus,
      async checkReadiness() {
        const { rows } = await commercePool.db.execute<{ allowed: boolean }>(sql`
          select pg_has_role(current_user, 'resume_commerce_runtime', 'USAGE')
            and has_function_privilege(current_user,
              'commerce_access.read_pass_status(public.governance_environment, text, text, text, uuid)', 'EXECUTE')
            and has_function_privilege(current_user,
              'commerce_access.read_active_routes(public.governance_environment, text, text, bigint, boolean, bigint)', 'EXECUTE')
            as allowed
        `)
        if (rows[0]?.allowed !== true) throw new Error('Historical commerce read role unavailable')
      },
    }
    const readiness = async () => {
      await Promise.all([identity.checkReadiness(), governance.checkReadiness(), commerce.checkReadiness()])
    }
    app = createApi(bindings, readiness, {
      deployment, runtimeContext, store: identity, clerk: createClerkVerifier(deployment, transport),
      limiter: { reserve: async () => () => {} },
      currentRuntime: () => { throw new Error('Historical fixture requires the published runtime') },
      report: () => {},
    }, undefined, undefined, undefined, {
      commerce,
      publishedRuntime: governance.readPublishedRuntime,
      readPublicOffers: governance.readPublicOffers,
    }).app
    app.addHook('onClose', closePools)
    await readiness()
    await app.listen({ host: '127.0.0.1', port: 0 })
    return { app, close: app.close.bind(app) }
  } catch (error) {
    if (app) await app.close()
    else await closePools()
    throw error
  }
}
