import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { canonicalMarketCode } from '@resume-studio/config/legal-policy'
import type { LegalAcceptanceScope, LegalContractualDocumentKey, LegalPolicy } from '@resume-studio/config/legal-policy'
import { publicLegalProjection } from '@resume-studio/config/projection'
import type { LegalProjection } from '@resume-studio/config/projection'
import {
  assessLegalRead, decodeRuntimeForRead, localIdentityQualification, localLegalQualification,
} from '@resume-studio/config/runtime'
import type { RuntimeContext, RuntimeEnvironment } from '@resume-studio/config/runtime'
import { componentVersion } from '@resume-studio/config/versions'
import type { connectDatabase } from './client.ts'
import { assertBoundIdentityDeployment, isInfrastructureFailure, ProtectedDomainError, scopeTransaction } from './identity.ts'
import type { Identity, IdentityContext, IdentityTransaction as Tx } from './identity.ts'
export { ProtectedDomainError } from './identity.ts'

type Database = ReturnType<typeof connectDatabase>['db']

export type PolicyStatus =
  | 'invalid_request'
  | 'access_denied'
  | 'stale_policy'
  | 'idempotency_conflict'
  | 'scope_unavailable'
  | 'scope_mismatch'
  | 'acceptance_required'
  | 'eligibility_required'
  | 'market_unavailable'
  | 'policy_unavailable'
  | 'unavailable'

export class PolicyError extends Error {
  readonly status: PolicyStatus

  constructor(status: PolicyStatus) {
    super(status)
    this.name = 'PolicyError'
    this.status = status
  }
}

export type PolicyActor = IdentityContext & { identity: Identity; accountId: string }

export type PolicySourceContext = 'checkout_gate' | 'settings' | 'reacceptance_notice'

export type AcceptPolicyInput = {
  requestId: string
  expectedContractualVersion: string
  expectedBundleDigest: string
  market?: string
  offerId?: string
  sourceContext: PolicySourceContext
}

export type DocumentVersionRecord = Record<LegalContractualDocumentKey, { version: string; digestSha256: string }>

export type PolicyAcceptanceReceipt = {
  status: 'recorded'
  decision: 'accepted'
  acceptanceId: string
  sourceContext: PolicySourceContext
  sectionVersion: string
  contractualVersion: string
  materialVersion: string
  bundleDigestSha256: string
  documentVersions: DocumentVersionRecord
  noticeDocumentVersion: string | null
  noticeDigestSha256: string | null
  acceptedMarket: string | null
  acceptedOfferId: string | null
  acceptedAt: string
}

export type PolicyAcceptanceSummary = {
  acceptanceId: string
  sourceContext: PolicySourceContext
  sectionVersion: string
  contractualVersion: string
  materialVersion: string
  bundleDigestSha256: string
  documentVersions: DocumentVersionRecord
  noticeDocumentVersion: string | null
  noticeDigestSha256: string | null
  acceptedMarket: string | null
  acceptedOfferId: string | null
  acceptedAt: string
}

export type AvailablePublicLegalPolicy = Extract<LegalProjection, { status: 'available' }>

export type PolicyView =
  | {
      status: 'available'
      acceptanceStatus: 'accepted_current' | 'acceptance_required' | 'stale_version' | 'scope_mismatch'
      appliesToClarification: boolean
      requestedScopeSupported: boolean
      purchasedTermsPreserved: boolean
      policy: {
        policyVersion: string
        notice: AvailablePublicLegalPolicy['notice']
        contractual: AvailablePublicLegalPolicy['contractual']
      }
      latestAcceptance: PolicyAcceptanceSummary | null
    }
  | {
      status: 'unavailable'
    }

export type PurchaseAdmission = {
  accountId: string
  eligibilityEventId: string
  eligibilityPublicationId: string
  eligibilityPolicyVersion: string
  eligibilityStatementVersion: string
  eligibilityQualificationId: string
  acceptanceId: string
  policyPublicationId: string
  policyCatalogId: string
  contractualVersion: string
  materialVersion: string
  bundleDigestSha256: string
  documentVersions: DocumentVersionRecord
  noticeDocumentVersion: string | null
  noticeDigestSha256: string | null
  legalQualificationId: string
  acceptedAt: string
}

type LocalPolicy = {
  environment: RuntimeEnvironment
  issuer: string
  deploymentId: string
  runtimeContext: RuntimeContext
}

type ActivePayload = {
  snapshot: unknown
  identityQualification: unknown
  legalQualification: unknown
  bundleSnapshot: Record<string, unknown> | null
}

type LatestAcceptanceRow = {
  id: string
  decision: string
  source_context: string | null
  section_version: string | null
  contractual_version: string | null
  material_version: string | null
  bundle_digest_sha256: string | null
  document_versions: unknown
  notice_document_version: string | null
  notice_digest_sha256: string | null
  market_scope: unknown
  offer_scope: unknown
  accepted_market: string | null
  accepted_offer_id: string | null
  occurred_at: Date | string
}

function canonicalDigest(value: Record<string, string | null>) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function policyAcceptDigest(input: AcceptPolicyInput) {
  return canonicalDigest({
    expectedBundleDigest: input.expectedBundleDigest,
    expectedContractualVersion: input.expectedContractualVersion,
    market: input.market ?? null,
    offerId: input.offerId ?? null,
    sourceContext: input.sourceContext,
  })
}

function parsePayload(raw: unknown): ActivePayload | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  if (!('snapshot' in record)) return undefined
  const bundle = record.bundleSnapshot
  return {
    snapshot: record.snapshot,
    identityQualification: record.identityQualification,
    legalQualification: record.legalQualification,
    bundleSnapshot: bundle && typeof bundle === 'object' && !Array.isArray(bundle)
      ? bundle as Record<string, unknown>
      : null,
  }
}

function parseDocumentVersions(raw: unknown): DocumentVersionRecord | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const tos = record['terms-of-service']
  const refund = record['refund-pass-terms']
  if (!tos || typeof tos !== 'object' || Array.isArray(tos) ||
      !refund || typeof refund !== 'object' || Array.isArray(refund)) {
    return undefined
  }
  const tosObj = tos as Record<string, unknown>
  const refundObj = refund as Record<string, unknown>
  if (typeof tosObj.version !== 'string' || typeof tosObj.digestSha256 !== 'string' ||
      typeof refundObj.version !== 'string' || typeof refundObj.digestSha256 !== 'string') {
    return undefined
  }
  return {
    'terms-of-service': { version: tosObj.version, digestSha256: tosObj.digestSha256 },
    'refund-pass-terms': { version: refundObj.version, digestSha256: refundObj.digestSha256 },
  }
}

function marketScopeAllows(scope: unknown, market: string): boolean {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return false
  const record = scope as Record<string, unknown>
  if (record.kind === 'all-qualified') return true
  if (record.kind === 'explicit' && Array.isArray(record.markets)) {
    return record.markets.includes(market)
  }
  return false
}

function offerScopeAllows(scope: unknown, offerId: string): boolean {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return false
  const record = scope as Record<string, unknown>
  if (record.kind === 'all-active') return true
  if (record.kind === 'explicit' && Array.isArray(record.offerIds)) {
    return record.offerIds.includes(offerId)
  }
  return false
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function bundleSnapshotMatches(
  bundle: Record<string, unknown> | null,
  environment: RuntimeEnvironment,
  publicationId: string,
  catalogId: string,
  legal: LegalPolicy,
) {
  if (!bundle) return false
  return bundle.publicationId === publicationId &&
    bundle.environment === environment &&
    bundle.catalogId === catalogId &&
    bundle.sectionVersion === legal.version &&
    bundle.contractualVersion === legal.contractual.version &&
    bundle.materialVersion === legal.contractual.materialVersion &&
    bundle.bundleDigestSha256 === legal.contractual.bundleDigestSha256 &&
    bundle.noticeVersion === legal.notice.version &&
    bundle.noticeDigestSha256 === legal.notice.digestSha256 &&
    canonicalJson(bundle.legalPolicy) === canonicalJson(legal)
}

function evaluatePolicyView(
  payload: ActivePayload | undefined,
  latest: LatestAcceptanceRow | null,
  runtimeContext: RuntimeContext,
  nowMs: number,
  query?: { market?: string; offerId?: string },
): PolicyView {
  if (!payload) return { status: 'unavailable' }
  const decoded = decodeRuntimeForRead(payload.snapshot)
  if (!decoded.success || decoded.data.source.kind !== 'published') return { status: 'unavailable' }

  const identity = localIdentityQualification.safeParse(payload.identityQualification)
  const qualifications = identity.success &&
    identity.data.environment === runtimeContext.environment &&
    identity.data.id === decoded.data.policies.identity?.qualification
    ? [identity.data] : []
  const legal = localLegalQualification.safeParse(payload.legalQualification)
  const legalQualifications = legal.success &&
    legal.data.environment === runtimeContext.environment &&
    legal.data.id === decoded.data.policies.legal?.qualification
    ? [legal.data] : []

  const assessment = assessLegalRead(decoded.data, {
    ...runtimeContext,
    qualifications,
    legalQualifications,
    nowMs,
  })
  if (assessment.status !== 'available') return { status: 'unavailable' }

  if (!bundleSnapshotMatches(
    payload.bundleSnapshot,
    runtimeContext.environment,
    decoded.data.source.publication.id,
    decoded.data.source.catalog.id,
    assessment.policy,
  )) {
    return { status: 'unavailable' }
  }

  const projected = publicLegalProjection(decoded.data.source.publication.version, assessment.policy)
  if (projected.status !== 'available') return { status: 'unavailable' }

  const activeScope: LegalAcceptanceScope = assessment.policy.contractual.acceptanceScope
  const requestedScopeSupported =
    (!query?.market || marketScopeAllows(activeScope.marketScope, query.market)) &&
    (!query?.offerId || offerScopeAllows(activeScope.offerScope, query.offerId))

  let latestAcceptance: PolicyAcceptanceSummary | null = null
  if (latest && latest.decision === 'accepted' &&
      (latest.source_context === 'checkout_gate' || latest.source_context === 'settings' ||
        latest.source_context === 'reacceptance_notice') &&
      latest.section_version && latest.contractual_version && latest.material_version &&
      latest.bundle_digest_sha256) {
    const documentVersions = parseDocumentVersions(latest.document_versions)
    if (documentVersions) {
      latestAcceptance = {
        acceptanceId: latest.id,
        sourceContext: latest.source_context,
        sectionVersion: latest.section_version,
        contractualVersion: latest.contractual_version,
        materialVersion: latest.material_version,
        bundleDigestSha256: latest.bundle_digest_sha256,
        documentVersions,
        noticeDocumentVersion: latest.notice_document_version,
        noticeDigestSha256: latest.notice_digest_sha256,
        acceptedMarket: latest.accepted_market,
        acceptedOfferId: latest.accepted_offer_id,
        acceptedAt: new Date(latest.occurred_at).toISOString(),
      }
    }
  }

  let acceptanceStatus: Extract<PolicyView, { status: 'available' }>['acceptanceStatus']
  if (!latest || !latestAcceptance) {
    acceptanceStatus = 'acceptance_required'
  } else if (
    latestAcceptance.materialVersion !== assessment.policy.contractual.materialVersion ||
    (assessment.policy.contractual.linkedPrivacyNotice !== null && (
      latestAcceptance.noticeDocumentVersion !== assessment.policy.notice.documentVersion ||
      latestAcceptance.noticeDigestSha256 !== assessment.policy.notice.digestSha256
    ))
  ) {
    acceptanceStatus = 'stale_version'
  } else {
    const marketOk = query?.market
      ? marketScopeAllows(activeScope.marketScope, query.market) &&
        marketScopeAllows(latest.market_scope, query.market) &&
        (latestAcceptance.acceptedMarket === null || latestAcceptance.acceptedMarket === query.market)
      : (latestAcceptance.acceptedMarket === null ||
        marketScopeAllows(activeScope.marketScope, latestAcceptance.acceptedMarket))
    const offerOk = query?.offerId
      ? offerScopeAllows(activeScope.offerScope, query.offerId) &&
        offerScopeAllows(latest.offer_scope, query.offerId) &&
        (latestAcceptance.acceptedOfferId === null || latestAcceptance.acceptedOfferId === query.offerId)
      : (latestAcceptance.acceptedOfferId === null ||
        offerScopeAllows(activeScope.offerScope, latestAcceptance.acceptedOfferId))
    acceptanceStatus = marketOk && offerOk && requestedScopeSupported ? 'accepted_current' : 'scope_mismatch'
  }

  return {
    status: 'available',
    acceptanceStatus,
    appliesToClarification: acceptanceStatus === 'accepted_current' &&
      latestAcceptance !== null &&
      latestAcceptance.contractualVersion !== assessment.policy.contractual.version,
    requestedScopeSupported,
    purchasedTermsPreserved: true,
    policy: {
      policyVersion: projected.policyVersion,
      notice: projected.notice,
      contractual: projected.contractual,
    },
    latestAcceptance,
  }
}

export async function transactPolicy<T>(
  db: Database,
  context: IdentityContext,
  run: (tx: Tx) => Promise<T>,
  preserveDomainError?: (error: unknown) => boolean,
) {
  let preservedError: { error: unknown } | undefined
  try {
    return await scopeTransaction(db, context, async (tx) => {
      context.signal.throwIfAborted()
      if (Date.now() >= context.deadline) throw new PolicyError('unavailable')
      try {
        const result = await run(tx)
        context.signal.throwIfAborted()
        if (Date.now() >= context.deadline) throw new PolicyError('unavailable')
        return result
      } catch (error) {
        if (error instanceof PolicyError) throw error
        if (!isInfrastructureFailure(error, context) &&
            (error instanceof ProtectedDomainError || preserveDomainError?.(error) === true)) {
          preservedError = { error }
        }
        throw error
      }
    })
  } catch (error) {
    if (error instanceof PolicyError) throw error
    if (preservedError && error === preservedError.error && !isInfrastructureFailure(error, context)) {
      throw error
    }
    throw new PolicyError('unavailable')
  }
}

const admissionErrorMap: Record<string, PolicyStatus> = {
  invalid_request: 'invalid_request',
  setup_required: 'access_denied',
  access_denied: 'access_denied',
  eligibility_required: 'eligibility_required',
  market_unavailable: 'market_unavailable',
  policy_unavailable: 'policy_unavailable',
  scope_unavailable: 'scope_unavailable',
  acceptance_required: 'acceptance_required',
  stale_policy: 'stale_policy',
  scope_mismatch: 'scope_mismatch',
  unavailable: 'unavailable',
}

export function createPolicyStore(db: Database, deployment: LocalPolicy) {
  const { environment, issuer, deploymentId, runtimeContext } = deployment
  const boundIdentityDeployment = assertBoundIdentityDeployment(
    runtimeContext,
    environment,
    issuer,
    'Policy deployment mismatch',
  )

  function transact<T>(
    context: IdentityContext,
    run: (tx: Tx) => Promise<T>,
    preserveDomainError?: (error: unknown) => boolean,
  ) {
    return transactPolicy(db, context, run, preserveDomainError)
  }

  async function scope(tx: Tx, actor: PolicyActor, lockConfiguration: boolean, exclusive: boolean) {
    if (actor.identity.provider !== 'clerk' || actor.identity.issuer !== issuer) {
      throw new PolicyError('access_denied')
    }
    const { rows } = await tx.execute<{ outcome: string; account_id: string | null }>(sql`
      select outcome, account_id from policy_access.scope_policy_account(
        ${environment}, ${actor.identity.issuer}, ${actor.identity.subject}, ${lockConfiguration}, ${exclusive}
      )
    `)
    const row = rows[0]
    if (row?.outcome !== 'verified' || row.account_id !== actor.accountId) {
      throw new PolicyError('access_denied')
    }
  }

  return {
    environment,
    issuer,
    deploymentId,

    async checkReadiness() {
      const { rows } = await db.execute<{ restricted: boolean }>(sql`
        select pg_has_role(current_user, 'resume_policy_runtime', 'USAGE')
          and not exists (
            select from pg_roles
            where (rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication)
              and pg_has_role(current_user, oid, 'MEMBER')
          )
          and not exists (
            select from pg_roles
            where rolname in ('resume_governance_runtime', 'resume_governance_bootstrap',
              'resume_identity_runtime', 'resume_privacy_runtime', 'resume_eligibility_runtime', 'resume_commerce_runtime')
              and pg_has_role(current_user, oid, 'MEMBER')
          )
          and exists (select from pg_roles where rolname = 'resume_policy_runtime' and not rolcanlogin)
          and not exists (
            select from pg_class
            where oid in ('public.accounts'::regclass, 'public.policy_acceptance_events'::regclass,
              'public.policy_bundle_snapshots'::regclass)
              and pg_has_role(current_user, relowner, 'USAGE')
          )
          and has_table_privilege(current_user, 'public.policy_acceptance_events', 'SELECT')
          and not has_table_privilege(current_user, 'public.policy_acceptance_events',
            'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.policy_bundle_snapshots',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.accounts',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.auth_identities',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.eligibility_events',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.consent_events',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.settings_versions',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.catalog_versions',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.config_publications',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.identity_qualifications',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.operator_actions',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.outbox_events',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and has_schema_privilege(current_user, 'policy_access', 'USAGE')
          and not has_schema_privilege(current_user, 'policy_access', 'CREATE')
          and has_function_privilege(
            current_user,
            'policy_access.scope_policy_account(public.governance_environment, text, text, boolean, boolean)',
            'EXECUTE'
          )
          and has_function_privilege(
            current_user,
            'policy_access.active_legal_snapshot(public.governance_environment, text)',
            'EXECUTE'
          )
          and has_function_privilege(
            current_user,
            'policy_access.append_acceptance(public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, text, text, text, uuid, text)',
            'EXECUTE'
          )
          and has_function_privilege(
            current_user,
            'policy_access.verify_purchase_admission(public.governance_environment, text, text, bigint, boolean, bigint, text, text, text)',
            'EXECUTE'
          )
          as restricted
      `)
      if (!rows[0]?.restricted) throw new Error('Policy database role unavailable or overprivileged')
    },

    read(actor: PolicyActor, context: IdentityContext, query?: { market?: string; offerId?: string }): Promise<PolicyView> {
      if (query?.market !== undefined && !canonicalMarketCode.safeParse(query.market).success) {
        return Promise.reject(new PolicyError('invalid_request'))
      }
      if (query?.offerId !== undefined && !componentVersion.safeParse(query.offerId).success) {
        return Promise.reject(new PolicyError('invalid_request'))
      }
      return transact(context, async (tx) => {
        await scope(tx, actor, true, false)
        const { rows: timeRows } = await tx.execute<{ now_ms: string }>(sql`
          select floor(extract(epoch from clock_timestamp()) * 1000)::bigint::text as now_ms
        `)
        const nowMs = timeRows[0]?.now_ms ? Number(timeRows[0].now_ms) : NaN
        if (!Number.isFinite(nowMs) || nowMs < 0) throw new PolicyError('unavailable')
        const { rows: payloadRows } = await tx.execute<{ payload: unknown }>(sql`
          select policy_access.active_legal_snapshot(${environment}, ${deploymentId}) as payload
        `)
        const payload = parsePayload(payloadRows[0]?.payload)
        const { rows } = await tx.execute<LatestAcceptanceRow>(sql`
          select id, decision, source_context, section_version, contractual_version, material_version,
            bundle_digest_sha256, document_versions, notice_document_version, notice_digest_sha256,
            market_scope, offer_scope, accepted_market, accepted_offer_id, occurred_at
          from public.policy_acceptance_events
          where account_id = ${actor.accountId}
          order by account_revision desc
          limit 1
        `)
        return evaluatePolicyView(payload, rows[0] ?? null, runtimeContext, nowMs, query)
      })
    },

    accept(actor: PolicyActor, input: AcceptPolicyInput, context: IdentityContext): Promise<PolicyAcceptanceReceipt> {
      if (input.market !== undefined && !canonicalMarketCode.safeParse(input.market).success) {
        return Promise.reject(new PolicyError('invalid_request'))
      }
      if (input.offerId !== undefined && !componentVersion.safeParse(input.offerId).success) {
        return Promise.reject(new PolicyError('invalid_request'))
      }
      const digest = policyAcceptDigest(input)
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<{
          status: string
          event_id: string | null
          decision: string | null
          source_context: string | null
          section_version: string | null
          contractual_version: string | null
          material_version: string | null
          bundle_digest_sha256: string | null
          document_versions: unknown
          notice_document_version: string | null
          notice_digest_sha256: string | null
          accepted_market: string | null
          accepted_offer_id: string | null
          occurred_at: Date | string | null
        }>(sql`
          select status, event_id, decision, source_context, section_version, contractual_version,
            material_version, bundle_digest_sha256, document_versions,
            notice_document_version, notice_digest_sha256,
            accepted_market, accepted_offer_id, occurred_at
          from policy_access.append_acceptance(
            ${environment}, ${deploymentId}, ${actor.identity.issuer},
            ${boundIdentityDeployment.providerMaxSessionAgeMs}::bigint,
            ${boundIdentityDeployment.providerActivityQualified},
            ${boundIdentityDeployment.providerTokenLifetimeMs}::bigint,
            ${actor.identity.subject},
            ${input.expectedContractualVersion}, ${input.expectedBundleDigest},
            ${input.market ?? null}, ${input.offerId ?? null}, ${input.sourceContext},
            ${input.requestId}, ${digest}
          )
        `)
        const row = rows[0]
        if (!row) throw new PolicyError('unavailable')
        if (row.status === 'idempotency_conflict') throw new PolicyError('idempotency_conflict')
        if (row.status === 'stale_policy') throw new PolicyError('stale_policy')
        if (row.status === 'scope_unavailable') throw new PolicyError('scope_unavailable')
        if (row.status === 'access_denied' || row.status === 'setup_required') throw new PolicyError('access_denied')
        if ((row.status !== 'recorded' && row.status !== 'replayed') || !row.event_id || !row.occurred_at) {
          throw new PolicyError('unavailable')
        }
        const documentVersions = parseDocumentVersions(row.document_versions)
        if (!documentVersions || row.decision !== 'accepted' ||
            (row.source_context !== 'checkout_gate' && row.source_context !== 'settings' &&
              row.source_context !== 'reacceptance_notice') ||
            !row.section_version || !row.contractual_version || !row.material_version || !row.bundle_digest_sha256) {
          throw new PolicyError('unavailable')
        }
        return {
          status: 'recorded',
          decision: 'accepted',
          acceptanceId: row.event_id,
          sourceContext: row.source_context,
          sectionVersion: row.section_version,
          contractualVersion: row.contractual_version,
          materialVersion: row.material_version,
          bundleDigestSha256: row.bundle_digest_sha256,
          documentVersions,
          noticeDocumentVersion: row.notice_document_version,
          noticeDigestSha256: row.notice_digest_sha256,
          acceptedMarket: row.accepted_market,
          acceptedOfferId: row.accepted_offer_id,
          acceptedAt: new Date(row.occurred_at).toISOString(),
        }
      })
    },

    withPurchaseAdmission<T>(
      actor: PolicyActor,
      context: IdentityContext,
      request: { market: string; offerId: string },
      run: (tx: Tx, admission: PurchaseAdmission & { recheck: () => Promise<PurchaseAdmission> }) => Promise<T>,
      options?: { isDomainError?: (error: unknown) => boolean },
    ): Promise<T> {
      if (!canonicalMarketCode.safeParse(request.market).success ||
          !componentVersion.safeParse(request.offerId).success) {
        return Promise.reject(new PolicyError('invalid_request'))
      }
      return transact(context, async (tx) => {
        if (actor.identity.provider !== 'clerk' || actor.identity.issuer !== issuer) {
          throw new PolicyError('access_denied')
        }
        const assertAdmitted = async (): Promise<PurchaseAdmission> => {
          const { rows } = await tx.execute<{
            outcome: string
            account_id: string | null
            eligibility_event_id: string | null
            eligibility_publication_id: string | null
            eligibility_policy_version: string | null
            eligibility_statement_version: string | null
            eligibility_qualification_id: string | null
            acceptance_id: string | null
            policy_publication_id: string | null
            policy_catalog_id: string | null
            contractual_version: string | null
            material_version: string | null
            bundle_digest_sha256: string | null
            document_versions: unknown
            notice_document_version: string | null
            notice_digest_sha256: string | null
            legal_qualification_id: string | null
            accepted_at: Date | string | null
          }>(sql`
            select * from policy_access.verify_purchase_admission(
              ${environment}, ${deploymentId}, ${actor.identity.issuer},
              ${boundIdentityDeployment.providerMaxSessionAgeMs}::bigint,
              ${boundIdentityDeployment.providerActivityQualified},
              ${boundIdentityDeployment.providerTokenLifetimeMs}::bigint,
              ${actor.identity.subject},
              ${request.market}, ${request.offerId}
            )
          `)
          const row = rows[0]
          if (!row) throw new PolicyError('unavailable')
          if (row.outcome !== 'admitted') {
            throw new PolicyError(admissionErrorMap[row.outcome] ?? 'unavailable')
          }
          const documentVersions = parseDocumentVersions(row.document_versions)
          if (row.account_id !== actor.accountId) {
            throw new PolicyError('access_denied')
          }
          if (!row.eligibility_event_id || !row.eligibility_publication_id ||
              !row.eligibility_policy_version || !row.eligibility_statement_version || !row.eligibility_qualification_id ||
              !row.acceptance_id || !row.policy_publication_id || !row.policy_catalog_id ||
              !row.contractual_version || !row.material_version || !row.bundle_digest_sha256 ||
              !documentVersions || !row.legal_qualification_id || !row.accepted_at) {
            throw new PolicyError('unavailable')
          }
          return {
            accountId: row.account_id,
            eligibilityEventId: row.eligibility_event_id,
            eligibilityPublicationId: row.eligibility_publication_id,
            eligibilityPolicyVersion: row.eligibility_policy_version,
            eligibilityStatementVersion: row.eligibility_statement_version,
            eligibilityQualificationId: row.eligibility_qualification_id,
            acceptanceId: row.acceptance_id,
            policyPublicationId: row.policy_publication_id,
            policyCatalogId: row.policy_catalog_id,
            contractualVersion: row.contractual_version,
            materialVersion: row.material_version,
            bundleDigestSha256: row.bundle_digest_sha256,
            documentVersions,
            noticeDocumentVersion: row.notice_document_version,
            noticeDigestSha256: row.notice_digest_sha256,
            legalQualificationId: row.legal_qualification_id,
            acceptedAt: new Date(row.accepted_at).toISOString(),
          }
        }
        const initialAdmission = await assertAdmitted()
        const result = await run(tx, { ...initialAdmission, recheck: assertAdmitted })
        // Re-verify eligibility, active legal policy, acceptance, and qualification expiry at commit boundary.
        await assertAdmitted()
        return result
      }, options?.isDomainError)
    },
  }
}
