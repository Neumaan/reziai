import { z } from 'zod'
import { commerceProvider } from './commerce-route.ts'
import { DeploymentConfigError } from './deployment.ts'

const reference = z.string().regex(/^[a-z][a-z0-9.-]{0,63}$/)
const credentialBindings = z.strictObject({
  api: z.record(reference, z.discriminatedUnion('provider', [
    z.strictObject({ provider: z.literal('dodo'), value: z.string().regex(/^dodo_test_[A-Za-z0-9_-]{16,500}$/) }),
    z.strictObject({ provider: z.literal('paddle'), value: z.string().regex(/^pdl_sdbx_apikey_[A-Za-z0-9_-]{16,500}$/) }),
  ])),
  webhooks: z.record(reference, z.strictObject({
    provider: commerceProvider,
    value: z.string().regex(/^[!-~]{32,512}$/),
  }).refine(({ provider, value }) => provider !== 'dodo' || value.startsWith('whsec_'))),
})

export function readCommerceCredentials(bindings: unknown) {
  const input = z.object({
    APP_ENVIRONMENT: z.enum(['development', 'test']),
    COMMERCE_CREDENTIALS_JSON: z.string().min(1).max(128_000),
  }).safeParse(bindings)
  if (!input.success) throw new DeploymentConfigError(['COMMERCE_CREDENTIALS_JSON'])
  let secrets: unknown
  try {
    secrets = JSON.parse(input.data.COMMERCE_CREDENTIALS_JSON)
  } catch {
    throw new DeploymentConfigError(['COMMERCE_CREDENTIALS_JSON'])
  }
  const parsed = credentialBindings.safeParse(secrets)
  if (!parsed.success) throw new DeploymentConfigError(['COMMERCE_CREDENTIALS_JSON'])
  return {
    matches(provider: string, apiRef: string, webhookRef: string) {
      return Object.hasOwn(parsed.data.api, apiRef) && parsed.data.api[apiRef].provider === provider &&
        Object.hasOwn(parsed.data.webhooks, webhookRef) && parsed.data.webhooks[webhookRef].provider === provider
    },
  }
}

// Ordinary commerce checks Dodo's owner-provisioned binding in PostgreSQL.
// Preserve the existing credential contract for the other local provider.
export function readOrdinaryCommerceCredentials(bindings: unknown) {
  const input = z.object({
    APP_ENVIRONMENT: z.enum(['development', 'test']),
    COMMERCE_CREDENTIALS_JSON: z.string().min(1).max(128_000).optional(),
  }).safeParse(bindings)
  if (!input.success) throw new DeploymentConfigError(['COMMERCE_CREDENTIALS_JSON'])
  if (input.data.COMMERCE_CREDENTIALS_JSON === undefined) return undefined
  let value: unknown
  try {
    value = JSON.parse(input.data.COMMERCE_CREDENTIALS_JSON)
  } catch {
    throw new DeploymentConfigError(['COMMERCE_CREDENTIALS_JSON'])
  }
  const parsed = z.strictObject({
    api: z.record(reference, z.strictObject({
      provider: z.literal('paddle'), value: z.string().regex(/^pdl_sdbx_apikey_[A-Za-z0-9_-]{16,500}$/),
    })),
    webhooks: z.record(reference, z.strictObject({
      provider: z.literal('paddle'), value: z.string().regex(/^[!-~]{32,512}$/),
    })),
  }).safeParse(value)
  if (!parsed.success) throw new DeploymentConfigError(['COMMERCE_CREDENTIALS_JSON'])
  return {
    matches(provider: string, apiRef: string, webhookRef: string) {
      return provider === 'paddle' && Object.hasOwn(parsed.data.api, apiRef) && Object.hasOwn(parsed.data.webhooks, webhookRef)
    },
  }
}
