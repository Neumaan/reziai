import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import {
  decodeRuntimeForRead, localIdentityQualification, localPrivacyQualification, privacyQualificationId, readRuntime,
} from '@resume-studio/config/runtime'
import type { RuntimeContext, RuntimeEnvironment, RuntimeSnapshot } from '@resume-studio/config/runtime'
import { admitOptionalAnalytics } from '@resume-studio/config/privacy'
import type { AdmissionConsent, AdmissionState, OptionalAnalyticsAdmission } from '@resume-studio/config/privacy'
import type { PrivacyPolicy } from '@resume-studio/config/privacy-policy'
import type { connectDatabase } from './client.ts'
import { assertBoundIdentityDeployment, isInfrastructureFailure, ProtectedDomainError, scopeTransaction } from './identity.ts'
import type { Identity, IdentityContext, IdentityTransaction as Tx } from './identity.ts'
export { ProtectedDomainError } from './identity.ts'

type Database = ReturnType<typeof connectDatabase>['db']
export type PrivacyStatus = 'access_denied' | 'stale_policy' | 'idempotency_conflict' | 'unavailable'

export class PrivacyError extends Error {
  readonly status: PrivacyStatus

  constructor(status: PrivacyStatus) {
    super(status)
    this.name = 'PrivacyError'
    this.status = status
  }
}

export type PrivacyActor = IdentityContext & { identity: Identity; accountId: string }

export type GrantConsentInput = {
  requestId: string
  purpose: 'optional-analytics'
  decision: 'granted'
  expectedPolicyVersion: string
}

export type WithdrawConsentInput = {
  requestId: string
  purpose: 'optional-analytics'
  decision: 'withdrawn'
}

export type ConsentReceipt = {
  status: 'recorded'
  purpose: 'optional-analytics'
  decision: 'granted' | 'withdrawn'
  policyVersion: string | null
  recordedAt: string
}

export type EffectiveConsent =
  | { status: 'granted'; recordedAt: string }
  | { status: 'withdrawn'; recordedAt: string }
  | { status: 'denied'; recordedAt?: string }

export type PrivacyView =
  | {
      status: 'available'
      policy: {
        version: string
        notice: { version: string; text: string }
        purposes: {
          'optional-analytics': {
            consent: 'explicit-opt-in'
            defaultDecision: 'denied'
            withdrawal: 'immediate'
            noticeVersion: string
          }
        }
      }
      consent: EffectiveConsent
    }
  | { status: 'unavailable' }

type LocalPrivacy = {
  environment: RuntimeEnvironment
  issuer: string
  deploymentId: string
  runtimeContext: RuntimeContext
}

type LatestConsent = {
  decision: 'granted' | 'withdrawn'
  policyVersion: string | null
  occurredAt: Date
}

type ActivePayload = {
  snapshot: unknown
  identityQualification: unknown
  privacyQualification: unknown
}

function canonicalDigest(value: Record<string, string | null>) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function grantDigest(input: GrantConsentInput) {
  return canonicalDigest({
    decision: 'granted',
    expectedPolicyVersion: input.expectedPolicyVersion,
    purpose: input.purpose,
  })
}

function withdrawalDigest(input: WithdrawConsentInput) {
  return canonicalDigest({ decision: 'withdrawn', purpose: input.purpose })
}

function parsePayload(raw: unknown): ActivePayload | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  if (!('snapshot' in record)) return undefined
  return {
    snapshot: record.snapshot,
    identityQualification: record.identityQualification,
    privacyQualification: record.privacyQualification,
  }
}

function projectPrivacy(payload: ActivePayload, runtimeContext: RuntimeContext, nowMs: number): PrivacyPolicy | undefined {
  // Read-only decoding keeps malformed offers isolated from unrelated privacy reads: a corrupted
  // commerce section must never deny consent views, grants or withdrawals (Topic 12.1 §2.3).
  const decoded = decodeRuntimeForRead(payload.snapshot)
  if (!decoded.success) return undefined
  const identity = localIdentityQualification.safeParse(payload.identityQualification)
  const privacy = localPrivacyQualification.safeParse(payload.privacyQualification)
  const qualifications = identity.success &&
    identity.data.environment === runtimeContext.environment &&
    identity.data.id === decoded.data.policies.identity?.qualification
    ? [identity.data] : []
  const privacyQualifications = privacy.success &&
    privacy.data.environment === runtimeContext.environment &&
    privacy.data.id === privacyQualificationId
    ? [privacy.data] : []
  const context: RuntimeContext = {
    ...runtimeContext,
    qualifications,
    privacyQualifications,
    nowMs,
  }
  try {
    return readRuntime(decoded.data, context).privacy
  } catch {
    return undefined
  }
}

function effectiveConsent(policy: PrivacyPolicy, latest: LatestConsent | null): EffectiveConsent {
  if (!latest) return { status: 'denied' }
  const recordedAt = latest.occurredAt.toISOString()
  if (latest.decision === 'withdrawn') return { status: 'withdrawn', recordedAt }
  if (latest.policyVersion === policy.version) return { status: 'granted', recordedAt }
  return { status: 'denied', recordedAt }
}

function admissionConsent(policy: PrivacyPolicy, latest: LatestConsent | null): AdmissionConsent | null {
  if (!latest) return null
  const consent = effectiveConsent(policy, latest)
  if (consent.status === 'granted') return { decision: 'granted', policyVersion: policy.version }
  if (consent.status === 'withdrawn') return { decision: 'withdrawn', policyVersion: null }
  return { decision: 'granted', policyVersion: latest.policyVersion }
}

function prunedPolicy(policy: PrivacyPolicy): Extract<PrivacyView, { status: 'available' }>['policy'] {
  return {
    version: policy.version,
    notice: { version: policy.notice.version, text: policy.notice.text },
    purposes: {
      'optional-analytics': {
        consent: policy.purposes['optional-analytics'].consent,
        defaultDecision: policy.purposes['optional-analytics'].defaultDecision,
        withdrawal: policy.purposes['optional-analytics'].withdrawal,
        noticeVersion: policy.purposes['optional-analytics'].noticeVersion,
      },
    },
  }
}

export async function transactPrivacy<T>(
  db: Database,
  context: IdentityContext,
  run: (tx: Tx) => Promise<T>,
  preserveDomainError?: (error: unknown) => boolean,
) {
  let preservedError: { error: unknown } | undefined
  try {
    return await scopeTransaction(db, context, async (tx) => {
      context.signal.throwIfAborted()
      if (Date.now() >= context.deadline) throw new PrivacyError('unavailable')
      try {
        const result = await run(tx)
        context.signal.throwIfAborted()
        if (Date.now() >= context.deadline) throw new PrivacyError('unavailable')
        return result
      } catch (error) {
        if (error instanceof PrivacyError) throw error
        if (!isInfrastructureFailure(error, context) &&
            (error instanceof ProtectedDomainError || preserveDomainError?.(error) === true)) {
          preservedError = { error }
        }
        throw error
      }
    })
  } catch (error) {
    if (error instanceof PrivacyError) throw error
    if (preservedError && error === preservedError.error && !isInfrastructureFailure(error, context)) {
      throw error
    }
    throw new PrivacyError('unavailable')
  }
}

export function createPrivacyStore(db: Database, deployment: LocalPrivacy) {
  const { environment, issuer, deploymentId, runtimeContext } = deployment
  const boundIdentityDeployment = assertBoundIdentityDeployment(
    runtimeContext,
    environment,
    issuer,
    'Privacy deployment mismatch',
  )

  function transact<T>(
    context: IdentityContext,
    run: (tx: Tx) => Promise<T>,
    preserveDomainError?: (error: unknown) => boolean,
  ) {
    return transactPrivacy(db, context, run, preserveDomainError)
  }

  async function scope(tx: Tx, actor: PrivacyActor, exclusive: boolean) {
    if (actor.identity.provider !== 'clerk' || actor.identity.issuer !== issuer) {
      throw new PrivacyError('access_denied')
    }
    const { rows } = await tx.execute<{ outcome: string; account_id: string | null }>(sql`
      select outcome, account_id from privacy_access.scope_consent_account(
        ${environment}, ${actor.identity.issuer}, ${actor.identity.subject}, ${exclusive}
      )
    `)
    const row = rows[0]
    if (row?.outcome !== 'verified' || row.account_id !== actor.accountId) {
      throw new PrivacyError('access_denied')
    }
  }

  async function load(tx: Tx, actor: PrivacyActor) {
    const { rows: timeRows } = await tx.execute<{ now_ms: string }>(sql`
      select floor(extract(epoch from clock_timestamp()) * 1000)::bigint::text as now_ms
    `)
    const nowMs = timeRows[0]?.now_ms ? Number(timeRows[0].now_ms) : NaN
    if (!Number.isFinite(nowMs) || nowMs < 0) throw new PrivacyError('unavailable')
    const { rows: payloadRows } = await tx.execute<{ payload: unknown }>(sql`
      select privacy_access.active_privacy_snapshot(${environment}, ${deploymentId}) as payload
    `)
    const payload = parsePayload(payloadRows[0]?.payload)
    const { rows } = await tx.execute<{ decision: string; policy_version: string | null; occurred_at: Date | string }>(sql`
      select decision, policy_version, occurred_at from public.consent_events
      where account_id = ${actor.accountId} and purpose = 'optional-analytics'
      order by account_revision desc limit 1
    `)
    const row = rows[0]
    const latest: LatestConsent | null = row && (row.decision === 'granted' || row.decision === 'withdrawn') ? {
      decision: row.decision,
      policyVersion: row.policy_version,
      occurredAt: new Date(row.occurred_at),
    } : null
    return { payload, latest, nowMs }
  }

  async function append(actor: PrivacyActor, kind: 'granted' | 'withdrawn', input: GrantConsentInput | WithdrawConsentInput,
    context: IdentityContext): Promise<ConsentReceipt> {
    const digest = kind === 'granted' ? grantDigest(input as GrantConsentInput) : withdrawalDigest(input as WithdrawConsentInput)
    const policyVersion = kind === 'granted' ? (input as GrantConsentInput).expectedPolicyVersion : null
    return transact(context, async (tx) => {
      const { rows } = await tx.execute<{
        status: string; event_id: string | null; decision: string | null; policy_version: string | null
        account_revision: number | null; occurred_at: Date | string | null
      }>(sql`
        select status, event_id, decision, policy_version, account_revision, occurred_at
        from privacy_access.append_consent(
          ${environment}, ${deploymentId}, ${actor.identity.issuer},
          ${boundIdentityDeployment.providerMaxSessionAgeMs}::bigint,
          ${boundIdentityDeployment.providerActivityQualified},
          ${boundIdentityDeployment.providerTokenLifetimeMs}::bigint,
          ${actor.identity.subject},
          ${input.purpose}, ${kind}, ${policyVersion}, ${input.requestId}, ${digest}
        )
      `)
      const row = rows[0]
      if (!row) throw new PrivacyError('unavailable')
      if (row.status === 'idempotency_conflict') throw new PrivacyError('idempotency_conflict')
      if (row.status === 'stale_policy') throw new PrivacyError('stale_policy')
      if (row.status === 'access_denied' || row.status === 'setup_required') throw new PrivacyError('access_denied')
      if ((row.status !== 'recorded' && row.status !== 'replayed') || !row.occurred_at ||
          (row.decision !== 'granted' && row.decision !== 'withdrawn')) {
        throw new PrivacyError('unavailable')
      }
      return {
        status: 'recorded',
        purpose: 'optional-analytics',
        decision: row.decision,
        policyVersion: row.policy_version,
        recordedAt: new Date(row.occurred_at).toISOString(),
      }
    })
  }

  return {
    environment,
    issuer,
    deploymentId,
    async checkReadiness() {
      const { rows } = await db.execute<{ restricted: boolean }>(sql`
        select pg_has_role(current_user, 'resume_privacy_runtime', 'USAGE')
          and not exists (
            select from pg_roles
            where (rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication)
              and pg_has_role(current_user, oid, 'MEMBER')
          )
          and not exists (
            select from pg_roles
            where rolname in ('resume_governance_runtime', 'resume_governance_bootstrap', 'resume_identity_runtime', 'resume_commerce_runtime')
              and pg_has_role(current_user, oid, 'MEMBER')
          )
          and exists (select from pg_roles where rolname = 'resume_privacy_runtime' and not rolcanlogin)
          and not exists (
            select from pg_class
            where oid in ('public.accounts'::regclass, 'public.consent_events'::regclass)
              and pg_has_role(current_user, relowner, 'USAGE')
          )
          and has_table_privilege(current_user, 'public.consent_events', 'SELECT')
          and not has_table_privilege(current_user, 'public.consent_events',
            'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.accounts',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.settings_versions',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.config_publications',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.operator_actions',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.outbox_events',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and has_schema_privilege(current_user, 'privacy_access', 'USAGE')
          and not has_schema_privilege(current_user, 'privacy_access', 'CREATE')
          and has_function_privilege(
            current_user,
            'privacy_access.scope_consent_account(public.governance_environment, text, text, boolean)',
            'EXECUTE'
          )
          and has_function_privilege(
            current_user,
            'privacy_access.active_privacy_snapshot(public.governance_environment, text)',
            'EXECUTE'
          )
          and has_function_privilege(
            current_user,
            'privacy_access.append_consent(public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, text, uuid, text)',
            'EXECUTE'
          )
          as restricted
      `)
      if (!rows[0]?.restricted) throw new Error('Privacy database role unavailable or overprivileged')
    },

    read(actor: PrivacyActor, context: IdentityContext): Promise<PrivacyView> {
      return transact(context, async (tx) => {
        await scope(tx, actor, false)
        const { payload, latest, nowMs } = await load(tx, actor)
        if (!payload) return { status: 'unavailable' as const }
        const policy = projectPrivacy(payload, runtimeContext, nowMs)
        if (!policy) return { status: 'unavailable' as const }
        return {
          status: 'available' as const,
          policy: prunedPolicy(policy),
          consent: effectiveConsent(policy, latest),
        }
      })
    },

    grant(actor: PrivacyActor, input: GrantConsentInput, context: IdentityContext) {
      return append(actor, 'granted', input, context)
    },

    withdraw(actor: PrivacyActor, input: WithdrawConsentInput, context: IdentityContext) {
      return append(actor, 'withdrawn', input, context)
    },

    async admit(actor: PrivacyActor, candidate: unknown, context: IdentityContext): Promise<OptionalAnalyticsAdmission> {
      try {
        return await transact(context, async (tx) => {
          await scope(tx, actor, false)
          const { payload, latest, nowMs } = await load(tx, actor)
          if (!payload) return { admitted: false as const, reason: 'policy_unavailable' as const }
          const policy = projectPrivacy(payload, runtimeContext, nowMs)
          if (!policy) return { admitted: false as const, reason: 'policy_unavailable' as const }
          const state: AdmissionState = {
            policyAvailable: true,
            policyVersion: policy.version,
            latestConsent: admissionConsent(policy, latest),
          }
          return admitOptionalAnalytics(candidate, state)
        })
      } catch (error) {
        return {
          admitted: false,
          reason: error instanceof PrivacyError && error.status === 'access_denied' ? 'access_denied' : 'unavailable',
        }
      }
    },
  }
}
