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

// Topic 7.8 §2: the verifier-only credential map. It resolves the exact
// opaque slot refs of the owner-provisioned merchant binding to Dodo test
// material. Only the isolated verifier process receives this map: ordinary
// commerce, workers, gateway clients and browser payloads never see it, and
// the resolved values are never logged or serialized.
//
// The real Dodo branch accepts only tagged `dodo_test_` bearer credentials:
// 17–512 visible-ASCII bytes with no whitespace, a nonempty suffix and no
// empty segment around a dot (the documented dotted identifier/secret form).
const dodoTestCredential = z.string().refine((value) => {
  if (value.length < 17 || value.length > 512 || !/^[\x21-\x7e]+$/.test(value)) return false
  if (!value.startsWith('dodo_test_')) return false
  return value.slice('dodo_test_'.length).split('.').every((segment) => segment.length > 0)
}, 'Malformed dodo_test_ credential')

const signingMaterial = z.string().max(512).refine(value => {
  if (!value.startsWith('whsec_')) return false
  const encoded = value.slice(6)
  try {
    const decoded = atob(encoded)
    const canonical = btoa(decoded)
    return decoded.length >= 16 && (encoded === canonical || encoded === canonical.replace(/=+$/, ''))
  } catch { return false }
})

const verifierCredentialBindings = z.record(reference, z.strictObject({
  provider: z.literal('dodo'),
  merchantAccountId: z.uuid(),
  bindingGeneration: z.string().regex(/^[1-9][0-9]{0,18}$/),
  webhookRef: reference,
  slots: z.record(reference, signingMaterial),
  read: dodoTestCredential,
  checkout: dodoTestCredential.optional(),
}))

export type VerifierCredentials = ReturnType<typeof readVerifierCommerceCredentials>

export function readVerifierCommerceCredentials(bindings: unknown) {
  const input = z.object({
    APP_ENVIRONMENT: z.enum(['development', 'test']),
    COMMERCE_VERIFIER_CREDENTIALS_JSON: z.string().min(1).max(128_000),
  }).safeParse(bindings)
  const unavailable = () => new DeploymentConfigError(['COMMERCE_VERIFIER_CREDENTIALS_JSON'])
  if (!input.success) throw unavailable()
  let value: unknown
  try {
    value = JSON.parse(input.data.COMMERCE_VERIFIER_CREDENTIALS_JSON)
  } catch {
    throw unavailable()
  }
  const parsed = verifierCredentialBindings.safeParse(value)
  if (!parsed.success || !Object.keys(parsed.data).length) throw unavailable()
  const entries = new Map(Object.entries(parsed.data))
  const keys = new Map<string, string>()
  for (const binding of entries.values()) {
    if (!Object.keys(binding.slots).length) throw unavailable()
    for (const secret of [binding.read, binding.checkout, ...Object.values(binding.slots)]) {
      if (!secret) continue
      const key = secret.replace(/=+$/, '')
      if (keys.has(key) && keys.get(key) !== binding.merchantAccountId) throw unavailable()
      keys.set(key, binding.merchantAccountId)
    }
  }
  return {
    resolve(candidate: { apiCredentialRef: string; webhookSecretRef: string; merchantAccountId: string; bindingGeneration: string }) {
      const entry = entries.get(candidate.apiCredentialRef)
      if (!entry || entry.webhookRef !== candidate.webhookSecretRef ||
          entry.merchantAccountId !== candidate.merchantAccountId ||
          entry.bindingGeneration !== candidate.bindingGeneration) return undefined
      return {
        slot: (ref: string) => Object.hasOwn(entry.slots, ref) ? entry.slots[ref] : undefined,
        read: entry.read, checkout: entry.checkout,
      }
    },
  }
}
