import { readDatabaseDeployment, readVerifierSocketDirectory } from '@resume-studio/config/deployment'
import { createBillingReconciliation } from './billing-reconciliation.ts'
import { connectDatabase } from './client.ts'
import { createCheckoutDispatchSeam, createCommerceStore } from './commerce.ts'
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
    return { driver, close: pool.close,
      // Topic 12.3 §5.3 (checkpoint 12.3.2): the caller supplies the verified actor
      // and the request-scoped session context; the seam adapter fixes the modes.
      checkout: (admission: Parameters<typeof client.checkoutSession>[0],
        actor: Parameters<typeof createCheckoutDispatchSeam>[1],
        session: Parameters<typeof client.checkoutSession>[2]) =>
        client.checkoutSession(admission, createCheckoutDispatchSeam(store, actor), session) }
  } catch {
    await pool.close()
    throw new Error('Commerce startup unavailable')
  }
}
