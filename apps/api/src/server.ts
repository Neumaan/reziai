import { createApi } from './app.ts'
import type { AuthDependencies } from './auth.ts'
import { readDatabaseDeployment, readServerAuthDeployment } from '@resume-studio/config/deployment'
import { readIdentityPolicy } from '@resume-studio/config/auth-policy'
import { readRuntime, verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { connectDatabase } from '@resume-studio/db'
import { createIdentityStore } from '@resume-studio/db/identity'
import { createClerkVerifier } from '@resume-studio/auth'
import { createAuthLimiter } from '@resume-studio/rate-limit'

async function start() {
  const bindings = process.env
  const identityDeployment = readServerAuthDeployment(bindings)
  const database = connectDatabase(readDatabaseDeployment(bindings))
  try {
    let auth: AuthDependencies | undefined
    let readiness = database.checkReadiness
    if (identityDeployment) {
      const store = createIdentityStore(database.db)
      const clerk = createClerkVerifier(identityDeployment)
      const fixture = verificationRuntimeFixture(identityDeployment.environment)
      const policy = readIdentityPolicy(fixture.policies.identity.policy, identityDeployment)
      await Promise.all([clerk.verifyBinding(policy), store.checkReadiness()])
      const runtimeContext = verificationRuntimeContext(identityDeployment)
      readRuntime(fixture, runtimeContext)
      auth = {
        deployment: identityDeployment, clerk, store, limiter: createAuthLimiter(identityDeployment),
        runtimeContext, currentRuntime: () => fixture,
        report: (event) => console.info(JSON.stringify(event)),
      }
      readiness = store.checkReadiness
    }
    const { app, deployment } = createApi(bindings, readiness, auth)
    app.addHook('onClose', () => database.close())
    await app.listen({ host: '0.0.0.0', port: deployment.port })
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      process.once(signal, () => {
        void app.close().catch(() => { process.exitCode = 1 })
      })
    }
  } catch (error) {
    await database.close()
    // Driver errors may contain connection details. Deployment validation errors contain field names only.
    if (error instanceof Error && error.name === 'DeploymentConfigError') throw error
    throw new Error('API startup failed while initializing the database or identity service')
  }
}

void start().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'API startup failed')
  process.exitCode = 1
})
