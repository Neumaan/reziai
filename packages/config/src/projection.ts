import { z } from 'zod'
import { foundationPresentation, presentationSchema } from './presentation.ts'
import type { Presentation } from './presentation.ts'
import type { RuntimeEnvironment } from './runtime.ts'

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

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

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
