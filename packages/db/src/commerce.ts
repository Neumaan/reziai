import { sql } from 'drizzle-orm'
import { commerceCurrency, commerceRouteSchema, publicCommerceRoute } from '@resume-studio/config/commerce-route'
import type { readCommerceCredentials } from '@resume-studio/config/commerce-deployment'
import { canonicalMarketCode } from '@resume-studio/config/eligibility-policy'
import type { RuntimeContext } from '@resume-studio/config/runtime'
import type { connectDatabase } from './client.ts'
import { assertBoundIdentityDeployment } from './identity.ts'

type Database = Pick<ReturnType<typeof connectDatabase>['db'], 'execute'>
type RouteRow = {
  route: unknown
  publication_version: number
  api_credential_ref: string
  webhook_secret_ref: string
}
type MerchantRow = {
  merchant_id: string
  seller_profile_id: string
  provider: string
  provider_merchant_ref: string
  api_credential_ref: string
  webhook_secret_ref: string
  state: 'active' | 'drain_only'
}

export function createCommerceStore(db: Database, deployment: {
  environment: 'development' | 'test'
  deploymentId: string
  issuer: string
  runtimeContext: RuntimeContext
}, credentials: ReturnType<typeof readCommerceCredentials>) {
  const { environment, deploymentId, issuer, runtimeContext } = deployment
  const identity = assertBoundIdentityDeployment(runtimeContext, environment, issuer, 'Commerce deployment mismatch')
  const binding = sql`${environment}, ${deploymentId}, ${issuer}, ${identity.providerMaxSessionAgeMs}::bigint,
    ${identity.providerActivityQualified}, ${identity.providerTokenLifetimeMs}::bigint`

  function parseRoute(row: RouteRow) {
    const route = commerceRouteSchema.parse(row.route)
    if (!credentials.matches(route.provider, row.api_credential_ref, row.webhook_secret_ref)) {
      throw new Error('Commerce credential binding unavailable')
    }
    return route
  }

  return {
    async checkReadiness() {
      const { rows } = await db.execute<{ restricted: boolean }>(sql`
        select pg_has_role(current_user, 'resume_commerce_runtime', 'USAGE')
          and exists (select from pg_roles where rolname = 'resume_commerce_runtime' and not rolcanlogin and not rolinherit)
          and not exists (
            select from pg_roles where pg_has_role(current_user, oid, 'MEMBER') and
            (rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication or rolname in
              ('resume_governance_runtime', 'resume_governance_bootstrap', 'resume_identity_runtime',
               'resume_privacy_runtime', 'resume_eligibility_runtime', 'resume_policy_runtime'))
          )
          and has_schema_privilege(current_user, 'commerce_access', 'USAGE')
          and not has_schema_privilege(current_user, 'commerce_access', 'CREATE')
          and not exists (
            select from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p', 'v', 'm', 'f')
              and has_table_privilege(current_user, oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          )
          and has_function_privilege(current_user,
            'commerce_access.read_active_routes(public.governance_environment, text, text, bigint, boolean, bigint)', 'EXECUTE')
          and has_function_privilege(current_user,
            'commerce_access.resolve_active_route(public.governance_environment, text, text, bigint, boolean, bigint, text, text)', 'EXECUTE')
          and has_function_privilege(current_user,
            'commerce_access.resolve_originating_merchant(public.governance_environment, uuid)', 'EXECUTE')
          and has_function_privilege(current_user,
            'commerce_access.required_credentials(public.governance_environment, text)', 'EXECUTE') as restricted
      `)
      if (rows[0]?.restricted !== true) throw new Error('Commerce database role unavailable or overprivileged')
      const { rows: required } = await db.execute<Pick<MerchantRow, 'provider' | 'api_credential_ref' | 'webhook_secret_ref'>>(sql`
        select * from commerce_access.required_credentials(${environment}, ${deploymentId})
      `)
      if (required.some((row) => !credentials.matches(row.provider, row.api_credential_ref, row.webhook_secret_ref))) {
        throw new Error('Commerce credential binding unavailable')
      }
    },

    async readPublicRoutes() {
      const { rows } = await db.execute<RouteRow>(sql`select * from commerce_access.read_active_routes(${binding})`)
      if (!rows.length) return { status: 'unavailable' as const }
      return { status: 'available' as const, publicationVersion: rows[0].publication_version,
        routes: rows.map((row) => publicCommerceRoute(parseRoute(row))) }
    },

    async resolveActiveRoute(market: string, currency: string) {
      const { rows } = await db.execute<RouteRow>(sql`
        select * from commerce_access.resolve_active_route(${binding},
          ${canonicalMarketCode.parse(market)}, ${commerceCurrency.parse(currency)})
      `)
      if (rows.length !== 1) return undefined
      return { route: parseRoute(rows[0]), publicationVersion: rows[0].publication_version }
    },

    async resolveOriginatingMerchant(merchantId: string) {
      const { rows } = await db.execute<MerchantRow>(sql`
        select * from commerce_access.resolve_originating_merchant(${environment}, ${merchantId}::uuid)
      `)
      const merchant = rows[0]
      if (merchant && credentials.matches(merchant.provider, merchant.api_credential_ref, merchant.webhook_secret_ref)) return merchant
    },
  }
}
