import { eq } from 'drizzle-orm'
import {
  createLegalProjectionCache, createPresentationCache, legalProjectionSnapshot, projectionSnapshot, publicLegalProjection,
} from '@resume-studio/config/projection'
import { assessLegalRead } from '@resume-studio/config/runtime'
import type { RuntimeContext } from '@resume-studio/config/runtime'
import type { connectDatabase } from './client.ts'
import { OutboxHandlerError } from './outbox.ts'
import type { OutboxEvent } from './outbox.ts'
import { createPublicationStore } from './publication.ts'
import type { PublishedSnapshot } from './publication.ts'
import { activeConfigPublications } from './schema.ts'

type Database = ReturnType<typeof connectDatabase>['db']

type PublicationRefreshDeployment = {
  environment: 'development' | 'test'
  deploymentId: string
  runtimeContext: RuntimeContext
}

export function createPublicationPresentationRefresh(db: Database, deployment: PublicationRefreshDeployment) {
  const store = createPublicationStore(db, deployment)
  const cache = createPresentationCache(deployment.environment)
  const legalCache = createLegalProjectionCache(deployment.environment)

  async function resolveLegalSnapshot(snapshot: PublishedSnapshot) {
    const pubVersion = snapshot.source.publication.version
    if (!snapshot.policies.legal) {
      return legalProjectionSnapshot(deployment.environment, publicLegalProjection(pubVersion, undefined))
    }
    try {
      const ctx = await db.transaction(
        (tx) => store.context(tx, snapshot.policies.identity?.qualification, snapshot.policies.legal?.qualification),
        { isolationLevel: 'repeatable read' },
      )
      const assessed = assessLegalRead(snapshot, ctx)
      return legalProjectionSnapshot(
        deployment.environment,
        publicLegalProjection(pubVersion, assessed.status === 'available' ? assessed.policy : undefined),
      )
    } catch {
      return legalProjectionSnapshot(deployment.environment, publicLegalProjection(pubVersion, undefined))
    }
  }

  async function refresh(event: Pick<OutboxEvent, 'environment' | 'eventKind' | 'aggregateId'>) {
    if (event.environment !== deployment.environment || event.eventKind !== 'configuration.published') {
      throw new OutboxHandlerError('publication_unavailable')
    }
    let snapshot: Awaited<ReturnType<typeof store.byId>>
    try {
      snapshot = await store.byId(event.aggregateId)
    } catch {
      throw new OutboxHandlerError('publication_unavailable')
    }
    if (!snapshot) throw new OutboxHandlerError('publication_unavailable')
    let candidate: ReturnType<typeof projectionSnapshot>
    try {
      candidate = projectionSnapshot(deployment.environment, snapshot.source.publication.version,
        snapshot.policies.presentation)
    } catch {
      throw new OutboxHandlerError('publication_unavailable')
    }
    const admission = cache.admit(candidate)
    if (admission.status === 'environment_mismatch' || admission.status === 'scope_mismatch' ||
        admission.status === 'conflict') {
      throw new OutboxHandlerError('publication_unavailable')
    }
    const legalCandidate = await resolveLegalSnapshot(snapshot)
    const legalAdmission = legalCache.admit(legalCandidate)
    if (legalAdmission.status === 'environment_mismatch' || legalAdmission.status === 'scope_mismatch' ||
        legalAdmission.status === 'conflict') {
      throw new OutboxHandlerError('publication_unavailable')
    }
    return admission
  }

  async function hydrate() {
    try {
      const [active] = await db.select({ publicationId: activeConfigPublications.publicationId })
        .from(activeConfigPublications)
        .where(eq(activeConfigPublications.environment, deployment.environment))
      if (!active) return undefined
      const snapshot = await store.byId(active.publicationId)
      if (!snapshot) return undefined
      const candidate = projectionSnapshot(deployment.environment, snapshot.source.publication.version,
        snapshot.policies.presentation)
      cache.admit(candidate)
      legalCache.admit(await resolveLegalSnapshot(snapshot))
      return snapshot
    } catch {
      return undefined
    }
  }

  return { store, cache, legalCache, refresh, hydrate }
}
