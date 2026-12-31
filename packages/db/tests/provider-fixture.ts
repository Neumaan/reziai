import { sql } from 'drizzle-orm'
import type { connectDatabase } from '../src/client.ts'

type Executor = Pick<ReturnType<typeof connectDatabase>['db'], 'execute'>

export async function provisionDodoBinding(db: Executor, deploymentId: string, merchantId: string) {
  await db.execute(sql`
    insert into commerce_access.provider_merchant_bindings
      (environment,deployment_id,merchant_account_id,provider,api_credential_ref,webhook_secret_ref,
       generation,evidence_class,provisioning_ref)
    select environment,${deploymentId},id,provider,api_credential_ref,webhook_secret_ref,1,'fixture','local.fixture'
    from public.payment_merchant_accounts where id = ${merchantId}
  `)
}

export function fixtureLatch<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
