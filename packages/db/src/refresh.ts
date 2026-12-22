import { eq } from 'drizzle-orm'
import { createPresentationCache, projectionSnapshot } from '@resume-studio/config/projection'
import type { RuntimeContext } from '@resume-studio/config/runtime'
import type { connectDatabase } from './client.ts'
import { OutboxHandlerError } from './outbox.ts'
import type { OutboxEvent } from './outbox.ts'
import { createPublicationStore } from './publication.ts'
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
      return snapshot
    } catch {
      return undefined
    }
  }

  return { store, cache, refresh, hydrate }
}
