import { sql } from 'drizzle-orm'
import { providerOperationsSchema } from '@resume-studio/config/provider-operations'
import type { connectDatabase } from './client.ts'

type VerifierConnection = Pick<ReturnType<typeof connectDatabase>['db'], 'execute'>
type VerifierScope = { environment: 'test' | 'development'; deploymentId: string }
type Candidate = {
  environment: string
  deployment_id: string
  merchant_account_id: string
  publication_id: string
  settings_schema_version: number
  provider_operations: unknown
}

// Probe on the actual dedicated login. The composition owns short-lived
// connections and provisioned credentials. This probe creates no connection.
export async function checkDodoVerifierReadiness(db: VerifierConnection, scope: VerifierScope) {
  const { rows: [role] } = await db.execute<{ restricted: boolean }>(sql`
    with permitted(signature) as (values
      ('commerce_access.read_dodo_verifier_candidates()'),
      ('commerce_access.read_dodo_invocation_target(text,uuid)'),
      ('commerce_access.record_dodo_evidence(uuid,uuid,jsonb)'),
      -- Topic 12.3 §5.2 (checkpoint 12.3.2): the one-use dispatch request writer
      -- is the verifier's sole additional grant; the renamed guarded prior
      -- branches stay owner-private behind the SECURITY DEFINER dispatcher.
      ('commerce_access.record_dodo_dispatch_request(uuid,jsonb)')
    )
    select current_user = session_user
      and has_schema_privilege(session_user,'commerce_access','USAGE')
      and not has_schema_privilege(session_user,'commerce_access','CREATE')
      and not exists (select from permitted
        left join pg_proc p on p.oid = to_regprocedure(permitted.signature)
        join pg_namespace n on n.nspname = 'commerce_access'
        where p.oid is null or p.proowner <> n.nspowner or not p.prosecdef
          or p.proconfig is distinct from array['search_path=pg_catalog, pg_temp']
          or has_function_privilege(session_user,p.oid,'EXECUTE') is not true
          or has_function_privilege(session_user,p.oid,'EXECUTE WITH GRANT OPTION') is distinct from false
          or exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
            where acl.privilege_type = 'EXECUTE'
              and acl.grantee not in (p.proowner, to_regrole('resume_provider_verifier')::oid)))
      and not exists (select from pg_proc p
        where p.pronamespace = 'commerce_access'::regnamespace and has_function_privilege(session_user,p.oid,'EXECUTE')
          and p.oid not in (select to_regprocedure(signature) from permitted))
      and not exists (select from pg_namespace n
        where n.nspname <> 'commerce_access' and n.nspname like '%\\_access'
          and has_schema_privilege(session_user,n.oid,'USAGE,CREATE'))
      and not exists (select from pg_class c join pg_namespace n on c.relnamespace = n.oid
        where (n.nspname = 'public' or n.nspname like '%\\_access')
          and c.relkind in ('r','p','v','m','f')
          and (has_table_privilege(session_user,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            or has_any_column_privilege(session_user,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
      as restricted
  `)
  if (role?.restricted !== true) throw new Error('Provider verifier database role unavailable')
  const { rows } = await db.execute<Candidate>(sql`select * from commerce_access.read_dodo_verifier_candidates()`)
  if (rows.length < 1 || rows.length > 8 || new Set(rows.map((row) => row.merchant_account_id)).size !== rows.length ||
      rows.some((row) => row.environment !== scope.environment || row.deployment_id !== scope.deploymentId ||
        row.publication_id !== rows[0].publication_id || row.settings_schema_version !== 1 ||
        !providerOperationsSchema.safeParse(row.provider_operations).success)) {
    throw new Error('Provider verifier scope or policy unavailable')
  }
}
