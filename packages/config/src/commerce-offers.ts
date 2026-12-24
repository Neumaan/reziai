import { z } from 'zod'
import { commerceCurrency } from './commerce-currency.ts'
import type { CommerceRoute } from './commerce-route.ts'
import { legalSummaryBytes } from './legal-policy.ts'
import type { LegalPolicy } from './legal-policy.ts'
import { canonicalJson, canonicalMarketCode, plainTextSchema } from './sha256.ts'
import { componentVersion } from './versions.ts'

const allowanceUnits = ['ai.completions.budget', 'exports.document.credits', 'assessments.runs'] as const
type AllowanceUnit = typeof allowanceUnits[number]

function passAllowance(unit: string) {
  return Object.freeze({ unit, period: 'pass_window', consumption: 'monotonic', rounding: 'whole_units_only' } as const)
}

// Append new versions here when metering semantics change.
const allowanceDefinitions = Object.freeze({
  'ai.completions.budget': Object.freeze({ 1: passAllowance('AI platform credit') }),
  'exports.document.credits': Object.freeze({ 1: passAllowance('Document export credit') }),
  'assessments.runs': Object.freeze({ 1: passAllowance('Assessment run') }),
} satisfies Record<AllowanceUnit, Readonly<Record<number, ReturnType<typeof passAllowance>>>>)

const allowanceUnitSchema = z.strictObject({
  unit: z.enum(allowanceUnits),
  definitionVersion: z.int().positive(),
  included: z.int().positive(),
}).refine(({ unit, definitionVersion }) => Object.hasOwn(allowanceDefinitions[unit], definitionVersion), {
  path: ['definitionVersion'],
  message: 'Unknown immutable allowance definition',
})

const allowancesSchema = z.strictObject({
  allowancesSchemaVersion: z.literal(1),
  units: z.array(allowanceUnitSchema).length(allowanceUnits.length)
    .refine((units) => new Set(units.map(({ unit }) => unit)).size === allowanceUnits.length, 'Require each v1 allowance unit once')
    .transform((units) => [...units].sort((a, b) => compare(a.unit, b.unit))),
})

const offerFields = {
  offerId: componentVersion,
  market: canonicalMarketCode,
  currency: commerceCurrency,
  amountMinor: z.int().positive(),
  durationDays: z.literal(30),
  refundTermsRef: componentVersion,
}
const offerSchema = z.strictObject({
  ...offerFields,
  allowances: allowancesSchema,
  expiryTermsRef: componentVersion,
  providerPriceRef: z.string().max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  routeVersionId: z.uuid(),
})
type Offer = z.output<typeof offerSchema>
const maxOffers = 64

function compare(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0
}

function offerKey(offer: Offer) {
  return `${offer.offerId}:${offer.market}:${offer.currency}`
}

export const commerceOffersDraftSchema = z.strictObject({
  schemaVersion: z.literal(1),
  offers: z.array(offerSchema).min(1).max(maxOffers)
    .refine((offers) => new Set(offers.map(offerKey)).size === offers.length, 'Duplicate SKU, market and currency')
    .transform((offers) => [...offers].sort((a, b) => compare(offerKey(a), offerKey(b)))),
})
export const commerceOffersSchema = commerceOffersDraftSchema.extend({ version: componentVersion })
export type CommerceOffersPolicy = z.output<typeof commerceOffersSchema>

const publicOfferSchema = z.strictObject({
  ...offerFields,
  expiryTermsSummary: plainTextSchema(legalSummaryBytes, 'Published pass terms summary'),
  sellerDisclosureLabel: plainTextSchema(160, 'Seller disclosure label'),
})
export const publicOffersProjectionSchema = z.strictObject({
  version: componentVersion,
  offers: z.array(publicOfferSchema).min(1).max(maxOffers),
})
export type PublicOffersProjection = z.output<typeof publicOffersProjectionSchema>

// The caller supplies policies that passed the runtime's independent route and legal
// qualification checks. The required terms resolve to the existing published legal document.
export function projectCommerceOffers(
  policy: CommerceOffersPolicy,
  routes: readonly CommerceRoute[],
  legal: LegalPolicy,
): PublicOffersProjection | undefined {
  const terms = legal.contractual.documents['refund-pass-terms']
  const scope = legal.contractual.acceptanceScope.offerScope
  const offers: z.input<typeof publicOfferSchema>[] = []
  for (const offer of policy.offers) {
    const matching = routes.filter(({ routeVersionId }) => routeVersionId === offer.routeVersionId)
    const route = matching[0]
    if (matching.length !== 1 || !route.supportedMarkets.includes(offer.market) || route.chargeCurrency !== offer.currency ||
      offer.expiryTermsRef !== terms.version || offer.refundTermsRef !== terms.version ||
      (scope.kind === 'explicit' && !scope.offerIds.includes(offer.offerId))) return undefined
    offers.push({
      offerId: offer.offerId, market: offer.market, currency: offer.currency, amountMinor: offer.amountMinor,
      durationDays: offer.durationDays, refundTermsRef: offer.refundTermsRef,
      expiryTermsSummary: terms.summary, sellerDisclosureLabel: route.sellerOfRecord.label,
    })
  }
  const projected = publicOffersProjectionSchema.safeParse({ version: policy.version, offers })
  return projected.success ? projected.data : undefined
}

export function commerceOffersContent(policy: CommerceOffersPolicy | undefined) {
  return policy && { ...policy, version: undefined }
}

export function sameCommerceOffersContent(left: CommerceOffersPolicy | undefined, right: CommerceOffersPolicy | undefined) {
  return canonicalJson(commerceOffersContent(left)) === canonicalJson(commerceOffersContent(right))
}

export function summarizeCommerceOffers(previous?: CommerceOffersPolicy, next?: CommerceOffersPolicy) {
  const before = previous?.version ?? null
  const after = next?.version ?? null
  return before === after ? undefined : { before, after }
}
