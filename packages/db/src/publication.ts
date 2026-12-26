import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import { publicCommerceRoute, localCommerceRouteQualification } from '@resume-studio/config/commerce-route'
import { publicOffersProjectionSchema, resolveCommerceOfferBindings } from '@resume-studio/config/commerce-offers'
import type { PublicOffersProjection } from '@resume-studio/config/commerce-offers'
import {
  decodeRuntime, decodeRuntimeForRead, localEligibilityQualification,
  localIdentityQualification, localLegalQualification, localPrivacyQualification, privacyQualificationId, readRuntime,
} from '@resume-studio/config/runtime'
import type { PublicationReference, RuntimeContext, RuntimePolicies, RuntimeSnapshot } from '@resume-studio/config/runtime'
import type { connectDatabase } from './client.ts'
import type { IdentityTransaction as Tx } from './identity.ts'
import {
  activeConfigPublications as active, bootstrapApprovals as approvals, catalogVersions as catalogs,
  configPublications as publications, operatorActions as actions, outboxEvents as outbox,
  policyBundleSnapshots, settingsVersions as settings,
} from './schema.ts'

type Database = ReturnType<typeof connectDatabase>['db']
type PublicationConnection = Pick<Database, 'select' | 'execute'>
type LocalPublication = {
  environment: 'development' | 'test'
  deploymentId: string
  runtimeContext: RuntimeContext
}
export type PublishedSnapshot = RuntimeSnapshot & { source: Extract<RuntimeSnapshot['source'], { kind: 'published' }> }
export class PublicationDeploymentDenied extends Error {
  constructor() {
    super('Published configuration unavailable')
  }
}

const eventKind = 'configuration.published'

function createQualificationContexts({ environment, deploymentId, runtimeContext }: LocalPublication) {
  async function context(tx: Tx, ...qualificationIds: (string | undefined)[]) {
    // Canonical lock order even for a draft that moves between two qualifications.
    const ids = [...new Set(qualificationIds.filter((id) => id !== undefined))].sort()
    const qualifications = []
    const privacyQualifications = []
    const eligibilityQualifications = []
    const legalQualifications = []
    const commerceQualifications = []
    for (const id of ids) {
      const { rows } = await tx.execute<{ evidence: unknown }>(sql`
        select governance_access.lock_identity_qualification(${environment}, ${deploymentId}, ${id}) as evidence
      `)
      const evidence = rows[0]?.evidence
      if (evidence == null) continue
      const kind = typeof evidence === 'object' && !Array.isArray(evidence)
        ? (evidence as { kind?: unknown }).kind
        : undefined
      if (id === privacyQualificationId) {
        const parsed = localPrivacyQualification.safeParse(evidence)
        if (!parsed.success || parsed.data.id !== id || parsed.data.environment !== environment) continue
        privacyQualifications.push(parsed.data)
      } else if (kind === 'market-adult-eligibility') {
        const parsed = localEligibilityQualification.safeParse(evidence)
        if (!parsed.success || parsed.data.id !== id || parsed.data.environment !== environment) continue
        eligibilityQualifications.push(parsed.data)
      } else if (kind === 'legal-policy-acceptance') {
        const parsed = localLegalQualification.safeParse(evidence)
        if (!parsed.success || parsed.data.id !== id || parsed.data.environment !== environment) continue
        legalQualifications.push(parsed.data)
      } else if (kind === 'identity-verification') {
        const parsed = localIdentityQualification.safeParse(evidence)
        if (!parsed.success || parsed.data.id !== id || parsed.data.environment !== environment) continue
        qualifications.push(parsed.data)
      } else if (kind === 'commerce-seller-route') {
        const parsed = localCommerceRouteQualification.safeParse(evidence)
        if (!parsed.success || parsed.data.id !== id || parsed.data.environment !== environment) continue
        commerceQualifications.push(parsed.data)
      }
    }
    return {
      ...runtimeContext,
      qualifications,
      privacyQualifications,
      eligibilityQualifications,
      legalQualifications,
      commerceQualifications,
      nowMs: undefined as number | undefined,
    }
  }

  // Draft validation and the store's offers projector qualify routes against the authoritative
  // route registry, not the qualification evidence alone: evidence can stay 'current' after a
  // merchant, seller or route version left the registry (Topic 12.1 §2.2, including inactive
  // merchants). Only affirmative registry assertions are retained; publication keeps asserting
  // the registry at the commit seam (assertCommerceRoutes).
  async function registryContext(tx: Tx, ...qualificationIds: (string | undefined)[]): Promise<RuntimeContext> {
    const loaded = await context(tx, ...qualificationIds)
    if (!loaded.commerceQualifications.length) return loaded
    const commerceQualifications = []
    // Canonical commerce lock order for the registry assertions (migration 0011 locks merchant
    // and seller rows ordered by merchant, seller).
    const ordered = [...loaded.commerceQualifications].sort((left, right) =>
      compare(left.merchantAccountId, right.merchantAccountId) ||
      compare(left.sellerProfileId, right.sellerProfileId) ||
      compare(left.routeVersionId, right.routeVersionId))
    for (const evidence of ordered) {
      const route = {
        routeKey: evidence.routeKey,
        sellerProfileId: evidence.sellerProfileId,
        merchantAccountId: evidence.merchantAccountId,
        routeVersionId: evidence.routeVersionId,
        provider: evidence.provider,
        sellerOfRecord: evidence.sellerOfRecord,
        supportedMarkets: evidence.supportedMarkets,
        chargeCurrency: evidence.chargeCurrency,
        remittanceCurrency: evidence.remittanceCurrency,
        bankCreditCurrency: evidence.bankCreditCurrency,
        qualification: evidence.id,
      }
      const { rows } = await tx.execute<{ qualified: boolean }>(sql`
        select commerce_access.assert_registry_route(${environment}, ${deploymentId},
          ${JSON.stringify(route)}::jsonb, ${JSON.stringify(evidence)}::jsonb) as qualified
      `)
      if (rows[0]?.qualified === true) commerceQualifications.push(evidence)
    }
    return { ...loaded, commerceQualifications }
  }

  return { context, registryContext }
}

function compare(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0
}

// Internal to the DB package: governance draft validation shares the projector's registry
// verification. It is deliberately not part of the publication store's surface.
export function createRegistryContext(deployment: LocalPublication) {
  return createQualificationContexts(deployment).registryContext
}

export function createPublicationStore(db: Database, { environment, deploymentId, runtimeContext }: LocalPublication) {
  const { context, registryContext } = createQualificationContexts({ environment, deploymentId, runtimeContext })

  function publicationQuery(connection: PublicationConnection) {
    return connection.select({
      publication: { id: publications.id, version: publications.version },
      settings: { id: settings.id, version: settings.version },
      catalog: { id: catalogs.id, version: catalogs.version },
      schemaVersion: settings.schemaVersion, policies: settings.settings,
    }).from(publications)
      .innerJoin(settings, and(eq(settings.environment, environment), eq(settings.id, publications.settingsId)))
      .innerJoin(catalogs, and(eq(catalogs.environment, environment), eq(catalogs.id, publications.catalogId)))
      .innerJoin(outbox, and(eq(outbox.environment, environment), eq(outbox.aggregateId, publications.id), eq(outbox.eventKind, eventKind)))
  }

  function decode(row: Awaited<ReturnType<typeof publicationQuery>>[number], isolatePrivacy = false): PublishedSnapshot {
    const { publication, settings, catalog, schemaVersion, policies } = row
    const payload = { environment, schemaVersion, policies, source: { kind: 'published' as const, publication, settings, catalog } }
    const checked = isolatePrivacy ? decodeRuntimeForRead(payload) : decodeRuntime(payload)
    if (!checked.success || checked.data.source.kind !== 'published' || !checked.data.policies.governance) {
      throw new Error('Published configuration unavailable')
    }
    return { ...checked.data, source: checked.data.source }
  }

  async function current(connection: PublicationConnection, isolatePrivacy = false) {
    // Read the whole active pair in one statement. The latest history check also detects a regressed pointer.
    const [row] = await publicationQuery(connection).innerJoin(active,
      and(eq(active.environment, environment), eq(active.publicationId, publications.id)))
      .where(and(eq(publications.environment, environment), sql`${publications.version} = (
        select max(version) from config_publications where environment = ${environment}
      )`, sql`exists (
        select from config_bootstrap_approvals as approval
        join config_publications as initial on initial.environment = approval.environment
          and initial.audit_id = approval.consumed_audit_id and initial.version = 1
        join operator_actions as audit on audit.environment = initial.environment and audit.id = initial.audit_id
        join release_owner_designations as designation on designation.environment = approval.environment
        where approval.environment = ${environment} and approval.deployment_id = ${deploymentId}
          and audit.action_kind = 'bootstrap'
          and jsonb_array_length(audit.change_summary->'assignments') > 0
          and not exists (
            select from jsonb_array_elements(audit.change_summary->'assignments') as entry
            where not exists (
              select from privileged_role_assignments as assignment where assignment.environment = approval.environment
                and assignment.id = (entry->>'id')::uuid and assignment.account_id = (entry->>'accountId')::uuid
                and assignment.role_id = entry->>'roleId'
            )
          )
      )`))
    if (!row) {
      // Classify only a successfully checked absence of consumed deployment evidence.
      // A broken active pointer, malformed publication or failed query is unavailable.
      const { rows: [proof] } = await connection.execute<{ consumed: boolean }>(sql`
        select exists (
          select from public.config_bootstrap_approvals approval
          join public.config_publications initial on initial.environment = approval.environment
            and initial.audit_id = approval.consumed_audit_id and initial.version = 1
          join public.operator_actions audit on audit.environment = initial.environment and audit.id = initial.audit_id
          where approval.environment = ${environment} and approval.deployment_id = ${deploymentId}
            and audit.action_kind = 'bootstrap'
        ) as consumed
      `)
      if (proof?.consumed === false) throw new PublicationDeploymentDenied()
      throw new Error('Published configuration unavailable')
    }
    return decode(row, isolatePrivacy)
  }

  function candidate(policies: RuntimePolicies, versions: PublishedSnapshot['source']): PublishedSnapshot {
    return { environment, schemaVersion: 1, policies, source: versions }
  }

  return {
    current,
    context,
    candidate,

    async read() {
      // The shared runtime read backs every authenticated request, so it must neither load
      // commerce evidence nor take the projection advisory lock or any registry row lock: the
      // auth-facing result omits commerce, which is projected exclusively by readPublicOffers
      // below (Topic 12.1 §2.2–§2.3).
      return db.transaction(async (tx) => {
        const snapshot = await current(tx, true)
        return readRuntime(snapshot, await context(tx, snapshot.policies.identity?.qualification,
          snapshot.policies.privacy ? privacyQualificationId : undefined,
          snapshot.policies.legal?.qualification,
          ...(snapshot.policies.eligibility?.markets.map(({ qualification }) => qualification) ?? [])))
      }, { isolationLevel: 'repeatable read' })
    },

    // The sole authoritative public-offers projection (Topic 12.1 §2.2–§2.3): it accepts no
    // snapshot, context, evidence or attestation from its caller. The current publication pair,
    // qualification evidence, the registry assertion and the fresh clock are all loaded inside
    // one dedicated READ COMMITTED transaction; at checkpoint 12.1.1 only DB tests invoke it.
    async readPublicOffers(): Promise<PublicOffersProjection | undefined> {
      return db.transaction(async (tx) => {
        // 1. Take the shared configuration lock before reading the current pair: governance
        //    publish and rollback hold the same key exclusively, so a projection never
        //    interleaves with a cutover commit.
        await tx.execute(sql`select pg_advisory_xact_lock_shared(
          hashtextextended(${'resume-studio:configuration:' + environment}, 0))`)
        const snapshot = await current(tx, true)
        // 2. Load the evidence for that snapshot with the existing context() locks in sorted
        //    qualification-ID order, then assert the authoritative route registry in canonical
        //    commerce order; only affirmative assertions are retained.
        const verified = await registryContext(tx, snapshot.policies.identity?.qualification,
          snapshot.policies.privacy ? privacyQualificationId : undefined,
          snapshot.policies.legal?.qualification,
          ...(snapshot.policies.commerce?.routes.map(({ qualification }) => qualification) ?? []),
          ...(snapshot.policies.eligibility?.markets.map(({ qualification }) => qualification) ?? []))
        // 3. Read the clock after the last lock wait so expiries are judged freshly, and
        //    project only if dependencies and offers remain qualified.
        const { rows } = await tx.execute<{ now_ms: string }>(sql`
          select floor(extract(epoch from clock_timestamp()) * 1000)::bigint::text as now_ms
        `)
        const nowMs = Number(rows[0]?.now_ms)
        if (!Number.isFinite(nowMs) || nowMs < 0) throw new Error('Published configuration unavailable')
        const { commerce, legal } = readRuntime(snapshot, { ...verified, nowMs })
        if (!commerce?.offers || !legal) return undefined
        const bindings = resolveCommerceOfferBindings(commerce.offers, commerce.routes, legal)
        if (!bindings) return undefined
        const terms = legal.contractual.documents['refund-pass-terms']
        const projected = publicOffersProjectionSchema.safeParse({
          version: commerce.offers.version,
          offers: bindings.map(({ offer, route }) => ({
            offerId: offer.offerId, market: offer.market, currency: offer.currency, amountMinor: offer.amountMinor,
            durationDays: offer.durationDays, refundTermsRef: offer.refundTermsRef,
            expiryTermsSummary: terms.summary, sellerDisclosureLabel: publicCommerceRoute(route).sellerOfRecord.label,
          })),
        })
        // A missing or invalid qualification projects nothing and a transaction error aborts
        // without a fallback projection; locks are held through commit.
        return projected.success ? projected.data : undefined
      }, { isolationLevel: 'read committed' })
    },

    async byId(publicationId: string) {
      const [row] = await publicationQuery(db).where(and(eq(publications.environment, environment),
        eq(publications.id, publicationId)))
      // Presentation and legal-page refresh read paths keep malformed offers isolated from the
      // unrelated sections they project (Topic 12.1 §2.3).
      return row ? decode(row, true) : undefined
    },

    async load(tx: Tx, reference: PublicationReference) {
      const [row] = await publicationQuery(tx).where(and(eq(publications.environment, environment),
        eq(publications.id, reference.publication.id), eq(publications.version, reference.publication.version)))
      return row ? decode(row) : undefined
    },

    async isEmpty(tx: Tx) {
      const { rows } = await tx.execute<{ occupied: boolean }>(sql`
        select exists (select from config_publications where environment = ${environment})
            or exists (select from settings_versions where environment = ${environment})
            or exists (select from catalog_versions where environment = ${environment})
            or exists (select from active_config_publications where environment = ${environment})
            or exists (select from config_bootstrap_approvals where environment = ${environment} and consumed_audit_id is not null)
          as occupied
      `)
      return rows[0]?.occupied === false
    },

    async approval(tx: Tx, requestId: string) {
      const [record] = await tx.select().from(approvals).where(and(eq(approvals.environment, environment),
        eq(approvals.deploymentId, deploymentId), eq(approvals.requestId, requestId))).for('update')
      return record
    },

    async founderEvidence(tx: Tx, accountId: string) {
      const { rows } = await tx.execute<{ reference: string | null }>(sql`
        select governance_access.lock_founder_evidence(${environment}, ${deploymentId}, ${accountId}) as reference
      `)
      return rows[0]?.reference ?? undefined
    },

    async consume(tx: Tx, requestId: string, auditId: string) {
      const [record] = await tx.update(approvals).set({ consumedAuditId: auditId }).where(and(
        eq(approvals.environment, environment), eq(approvals.deploymentId, deploymentId), eq(approvals.requestId, requestId),
        isNull(approvals.revokedAt), isNull(approvals.consumedAuditId), sql`${approvals.expiresAt} > clock_timestamp()`,
      )).returning({ requestId: approvals.requestId })
      if (!record) throw new Error('Bootstrap approval unavailable')
    },

    async usedRoleIds(tx: Tx) {
      const { rows } = await tx.execute<{ id: string }>(sql`
        select distinct role.value->>'id' as id from settings_versions
          cross join lateral jsonb_array_elements(settings->'governance'->'roles') as role(value)
        where environment = ${environment}
      `)
      return new Set(rows.map(({ id }) => id))
    },

    async history(tx: Tx, sections: readonly string[]) {
      // Apply scope before limiting, so hidden rows cannot displace visible history.
      return tx.select({ id: publications.id, version: publications.version,
        action: actions.actionKind, occurredAt: actions.occurredAt,
        // Offer versions are part of the redacted governance record: expose them alongside markets
        // whenever the audit summary carries them, so settings history reports offer transitions.
        changes: sql<unknown>`jsonb_build_object('sections', ${actions.changeSummary}->'sections',
          'versions', ${actions.changeSummary}->'versions')
          || case when ${actions.changeSummary} ? 'markets'
            then jsonb_build_object('markets', ${actions.changeSummary}->'markets') else '{}'::jsonb end
          || case when ${actions.changeSummary} ? 'offers'
            then jsonb_build_object('offers', ${actions.changeSummary}->'offers') else '{}'::jsonb end` })
        .from(publications).innerJoin(actions, and(eq(actions.environment, environment), eq(actions.id, publications.auditId)))
        .where(and(eq(publications.environment, environment),
          sql`jsonb_typeof(${actions.changeSummary}->'sections') = 'array' and
            ${actions.changeSummary}->'sections' <@ ${JSON.stringify(sections)}::jsonb`))
        .orderBy(desc(publications.version)).limit(100)
    },

    async write(tx: Tx, next: PublishedSnapshot, previous: PublishedSnapshot | null, actorId: string, auditId: string, commerceApprovalId?: string) {
      const { publication, settings: settingsVersion, catalog } = next.source
      const freshCatalog = previous === null || catalog.id !== previous.source.catalog.id
      if (freshCatalog) {
        // A new catalog version is created and activated together with the settings
        // publication (Topic 12.1 §2.2): prior catalogs and their frozen rows are retained.
        await tx.insert(catalogs).values({ ...catalog, environment, createdBy: actorId })
        const offers = next.policies.commerce?.offers
        if (offers && (!next.policies.legal ||
          !resolveCommerceOfferBindings(offers, next.policies.commerce?.routes ?? [], next.policies.legal))) {
          throw new Error('Published offer set unavailable')
        }
      }
      if (settingsVersion.version === publication.version) {
        await tx.insert(settings).values({ ...settingsVersion, environment, schemaVersion: next.schemaVersion,
          settings: next.policies, createdBy: actorId, supersedesId: previous?.source.settings.id })
      }
      const catalogApproval = freshCatalog ? commerceApprovalId : undefined
      // Keep ordinary publication compatible with pre-0012 databases during populated upgrades.
      const approvalColumn = catalogApproval ? sql`, commerce_approval_id` : sql.empty()
      const approvalValue = catalogApproval ? sql`, ${catalogApproval}` : sql.empty()
      await tx.execute(sql`
        insert into public.config_publications (id, environment, version, settings_id, catalog_id, prior_id, audit_id${approvalColumn})
        values (${publication.id}, ${environment}, ${publication.version}, ${settingsVersion.id}, ${catalog.id},
          ${previous?.source.publication.id ?? null}, ${auditId}${approvalValue})
      `)
      if (next.policies.legal) {
        const legal = next.policies.legal
        await tx.insert(policyBundleSnapshots).values({
          publicationId: publication.id,
          environment,
          catalogId: catalog.id,
          sectionVersion: legal.version,
          contractualVersion: legal.contractual.version,
          materialVersion: legal.contractual.materialVersion,
          bundleDigestSha256: legal.contractual.bundleDigestSha256,
          noticeVersion: legal.notice.version,
          noticeDigestSha256: legal.notice.digestSha256,
          legalPolicy: legal,
        })
      }
      if (previous === null) {
        const [inserted] = await tx.insert(active).values({ environment, publicationId: publication.id })
          .returning({ id: active.publicationId })
        if (!inserted) throw new Error('Active publication unavailable')
      } else {
        const { rows } = await tx.execute<{ activated: boolean }>(sql`
          select governance_access.activate_next_publication(${environment}, ${previous.source.publication.id},
            ${publication.id}) as activated
        `)
        if (rows[0]?.activated !== true) throw new Error('Active publication changed')
      }
      const [event] = await tx.insert(outbox).values({ environment, eventKind, aggregateId: publication.id,
        dedupeKey: `${eventKind}:${environment}:${publication.id}` }).returning({ id: outbox.id })
      if (!event) throw new Error('Invalidation handoff unavailable')
    },
  }
}
