import { sql } from 'drizzle-orm'
import { commerceCurrency, commerceRouteSchema, publicCommerceRoute } from '@resume-studio/config/commerce-route'
import type { readCommerceCredentials } from '@resume-studio/config/commerce-deployment'
import { canonicalMarketCode } from '@resume-studio/config/eligibility-policy'
import type { RuntimeContext } from '@resume-studio/config/runtime'
import type { connectDatabase } from './client.ts'
import { assertBoundIdentityDeployment, isInfrastructureFailure, ProtectedDomainError, scopeTransaction } from './identity.ts'
import type { Identity, IdentityContext } from './identity.ts'

export { ProtectedDomainError } from './identity.ts'

type Database = Pick<ReturnType<typeof connectDatabase>['db'], 'execute' | 'transaction'>
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]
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

// Topic 12.1 §1.4.10: the commerce store is not an authorization engine. The typed
// outcomes below mirror the SQL entry points exactly; admission authority stays inside
// commerce_access.admit_checkout under the ordered locks. The store only maps SQL
// outcome rows to typed commerce errors (fail-closed on any unknown shape) and buffers
// receipts until the ambient transaction commits.
export type CommerceStatus =
  | 'invalid_request'
  | 'access_denied'
  | 'stale_policy'
  | 'offer_unavailable'
  | 'active_pass'
  | 'pending_checkout'
  | 'conflict'
  | 'authority_unavailable'
  | 'not_found'
  | 'commerce_unavailable'

const admissionStatuses = new Set<CommerceStatus>([
  'invalid_request', 'access_denied', 'stale_policy', 'offer_unavailable',
  'active_pass', 'pending_checkout', 'conflict', 'authority_unavailable', 'not_found',
])
const resolutionStatuses = new Set<CommerceStatus>([
  'invalid_request', 'access_denied', 'offer_unavailable', 'active_pass', 'pending_checkout', 'not_found',
])
const activationStatuses = new Set<CommerceStatus>([
  'invalid_request', 'access_denied', 'conflict', 'authority_unavailable', 'not_found',
])
const transitionStatuses = new Set<CommerceStatus>([
  'invalid_request', 'access_denied', 'conflict', 'authority_unavailable', 'not_found',
])

export class CommerceError extends Error {
  readonly status: CommerceStatus

  constructor(status: CommerceStatus) {
    super(status)
    this.name = 'CommerceError'
    this.status = status
  }
}

export type CommerceActor = IdentityContext & { identity: Identity; accountId: string }

export type OfferQuote = {
  status: 'available'
  priceId: string
  routeVersionId: string
  merchantAccountId: string
  publicationVersion: number
  amountMinor: number
  currency: string
  purchasedTerms: unknown
}

export type PassStatusView =
  | { status: 'effective'; accountId: string; grantId: string; startsAt: string; endsAt: string; purchasedTerms: unknown }
  | { status: 'no_effective_pass' }

export type CheckoutAdmissionReceipt = {
  status: 'admitted'
  checkoutId: string
  accountId: string
  merchantAccountId: string
  expiresAt: string
}

export type PassActivationReceipt = {
  status: 'granted'
  grantId: string
  accountId: string
  startsAt: string
  endsAt: string
}

export type PassTransitionReceipt = {
  status: 'revoked' | 'restored'
  grantId: string
}

type ResolveRow = {
  outcome: string
  price_id: string | null
  route_version_id: string | null
  merchant_account_id: string | null
  publication_version: number | null
  amount_minor: string | null
  currency_code: string | null
  purchased_terms: unknown
}

type AdmissionRow = {
  outcome: string
  checkout_id: string | null
  account_id: string | null
  merchant_account_id: string | null
  expires_at: Date | null
}

type ActivationRow = {
  outcome: string
  grant_id: string | null
  account_id: string | null
  starts_at: Date | null
  ends_at: Date | null
}

type TransitionRow = {
  outcome: string
  grant_id: string | null
}

type EffectiveRow = {
  outcome: string
  account_id: string | null
  grant_id: string | null
  starts_at: Date | null
  ends_at: Date | null
  purchased_terms: unknown
}

const offerIdPattern = /^[a-z0-9][a-z0-9.-]{0,63}$/
const currencyPattern = /^[A-Z]{3}$/
const caseRefPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function parsePurchasedTerms(raw: unknown) {
  // The frozen purchased-terms JSON comes from the immutable catalog_prices row; the store
  // keeps it opaque (the config contract owns the shape) and only asserts it is a present
  // object so a malformed row fails closed instead of passing null upward.
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new CommerceError('commerce_unavailable')
  return raw
}

function iso(value: Date | null, status: CommerceStatus) {
  if (!value || !Number.isFinite(new Date(value).getTime())) throw new CommerceError(status)
  return new Date(value).toISOString()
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

  // The single transaction wrapper for every commerce entry point (Topic 12.1 §1.4.10):
  // statement/lock timeout follow the caller deadline, ProtectedDomainError survives with
  // PG rollback, and any infrastructure failure maps to the typed commerce_unavailable
  // outcome — the F-02 domain-error parity contract (policy.ts discipline).
  function transact<T>(context: IdentityContext, run: (tx: Transaction) => Promise<T>): Promise<T> {
    let preservedError: { error: unknown } | undefined
    return scopeTransaction(db as Parameters<typeof scopeTransaction>[0], context, async (tx) => {
      context.signal.throwIfAborted()
      if (Date.now() >= context.deadline) throw new CommerceError('commerce_unavailable')
      try {
        const result = await run(tx as unknown as Transaction)
        context.signal.throwIfAborted()
        if (Date.now() >= context.deadline) throw new CommerceError('commerce_unavailable')
        return result
      } catch (error) {
        if (error instanceof CommerceError) throw error
        if (!isInfrastructureFailure(error, context) && error instanceof ProtectedDomainError) {
          preservedError = { error }
        }
        throw error
      }
    }).catch((error: unknown) => {
      if (error instanceof CommerceError) throw error
      if (preservedError && error === preservedError.error && !isInfrastructureFailure(error, context)) throw error
      throw new CommerceError('commerce_unavailable')
    })
  }

  return {
    environment,
    issuer,
    deploymentId,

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
            'commerce_access.required_credentials(public.governance_environment, text)', 'EXECUTE')
          and has_function_privilege(current_user,
            'commerce_access.resolve_catalog_price(public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, char, uuid)', 'EXECUTE')
          and has_function_privilege(current_user,
            'commerce_access.admit_checkout(public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, uuid, uuid, uuid, uuid, bigint, char, timestamptz)', 'EXECUTE')
          and has_function_privilege(current_user,
            'commerce_access.effective_pass(public.governance_environment, text, text, text, uuid)', 'EXECUTE')
          and has_function_privilege(current_user,
            'commerce_access.activate_pass(public.governance_environment, uuid)', 'EXECUTE')
          and has_function_privilege(current_user,
            'commerce_access.revoke_pass(public.governance_environment, text, uuid, uuid, uuid, text)', 'EXECUTE')
          and has_function_privilege(current_user,
            'commerce_access.restore_pass(public.governance_environment, text, uuid, uuid, uuid, uuid)', 'EXECUTE')
          and not has_function_privilege(current_user,
            'commerce_access.is_authorized_deployment(public.governance_environment, text)', 'EXECUTE')
          and not has_function_privilege(current_user,
            'commerce_access.activation_settlement(public.governance_environment, uuid)', 'EXECUTE')
          and not has_function_privilege(current_user,
            'commerce_access.activation_controls_allow(public.governance_environment, uuid)', 'EXECUTE') as restricted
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

    // The early-resolution fast path (Topic 12.1 §3 item 6): advisory only — it can reject
    // earlier, never admit. The authoritative checks stay inside admit_checkout.
    resolveCatalogPrice(actor: CommerceActor, context: IdentityContext, request: {
      market: string; sku: string; currency: string
    }): Promise<OfferQuote> {
      if (actor.identity.provider !== 'clerk' || actor.identity.issuer !== issuer) {
        return Promise.reject(new CommerceError('access_denied'))
      }
      if (!canonicalMarketCode.safeParse(request.market).success ||
          !offerIdPattern.test(request.sku) ||
          typeof request.currency !== 'string' || !currencyPattern.test(request.currency)) {
        return Promise.reject(new CommerceError('invalid_request'))
      }
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<ResolveRow>(sql`
          select * from commerce_access.resolve_catalog_price(
            ${binding}, ${actor.identity.subject}, ${request.market}, ${request.sku}, ${request.currency}, ${actor.accountId}::uuid)
        `)
        const row = rows[0]
        if (!row) throw new CommerceError('commerce_unavailable')
        if (resolutionStatuses.has(row.outcome as CommerceStatus)) {
          throw new CommerceError(row.outcome as CommerceStatus)
        }
        if (row.outcome !== 'available' || !row.price_id || !row.route_version_id ||
            !row.merchant_account_id || !row.publication_version || !row.amount_minor ||
            !row.currency_code) {
          throw new CommerceError('commerce_unavailable')
        }
        return {
          status: 'available' as const,
          priceId: row.price_id,
          routeVersionId: row.route_version_id,
          merchantAccountId: row.merchant_account_id,
          publicationVersion: row.publication_version,
          amountMinor: Number(row.amount_minor),
          currency: row.currency_code,
          purchasedTerms: parsePurchasedTerms(row.purchased_terms),
        }
      })
    },

    // Pass-status read (Topic 12.1 §1.4.9): ownership binding is executable inside
    // effective_pass; the store passes the verified claim pair and deployment context.
    effectivePass(actor: CommerceActor, context: IdentityContext): Promise<PassStatusView> {
      if (actor.identity.provider !== 'clerk' || actor.identity.issuer !== issuer) {
        return Promise.reject(new CommerceError('access_denied'))
      }
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<EffectiveRow>(sql`
          select * from commerce_access.effective_pass(
            ${environment}, ${deploymentId}, ${issuer}, ${actor.identity.subject}, ${actor.accountId}::uuid)
        `)
        const row = rows[0]
        if (!row) throw new CommerceError('commerce_unavailable')
        // §1.4.9 denial parity: the ownership-binding denials (unresolved claims,
        // foreign-account, foreign-environment, unapproved deployment) are typed
        // access_denied rejections mapped to HTTP 403 — never a resolved view.
        if (row.outcome === 'access_denied') throw new CommerceError('access_denied')
        if (row.outcome === 'no_effective_pass') return { status: 'no_effective_pass' as const }
        if (row.outcome !== 'effective' || !row.account_id || !row.grant_id ||
            !row.starts_at || !row.ends_at) {
          throw new CommerceError('commerce_unavailable')
        }
        return {
          status: 'effective' as const,
          accountId: row.account_id,
          grantId: row.grant_id,
          startsAt: iso(row.starts_at, 'commerce_unavailable'),
          endsAt: iso(row.ends_at, 'commerce_unavailable'),
          purchasedTerms: parsePurchasedTerms(row.purchased_terms),
        }
      })
    },

    // Checkout admission (Topic 12.1 §1.4.10): admit_checkout runs as the final SQL
    // operation before commit inside the caller's ambient transaction; the receipt is
    // returned only after the transaction commits. Every typed denial aborts the
    // transaction with zero checkout rows.
    admitCheckout(actor: CommerceActor, context: IdentityContext, request: {
      market: string
      offerId: string
      catalogPriceId: string
      requestId: string
      merchantAccountId: string
      quotedAmountMinor: number
      quotedCurrency: string
      quotedExpiresAt: Date
    }): Promise<CheckoutAdmissionReceipt> {
      if (actor.identity.provider !== 'clerk' || actor.identity.issuer !== issuer) {
        return Promise.reject(new CommerceError('access_denied'))
      }
      if (!canonicalMarketCode.safeParse(request.market).success ||
          !offerIdPattern.test(request.offerId) ||
          !Number.isSafeInteger(request.quotedAmountMinor) || request.quotedAmountMinor <= 0 ||
          typeof request.quotedCurrency !== 'string' || !currencyPattern.test(request.quotedCurrency) ||
          !(request.quotedExpiresAt instanceof Date) || !Number.isFinite(request.quotedExpiresAt.getTime())) {
        return Promise.reject(new CommerceError('invalid_request'))
      }
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<AdmissionRow>(sql`
          select * from commerce_access.admit_checkout(
            ${binding}, ${actor.identity.subject},
            ${request.market}, ${request.offerId}, ${actor.accountId}::uuid,
            ${request.catalogPriceId}::uuid, ${request.requestId}::uuid, ${request.merchantAccountId}::uuid,
            ${request.quotedAmountMinor}::bigint, ${request.quotedCurrency}, ${request.quotedExpiresAt})
        `)
        const row = rows[0]
        if (!row) throw new CommerceError('commerce_unavailable')
        // Gate 1 verifier outcomes (stale_policy, acceptance_required, ...) surface as the
        // verifier's own typed outcome (§1.4.10 step 5); deny with zero insert attempts.
        if (admissionStatuses.has(row.outcome as CommerceStatus)) {
          throw new CommerceError(row.outcome as CommerceStatus)
        }
        if (row.outcome !== 'admitted' || !row.checkout_id || !row.account_id ||
            !row.merchant_account_id || !row.expires_at) {
          throw new CommerceError('commerce_unavailable')
        }
        if (row.account_id !== actor.accountId) throw new CommerceError('access_denied')
        return {
          status: 'admitted' as const,
          checkoutId: row.checkout_id,
          accountId: row.account_id,
          merchantAccountId: row.merchant_account_id,
          expiresAt: iso(row.expires_at, 'commerce_unavailable'),
        }
      })
    },

    // Pass activation (Topic 12.1 §3 item 6): the exclusive #2 lock, rechecks and the
    // grant + ledger writes all run inside activate_pass; idempotent on payment_id.
    activatePass(actor: CommerceActor, context: IdentityContext, request: {
      paymentId: string
    }): Promise<PassActivationReceipt> {
      if (actor.identity.provider !== 'clerk' || actor.identity.issuer !== issuer) {
        return Promise.reject(new CommerceError('access_denied'))
      }
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<ActivationRow>(sql`
          select * from commerce_access.activate_pass(${environment}, ${request.paymentId}::uuid)
        `)
        const row = rows[0]
        if (!row) throw new CommerceError('commerce_unavailable')
        if (activationStatuses.has(row.outcome as CommerceStatus)) {
          throw new CommerceError(row.outcome as CommerceStatus)
        }
        if (row.outcome !== 'granted' || !row.grant_id || !row.account_id || !row.starts_at || !row.ends_at) {
          throw new CommerceError('commerce_unavailable')
        }
        if (row.account_id !== actor.accountId) throw new CommerceError('access_denied')
        return {
          status: 'granted' as const,
          grantId: row.grant_id,
          accountId: row.account_id,
          startsAt: iso(row.starts_at, 'commerce_unavailable'),
          endsAt: iso(row.ends_at, 'commerce_unavailable'),
        }
      })
    },

    // Revocation (Topic 12.1 §1.4.6): fail-closed until the Topics 12.5/13.1 authority
    // records exist; every attempt denies with a typed outcome and zero state changes.
    revokePass(actor: CommerceActor, context: IdentityContext, request: {
      paymentId: string; targetGrantId: string; verifiedEventId: string; caseRef: string
    }): Promise<PassTransitionReceipt> {
      if (actor.identity.provider !== 'clerk' || actor.identity.issuer !== issuer) {
        return Promise.reject(new CommerceError('access_denied'))
      }
      if (!caseRefPattern.test(request.caseRef)) {
        return Promise.reject(new CommerceError('invalid_request'))
      }
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<TransitionRow>(sql`
          select * from commerce_access.revoke_pass(
            ${environment}, ${deploymentId}, ${request.paymentId}::uuid, ${request.targetGrantId}::uuid,
            ${request.verifiedEventId}::uuid, ${request.caseRef})
        `)
        const row = rows[0]
        if (!row) throw new CommerceError('commerce_unavailable')
        if (transitionStatuses.has(row.outcome as CommerceStatus)) {
          throw new CommerceError(row.outcome as CommerceStatus)
        }
        if (row.outcome !== 'revoked' || !row.grant_id) {
          throw new CommerceError('commerce_unavailable')
        }
        return { status: 'revoked' as const, grantId: row.grant_id }
      })
    },

    // Restoration (Topic 12.1 §1.4.6): fail-closed until the Topics 12.5/13.1 authority
    // records exist; every attempt denies with a typed outcome and zero state changes.
    restorePass(actor: CommerceActor, context: IdentityContext, request: {
      paymentId: string; grantId: string; revokedEventId: string; resolutionEventId: string
    }): Promise<PassTransitionReceipt> {
      if (actor.identity.provider !== 'clerk' || actor.identity.issuer !== issuer) {
        return Promise.reject(new CommerceError('access_denied'))
      }
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<TransitionRow>(sql`
          select * from commerce_access.restore_pass(
            ${environment}, ${deploymentId}, ${request.paymentId}::uuid, ${request.grantId}::uuid,
            ${request.revokedEventId}::uuid, ${request.resolutionEventId}::uuid)
        `)
        const row = rows[0]
        if (!row) throw new CommerceError('commerce_unavailable')
        if (transitionStatuses.has(row.outcome as CommerceStatus)) {
          throw new CommerceError(row.outcome as CommerceStatus)
        }
        if (row.outcome !== 'restored' || !row.grant_id) {
          throw new CommerceError('commerce_unavailable')
        }
        return { status: 'restored' as const, grantId: row.grant_id }
      })
    },
  }
}

export type CommerceStore = ReturnType<typeof createCommerceStore>
