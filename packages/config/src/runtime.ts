import { z } from 'zod'
import { identityVerificationFixture } from './auth-fixture.ts'
import { identityPolicyMatchesDeployment, storedIdentityPolicySchema } from './auth-policy.ts'
import { capabilityRegistry, orderCapabilities } from './capabilities.ts'
import type { CapabilityId, PolicySection } from './capabilities.ts'
import { commerceOffersSchema, projectCommerceOffers } from './commerce-offers.ts'
import { commercePolicySchema, commerceRouteMatchesQualification, localCommerceRouteQualification } from './commerce-route.ts'
import type { CommercePolicy, CommerceRouteQualification } from './commerce-route.ts'
import { deploymentEnvironment } from './deployment.ts'
import {
  eligibilityPolicySchema, eligibilityQualificationSchema, eligibilityStatementDigest, localEligibilityQualification,
} from './eligibility-policy.ts'
import type { EligibilityMarket, EligibilityPolicy, EligibilityQualification } from './eligibility-policy.ts'
import { governancePolicySchema } from './governance.ts'
import {
  legalPolicySchema, legalQualificationSchema, localLegalQualification,
} from './legal-policy.ts'
import type { LegalPolicy, LegalQualification } from './legal-policy.ts'
import { foundationPresentation, presentationSchema } from './presentation.ts'
import { privacyPolicySchema } from './privacy-policy.ts'
import type { PrivacyPolicy } from './privacy-policy.ts'
import { canonicalJson } from './sha256.ts'
import { componentVersion } from './versions.ts'

const versionReference = z.strictObject({ id: z.uuid(), version: z.int().positive().max(2_147_483_647) })
const fixtureReference = z.strictObject({ kind: z.literal('fixture'), id: componentVersion })
export const publicationReference = z.strictObject({ kind: z.literal('published'), publication: versionReference })
export type PublicationReference = z.output<typeof publicationReference>
export const baseReferenceSchema = z.discriminatedUnion('kind', [fixtureReference, publicationReference])
export type BaseReference = z.output<typeof baseReferenceSchema>

const policiesSchema = z.strictObject({
  governance: governancePolicySchema.optional(),
  presentation: presentationSchema,
  identity: z.strictObject({ policy: storedIdentityPolicySchema, qualification: componentVersion }).optional(),
  privacy: privacyPolicySchema.optional(),
  eligibility: eligibilityPolicySchema.optional(),
  legal: legalPolicySchema.optional(),
  commerce: commercePolicySchema.optional(),
})
export type RuntimePolicies = z.output<typeof policiesSchema>

const snapshotV1 = z.strictObject({
  environment: deploymentEnvironment,
  schemaVersion: z.literal(1),
  policies: policiesSchema,
  source: z.discriminatedUnion('kind', [
    fixtureReference,
    publicationReference.extend({ settings: versionReference, catalog: versionReference }),
  ]),
}).refine(
  (snapshot) => !snapshot.policies.governance || snapshot.policies.governance.environment === snapshot.environment,
  { path: ['policies', 'governance'], message: 'Governance environment mismatch' },
).refine(
  (snapshot) => !snapshot.policies.identity || snapshot.policies.identity.policy.environment === snapshot.environment,
  { path: ['policies', 'identity'], message: 'Identity environment mismatch' },
).refine(
  (snapshot) => !snapshot.policies.privacy || snapshot.policies.privacy.environment === snapshot.environment,
  { path: ['policies', 'privacy'], message: 'Privacy environment mismatch' },
).refine(
  (snapshot) => !snapshot.policies.eligibility || snapshot.policies.eligibility.environment === snapshot.environment,
  { path: ['policies', 'eligibility'], message: 'Eligibility environment mismatch' },
).refine(
  (snapshot) => !snapshot.policies.legal || snapshot.policies.legal.environment === snapshot.environment,
  { path: ['policies', 'legal'], message: 'Legal environment mismatch' },
).refine(
  (snapshot) => !snapshot.policies.commerce || snapshot.policies.commerce.environment === snapshot.environment,
  { path: ['policies', 'commerce'], message: 'Commerce environment mismatch' },
)
export type RuntimeSnapshot = z.output<typeof snapshotV1>
export type RuntimeEnvironment = RuntimeSnapshot['environment']

export function decodeRuntime(input: unknown) {
  return snapshotV1.safeParse(input)
}

// Read-only decoding isolates optional feature policies from the core snapshot and
// isolates malformed offers from the seller routes they depend on.
const readPoliciesSchema = z.strictObject({
  governance: governancePolicySchema.optional(),
  presentation: presentationSchema,
  identity: z.strictObject({ policy: storedIdentityPolicySchema, qualification: componentVersion }).optional(),
  privacy: z.unknown().optional(),
  eligibility: z.unknown().optional(),
  legal: z.unknown().optional(),
  commerce: z.unknown().optional(),
})
const readSnapshotV1 = z.strictObject({
  environment: deploymentEnvironment,
  schemaVersion: z.literal(1),
  policies: readPoliciesSchema,
  source: z.discriminatedUnion('kind', [
    fixtureReference,
    publicationReference.extend({ settings: versionReference, catalog: versionReference }),
  ]),
}).refine(
  (snapshot) => !snapshot.policies.governance || snapshot.policies.governance.environment === snapshot.environment,
  { path: ['policies', 'governance'], message: 'Governance environment mismatch' },
).refine(
  (snapshot) => !snapshot.policies.identity || snapshot.policies.identity.policy.environment === snapshot.environment,
  { path: ['policies', 'identity'], message: 'Identity environment mismatch' },
)

export function decodeRuntimeForRead(input: unknown) {
  const core = readSnapshotV1.safeParse(input)
  if (!core.success) return core
  const { privacy: rawPrivacy, eligibility: rawEligibility, legal: rawLegal, commerce: rawCommerce, ...policies } = core.data.policies
  let privacy: PrivacyPolicy | undefined
  if (rawPrivacy !== undefined) {
    const parsed = privacyPolicySchema.safeParse(rawPrivacy)
    if (parsed.success && parsed.data.environment === core.data.environment) privacy = parsed.data
  }
  let eligibility: EligibilityPolicy | undefined
  if (rawEligibility !== undefined) {
    const parsed = eligibilityPolicySchema.safeParse(rawEligibility)
    if (parsed.success && parsed.data.environment === core.data.environment) eligibility = parsed.data
  }
  let legal: LegalPolicy | undefined
  if (rawLegal !== undefined) {
    const parsed = legalPolicySchema.safeParse(rawLegal)
    if (parsed.success && parsed.data.environment === core.data.environment) legal = parsed.data
  }
  let commerce: CommercePolicy | undefined
  if (rawCommerce && typeof rawCommerce === 'object' && !Array.isArray(rawCommerce)) {
    const { offers, ...routePolicy } = rawCommerce as Record<string, unknown>
    const routes = commercePolicySchema.safeParse(routePolicy)
    if (routes.success && routes.data.environment === core.data.environment) {
      const offerPolicy = commerceOffersSchema.safeParse(offers)
      commerce = offerPolicy.success ? { ...routes.data, offers: offerPolicy.data } : routes.data
    }
  }
  const data: RuntimeSnapshot = {
    ...core.data,
    policies: {
      ...policies,
      ...(privacy ? { privacy } : {}),
      ...(eligibility ? { eligibility } : {}),
      ...(legal ? { legal } : {}),
      ...(commerce ? { commerce } : {}),
    },
  }
  return { success: true as const, data }
}

export function baseReference(snapshot: RuntimeSnapshot): BaseReference {
  return snapshot.source.kind === 'fixture' ? snapshot.source
    : { kind: 'published', publication: snapshot.source.publication }
}

export type VerificationDeployment = {
  environment: RuntimeEnvironment
  issuer: string
  providerMaxSessionAgeMs: number
  providerActivityQualified: boolean
  providerTokenLifetimeMs: number
}
type VerificationQualification = VerificationDeployment & {
  kind: 'identity-verification'
  id: string
  inviteOnly: boolean
  status: 'current' | 'revoked' | 'superseded'
  expiresAtMs?: number
  source?: 'local-publication'
}

export const localIdentityQualification = z.strictObject({
  kind: z.literal('identity-verification'),
  environment: z.enum(['test', 'development']),
  id: componentVersion,
  issuer: z.string(),
  providerMaxSessionAgeMs: z.int().positive(),
  providerActivityQualified: z.boolean(),
  providerTokenLifetimeMs: z.int().positive(),
  inviteOnly: z.boolean(),
  status: z.enum(['current', 'revoked', 'superseded']),
  expiresAtMs: z.int().positive().optional(),
  source: z.literal('local-publication'),
})

export const privacyQualificationId = 'privacy-controls.1'
const privacyQualificationSchema = z.strictObject({
  kind: z.literal('privacy-controls'),
  id: componentVersion,
  environment: deploymentEnvironment,
  status: z.enum(['current', 'revoked', 'superseded']),
  expiresAtMs: z.int().positive().optional(),
  source: z.literal('local-publication').optional(),
})
export type PrivacyQualification = z.output<typeof privacyQualificationSchema>
export const localPrivacyQualification = z.strictObject({
  kind: z.literal('privacy-controls'),
  id: componentVersion,
  environment: z.enum(['test', 'development']),
  status: z.enum(['current', 'revoked', 'superseded']),
  expiresAtMs: z.int().positive().optional(),
  source: z.literal('local-publication'),
})

export { eligibilityQualificationSchema, localEligibilityQualification, legalQualificationSchema, localLegalQualification }
export type RuntimeContext = {
  environment: RuntimeEnvironment
  supportedCapabilities: readonly CapabilityId[]
  identityDeployment?: VerificationDeployment
  qualifications?: readonly VerificationQualification[]
  privacyQualifications?: readonly PrivacyQualification[]
  eligibilityQualifications?: readonly EligibilityQualification[]
  legalQualifications?: readonly LegalQualification[]
  commerceQualifications?: readonly CommerceRouteQualification[]
  nowMs?: number
}

// Attestation that the context's commerce qualifications were verified against the authoritative
// route registry (the publication store's registryContext, backed by commerce_access.assert_registry_
// route). Qualification evidence alone can stay 'current' after a merchant, seller or route version
// left the registry, so readPublicOffers requires this attestation: an ordinary RuntimeContext must
// never authorize public offer projection (Topic 12.1 §2.2–§2.3).
export const commerceRegistryVerification: unique symbol = Symbol('commerceRegistryVerification')
export type RegistryVerifiedRuntimeContext = RuntimeContext & { readonly [commerceRegistryVerification]: true }

const verificationQualification = 'identity-verification-profile.1'
export function verificationRuntimeFixture(environment: Exclude<RuntimeEnvironment, 'production'>) {
  return {
    environment,
    schemaVersion: 1,
    source: { kind: 'fixture', id: 'runtime-verification.1' },
    policies: {
      presentation: foundationPresentation,
      identity: { policy: identityVerificationFixture(environment), qualification: verificationQualification },
    },
  } satisfies RuntimeSnapshot
}

const deployedCapabilities = orderCapabilities(capabilityRegistry)
export function verificationRuntimeContext(deployment: VerificationDeployment): RuntimeContext {
  const { environment, issuer, providerMaxSessionAgeMs, providerActivityQualified, providerTokenLifetimeMs } = deployment
  // Called only after the verification composition root checks the provider and database bindings.
  return {
    environment,
    supportedCapabilities: [
      'public.presentation', 'identity.session', 'identity.restricted-enrollment',
      'privacy.controls', 'eligibility.adult-market', 'policy.acceptance',
    ],
    identityDeployment: { environment, issuer, providerMaxSessionAgeMs, providerActivityQualified, providerTokenLifetimeMs },
    qualifications: [{ environment, issuer, providerMaxSessionAgeMs, providerActivityQualified, providerTokenLifetimeMs,
      kind: 'identity-verification', id: verificationQualification, inviteOnly: true, status: 'current' }],
  }
}

type EligibilityCode = 'dependency_unavailable' | 'deployment_mismatch' | 'qualification_missing' |
  'qualification_stale' | 'current_context_unavailable'
export type EligibilityFinding = { path: PolicySection; capability: CapabilityId; code: EligibilityCode }

function resolveNowMs(context: RuntimeContext): number | undefined {
  const value = context.nowMs ?? Date.now()
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

function identityEligibility(identity: NonNullable<RuntimePolicies['identity']>, context: RuntimeContext, fixture: boolean) {
  const { identityDeployment: deployment, qualifications } = context
  if (context.environment === 'production' || (!fixture && context.environment === 'staging') || !deployment ||
      deployment.environment !== context.environment || !identityPolicyMatchesDeployment(identity.policy, deployment)) {
    return 'deployment_mismatch'
  }
  const nowMs = resolveNowMs(context)
  if (nowMs === undefined) return 'current_context_unavailable'
  if (!qualifications) return 'current_context_unavailable'
  const evidence = qualifications.find(({ id }) => id === identity.qualification)
  const evidenceSource = fixture ? undefined : 'local-publication'
  if (!evidence || evidence.kind !== 'identity-verification' || evidence.source !== evidenceSource) {
    return 'qualification_missing'
  }
  if (evidence.status !== 'current' || (evidence.expiresAtMs !== undefined && evidence.expiresAtMs <= nowMs)) {
    return 'qualification_stale'
  }
  if (evidence.environment !== deployment.environment || evidence.issuer !== deployment.issuer ||
      evidence.providerMaxSessionAgeMs !== deployment.providerMaxSessionAgeMs ||
      evidence.providerActivityQualified !== deployment.providerActivityQualified ||
      evidence.providerTokenLifetimeMs !== deployment.providerTokenLifetimeMs || !evidence.inviteOnly) {
    return 'deployment_mismatch'
  }
}

function privacyEligibility(context: RuntimeContext, fixture: boolean): EligibilityCode | undefined {
  if (context.environment !== 'test' && context.environment !== 'development') return 'deployment_mismatch'
  const nowMs = resolveNowMs(context)
  if (nowMs === undefined) return 'current_context_unavailable'
  const evidence = context.privacyQualifications?.find(({ id }) => id === privacyQualificationId)
  const parsed = privacyQualificationSchema.safeParse(evidence)
  if (!parsed.success || parsed.data.id !== privacyQualificationId) return 'qualification_missing'
  const source = parsed.data.source
  if (source !== (fixture ? undefined : 'local-publication')) return 'qualification_missing'
  if (parsed.data.environment !== context.environment) return 'deployment_mismatch'
  if (parsed.data.status !== 'current' ||
      (parsed.data.expiresAtMs !== undefined && parsed.data.expiresAtMs <= nowMs)) {
    return 'qualification_stale'
  }
}

function assessEligibilityMarket(
  market: EligibilityMarket,
  policy: EligibilityPolicy,
  context: RuntimeContext,
  fixture: boolean,
): EligibilityCode | undefined {
  const nowMs = resolveNowMs(context)
  if (nowMs === undefined) return 'current_context_unavailable'
  const evidence = context.eligibilityQualifications?.find(({ id }) => id === market.qualification)
  const parsed = eligibilityQualificationSchema.safeParse(evidence)
  if (!parsed.success || parsed.data.source !== (fixture ? undefined : 'local-publication')) {
    return 'qualification_missing'
  }
  const coverage = parsed.data.markets.find(({ code }) => code === market.code)
  if (!coverage) return 'qualification_missing'
  if (parsed.data.status !== 'current' ||
      (parsed.data.expiresAtMs !== undefined && parsed.data.expiresAtMs <= nowMs)) {
    return 'qualification_stale'
  }
  if (parsed.data.environment !== context.environment ||
      parsed.data.evidenceClass !== policy.evidenceClass ||
      coverage.minimumAgeYears !== market.minimumAgeYears ||
      coverage.statementVersion !== market.statement.version ||
      coverage.statementDigest !== eligibilityStatementDigest(market.statement.text)) {
    return 'deployment_mismatch'
  }
}

export type EligibilityReadResult =
  | { status: 'absent' }
  | {
      status: 'unavailable'
      reason: EligibilityCode
      sectionVersion?: string
      unavailableMarkets: readonly { code: string; reason: EligibilityCode }[]
    }
  | {
      status: 'available'
      policy: EligibilityPolicy
      sectionVersion: string
      qualifiedMarkets: readonly EligibilityMarket[]
      unavailableMarkets: readonly { code: string; reason: EligibilityCode }[]
    }

function evaluateEligibilitySection(
  eligibility: EligibilityPolicy,
  context: RuntimeContext,
  fixture: boolean,
  identityAvailable: boolean,
): Exclude<EligibilityReadResult, { status: 'absent' }> {
  if (!identityAvailable) {
    return { status: 'unavailable', reason: 'dependency_unavailable', sectionVersion: eligibility.version, unavailableMarkets: [] }
  }
  if (!context.supportedCapabilities.includes('eligibility.adult-market') ||
      (context.environment !== 'test' && context.environment !== 'development') ||
      eligibility.environment !== context.environment) {
    return { status: 'unavailable', reason: 'deployment_mismatch', sectionVersion: eligibility.version, unavailableMarkets: [] }
  }
  if (context.eligibilityQualifications === undefined) {
    return { status: 'unavailable', reason: 'current_context_unavailable', sectionVersion: eligibility.version, unavailableMarkets: [] }
  }
  const qualifiedMarkets: EligibilityMarket[] = []
  const unavailableMarkets: { code: string; reason: EligibilityCode }[] = []
  for (const market of eligibility.markets) {
    const code = assessEligibilityMarket(market, eligibility, context, fixture)
    if (code) unavailableMarkets.push({ code: market.code, reason: code })
    else qualifiedMarkets.push(market)
  }
  if (!qualifiedMarkets.length) {
    return {
      status: 'unavailable',
      reason: unavailableMarkets[0]?.reason ?? 'qualification_missing',
      sectionVersion: eligibility.version,
      unavailableMarkets,
    }
  }
  return {
    status: 'available',
    policy: { ...eligibility, markets: qualifiedMarkets },
    sectionVersion: eligibility.version,
    qualifiedMarkets,
    unavailableMarkets,
  }
}

export type LegalReadResult =
  | { status: 'absent' }
  | { status: 'unavailable'; reason: EligibilityCode; sectionVersion?: string }
  | { status: 'available'; policy: LegalPolicy; sectionVersion: string; qualification: LegalQualification }

function legalPolicyEligibility(
  legal: LegalPolicy,
  context: RuntimeContext,
  fixture: boolean,
  identityAvailable: boolean,
): { code: EligibilityCode; qualification?: never } | { code?: undefined; qualification: LegalQualification } {
  if (!identityAvailable) return { code: 'dependency_unavailable' }
  if (!context.supportedCapabilities.includes('policy.acceptance') ||
      (context.environment !== 'test' && context.environment !== 'development') ||
      legal.environment !== context.environment) {
    return { code: 'deployment_mismatch' }
  }
  if (context.legalQualifications === undefined) return { code: 'current_context_unavailable' }
  const nowMs = resolveNowMs(context)
  if (nowMs === undefined) return { code: 'current_context_unavailable' }
  const evidence = context.legalQualifications.find(({ id }) => id === legal.qualification)
  const parsed = legalQualificationSchema.safeParse(evidence)
  if (!parsed.success || parsed.data.id !== legal.qualification ||
      parsed.data.source !== (fixture ? undefined : 'local-publication')) {
    return { code: 'qualification_missing' }
  }
  if (parsed.data.status !== 'current' ||
      (parsed.data.expiresAtMs !== undefined && parsed.data.expiresAtMs <= nowMs)) {
    return { code: 'qualification_stale' }
  }
  if (parsed.data.environment !== context.environment ||
      parsed.data.contractual.bundleDigestSha256 !== legal.contractual.bundleDigestSha256 ||
      canonicalJson(parsed.data.contractual.marketScope) !== canonicalJson(legal.contractual.acceptanceScope.marketScope) ||
      canonicalJson(parsed.data.contractual.offerScope) !== canonicalJson(legal.contractual.acceptanceScope.offerScope) ||
      parsed.data.contractual.requiresPrivacyNoticeBinding !== (legal.contractual.linkedPrivacyNotice !== null) ||
      parsed.data.notice.digestSha256 !== legal.notice.digestSha256 ||
      (!legal.contractual.changeNotice.reacceptanceRequired &&
        (legal.contractual.changeNotice.kind !== 'clarification' ||
          !parsed.data.contractual.allowClarificationNoReacceptance))) {
    return { code: 'deployment_mismatch' }
  }
  return { qualification: parsed.data }
}

function commerceEligibility(policy: CommercePolicy, policies: RuntimePolicies,
  context: RuntimeContext, fixture: boolean): EligibilityCode | undefined {
  if (fixture || policy.environment !== context.environment) return 'deployment_mismatch'
  const nowMs = resolveNowMs(context)
  if (nowMs === undefined || !context.commerceQualifications) return 'current_context_unavailable'
  const markets = new Set(policies.eligibility?.markets.map(({ code }) => code))
  const legalMarketScope = policies.legal?.contractual.acceptanceScope.marketScope
  for (const route of policy.routes) {
    if (route.supportedMarkets.some((market) => !markets.has(market) ||
        (legalMarketScope?.kind === 'explicit' && !legalMarketScope.markets.includes(market)))) {
      return 'dependency_unavailable'
    }
    const evidence = localCommerceRouteQualification.safeParse(context.commerceQualifications.find(({ id }) => id === route.qualification))
    if (!evidence.success) return 'qualification_missing'
    if (evidence.data.status !== 'current' || (evidence.data.expiresAtMs !== undefined && evidence.data.expiresAtMs <= nowMs)) {
      return 'qualification_stale'
    }
    if (evidence.data.environment !== context.environment || !commerceRouteMatchesQualification(route, evidence.data)) {
      return 'deployment_mismatch'
    }
  }
}

export function assessCapabilities(policies: RuntimePolicies, context: RuntimeContext, fixture: boolean) {
  const available = new Set<CapabilityId>()
  const findings: EligibilityFinding[] = []
  const requested: Record<CapabilityId, boolean> = {
    'public.presentation': true,
    'identity.session': Boolean(policies.identity),
    'identity.restricted-enrollment': policies.identity?.policy.enrollment === 'restricted-verification',
    'privacy.controls': Boolean(policies.privacy),
    'eligibility.adult-market': Boolean(policies.eligibility),
    'policy.acceptance': Boolean(policies.legal),
    'commerce.seller-routes': Boolean(policies.commerce),
    'commerce.offers': Boolean(policies.commerce?.offers),
  }
  for (const capability of deployedCapabilities) {
    if (!requested[capability]) continue
    const entry = capabilityRegistry[capability]
    if (capability === 'eligibility.adult-market' && policies.eligibility) {
      const evaluation = evaluateEligibilitySection(
        policies.eligibility,
        context,
        fixture,
        entry.dependencies.every((dependency) => available.has(dependency)),
      )
      if (evaluation.unavailableMarkets.length === 0 && evaluation.status === 'available') {
        available.add(capability)
      } else {
        const codes = evaluation.unavailableMarkets.length
          ? [...new Set(evaluation.unavailableMarkets.map(({ reason }) => reason))]
          : [evaluation.status === 'unavailable' ? evaluation.reason : 'qualification_missing' as const]
        for (const code of codes) findings.push({ code, capability, path: entry.policy })
      }
      continue
    }
    let code: EligibilityCode | undefined
    if (entry.dependencies.some((dependency) => !available.has(dependency))) {
      code = 'dependency_unavailable'
    } else if (!context.supportedCapabilities.includes(capability)) {
      code = 'deployment_mismatch'
    } else if (capability === 'identity.session' && policies.identity) {
      code = identityEligibility(policies.identity, context, fixture)
    } else if (capability === 'privacy.controls' && policies.privacy) {
      code = privacyEligibility(context, fixture)
    } else if (capability === 'policy.acceptance' && policies.legal) {
      code = legalPolicyEligibility(policies.legal, context, fixture, available.has('identity.session')).code
    } else if (capability === 'commerce.seller-routes' && policies.commerce) {
      code = commerceEligibility(policies.commerce, policies, context, fixture)
    } else if (capability === 'commerce.offers' && policies.commerce?.offers &&
      (!policies.legal || !projectCommerceOffers(policies.commerce.offers, policies.commerce.routes, policies.legal))) {
      code = 'dependency_unavailable'
    }
    if (code) findings.push({ code, capability, path: entry.policy })
    else available.add(capability)
  }
  return { available, findings }
}

export function projectRuntime(policies: RuntimePolicies, available: ReadonlySet<CapabilityId>): {
  presentation: ReturnType<typeof presentationSchema.parse>
  governance?: RuntimePolicies['governance']
  identity?: { policy: NonNullable<RuntimePolicies['identity']>['policy']; restrictedEnrollment: boolean }
  privacy?: PrivacyPolicy
  eligibility?: EligibilityPolicy
  legal?: LegalPolicy
  commerce?: CommercePolicy
} | undefined {
  const presentation = presentationSchema.safeParse(policies.presentation)
  if (!presentation.success) return undefined
  const eligibility = policies.eligibility && available.has('eligibility.adult-market') ? policies.eligibility : undefined
  const legal = policies.legal && available.has('policy.acceptance') ? policies.legal : undefined
  let commerce: CommercePolicy | undefined
  if (policies.commerce && available.has('commerce.seller-routes')) {
    const { offers, ...routePolicy } = policies.commerce
    commerce = offers && available.has('commerce.offers') ? policies.commerce : routePolicy
  }
  return {
    presentation: presentation.data,
    ...(policies.governance ? { governance: policies.governance } : {}),
    identity: policies.identity && available.has('identity.session') ? {
      policy: policies.identity.policy,
      restrictedEnrollment: available.has('identity.restricted-enrollment'),
    } : undefined,
    privacy: policies.privacy && available.has('privacy.controls') ? policies.privacy : undefined,
    ...(eligibility ? { eligibility } : {}),
    ...(legal ? { legal } : {}),
    ...(commerce ? { commerce } : {}),
  }
}

export function assessEligibilityRead(input: unknown, context: RuntimeContext): EligibilityReadResult {
  const core = readSnapshotV1.safeParse(input)
  if (!core.success || core.data.environment !== context.environment ||
      (core.data.source.kind === 'fixture' && context.environment === 'production')) {
    return { status: 'unavailable', reason: 'current_context_unavailable', unavailableMarkets: [] }
  }
  const decoded = decodeRuntimeForRead(input)
  if (!decoded.success) return { status: 'unavailable', reason: 'current_context_unavailable', unavailableMarkets: [] }
  const { policies, source } = decoded.data
  const { available, findings } = assessCapabilities(policies, context, source.kind === 'fixture')
  if (findings.some(({ capability }) =>
    capability !== 'privacy.controls' && capability !== 'eligibility.adult-market' && capability !== 'policy.acceptance' &&
    capability !== 'commerce.seller-routes' && capability !== 'commerce.offers')) {
    return { status: 'unavailable', reason: 'dependency_unavailable', unavailableMarkets: [] }
  }
  if (core.data.policies.eligibility === undefined) return { status: 'absent' }
  if (!policies.eligibility) return { status: 'unavailable', reason: 'deployment_mismatch', unavailableMarkets: [] }
  return evaluateEligibilitySection(policies.eligibility, context, source.kind === 'fixture', available.has('identity.session'))
}

export function assessLegalRead(input: unknown, context: RuntimeContext): LegalReadResult {
  const core = readSnapshotV1.safeParse(input)
  if (!core.success || core.data.environment !== context.environment ||
      (core.data.source.kind === 'fixture' && context.environment === 'production')) {
    return { status: 'unavailable', reason: 'current_context_unavailable' }
  }
  const decoded = decodeRuntimeForRead(input)
  if (!decoded.success) return { status: 'unavailable', reason: 'current_context_unavailable' }
  const { policies, source } = decoded.data
  const { available, findings } = assessCapabilities(policies, context, source.kind === 'fixture')
  if (findings.some(({ capability }) =>
    capability !== 'privacy.controls' && capability !== 'eligibility.adult-market' && capability !== 'policy.acceptance' &&
    capability !== 'commerce.seller-routes' && capability !== 'commerce.offers')) {
    return { status: 'unavailable', reason: 'dependency_unavailable' }
  }
  if (core.data.policies.legal === undefined) return { status: 'absent' }
  if (!policies.legal) return { status: 'unavailable', reason: 'deployment_mismatch' }
  const evaluation = legalPolicyEligibility(
    policies.legal,
    context,
    source.kind === 'fixture',
    available.has('identity.session'),
  )
  if (evaluation.code) {
    return { status: 'unavailable', reason: evaluation.code, sectionVersion: policies.legal.version }
  }
  return {
    status: 'available',
    policy: policies.legal,
    sectionVersion: policies.legal.version,
    qualification: evaluation.qualification,
  }
}

export function readRuntime(input: unknown, context: RuntimeContext) {
  const decoded = decodeRuntimeForRead(input)
  if (!decoded.success || decoded.data.environment !== context.environment ||
      (decoded.data.source.kind === 'fixture' && context.environment === 'production')) {
    throw new Error('Runtime configuration unavailable')
  }
  const { policies, source } = decoded.data
  const { available, findings } = assessCapabilities(policies, context, source.kind === 'fixture')
  // Privacy, eligibility and legal policy failures are isolated to their own projections so core identity,
  // governance, presentation and independent revocations/withdrawals stay available.
  if (findings.some(({ capability }) =>
    capability !== 'privacy.controls' && capability !== 'eligibility.adult-market' && capability !== 'policy.acceptance' &&
    capability !== 'commerce.seller-routes' && capability !== 'commerce.offers')) {
    throw new Error('Runtime configuration unavailable')
  }
  const projected = projectRuntime(policies, available)
  if (!projected) throw new Error('Runtime configuration unavailable')
  if (policies.eligibility) {
    const eligibilityEvaluation = evaluateEligibilitySection(
      policies.eligibility,
      context,
      source.kind === 'fixture',
      available.has('identity.session'),
    )
    if (eligibilityEvaluation.status === 'available') {
      projected.eligibility = eligibilityEvaluation.policy
    }
  }
  return projected
}

// Projects the allowlisted public offers. The context must carry commerce qualifications verified
// against the authoritative route registry (the registryContext attestation): qualification
// evidence alone can stay 'current' after a merchant became inactive, so an ordinary
// RuntimeContext must never authorize public offer projection (Topic 12.1 §2.2–§2.3).
export function readPublicOffers(input: unknown, context: RuntimeContext) {
  if (!(commerceRegistryVerification in context)) return undefined
  const { commerce, legal } = readRuntime(input, context)
  if (commerce?.offers && legal) return projectCommerceOffers(commerce.offers, commerce.routes, legal)
}
