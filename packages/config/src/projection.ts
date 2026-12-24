import { z } from 'zod'
import type { LegalPolicy } from './legal-policy.ts'
import { foundationPresentation, presentationSchema } from './presentation.ts'
import type { Presentation } from './presentation.ts'
import type { RuntimeEnvironment } from './runtime.ts'
import { canonicalJson, canonicalMarketCode, canonicalSha256, plainTextSchema, sha256HexSchema, utcIsoTimestamp } from './sha256.ts'
import { componentVersion } from './versions.ts'

export const publicationVersionSchema = z.int().nonnegative().max(2_147_483_647)

// Public, allowlisted metadata only. Actionable offers, capability claims and qualification stay server-side.
export const presentationProjectionSchema = z.strictObject({
  schemaVersion: z.literal(1),
  publicationVersion: publicationVersionSchema,
  presentation: presentationSchema,
})
export type PresentationProjection = z.output<typeof presentationProjectionSchema>

export const seedPresentationProjection = Object.freeze(presentationProjectionSchema.parse({
  schemaVersion: 1,
  publicationVersion: 0,
  presentation: foundationPresentation,
}))

export function presentationProjection(publicationVersion: number, presentation: Presentation): PresentationProjection {
  return presentationProjectionSchema.parse({ schemaVersion: 1, publicationVersion, presentation })
}

const canonical = canonicalJson

export type ProjectionAdmission =
  | {
      status: 'admitted'
      changed: boolean
      preservedComponent: boolean
      previous: PresentationProjection
      current: PresentationProjection
    }
  | { status: 'duplicate' | 'stale' | 'conflict'; current: PresentationProjection }

export function admitPresentationProjection(current: PresentationProjection,
  incoming: PresentationProjection): ProjectionAdmission {
  const baseline = presentationProjectionSchema.safeParse(current)
  const candidate = presentationProjectionSchema.safeParse(incoming)
  if (!baseline.success) return { status: 'conflict', current: seedPresentationProjection }
  if (!candidate.success) return { status: 'conflict', current: baseline.data }
  const previous = baseline.data
  const next = candidate.data
  const sameValue = canonical(previous.presentation) === canonical(next.presentation)
  if (next.publicationVersion === previous.publicationVersion) {
    return sameValue ? { status: 'duplicate', current: previous } : { status: 'conflict', current: previous }
  }
  if (next.publicationVersion < previous.publicationVersion) return { status: 'stale', current: previous }
  if (next.presentation.version === previous.presentation.version) {
    if (!sameValue) return { status: 'conflict', current: previous }
    return { status: 'admitted', changed: false, preservedComponent: true, previous, current: next }
  }
  return { status: 'admitted', changed: true, preservedComponent: false, previous, current: next }
}

export type ProjectionScope = 'public.presentation'

export type ProjectionSnapshot = Readonly<{
  environment: RuntimeEnvironment
  scope: ProjectionScope
  publicationVersion: number
  componentVersion: string
  projection: PresentationProjection
}>

export function projectionSnapshot(environment: RuntimeEnvironment, publicationVersion: number,
  presentation: Presentation): ProjectionSnapshot {
  const projection = presentationProjection(publicationVersion, presentation)
  return Object.freeze({
    environment,
    scope: 'public.presentation' as const,
    publicationVersion,
    componentVersion: projection.presentation.version,
    projection,
  })
}

export function seedProjectionSnapshot(environment: RuntimeEnvironment): ProjectionSnapshot {
  return projectionSnapshot(environment, 0, foundationPresentation)
}

export type PresentationCacheAdmission = ProjectionAdmission |
  { status: 'environment_mismatch' | 'scope_mismatch'; current: PresentationProjection }

export function createPresentationCache(environment: RuntimeEnvironment,
  initial: ProjectionSnapshot = seedProjectionSnapshot(environment)) {
  if (initial.environment !== environment || initial.scope !== 'public.presentation' ||
      initial.publicationVersion !== initial.projection.publicationVersion ||
      initial.componentVersion !== initial.projection.presentation.version) {
    throw new Error('Invalid presentation cache seed')
  }
  let current = initial
  const components = new Map<string, string>([
    [initial.componentVersion, canonical(initial.projection.presentation)],
  ])

  function admit(candidate: ProjectionSnapshot): PresentationCacheAdmission {
    if (candidate.environment !== environment) return { status: 'environment_mismatch', current: current.projection }
    if (candidate.scope !== 'public.presentation') return { status: 'scope_mismatch', current: current.projection }
    const projection = presentationProjectionSchema.safeParse(candidate.projection)
    if (!projection.success) return { status: 'conflict', current: current.projection }
    if (candidate.publicationVersion !== projection.data.publicationVersion ||
        candidate.componentVersion !== projection.data.presentation.version) {
      return { status: 'conflict', current: current.projection }
    }
    const content = canonical(projection.data.presentation)
    const previousContent = components.get(candidate.componentVersion)
    if (previousContent !== undefined && previousContent !== content) {
      return { status: 'conflict', current: current.projection }
    }
    const result = admitPresentationProjection(current.projection, projection.data)
    if (result.status === 'admitted') {
      current = Object.freeze({ ...candidate, projection: result.current })
      components.set(candidate.componentVersion, content)
    }
    return result
  }

  return {
    environment,
    scope: 'public.presentation' as const,
    read: () => current,
    projection: () => current.projection,
    safeFallback: () => safePresentationProjection(current, environment),
    admit,
  }
}

// Last validated public metadata, or the validated seed. Never consults private policy or qualification.
export const projectionSnapshotSchema = z.strictObject({
  environment: z.enum(['development', 'test', 'staging', 'production']),
  scope: z.literal('public.presentation'),
  publicationVersion: publicationVersionSchema,
  componentVersion: presentationSchema.shape.version,
  projection: presentationProjectionSchema,
}).refine((value) => (
  value.publicationVersion === value.projection.publicationVersion &&
  value.componentVersion === value.projection.presentation.version
))

export async function fetchPresentationSnapshot(
  sourceOrigin: string,
  environment: RuntimeEnvironment,
  timeoutMs: number,
  transport: typeof fetch = fetch,
  path = '/api/presentation',
): Promise<ProjectionSnapshot | undefined> {
  try {
    const response = await transport(new URL(path, sourceOrigin), {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
      cache: 'no-store',
    })
    if (!response.ok) return undefined
    const parsed = projectionSnapshotSchema.safeParse(await response.json())
    if (!parsed.success || parsed.data.environment !== environment) return undefined
    return Object.freeze(parsed.data)
  } catch {
    return undefined
  }
}

export function safePresentationProjection(snapshot: ProjectionSnapshot | undefined,
  environment: RuntimeEnvironment): PresentationProjection {
  if (!snapshot || snapshot.environment !== environment || snapshot.scope !== 'public.presentation') {
    return seedProjectionSnapshot(environment).projection
  }
  const parsed = presentationProjectionSchema.safeParse(snapshot.projection)
  return parsed.success ? parsed.data : seedProjectionSnapshot(environment).projection
}

const publicTitle = plainTextSchema(256, 'Public legal document title')
const publicSummary = plainTextSchema(1024, 'Public legal document summary')
const publicBody = plainTextSchema(32 * 1024, 'Public legal document body')
const publicChangeSummary = plainTextSchema(2048, 'Public change notice summary')
const publicMarketCode = canonicalMarketCode
const publicUtcIsoTimestamp = utcIsoTimestamp

export const publicLegalDocumentProjectionSchema = z.strictObject({
  version: componentVersion,
  title: publicTitle,
  summary: publicSummary,
  bodyPlainText: publicBody,
  digestSha256: sha256HexSchema,
})

export const publicLegalNoticeProjectionSchema = z.strictObject({
  version: componentVersion,
  documentVersion: componentVersion,
  title: publicTitle,
  summary: publicSummary,
  bodyPlainText: publicBody,
  digestSha256: sha256HexSchema,
  changeNotice: z.strictObject({
    kind: z.enum(['initial', 'clarification', 'material']),
    summaryPlainText: publicChangeSummary,
    announcedAt: publicUtcIsoTimestamp,
    effectiveAt: publicUtcIsoTimestamp,
    supersedesVersion: componentVersion.nullable(),
  }),
})

export const publicLegalContractualProjectionSchema = z.strictObject({
  version: componentVersion,
  materialVersion: componentVersion,
  bundleDigestSha256: sha256HexSchema,
  acceptanceScope: z.strictObject({
    marketScope: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('all-qualified') }),
      z.strictObject({ kind: z.literal('explicit'), markets: z.array(publicMarketCode).min(1).max(64) }),
    ]),
    offerScope: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('all-active') }),
      z.strictObject({ kind: z.literal('explicit'), offerIds: z.array(componentVersion).min(1).max(64) }),
    ]),
  }),
  linkedPrivacyNotice: z.strictObject({
    requiredNoticeDocumentVersion: componentVersion,
    requiredNoticeDigestSha256: sha256HexSchema,
  }).nullable(),
  documents: z.strictObject({
    'terms-of-service': publicLegalDocumentProjectionSchema,
    'refund-pass-terms': publicLegalDocumentProjectionSchema,
  }),
  changeNotice: z.strictObject({
    kind: z.enum(['initial', 'clarification', 'material']),
    summaryPlainText: publicChangeSummary,
    announcedAt: publicUtcIsoTimestamp,
    effectiveAt: publicUtcIsoTimestamp,
    supersedesVersion: componentVersion.nullable(),
    reacceptanceRequired: z.boolean(),
  }),
})

// Public allowlisted legal projection only. Zero qualification secrets or candidate evidence.
export const legalProjectionSchema = z.discriminatedUnion('status', [
  z.strictObject({
    schemaVersion: z.literal(1),
    status: z.literal('unavailable'),
    publicationVersion: publicationVersionSchema,
  }),
  z.strictObject({
    schemaVersion: z.literal(1),
    status: z.literal('available'),
    publicationVersion: publicationVersionSchema,
    policyVersion: componentVersion,
    notice: publicLegalNoticeProjectionSchema,
    contractual: publicLegalContractualProjectionSchema,
  }),
])
export type LegalProjection = z.output<typeof legalProjectionSchema>

export const seedLegalProjection: LegalProjection = Object.freeze({
  schemaVersion: 1,
  status: 'unavailable',
  publicationVersion: 0,
})

export const legalProjectionSnapshotSchema = z.strictObject({
  environment: z.enum(['development', 'test', 'staging', 'production']),
  scope: z.literal('public.legal'),
  publicationVersion: publicationVersionSchema,
  componentVersion: componentVersion.nullable(),
  projection: legalProjectionSchema,
}).refine((value) => (
  value.publicationVersion === value.projection.publicationVersion &&
  (value.projection.status === 'unavailable'
    ? value.componentVersion === null
    : value.componentVersion === value.projection.policyVersion)
))
export type LegalProjectionSnapshot = z.output<typeof legalProjectionSnapshotSchema>

export function legalProjectionSnapshot(
  environment: RuntimeEnvironment,
  projection: LegalProjection,
): LegalProjectionSnapshot {
  const checked = legalProjectionSchema.parse(projection)
  return Object.freeze({
    environment,
    scope: 'public.legal' as const,
    publicationVersion: checked.publicationVersion,
    componentVersion: checked.status === 'available' ? checked.policyVersion : null,
    projection: checked,
  })
}

export function seedLegalProjectionSnapshot(environment: RuntimeEnvironment): LegalProjectionSnapshot {
  return legalProjectionSnapshot(environment, seedLegalProjection)
}

export type LegalCacheAdmission =
  | { status: 'admitted'; changed: boolean; current: LegalProjection }
  | { status: 'duplicate' | 'stale' | 'conflict' | 'environment_mismatch' | 'scope_mismatch'; current: LegalProjection }

export function createLegalProjectionCache(
  environment: RuntimeEnvironment,
  initial: LegalProjectionSnapshot = seedLegalProjectionSnapshot(environment),
) {
  if (initial.environment !== environment || initial.scope !== 'public.legal' ||
      initial.publicationVersion !== initial.projection.publicationVersion) {
    throw new Error('Invalid legal projection cache seed')
  }
  let current = initial
  const versions = new Map<string, string>()
  const availableByPublication = new Map<number, string>()
  const availableDigest = (projection: Extract<LegalProjection, { status: 'available' }>) => canonicalSha256({
    policyVersion: projection.policyVersion,
    notice: projection.notice,
    contractual: projection.contractual,
  })
  if (initial.projection.status === 'available') {
    versions.set(initial.projection.policyVersion, canonicalSha256({
      notice: initial.projection.notice,
      contractual: initial.projection.contractual,
    }))
    availableByPublication.set(initial.publicationVersion, availableDigest(initial.projection))
  }

  function admit(candidate: LegalProjectionSnapshot): LegalCacheAdmission {
    if (candidate.environment !== environment) return { status: 'environment_mismatch', current: current.projection }
    if (candidate.scope !== 'public.legal') return { status: 'scope_mismatch', current: current.projection }
    const checked = legalProjectionSnapshotSchema.safeParse(candidate)
    if (!checked.success) return { status: 'conflict', current: current.projection }
    const next = checked.data.projection
    const prev = current.projection
    const samePayload = canonical(prev) === canonical(next)
    if (next.publicationVersion < prev.publicationVersion) return { status: 'stale', current: prev }
    if (next.publicationVersion === prev.publicationVersion) {
      if (samePayload) return { status: 'duplicate', current: prev }
      // Qualification expiry/revocation can change availability without a new publication version,
      // and transient outages can recover back to the same verified publication. Available content
      // itself must remain identical for the same publication version; differing available content conflicts.
      if (prev.status === 'available' && next.status === 'available') {
        return { status: 'conflict', current: prev }
      }
    }
    if (next.status === 'available') {
      const fullDigest = availableDigest(next)
      const priorPublicationDigest = availableByPublication.get(next.publicationVersion)
      if (priorPublicationDigest !== undefined && priorPublicationDigest !== fullDigest) {
        return { status: 'conflict', current: prev }
      }
      const digest = canonicalSha256({ notice: next.notice, contractual: next.contractual })
      const priorDigest = versions.get(next.policyVersion)
      if (priorDigest !== undefined && priorDigest !== digest) {
        return { status: 'conflict', current: prev }
      }
      versions.set(next.policyVersion, digest)
      availableByPublication.set(next.publicationVersion, fullDigest)
    }
    const changed = canonical(
      prev.status === 'available' ? { notice: prev.notice, contractual: prev.contractual, policyVersion: prev.policyVersion } : null,
    ) !== canonical(
      next.status === 'available' ? { notice: next.notice, contractual: next.contractual, policyVersion: next.policyVersion } : null,
    )
    current = Object.freeze(checked.data)
    return { status: 'admitted', changed, current: next }
  }

  return {
    environment,
    scope: 'public.legal' as const,
    read: () => current,
    projection: () => current.projection,
    safeFallback: () => safeLegalProjection(current, environment),
    admit,
  }
}

export async function fetchLegalProjectionSnapshot(
  sourceOrigin: string,
  environment: RuntimeEnvironment,
  timeoutMs: number,
  transport: typeof fetch = fetch,
  path = '/api/legal',
): Promise<LegalProjectionSnapshot | undefined> {
  try {
    const response = await transport(new URL(path, sourceOrigin), {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
      cache: 'no-store',
    })
    if (!response.ok) return undefined
    const parsed = legalProjectionSnapshotSchema.safeParse(await response.json())
    if (!parsed.success || parsed.data.environment !== environment) return undefined
    return Object.freeze(parsed.data)
  } catch {
    return undefined
  }
}

export function safeLegalProjection(
  snapshot: LegalProjectionSnapshot | undefined,
  environment: RuntimeEnvironment,
): LegalProjection {
  if (!snapshot || snapshot.environment !== environment || snapshot.scope !== 'public.legal') {
    return seedLegalProjection
  }
  const parsed = legalProjectionSchema.safeParse(snapshot.projection)
  return parsed.success ? parsed.data : seedLegalProjection
}

export function publicLegalProjection(
  publicationVersion: number,
  legal?: LegalPolicy,
): LegalProjection {
  if (!legal) {
    return legalProjectionSchema.parse({
      schemaVersion: 1,
      status: 'unavailable',
      publicationVersion,
    })
  }
  return legalProjectionSchema.parse({
    schemaVersion: 1,
    status: 'available',
    publicationVersion,
    policyVersion: legal.version,
    notice: {
      version: legal.notice.version,
      documentVersion: legal.notice.documentVersion,
      title: legal.notice.title,
      summary: legal.notice.summary,
      bodyPlainText: legal.notice.bodyPlainText,
      digestSha256: legal.notice.digestSha256,
      changeNotice: legal.notice.changeNotice,
    },
    contractual: {
      version: legal.contractual.version,
      materialVersion: legal.contractual.materialVersion,
      bundleDigestSha256: legal.contractual.bundleDigestSha256,
      acceptanceScope: legal.contractual.acceptanceScope,
      linkedPrivacyNotice: legal.contractual.linkedPrivacyNotice,
      documents: {
        'terms-of-service': legal.contractual.documents['terms-of-service'],
        'refund-pass-terms': legal.contractual.documents['refund-pass-terms'],
      },
      changeNotice: legal.contractual.changeNotice,
    },
  })
}
