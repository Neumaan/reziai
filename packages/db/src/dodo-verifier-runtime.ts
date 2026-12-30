import { createServer } from 'node:http'
import { once } from 'node:events'
import { readVerifierDeployment } from '@resume-studio/config/deployment'
import { readVerifierCommerceCredentials } from '@resume-studio/config/commerce-deployment'
import { createVerifierCommands } from './dodo-verifier.ts'
import { createDodoVerifierService, type DodoVerifierServiceOptions } from './dodo-verifier-service.ts'
import { createDodoWebhookHttpHandler, createDodoWebhookIngress } from './dodo-ingress.ts'
import { createLocalDodoIngressLimiter } from './dodo-ingress-limiter.ts'
import { checkDodoVerifierReadiness } from './dodo-verifier-readiness.ts'
import { checkServiceIdentity, type DodoServiceBinding } from './dodo-service-identity.ts'

// S1/S2 only. No network provider implementation or public forwarding.
export async function startDodoVerifier(binding: DodoServiceBinding, databaseUrl: string, commerceEndpoint: string,
  credentialJson: string, fixture: Pick<DodoVerifierServiceOptions,
    'transport' | 'providerOrigin' | 'returnUrlBase' | 'products' | 'financialProof'>) {
  checkServiceIdentity(binding, 'verifier')
  const { deployment } = binding
  const settings = readVerifierDeployment({ APP_ENVIRONMENT: deployment.environment, DEPLOYMENT_ID: deployment.deploymentId,
    COMMERCE_DATABASE_ENDPOINT: commerceEndpoint, COMMERCE_VERIFIER_DATABASE_URL: databaseUrl,
    COMMERCE_VERIFIER_SOCKET_DIR: binding.socketDirectory })
  const credentials = readVerifierCommerceCredentials({ APP_ENVIRONMENT: deployment.environment,
    COMMERCE_VERIFIER_CREDENTIALS_JSON: credentialJson })
  const commands = createVerifierCommands(settings.database)
  const service = createDodoVerifierService({ ...fixture, ...binding, commands, credentials })
  const ingress = createDodoWebhookIngress({ deployment, commands, credentials,
    limiter: createLocalDodoIngressLimiter(), qualifications: fixture.financialProof })
  const http = createServer(createDodoWebhookHttpHandler(ingress))
  async function close() {
    const drained = new Promise<void>(resolve => {
      if (!http.listening) return resolve()
      http.close(() => resolve())
      http.closeAllConnections()
    })
    await Promise.all([drained, service.close(), commands.close()])
  }
  try {
    await commands.run({ deadlineMs: Date.now() + settings.database.timeoutMs },
      db => checkDodoVerifierReadiness(db, deployment))
    await service.signingCandidates()
    await service.listen()
    http.listen(0, '127.0.0.1')
    await once(http, 'listening')
    const address = http.address()
    if (!address || typeof address === 'string') throw new Error('Listener unavailable')
    return { port: address.port, close }
  } catch {
    await close()
    throw new Error('Verifier startup unavailable')
  }
}
