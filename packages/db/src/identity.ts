import { sql } from 'drizzle-orm'
import type { connectDatabase } from './client.ts'

type Database = ReturnType<typeof connectDatabase>['db']
export type IdentityTransaction = Parameters<Parameters<Database['transaction']>[0]>[0]
export type Identity = { readonly provider: 'clerk'; readonly issuer: string; readonly subject: string }
export type IdentityContext = { readonly deadline: number; readonly signal: AbortSignal }
export type IdentityResult =
  | { status: 'verified'; accountId: string }
  | { status: 'access_denied' | 'setup_required' }

export type BoundIdentityDeployment = {
  environment: string
  issuer: string
  providerMaxSessionAgeMs: number
  providerActivityQualified: boolean
  providerTokenLifetimeMs: number
}

const maxProviderSessionAgeMs = 86_400_000 * 365

/** Validates that capability store deployment metadata carries finite bounded provider constraints. */
export function assertBoundIdentityDeployment(
  runtimeContext: { environment: string; identityDeployment?: BoundIdentityDeployment },
  environment: string,
  issuer: string,
  errorMessage: string,
): BoundIdentityDeployment {
  const identityDeployment = runtimeContext.identityDeployment
  if ((environment !== 'test' && environment !== 'development') ||
      runtimeContext.environment !== environment ||
      !identityDeployment ||
      identityDeployment.environment !== environment ||
      identityDeployment.issuer !== issuer ||
      issuer.trim().length === 0 ||
      !Number.isSafeInteger(identityDeployment.providerMaxSessionAgeMs) ||
      identityDeployment.providerMaxSessionAgeMs <= 0 ||
      identityDeployment.providerMaxSessionAgeMs > maxProviderSessionAgeMs ||
      typeof identityDeployment.providerActivityQualified !== 'boolean' ||
      !Number.isSafeInteger(identityDeployment.providerTokenLifetimeMs) ||
      identityDeployment.providerTokenLifetimeMs < 1000 ||
      identityDeployment.providerTokenLifetimeMs > 300_000) {
    throw new Error(errorMessage)
  }
  return identityDeployment
}

type Row = { outcome: IdentityResult['status']; account_id: string | null }

function fromRow(row: Row | undefined): IdentityResult {
  if (row?.outcome === 'verified' && row.account_id) return { status: 'verified', accountId: row.account_id }
  if (row?.outcome === 'access_denied' || row?.outcome === 'setup_required') return { status: row.outcome }
  throw new Error('Unexpected identity result')
}

export type DomainErrorKind = 'validation' | 'conflict' | 'forbidden' | 'not_found'
export type DomainErrorHttpStatus = 400 | 403 | 404 | 409 | 422

const domainErrorStatuses = new Set<number>([400, 403, 404, 409, 422])
const statusCodePattern = /^[a-z0-9][a-z0-9_-]{0,63}$/

export class ProtectedDomainError extends Error {
  readonly kind: DomainErrorKind
  readonly status: string
  readonly httpStatus: DomainErrorHttpStatus

  constructor(kind: DomainErrorKind, status: string, httpStatus?: DomainErrorHttpStatus) {
    if (!statusCodePattern.test(status)) throw new Error('Invalid domain error status code')
    const resolved = httpStatus ?? (
      kind === 'forbidden' ? 403 : kind === 'not_found' ? 404 : kind === 'conflict' ? 409 : 400
    )
    if (!domainErrorStatuses.has(resolved)) throw new Error('Invalid domain error HTTP status')
    super(status)
    this.name = 'ProtectedDomainError'
    this.kind = kind
    this.status = status
    this.httpStatus = resolved
  }
}

export function isInfrastructureFailure(error: unknown, context: IdentityContext, depth = 0): boolean {
  if (context.signal.aborted || Date.now() >= context.deadline) return true
  if (!error || typeof error !== 'object') return true
  if (error instanceof Error && error.name === 'AbortError') return true
  if ('query' in error && 'params' in error && 'cause' in error) return true
  if ('errno' in error && 'syscall' in error) return true
  const code = (error as { code?: unknown }).code
  const severity = (error as { severity?: unknown }).severity
  if (typeof severity === 'string' && typeof code === 'string') return true
  if (depth < 4 && 'cause' in error && error.cause !== undefined) {
    return isInfrastructureFailure(error.cause, context, depth + 1)
  }
  return false
}

export async function scopeTransaction<T>(db: Pick<Database, 'transaction'>, context: IdentityContext, callback: (tx: IdentityTransaction) => Promise<T>) {
  return db.transaction(async (tx) => {
    context.signal.throwIfAborted()
    const remaining = context.deadline - Date.now()
    if (remaining <= 0) throw new Error('Identity database deadline elapsed')
    await tx.execute(sql`select set_config('statement_timeout', ${String(remaining)}, true),
      set_config('lock_timeout', ${String(remaining)}, true)`)
    const result = await callback(tx)
    context.signal.throwIfAborted()
    return result
  })
}

export function createIdentityStore(db: Database) {
  return {
    async checkReadiness() {
      const { rows } = await db.execute<{ restricted: boolean }>(sql`
        select pg_has_role(current_user, 'resume_identity_runtime', 'USAGE')
          and not exists (
            select from pg_roles
            where (rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication or rolname = 'resume_commerce_runtime')
            and pg_has_role(current_user, oid, 'MEMBER')
          )
          and exists (select from pg_roles where rolname = 'resume_identity_runtime' and not rolcanlogin)
          and not exists (
            select from pg_class where oid in ('public.accounts'::regclass, 'public.auth_identities'::regclass)
            and pg_has_role(current_user, relowner, 'USAGE')
          )
          and not has_table_privilege(current_user, 'public.auth_identities', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_table_privilege(current_user, 'public.accounts', 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          as restricted`)
      if (!rows[0]?.restricted) throw new Error('Identity database role unavailable or overprivileged')
    },
    resolve(identity: Identity, context: IdentityContext) {
      return scopeTransaction(db, context, async (tx) => {
        const result = await tx.execute<Row>(sql`select * from identity_access.resolve_clerk_identity(${identity.issuer}, ${identity.subject})`)
        return fromRow(result.rows[0])
      })
    },
    provision(identity: Identity, context: IdentityContext) {
      return scopeTransaction(db, context, async (tx) => {
        const result = await tx.execute<Row>(sql`select * from identity_access.provision_clerk_identity(${identity.issuer}, ${identity.subject})`)
        return fromRow(result.rows[0])
      })
    },
    withAccount<T>(account: { identity: Identity; accountId: string }, context: IdentityContext,
      callback: (tx: IdentityTransaction) => Promise<T>, lockForWrite: boolean) {
      return scopeTransaction(db, context, async (tx) => {
        const { rows } = await tx.execute<Row>(sql`select * from identity_access.resolve_clerk_identity(
          ${account.identity.issuer}, ${account.identity.subject}, ${lockForWrite})`)
        const current = fromRow(rows[0])
        if (current.status !== 'verified' || current.accountId !== account.accountId) throw new Error('Account scope denied')
        await tx.execute(sql`select set_config('resume_studio.account_id', ${current.accountId}, true)`)
        return callback(tx)
      })
    },
  }
}
