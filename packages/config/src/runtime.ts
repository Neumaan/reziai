import { z } from 'zod'
import { identityVerificationFixture } from './auth-fixture.ts'
import { identityPolicyMatchesDeployment, storedIdentityPolicySchema } from './auth-policy.ts'
import { capabilityRegistry, orderCapabilities } from './capabilities.ts'
import type { CapabilityId, PolicySection } from './capabilities.ts'
import { deploymentEnvironment } from './deployment.ts'
import { governancePolicySchema } from './governance.ts'
import { foundationPresentation, presentationSchema } from './presentation.ts'
import { privacyPolicySchema } from './privacy-policy.ts'
import type { PrivacyPolicy } from './privacy-policy.ts'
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
)
export type RuntimeSnapshot = z.output<typeof snapshotV1>
export type RuntimeEnvironment = RuntimeSnapshot['environment']

export function decodeRuntime(input: unknown) {
  return snapshotV1.safeParse(input)
}

// Read-only decoding isolates the optional privacy section so a missing or malformed privacy
// policy can never prevent identity verification, session reads or consent withdrawal.
const readPoliciesSchema = z.strictObject({
  governance: governancePolicySchema.optional(),
  presentation: presentationSchema,
  identity: z.strictObject({ policy: storedIdentityPolicySchema, qualification: componentVersion }).optional(),
  privacy: z.unknown().optional(),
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
  const { privacy: raw, ...policies } = core.data.policies
  let privacy: PrivacyPolicy | undefined
  if (raw !== undefined) {
    const parsed = privacyPolicySchema.safeParse(raw)
    if (parsed.success && parsed.data.environment === core.data.environment) privacy = parsed.data
  }
  const data: RuntimeSnapshot = {
    ...core.data,
    policies: { ...policies, ...(privacy ? { privacy } : {}) },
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

export type RuntimeContext = {
  environment: RuntimeEnvironment
  supportedCapabilities: readonly CapabilityId[]
  identityDeployment?: VerificationDeployment
  qualifications?: readonly VerificationQualification[]
  privacyQualifications?: readonly PrivacyQualification[]
  nowMs?: number
}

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
      'public.presentation', 'identity.session', 'identity.restricted-enrollment', 'privacy.controls',
    ],
    identityDeployment: { environment, issuer, providerMaxSessionAgeMs, providerActivityQualified, providerTokenLifetimeMs },
    qualifications: [{ environment, issuer, providerMaxSessionAgeMs, providerActivityQualified, providerTokenLifetimeMs,
      kind: 'identity-verification', id: verificationQualification, inviteOnly: true, status: 'current' }],
  }
}

type EligibilityCode = 'dependency_unavailable' | 'deployment_mismatch' | 'qualification_missing' |
  'qualification_stale' | 'current_context_unavailable'
export type EligibilityFinding = { path: PolicySection; capability: CapabilityId; code: EligibilityCode }

function identityEligibility(identity: NonNullable<RuntimePolicies['identity']>, context: RuntimeContext, fixture: boolean) {
  const { identityDeployment: deployment, qualifications } = context
  if (context.environment === 'production' || (!fixture && context.environment === 'staging') || !deployment ||
      deployment.environment !== context.environment || !identityPolicyMatchesDeployment(identity.policy, deployment)) {
    return 'deployment_mismatch'
  }
  if (!qualifications) return 'current_context_unavailable'
  const evidence = qualifications.find(({ id }) => id === identity.qualification)
  const evidenceSource = fixture ? undefined : 'local-publication'
  if (!evidence || evidence.kind !== 'identity-verification' || evidence.source !== evidenceSource) {
    return 'qualification_missing'
  }
  if (evidence.status !== 'current' || (evidence.expiresAtMs !== undefined && evidence.expiresAtMs <= (context.nowMs ?? Date.now()))) {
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
  const evidence = context.privacyQualifications?.find(({ id }) => id === privacyQualificationId)
  const parsed = privacyQualificationSchema.safeParse(evidence)
  if (!parsed.success || parsed.data.id !== privacyQualificationId) return 'qualification_missing'
  const source = parsed.data.source
  if (source !== (fixture ? undefined : 'local-publication')) return 'qualification_missing'
  if (parsed.data.environment !== context.environment) return 'deployment_mismatch'
  if (parsed.data.status !== 'current' ||
      (parsed.data.expiresAtMs !== undefined && parsed.data.expiresAtMs <= (context.nowMs ?? Date.now()))) {
    return 'qualification_stale'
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
  }
  for (const capability of deployedCapabilities) {
    if (!requested[capability]) continue
    const entry = capabilityRegistry[capability]
    let code: EligibilityCode | undefined
    if (entry.dependencies.some((dependency) => !available.has(dependency))) {
      code = 'dependency_unavailable'
    } else if (!context.supportedCapabilities.includes(capability)) {
      code = 'deployment_mismatch'
    } else if (capability === 'identity.session' && policies.identity) {
      code = identityEligibility(policies.identity, context, fixture)
    } else if (capability === 'privacy.controls' && policies.privacy) {
      code = privacyEligibility(context, fixture)
    }
    if (code) findings.push({ code, capability, path: entry.policy })
    else available.add(capability)
  }
  return { available, findings }
}

export function projectRuntime(policies: RuntimePolicies, available: ReadonlySet<CapabilityId>) {
  const presentation = presentationSchema.safeParse(policies.presentation)
  if (!presentation.success) return undefined
  return {
    presentation: presentation.data,
    ...(policies.governance ? { governance: policies.governance } : {}),
    identity: policies.identity && available.has('identity.session') ? {
      policy: policies.identity.policy,
      restrictedEnrollment: available.has('identity.restricted-enrollment'),
    } : undefined,
    privacy: policies.privacy && available.has('privacy.controls') ? policies.privacy : undefined,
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
  // Privacy unavailability is isolated to the privacy projection; core identity, governance and
  // presentation reads must stay available so authenticating a withdrawal never depends on privacy policy.
  if (findings.some(({ capability }) => capability !== 'privacy.controls')) {
    throw new Error('Runtime configuration unavailable')
  }
  const projected = projectRuntime(policies, available)
  if (!projected) throw new Error('Runtime configuration unavailable')
  return projected
}
