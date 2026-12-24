import { eq, sql } from 'drizzle-orm'
import {
  createLegalProjectionCache, createPresentationCache, legalProjectionSnapshot, projectionSnapshot, publicLegalProjection,
  seedLegalProjectionSnapshot,
} from '@resume-studio/config/projection'
import type { LegalProjectionSnapshot } from '@resume-studio/config/projection'
import { assessLegalRead } from '@resume-studio/config/runtime'
import type { RuntimeContext } from '@resume-studio/config/runtime'
import type { connectDatabase } from './client.ts'
import type { IdentityTransaction } from './identity.ts'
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

  async function evaluateLegalSnapshot(
    snapshot: PublishedSnapshot,
    tx: IdentityTransaction,
  ): Promise<LegalProjectionSnapshot> {
    const pubVersion = snapshot.source.publication.version
    if (!snapshot.policies.legal) {
      return legalProjectionSnapshot(deployment.environment, publicLegalProjection(pubVersion, undefined))
    }
    const ctx = await store.context(tx, snapshot.policies.identity?.qualification, snapshot.policies.legal.qualification)
    const { rows } = await tx.execute<{ now_ms: string }>(sql`
      select floor(extract(epoch from clock_timestamp()) * 1000)::bigint::text as now_ms
    `)
    const nowMs = rows[0]?.now_ms ? Number(rows[0].now_ms) : NaN
    if (!Number.isFinite(nowMs) || nowMs < 0) throw new OutboxHandlerError('publication_unavailable')
    const assessed = assessLegalRead(snapshot, { ...ctx, nowMs })
    return legalProjectionSnapshot(
      deployment.environment,
      publicLegalProjection(pubVersion, assessed.status === 'available' ? assessed.policy : undefined),
    )
  }

  async function refresh(event: Pick<OutboxEvent, 'environment' | 'eventKind' | 'aggregateId'>) {
    if (event.environment !== deployment.environment || event.eventKind !== 'configuration.published') {
      throw new OutboxHandlerError('publication_unavailable')
    }
    let snapshot: PublishedSnapshot
    let legalCandidate: LegalProjectionSnapshot
    try {
      const published = await store.byId(event.aggregateId)
      if (!published) throw new OutboxHandlerError('publication_unavailable')
      snapshot = published
      legalCandidate = await db.transaction((tx) => evaluateLegalSnapshot(published, tx), { isolationLevel: 'repeatable read' })
    } catch {
      throw new OutboxHandlerError('publication_unavailable')
    }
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
      // Do not admit a fallback 'unavailable' into legalCache if the qualification read throws transiently.
      try {
        legalCache.admit(await db.transaction((tx) => evaluateLegalSnapshot(snapshot, tx), { isolationLevel: 'repeatable read' }))
      } catch {
        // Leave legalCache at prior version so subsequent outbox delivery can admit cleanly without conflict.
      }
      return snapshot
    } catch {
      return undefined
    }
  }

  function unavailableLegalAt(publicationVersion: number): LegalProjectionSnapshot {
    return legalProjectionSnapshot(
      deployment.environment,
      publicLegalProjection(publicationVersion, undefined),
    )
  }

  async function readLiveLegalSnapshot(): Promise<LegalProjectionSnapshot> {
    try {
      const snapshot = await db.transaction(async (tx) => {
        const [active] = await tx.select({ publicationId: activeConfigPublications.publicationId })
          .from(activeConfigPublications)
          .where(eq(activeConfigPublications.environment, deployment.environment))
        if (!active) {
          return seedLegalProjectionSnapshot(deployment.environment)
        }
        return evaluateLegalSnapshot(await store.current(tx, true), tx)
      }, { isolationLevel: 'repeatable read' })
      const cached = legalCache.read()
      if (snapshot.publicationVersion < cached.publicationVersion) {
        return unavailableLegalAt(cached.publicationVersion)
      }
      const admission = legalCache.admit(snapshot)
      if (admission.status === 'environment_mismatch' || admission.status === 'scope_mismatch' ||
          admission.status === 'conflict') {
        return unavailableLegalAt(Math.max(cached.publicationVersion, snapshot.publicationVersion))
      }
      return legalCache.read()
    } catch {
      return unavailableLegalAt(legalCache.read().publicationVersion)
    }
  }

  return { store, cache, legalCache, refresh, hydrate, readLiveLegalSnapshot }
}
