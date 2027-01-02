import { z } from 'zod'
import { commerceCurrency } from './commerce-currency.ts'
import { commerceOffersContent, commerceOffersDraftSchema, commerceOffersSchema, sameCommerceOffersContent } from './commerce-offers.ts'
import { canonicalMarketCode, canonicalJson, canonicalSha256, plainTextSchema, sha256HexSchema } from './sha256.ts'
import { providerOperationsSchema } from './provider-operations.ts'
import { componentVersion } from './versions.ts'

const verificationEnvironment = z.enum(['development', 'test'])
export const commerceProvider = z.enum(['dodo', 'paddle'])
export { commerceCurrency } from './commerce-currency.ts'
const markets = z.array(canonicalMarketCode).min(1).max(64)
  .refine((values) => new Set(values).size === values.length, 'Duplicate market')
  .transform((values) => [...values].sort())
export const commerceSellerDisclosure = z.strictObject({
  reference: componentVersion,
  label: plainTextSchema(160, 'Seller disclosure label'),
})
const routeBinding = z.strictObject({
  routeKey: componentVersion,
  sellerProfileId: z.uuid(),
  merchantAccountId: z.uuid(),
  routeVersionId: z.uuid(),
  provider: commerceProvider,
  sellerOfRecord: commerceSellerDisclosure,
  supportedMarkets: markets,
  chargeCurrency: commerceCurrency,
  remittanceCurrency: commerceCurrency,
  bankCreditCurrency: commerceCurrency,
})
export const commerceRouteSchema = routeBinding.extend({ qualification: componentVersion })
export type CommerceRoute = z.output<typeof commerceRouteSchema>

export function commerceRouteApprovalDigest(route: CommerceRoute, registry: {
  environment: 'development' | 'test'
  deploymentId: string
  version: number
  founderAccountId: string
  supportContactRef: string
  providerMerchantRef: string
  apiCredentialRef: string
  webhookSecretRef: string
  settlementAccountRef: string
  evidenceRef: string
}) {
  // Keep this manifest in the same order as the registry approval check in migration 0011.
  return canonicalSha256([
    'commerce-route.1', registry.environment, registry.deploymentId, route.routeVersionId, route.routeKey,
    String(registry.version), route.sellerProfileId, registry.founderAccountId, registry.supportContactRef,
    route.merchantAccountId, route.provider, registry.providerMerchantRef, registry.apiCredentialRef, registry.webhookSecretRef,
    route.sellerOfRecord.reference, route.sellerOfRecord.label, route.supportedMarkets.join(','),
    route.chargeCurrency, route.remittanceCurrency, route.bankCreditCurrency, registry.settlementAccountRef, registry.evidenceRef,
  ])
}

// Topic 12.3 §3.6 (checkpoint 12.3.1): the optional typed checkout status polling slice
// of the commerce section. Closed object of integral milliseconds with the two cross-field
// checks (initial delay never above the delay cap or the visit-duration cap). The
// published shape is validated in SQL with exact numeric truncation equality by
// migration 0019 (commerce_access.checkout_status_polling_valid), which also rejects the
// two 0020-only keys (commerce.checkout, commerce.checkoutExpirySweep) by presence.
export const checkoutStatusPollingSchema = z.strictObject({
  initialMs: z.int().min(1000).max(30000),
  maxDelayMs: z.int().min(1000).max(30000),
  maxDurationMs: z.int().min(1000).max(300000),
}).superRefine((policy, ctx) => {
  if (policy.initialMs > policy.maxDelayMs) {
    ctx.addIssue({ code: 'custom', path: ['initialMs'], message: 'Initial delay must not exceed the maximum delay' })
  }
  if (policy.initialMs > policy.maxDurationMs) {
    ctx.addIssue({ code: 'custom', path: ['initialMs'], message: 'Initial delay must not exceed the visit duration' })
  }
})
export type CheckoutStatusPolling = z.output<typeof checkoutStatusPollingSchema>

// Topic 12.3 §3.1/§3.4 (checkpoint 12.3.2): the optional typed quote-window slice of
// the commerce section. Closed object with the approved 20-1,440 minute bound (§3.2
// derives the operational floor from the shipped Topic 7.8 preflight mathematics;
// the proposed fixture value is 60 minutes). The published shape is validated in
// SQL with exact numeric truncation equality by migration 0020
// (commerce_access.valid_checkout_policy); 0019 rejected the key by presence.
export const checkoutQuotePolicySchema = z.strictObject({
  quoteWindowMinutes: z.int().min(20).max(1440),
})
export type CheckoutQuotePolicy = z.output<typeof checkoutQuotePolicySchema>

// Topic 12.3 §3.6 (checkpoint 12.3.2): the optional typed expiry-sweep slice
// consumed only by the commerce runtime. Closed object of the typed cadence
// (10,000-60,000 integral milliseconds) and batch size (1-25). Validated in SQL by
// migration 0020 (commerce_access.checkout_expiry_sweep_valid); 0019 rejected the
// key by presence. The 10-second minimum, 60-second maximum, one-pass-per-process
// and 25-row ceiling are code-enforced safety limits no publication can raise.
export const checkoutExpirySweepSchema = z.strictObject({
  intervalMs: z.int().min(10000).max(60000),
  batchSize: z.int().min(1).max(25),
})
export type CheckoutExpirySweep = z.output<typeof checkoutExpirySweepSchema>

const commerceFields = z.strictObject({
  activeSellerProfileId: z.uuid(),
  routes: z.array(commerceRouteSchema).min(1).max(64),
  providerOperations: providerOperationsSchema.optional(),
  checkoutStatusPolling: checkoutStatusPollingSchema.optional(),
  checkout: checkoutQuotePolicySchema.optional(),
  checkoutExpirySweep: checkoutExpirySweepSchema.optional(),
})

function checkRoutes(policy: z.output<typeof commerceFields>, ctx: z.RefinementCtx) {
  const routeKeys = new Set<string>()
  const destinations = new Set<string>()
  for (const [index, route] of policy.routes.entries()) {
    if (route.sellerProfileId !== policy.activeSellerProfileId || routeKeys.has(route.routeKey)) {
      ctx.addIssue({ code: 'custom', path: ['routes', index], message: 'Require unique routes for the active supplier' })
    }
    routeKeys.add(route.routeKey)
    for (const market of route.supportedMarkets) {
      const destination = `${market}:${route.chargeCurrency}`
      if (destinations.has(destination)) {
        ctx.addIssue({ code: 'custom', path: ['routes', index, 'supportedMarkets'], message: 'Ambiguous market and currency' })
      }
      destinations.add(destination)
    }
  }
}

export const commerceDraftSchema = commerceFields.extend({ offers: commerceOffersDraftSchema.optional() }).superRefine(checkRoutes)
export const commercePolicySchema = commerceFields.extend({
  schemaVersion: z.literal(1),
  environment: verificationEnvironment,
  version: componentVersion,
  offers: commerceOffersSchema.optional(),
}).superRefine(checkRoutes).transform((policy) => ({
  ...policy,
  routes: [...policy.routes].sort((a, b) => a.routeKey < b.routeKey ? -1 : Number(a.routeKey > b.routeKey)),
}))
export type CommercePolicy = z.output<typeof commercePolicySchema>

export const localCommerceRouteQualification = routeBinding.extend({
  kind: z.literal('commerce-seller-route'),
  id: componentVersion,
  environment: verificationEnvironment,
  source: z.literal('local-publication'),
  status: z.enum(['current', 'revoked', 'superseded']),
  expiresAtMs: z.int().positive().optional(),
  releaseOwnerApprovalDigest: sha256HexSchema,
})
export type CommerceRouteQualification = z.output<typeof localCommerceRouteQualification>

export function sameCommercePolicyContent(left: CommercePolicy | undefined, right: CommercePolicy | undefined) {
  return canonicalJson(commercePolicyContent(left)) === canonicalJson(commercePolicyContent(right))
}

function commercePolicyContent(policy: CommercePolicy | undefined) {
  return policy && { ...policy, version: undefined, offers: commerceOffersContent(policy.offers) }
}

export function versionCommercePolicy(policy: CommercePolicy, previous: CommercePolicy | undefined, version: string): CommercePolicy {
  const offers = policy.offers
  const previousOffers = previous?.offers
  return {
    ...policy,
    version,
    ...(offers ? { offers: {
      ...offers,
      version: previousOffers && sameCommerceOffersContent(offers, previousOffers) ? previousOffers.version : version,
    } } : {}),
  }
}

export function commerceRouteMatchesQualification(route: CommerceRoute, evidence: CommerceRouteQualification) {
  const { qualification, ...binding } = route
  const { kind, id, environment, source, status, expiresAtMs, releaseOwnerApprovalDigest, ...qualified } = evidence
  return qualification === id && canonicalJson(binding) === canonicalJson(qualified)
}

export const publicCommerceRouteSchema = z.strictObject({
  sellerOfRecord: commerceSellerDisclosure,
  supportedMarkets: markets,
  chargeCurrency: commerceCurrency,
})

export function publicCommerceRoute(route: CommerceRoute) {
  return publicCommerceRouteSchema.parse({
    sellerOfRecord: route.sellerOfRecord,
    supportedMarkets: route.supportedMarkets,
    chargeCurrency: route.chargeCurrency,
  })
}

function canonicalReconciliations(entries: Record<string, string>) {
  return Object.fromEntries(Object.entries(entries).map(([route, reconciliation]) =>
    [route.toLowerCase(), reconciliation.toLowerCase()]))
}

export const commerceTransitionSchema = z.strictObject({
  approvalId: z.uuid(),
  reconciliations: z.record(z.uuid(), z.uuid()).refine((entries) => {
    const keys = Object.keys(entries)
    return keys.length <= 64 && new Set(keys.map((key) => key.toLowerCase())).size === keys.length
  }, 'Require at most one reconciliation per route').transform(canonicalReconciliations),
})
export const commerceApprovalInput = z.strictObject({
  requestId: z.uuid(),
  expectedPublicationId: z.uuid(),
  expectedDesignation: z.int().positive(),
  purpose: z.enum(['commerce-route', 'commerce-transition']),
  targetEvidenceDigest: sha256HexSchema,
  reason: z.string().trim().min(1).max(500),
})

export function commerceTransitionDigest(previous: CommercePolicy | undefined, next: CommercePolicy | undefined,
  reconciliations: Record<string, string>) {
  return canonicalSha256({ previous: commercePolicyContent(previous) ?? null, next: commercePolicyContent(next) ?? null,
    reconciliations: canonicalReconciliations(reconciliations) })
}
