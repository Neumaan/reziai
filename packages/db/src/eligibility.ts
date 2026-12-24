import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { EligibilityMarket, EligibilityPolicy } from '@resume-studio/config/eligibility-policy'
import { eligibilityEvidenceClass } from '@resume-studio/config/eligibility-policy'
import {
  assessEligibilityRead, decodeRuntimeForRead, localEligibilityQualification, localIdentityQualification,
} from '@resume-studio/config/runtime'
import type { RuntimeContext, RuntimeEnvironment } from '@resume-studio/config/runtime'
import type { connectDatabase } from './client.ts'
import { assertBoundIdentityDeployment, isInfrastructureFailure, ProtectedDomainError, scopeTransaction } from './identity.ts'
import type { Identity, IdentityContext, IdentityTransaction as Tx } from './identity.ts'
export { ProtectedDomainError } from './identity.ts'

type Database = ReturnType<typeof connectDatabase>['db']

export type EligibilityStatus =
  | 'access_denied'
  | 'stale_policy'
  | 'market_unavailable'
  | 'idempotency_conflict'
  | 'eligibility_required'
  | 'unavailable'

export class EligibilityError extends Error {
  readonly status: EligibilityStatus

  constructor(status: EligibilityStatus) {
    super(status)
    this.name = 'EligibilityError'
    this.status = status
  }
}

export type EligibilityActor = IdentityContext & { identity: Identity; accountId: string }

export type AttestEligibilityInput = {
  requestId: string
  action: 'attest'
  market: string
  expectedMarketPolicyVersion: string
  expectedStatementVersion: string
}

export type RevokeEligibilityInput = {
  requestId: string
  action: 'revoke'
}

export type AttestEligibilityReceipt = {
  status: 'recorded'
  decision: 'attested'
  market: string
  evidenceClass: 'self-attestation'
  marketPolicyVersion: string
  statementVersion: string
  recordedAt: string
}

export type RevokeEligibilityReceipt = {
  status: 'recorded'
  decision: 'revoked'
  recordedAt: string
}

export type EligibilityReceipt = AttestEligibilityReceipt | RevokeEligibilityReceipt

export type ProjectedEligibilityMarket = {
  code: string
  marketPolicyVersion: string
  minimumAgeYears: number
  statement: {
    version: string
    text: string
  }
}

export type EligibilityView =
  | {
      status: 'eligible'
      market: string
      marketPolicyVersion: string
      evidenceClass: 'self-attestation'
      statementVersion: string
      attestedAt: string
    }
  | {
      status: 'attestation_required'
      markets: readonly ProjectedEligibilityMarket[]
    }
  | {
      status: 'market_unavailable'
      markets: readonly ProjectedEligibilityMarket[]
    }
  | {
      status: 'policy_unavailable'
    }

export type EligibleAccountGrant = {
  accountId: string
  market: string
  marketPolicyVersion: string
  evidenceClass: 'self-attestation'
  statementVersion: string
  qualificationId: string
  publicationId: string
  attestedAt: string
}

type LocalEligibility = {
  environment: RuntimeEnvironment
  issuer: string
  deploymentId: string
  runtimeContext: RuntimeContext
}

type LatestEvent = {
  decision: 'attested' | 'revoked'
  market: string | null
  evidenceClass: string | null
  policyVersion: string | null
  publicationId: string | null
  qualificationId: string | null
  statementVersion: string | null
  occurredAt: Date
}

type ActivePayload = {
  snapshot: unknown
  identityQualification: unknown
  eligibilityQualifications: unknown[]
}

function canonicalDigest(value: Record<string, string | null>) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function eligibilityAttestDigest(input: AttestEligibilityInput) {
  return canonicalDigest({
    action: 'attest',
    expectedMarketPolicyVersion: input.expectedMarketPolicyVersion,
    expectedStatementVersion: input.expectedStatementVersion,
    market: input.market,
  })
}

export function eligibilityRevokeDigest() {
  return canonicalDigest({ action: 'revoke' })
}

function parsePayload(raw: unknown): ActivePayload | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  if (!('snapshot' in record)) return undefined
  return {
    snapshot: record.snapshot,
    identityQualification: record.identityQualification,
    eligibilityQualifications: Array.isArray(record.eligibilityQualifications) ? record.eligibilityQualifications : [],
  }
}

function projectMarkets(markets: readonly EligibilityMarket[]): readonly ProjectedEligibilityMarket[] {
  return markets.map((entry) => ({
    code: entry.code,
    marketPolicyVersion: entry.policyVersion,
    minimumAgeYears: entry.minimumAgeYears,
    statement: {
      version: entry.statement.version,
      text: entry.statement.text,
    },
  }))
}

type EvaluatedDecision =
  | {
      kind: 'eligible'
      grant: EligibleAccountGrant
      policy: EligibilityPolicy
    }
  | {
      kind: 'denied'
      view: Exclude<EligibilityView, { status: 'eligible' }>
      guardError: 'eligibility_required' | 'market_unavailable' | 'unavailable'
    }

function evaluateAuthoritativeEligibility(
  actorAccountId: string,
  payload: ActivePayload | undefined,
  latest: LatestEvent | null,
  runtimeContext: RuntimeContext,
  nowMs: number,
): EvaluatedDecision {
  if (!payload) {
    return {
      kind: 'denied',
      view: { status: 'policy_unavailable' },
      guardError: 'unavailable',
    }
  }
  const decoded = decodeRuntimeForRead(payload.snapshot)
  if (!decoded.success || decoded.data.source.kind !== 'published') {
    return {
      kind: 'denied',
      view: { status: 'policy_unavailable' },
      guardError: 'unavailable',
    }
  }
  const identity = localIdentityQualification.safeParse(payload.identityQualification)
  const qualifications = identity.success &&
    identity.data.environment === runtimeContext.environment &&
    identity.data.id === decoded.data.policies.identity?.qualification
    ? [identity.data] : []
  const eligibilityQualifications = payload.eligibilityQualifications
    .map((entry) => localEligibilityQualification.safeParse(entry))
    .filter((parsed) => parsed.success && parsed.data.environment === runtimeContext.environment)
    .map((parsed) => parsed.data!)
  const assessment = assessEligibilityRead(decoded.data, {
    ...runtimeContext,
    qualifications,
    eligibilityQualifications,
    nowMs,
  })
  if (assessment.status !== 'available') {
    const attestedMarket = latest?.decision === 'attested' ? latest.market : null
    const staleDurable = attestedMarket !== null &&
      assessment.status === 'unavailable' &&
      assessment.unavailableMarkets.some(({ code, reason }) =>
        code === attestedMarket && (reason === 'qualification_stale' || reason === 'deployment_mismatch'))
    return {
      kind: 'denied',
      view: { status: 'policy_unavailable' },
      guardError: staleDurable ? 'market_unavailable' : 'unavailable',
    }
  }
  const availableMarkets = projectMarkets(assessment.qualifiedMarkets)
  if (!latest || latest.decision !== 'attested' || !latest.market) {
    return {
      kind: 'denied',
      view: { status: 'attestation_required', markets: availableMarkets },
      guardError: 'eligibility_required',
    }
  }
  const activeMarket = assessment.qualifiedMarkets.find(({ code }) => code === latest.market)
  if (!activeMarket) {
    return {
      kind: 'denied',
      view: { status: 'market_unavailable', markets: availableMarkets },
      guardError: 'market_unavailable',
    }
  }
  if (latest.evidenceClass !== eligibilityEvidenceClass ||
      latest.policyVersion !== activeMarket.policyVersion ||
      latest.statementVersion !== activeMarket.statement.version ||
      latest.qualificationId !== activeMarket.qualification ||
      !latest.publicationId) {
    return {
      kind: 'denied',
      view: { status: 'attestation_required', markets: availableMarkets },
      guardError: 'eligibility_required',
    }
  }
  return {
    kind: 'eligible',
    policy: assessment.policy,
    grant: {
      accountId: actorAccountId,
      market: activeMarket.code,
      marketPolicyVersion: activeMarket.policyVersion,
      evidenceClass: eligibilityEvidenceClass,
      statementVersion: activeMarket.statement.version,
      qualificationId: activeMarket.qualification,
      publicationId: latest.publicationId,
      attestedAt: latest.occurredAt.toISOString(),
    },
  }
}

export function createEligibilityStore(db: Database, deployment: LocalEligibility) {
  const { environment, issuer, deploymentId, runtimeContext } = deployment
  const boundIdentityDeployment = assertBoundIdentityDeployment(
    runtimeContext,
    environment,
    issuer,
    'Eligibility deployment mismatch',
  )

  async function transact<T>(
    context: IdentityContext,
    run: (tx: Tx) => Promise<T>,
    preserveDomainError?: (error: unknown) => boolean,
  ) {
    let preservedError: { error: unknown } | undefined
    try {
      return await scopeTransaction(db, context, async (tx) => {
        context.signal.throwIfAborted()
        if (Date.now() >= context.deadline) throw new EligibilityError('unavailable')
        try {
          const result = await run(tx)
          context.signal.throwIfAborted()
          if (Date.now() >= context.deadline) throw new EligibilityError('unavailable')
          return result
        } catch (error) {
          if (error instanceof EligibilityError) throw error
          if (!isInfrastructureFailure(error, context) &&
              (error instanceof ProtectedDomainError || preserveDomainError?.(error) === true)) {
            preservedError = { error }
          }
          throw error
        }
      })
    } catch (error) {
      if (error instanceof EligibilityError) throw error
      if (preservedError && error === preservedError.error && !isInfrastructureFailure(error, context)) {
        throw error
      }
      throw new EligibilityError('unavailable')
    }
  }

  async function scope(tx: Tx, actor: EligibilityActor, lockConfiguration: boolean, exclusive: boolean) {
    if (actor.identity.provider !== 'clerk' || actor.identity.issuer !== issuer) {
      throw new EligibilityError('access_denied')
    }
    const { rows } = await tx.execute<{ outcome: string; account_id: string | null }>(sql`
      select outcome, account_id from eligibility_access.scope_eligibility_account(
        ${environment}, ${actor.identity.issuer}, ${actor.identity.subject}, ${lockConfiguration}, ${exclusive}
      )
    `)
    const row = rows[0]
    if (row?.outcome !== 'verified' || row.account_id !== actor.accountId) {
      throw new EligibilityError('access_denied')
    }
  }

  async function loadEvaluated(tx: Tx, actor: EligibilityActor): Promise<EvaluatedDecision> {
    const { rows: timeRows } = await tx.execute<{ now_ms: string }>(sql`
      select floor(extract(epoch from clock_timestamp()) * 1000)::bigint::text as now_ms
    `)
    const nowMs = timeRows[0]?.now_ms ? Number(timeRows[0].now_ms) : NaN
    if (!Number.isFinite(nowMs) || nowMs < 0) throw new EligibilityError('unavailable')
    const { rows: payloadRows } = await tx.execute<{ payload: unknown }>(sql`
      select eligibility_access.active_eligibility_snapshot(${environment}, ${deploymentId}) as payload
    `)
    const payload = parsePayload(payloadRows[0]?.payload)
    const { rows } = await tx.execute<{
      decision: string
      market: string | null
      evidence_class: string | null
      policy_version: string | null
      publication_id: string | null
      qualification_id: string | null
      statement_version: string | null
      occurred_at: Date | string
    }>(sql`
      select decision, market, evidence_class, policy_version, publication_id,
        qualification_id, statement_version, occurred_at
      from public.eligibility_events
      where account_id = ${actor.accountId}
      order by account_revision desc
      limit 1
    `)
    const row = rows[0]
    const latest: LatestEvent | null = row && (row.decision === 'attested' || row.decision === 'revoked') ? {
      decision: row.decision,
      market: row.market,
      evidenceClass: row.evidence_class,
      policyVersion: row.policy_version,
      publicationId: row.publication_id,
      qualificationId: row.qualification_id,
      statementVersion: row.statement_version,
      occurredAt: new Date(row.occurred_at),
    } : null
    return evaluateAuthoritativeEligibility(actor.accountId, payload, latest, runtimeContext, nowMs)
  }

  async function append(
    actor: EligibilityActor,
    decision: 'attested' | 'revoked',
    input: AttestEligibilityInput | RevokeEligibilityInput,
    context: IdentityContext,
  ): Promise<EligibilityReceipt> {
    const digest = decision === 'attested'
      ? eligibilityAttestDigest(input as AttestEligibilityInput)
      : eligibilityRevokeDigest()
    const market = decision === 'attested' ? (input as AttestEligibilityInput).market : null
    const expectedPolicyVersion = decision === 'attested' ? (input as AttestEligibilityInput).expectedMarketPolicyVersion : null
    const expectedStatementVersion = decision === 'attested' ? (input as AttestEligibilityInput).expectedStatementVersion : null
    return transact(context, async (tx) => {
      const { rows } = await tx.execute<{
        status: string
        event_id: string | null
        decision: string | null
        market: string | null
        evidence_class: string | null
        policy_version: string | null
        publication_id: string | null
        qualification_id: string | null
        statement_version: string | null
        account_revision: number | null
        occurred_at: Date | string | null
      }>(sql`
        select status, event_id, decision, market, evidence_class, policy_version, publication_id,
          qualification_id, statement_version, account_revision, occurred_at
        from eligibility_access.append_eligibility(
          ${environment}, ${deploymentId}, ${actor.identity.issuer},
          ${boundIdentityDeployment.providerMaxSessionAgeMs}::bigint,
          ${boundIdentityDeployment.providerActivityQualified},
          ${boundIdentityDeployment.providerTokenLifetimeMs}::bigint,
          ${actor.identity.subject},
          ${decision}, ${market}, ${expectedPolicyVersion}, ${expectedStatementVersion},
          ${input.requestId}, ${digest}
        )
      `)
      const row = rows[0]
      if (!row) throw new EligibilityError('unavailable')
      if (row.status === 'idempotency_conflict') throw new EligibilityError('idempotency_conflict')
      if (row.status === 'stale_policy') throw new EligibilityError('stale_policy')
      if (row.status === 'market_unavailable') throw new EligibilityError('market_unavailable')
      if (row.status === 'access_denied' || row.status === 'setup_required') throw new EligibilityError('access_denied')
      if ((row.status !== 'recorded' && row.status !== 'replayed') || !row.occurred_at) {
        throw new EligibilityError('unavailable')
      }
      const recordedAt = new Date(row.occurred_at).toISOString()
      if (row.decision === 'attested') {
        if (!row.market || row.evidence_class !== eligibilityEvidenceClass || !row.policy_version || !row.statement_version) {
          throw new EligibilityError('unavailable')
        }
        return {
          status: 'recorded',
          decision: 'attested',
          market: row.market,
          evidenceClass: eligibilityEvidenceClass,
          marketPolicyVersion: row.policy_version,
          statementVersion: row.statement_version,
          recordedAt,
        }
      }
      if (row.decision === 'revoked') {
        return { status: 'recorded', decision: 'revoked', recordedAt }
      }
      throw new EligibilityError('unavailable')
    })
  }

  return {
    environment,
    issuer,
    deploymentId,

    async checkReadiness() {
      const { rows } = await db.execute<{ restricted: boolean }>(sql`
        select pg_has_role(current_user, 'resume_eligibility_runtime', 'USAGE')
          and not exists (
            select from pg_roles
            where (rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication)
              and pg_has_role(current_user, oid, 'MEMBER')
          )
          and not exists (
            select from pg_roles
            where rolname in ('resume_governance_runtime', 'resume_governance_bootstrap',
              'resume_identity_runtime', 'resume_privacy_runtime', 'resume_commerce_runtime')
              and pg_has_role(current_user, oid, 'MEMBER')
          )
          and exists (select from pg_roles where rolname = 'resume_eligibility_runtime' and not rolcanlogin)
          and not exists (
            select from pg_class
            where oid in ('public.accounts'::regclass, 'public.eligibility_events'::regclass)
              and pg_has_role(current_user, relowner, 'USAGE')
          )
          and has_table_privilege(current_user, 'public.eligibility_events', 'SELECT')
          and not has_table_privilege(current_user, 'public.eligibility_events',
            'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.accounts',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.auth_identities',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.consent_events',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.settings_versions',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.config_publications',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.identity_qualifications',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.operator_actions',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.outbox_events',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and has_schema_privilege(current_user, 'eligibility_access', 'USAGE')
          and not has_schema_privilege(current_user, 'eligibility_access', 'CREATE')
          and has_function_privilege(
            current_user,
            'eligibility_access.scope_eligibility_account(public.governance_environment, text, text, boolean, boolean)',
            'EXECUTE'
          )
          and has_function_privilege(
            current_user,
            'eligibility_access.active_eligibility_snapshot(public.governance_environment, text)',
            'EXECUTE'
          )
          and has_function_privilege(
            current_user,
            'eligibility_access.append_eligibility(public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, text, text, uuid, text)',
            'EXECUTE'
          )
          as restricted
      `)
      if (!rows[0]?.restricted) throw new Error('Eligibility database role unavailable or overprivileged')
    },

    read(actor: EligibilityActor, context: IdentityContext): Promise<EligibilityView> {
      return transact(context, async (tx) => {
        await scope(tx, actor, true, false)
        const evaluated = await loadEvaluated(tx, actor)
        if (evaluated.kind === 'eligible') {
          return {
            status: 'eligible',
            market: evaluated.grant.market,
            marketPolicyVersion: evaluated.grant.marketPolicyVersion,
            evidenceClass: evaluated.grant.evidenceClass,
            statementVersion: evaluated.grant.statementVersion,
            attestedAt: evaluated.grant.attestedAt,
          }
        }
        return evaluated.view
      })
    },

    attest(actor: EligibilityActor, input: AttestEligibilityInput, context: IdentityContext) {
      return append(actor, 'attested', input, context)
    },

    revoke(actor: EligibilityActor, input: RevokeEligibilityInput, context: IdentityContext) {
      return append(actor, 'revoked', input, context)
    },

    withEligibleAccount<T>(
      actor: EligibilityActor,
      context: IdentityContext,
      run: (tx: Tx, grant: EligibleAccountGrant & { recheck: () => Promise<EligibleAccountGrant> }) => Promise<T>,
      options?: { isDomainError?: (error: unknown) => boolean },
    ): Promise<T> {
      return transact(context, async (tx) => {
        await scope(tx, actor, true, false)
        const assertEligible = async (): Promise<EligibleAccountGrant> => {
          const evaluated = await loadEvaluated(tx, actor)
          if (evaluated.kind !== 'eligible') throw new EligibilityError(evaluated.guardError)
          return evaluated.grant
        }
        const initialGrant = await assertEligible()
        const result = await run(tx, { ...initialGrant, recheck: assertEligible })
        // Re-verify expiry and active status at commit boundary after any protected resource lock wait.
        await assertEligible()
        return result
      }, options?.isDomainError)
    },
  }
}
