import { readDatabaseDeployment, readVerifierSocketDirectory } from '@resume-studio/config/deployment'
import { createBillingReconciliation } from './billing-reconciliation.ts'
import { connectDatabase } from './client.ts'
import { createCommerceStore } from './commerce.ts'
import { createBillingReconciliationPrivateClient, createDodoPrivateClient } from './dodo-private-invocation.ts'
import { checkServiceIdentity, type DodoServiceBinding } from './dodo-service-identity.ts'

export async function startDodoCommerce(binding: DodoServiceBinding, databaseUrl: string,
  context: Pick<Parameters<typeof createCommerceStore>[1], 'issuer' | 'runtimeContext'>) {
  checkServiceIdentity(binding, 'commerce')
  const socketDirectory = readVerifierSocketDirectory({ COMMERCE_VERIFIER_SOCKET_DIR: binding.socketDirectory })
  if (!socketDirectory) throw new Error('Commerce private path unavailable')
  const pool = connectDatabase(readDatabaseDeployment({ APP_ENVIRONMENT: binding.deployment.environment,
    DATABASE_URL: databaseUrl, DATABASE_POOL_MAX: 1 }))
  try {
    const store = createCommerceStore(pool.db, { ...context, ...binding.deployment })
    await store.checkReadiness()
    const client = createDodoPrivateClient({ ...binding, socketDirectory })
    const { environment, readBillingObligations, readLedgerComparison, settleVerifiedEvent } = store
    const driver = createBillingReconciliation({ environment, readBillingObligations, readLedgerComparison, settleVerifiedEvent },
      undefined, createBillingReconciliationPrivateClient(client))
    type Checkout = Parameters<typeof client.checkoutSession>
    return { driver, close: pool.close,
      checkout: (admission: Checkout[0], budget: Checkout[2], expose: Checkout[3]) =>
        client.checkoutSession(admission, store, budget, expose) }
  } catch {
    await pool.close()
    throw new Error('Commerce startup unavailable')
  }
}
