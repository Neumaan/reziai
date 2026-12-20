import { sql } from 'drizzle-orm'
import type { connectDatabase } from './client.ts'

type Database = ReturnType<typeof connectDatabase>['db']
export type IdentityTransaction = Parameters<Parameters<Database['transaction']>[0]>[0]
export type Identity = { readonly provider: 'clerk'; readonly issuer: string; readonly subject: string }
export type IdentityContext = { readonly deadline: number; readonly signal: AbortSignal }
export type IdentityResult =
  | { status: 'verified'; accountId: string }
  | { status: 'access_denied' | 'setup_required' }

type Row = { outcome: IdentityResult['status']; account_id: string | null }

function fromRow(row: Row | undefined): IdentityResult {
  if (row?.outcome === 'verified' && row.account_id) return { status: 'verified', accountId: row.account_id }
  if (row?.outcome === 'access_denied' || row?.outcome === 'setup_required') return { status: row.outcome }
  throw new Error('Unexpected identity result')
}

export async function scopeTransaction<T>(db: Database, context: IdentityContext, callback: (tx: IdentityTransaction) => Promise<T>) {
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
            where (rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication)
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
