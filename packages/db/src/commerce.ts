import { sql } from 'drizzle-orm'
import { commerceCurrency, commerceRouteSchema, publicCommerceRoute } from '@resume-studio/config/commerce-route'
import type { readCommerceCredentials } from '@resume-studio/config/commerce-deployment'
import { canonicalMarketCode } from '@resume-studio/config/eligibility-policy'
import type { RuntimeContext } from '@resume-studio/config/runtime'
import type { connectDatabase } from './client.ts'
import { assertBoundIdentityDeployment, isInfrastructureFailure, ProtectedDomainError, scopeTransaction } from './identity.ts'
import type { Identity, IdentityContext } from './identity.ts'

export { ProtectedDomainError } from './identity.ts'

type CommerceDatabase = ReturnType<typeof connectDatabase>['db']
type Transaction = Parameters<Parameters<CommerceDatabase['transaction']>[0]>[0]
type Database = CommerceDatabase | Transaction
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
// outcomes below mirror the SQL entry points exactly (OUTCOME-MATRIX.md, derived from
// migration 0012 plus the 0009 Gate 1 vocabulary surfacing through admit_checkout);
// admission authority stays inside commerce_access.admit_checkout under the ordered
// locks. The store only maps SQL outcome rows to typed commerce errors — every unknown
// outcome, malformed row and unexpected cardinality fails closed — and buffers receipts
// until the store-owned transaction commits.
export type CommerceStatus =
  | 'invalid_request'
  | 'access_denied'
  | 'stale_policy'
  | 'acceptance_required'
  | 'eligibility_required'
  | 'market_unavailable'
  | 'policy_unavailable'
  | 'scope_unavailable'
  | 'scope_mismatch'
  | 'offer_unavailable'
  | 'active_pass'
  | 'pending_checkout'
  | 'conflict'
  | 'authority_unavailable'
  | 'not_found'
  | 'commerce_unavailable'

// SQL-to-domain outcome translation tables (authoritative sources: migration 0012
// resolve_catalog_price / admit_checkout / activate_pass / revoke_pass / restore_pass /
// effective_pass bodies; migration 0009 Gate 1 verifier vocabulary surfacing through
// admit_checkout; policy.ts admissionErrorMap precedent for setup_required and
// unavailable). Exported for the vocabulary-consistency assertion in the store tests.
export const commerceAdmissionErrorMap: Readonly<Record<string, CommerceStatus>> = Object.freeze({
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
  offer_unavailable: 'offer_unavailable',
  active_pass: 'active_pass',
  pending_checkout: 'pending_checkout',
  unavailable: 'commerce_unavailable',
})
const resolutionErrorMap: Readonly<Record<string, CommerceStatus>> = Object.freeze({
  invalid_request: 'invalid_request',
  access_denied: 'access_denied',
  offer_unavailable: 'offer_unavailable',
  active_pass: 'active_pass',
  pending_checkout: 'pending_checkout',
})
const activationErrorMap: Readonly<Record<string, CommerceStatus>> = Object.freeze({
  invalid_request: 'invalid_request',
  access_denied: 'access_denied',
  not_found: 'not_found',
  conflict: 'conflict',
  authority_unavailable: 'authority_unavailable',
  active_pass: 'active_pass',
})
const transitionErrorMap: Readonly<Record<string, CommerceStatus>> = Object.freeze({
  invalid_request: 'invalid_request',
  access_denied: 'access_denied',
  not_found: 'not_found',
  conflict: 'conflict',
  authority_unavailable: 'authority_unavailable',
})

const effectivePassErrorMap = Object.freeze({ access_denied: 'access_denied' } as const)

function hasOutcomePayload(row: Record<string, unknown>): boolean {
  return Object.entries(row).some(([key, value]) => key !== 'outcome' && value != null)
}

function typedDenial(map: Readonly<Record<string, CommerceStatus>>, row: Record<string, unknown> & { outcome: string }) {
  if (!Object.hasOwn(map, row.outcome)) return undefined
  if (hasOutcomePayload(row)) throw new CommerceError('commerce_unavailable')
  return new CommerceError(map[row.outcome])
}

export class CommerceError extends Error {
  readonly status: CommerceStatus

  constructor(status: CommerceStatus) {
    super(status)
    this.name = 'CommerceError'
    this.status = status
  }
}

// The exported commerce transaction boundary (the transactPolicy/transactPrivacy pattern):
// ProtectedDomainError (and caller-recognized domain errors through preserveDomainError)
// survives with PG rollback; any infrastructure failure maps to the typed
// commerce_unavailable outcome — the F-02 domain-error parity contract.
export async function transactCommerce<T>(
  db: Database,
  context: IdentityContext,
  run: (tx: Transaction) => Promise<T>,
  preserveDomainError?: (error: unknown) => boolean,
) {
  // Legacy route reads accept a parent transaction. The six lifecycle methods
  // require the pool so they cannot mistake releasing a savepoint for COMMIT.
  if (!('$client' in db)) throw new CommerceError('commerce_unavailable')
  let preservedError: { error: unknown } | undefined
  try {
    return await scopeTransaction(db, context, async (tx) => {
      context.signal.throwIfAborted()
      if (Date.now() >= context.deadline) throw new CommerceError('commerce_unavailable')
      try {
        const result = await run(tx)
        context.signal.throwIfAborted()
        if (Date.now() >= context.deadline) throw new CommerceError('commerce_unavailable')
        return result
      } catch (error) {
        if (error instanceof CommerceError) throw error
        if (!isInfrastructureFailure(error, context) &&
            (error instanceof ProtectedDomainError || preserveDomainError?.(error) === true)) {
          preservedError = { error }
        }
        throw error
      }
    })
  } catch (error) {
    if (!isInfrastructureFailure(error, context) &&
        (error instanceof CommerceError || (preservedError && error === preservedError.error))) {
      throw error
    }
    throw new CommerceError('commerce_unavailable')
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

export type AccountPassStatusView = PassStatusView & { pendingCheckout: boolean }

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
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

// Malformed caller input must produce invalid_request, never an infrastructure failure:
// PostgreSQL casts (`${value}::uuid`) reject malformed values with 22P02, which the F-02
// boundary would surface as commerce_unavailable. Every UUID-typed request field is
// validated before any SQL runs (the actor's server-established accountId equally).
function requireUuid(value: string, invalid: () => CommerceError): string {
  if (typeof value !== 'string' || !uuidPattern.test(value)) throw invalid()
  return value
}

// Monetary amounts validate for canonical representation, safe conversion and positivity:
// the SQL CHECK (> 0) plus the bigint column mean a value outside the safe-integer range
// cannot be converted without silent truncation or rounding, so it rejects as
// invalid_request instead of being coerced.
function requirePositiveAmountMinor(value: number, invalid: () => CommerceError): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw invalid()
  return value
}

const invalidRequest = () => new CommerceError('invalid_request')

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

function readEffectiveRow(row: EffectiveRow, actor: Pick<CommerceActor, 'accountId'>): PassStatusView {
  const denial = typedDenial(effectivePassErrorMap, row)
  if (denial) throw denial
  if (row.outcome === 'no_effective_pass') {
    if (hasOutcomePayload(row)) throw new CommerceError('commerce_unavailable')
    return { status: 'no_effective_pass' as const }
  }
  if (row.outcome !== 'effective' || row.account_id !== actor.accountId ||
      !row.grant_id || !uuidPattern.test(row.grant_id) ||
      !row.starts_at || !row.ends_at) {
    throw new CommerceError('commerce_unavailable')
  }
  const startsAt = iso(row.starts_at, 'commerce_unavailable')
  const endsAt = iso(row.ends_at, 'commerce_unavailable')
  if (Date.parse(startsAt) >= Date.parse(endsAt)) throw new CommerceError('commerce_unavailable')
  return {
    status: 'effective' as const,
    accountId: row.account_id,
    grantId: row.grant_id,
    startsAt,
    endsAt,
    purchasedTerms: parsePurchasedTerms(row.purchased_terms),
  }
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
  // outcome — the F-02 domain-error parity contract (policy.ts/privacy.ts discipline,
  // including the preserveDomainError hook the policy pool exposes for composition).
  const transact = <T>(ctx: IdentityContext, run: (tx: Transaction) => Promise<T>) =>
    transactCommerce(db, ctx, run)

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
              ('resume_governance_runtime', 'resume_governance_bootstrap', 'resume_governance_publish',
               'resume_governance_authority', 'resume_identity_runtime',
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
            'commerce_access.read_pass_status(public.governance_environment, text, text, text, uuid)', 'EXECUTE')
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
    async resolveCatalogPrice(actor: CommerceActor, context: IdentityContext, request: {
      market: string; sku: string; currency: string
    }): Promise<OfferQuote> {
      if (actor.identity.provider !== 'clerk' || actor.identity.issuer !== issuer) {
        throw new CommerceError('access_denied')
      }
      if (!canonicalMarketCode.safeParse(request.market).success ||
          !offerIdPattern.test(request.sku) ||
          typeof request.currency !== 'string' || !currencyPattern.test(request.currency)) {
        throw new CommerceError('invalid_request')
      }
      requireUuid(actor.accountId, () => new CommerceError('access_denied'))
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<ResolveRow>(sql`
          select * from commerce_access.resolve_catalog_price(
            ${binding}, ${actor.identity.subject}, ${request.market}, ${request.sku}, ${request.currency}, ${actor.accountId}::uuid)
        `)
        if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
        const row = rows[0]
        const denial = typedDenial(resolutionErrorMap, row)
        if (denial) throw denial
        if (row.outcome !== 'available' || !row.price_id || !row.route_version_id ||
            !row.merchant_account_id || !row.publication_version || !row.amount_minor ||
            !row.currency_code) {
          throw new CommerceError('commerce_unavailable')
        }
        const amountMinor = Number(row.amount_minor)
        if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new CommerceError('commerce_unavailable')
        return {
          status: 'available' as const,
          priceId: row.price_id,
          routeVersionId: row.route_version_id,
          merchantAccountId: row.merchant_account_id,
          publicationVersion: row.publication_version,
          amountMinor,
          currency: row.currency_code,
          purchasedTerms: parsePurchasedTerms(row.purchased_terms),
        }
      })
    },

    // Pass-status read (Topic 12.1 §1.4.9): ownership binding is executable inside
    // effective_pass; the store passes the verified claim pair and deployment context.
    async effectivePass(actor: CommerceActor, context: IdentityContext): Promise<PassStatusView> {
      if (actor.identity.provider !== 'clerk' || actor.identity.issuer !== issuer) {
        throw new CommerceError('access_denied')
      }
      requireUuid(actor.accountId, () => new CommerceError('access_denied'))
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<EffectiveRow>(sql`
          select * from commerce_access.effective_pass(
            ${environment}, ${deploymentId}, ${issuer}, ${actor.identity.subject}, ${actor.accountId}::uuid)
        `)
        if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
        const row = rows[0]
        // §1.4.9 denial parity: the ownership-binding denials (unresolved claims,
        // foreign-account, foreign-environment, unapproved deployment) are typed
        // access_denied rejections mapped to HTTP 403 — never a resolved view.
        return readEffectiveRow(row, actor)
      })
    },

    async readPassStatus(actor: CommerceActor, context: IdentityContext): Promise<AccountPassStatusView> {
      if (actor.identity.provider !== 'clerk' || actor.identity.issuer !== issuer) {
        throw new CommerceError('access_denied')
      }
      requireUuid(actor.accountId, () => new CommerceError('access_denied'))
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<EffectiveRow & { pending_checkout: boolean | null }>(sql`
          select * from commerce_access.read_pass_status(
            ${environment}, ${deploymentId}, ${issuer}, ${actor.identity.subject}, ${actor.accountId}::uuid)
        `)
        if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
        const row = rows[0]
        const denial = typedDenial(effectivePassErrorMap, row)
        if (denial) throw denial
        const { pending_checkout, ...coverage } = row
        if (typeof pending_checkout !== 'boolean') throw new CommerceError('commerce_unavailable')
        return { ...readEffectiveRow(coverage, actor), pendingCheckout: pending_checkout }
      })
    },

    // Checkout admission (Topic 12.1 §1.4.10): admit_checkout runs as the final SQL
    // operation before commit inside the store-owned transaction; the receipt is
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
          !offerIdPattern.test(request.offerId)) {
        return Promise.reject(new CommerceError('invalid_request'))
      }
      // Pre-SQL input discipline: malformed UUIDs reject invalid_request before the
      // PostgreSQL casts can fail as infrastructure (22P02); canonical monetary amounts
      // must be safe integers (no silent bigint truncation or rounding).
      try {
        requireUuid(actor.accountId, () => new CommerceError('access_denied'))
        requireUuid(request.catalogPriceId, invalidRequest)
        requireUuid(request.requestId, invalidRequest)
        requireUuid(request.merchantAccountId, invalidRequest)
        requirePositiveAmountMinor(request.quotedAmountMinor, invalidRequest)
      } catch (error) {
        return Promise.reject(error)
      }
      if (typeof request.quotedCurrency !== 'string' || !currencyPattern.test(request.quotedCurrency) ||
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
        if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
        const row = rows[0]
        // Gate 1 verifier outcomes surface verbatim through admit_checkout (0012: the
        // verifier's own typed outcome — acceptance_required, eligibility_required,
        // market_unavailable, policy_unavailable, scope_unavailable, scope_mismatch,
        // stale_policy — with setup_required mapping to access_denied and the SQL's own
        // unavailable mapping to commerce_unavailable, the policy.ts precedent); every
        // typed denial aborts with zero insert attempts and zero receipts.
        const denial = typedDenial(commerceAdmissionErrorMap, row)
        if (denial) throw denial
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
      try {
        requireUuid(actor.accountId, () => new CommerceError('access_denied'))
        requireUuid(request.paymentId, invalidRequest)
      } catch (error) {
        return Promise.reject(error)
      }
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<ActivationRow>(sql`
          select * from commerce_access.activate_pass(${environment}, ${request.paymentId}::uuid)
        `)
        if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
        const row = rows[0]
        // active_pass is an activation outcome (0012): the one-active-pass recheck before
        // the write denies a second concurrent grant with the typed outcome.
        const denial = typedDenial(activationErrorMap, row)
        if (denial) throw denial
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
      try {
        requireUuid(request.paymentId, invalidRequest)
        requireUuid(request.targetGrantId, invalidRequest)
        requireUuid(request.verifiedEventId, invalidRequest)
      } catch (error) {
        return Promise.reject(error)
      }
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<TransitionRow>(sql`
          select * from commerce_access.revoke_pass(
            ${environment}, ${deploymentId}, ${request.paymentId}::uuid, ${request.targetGrantId}::uuid,
            ${request.verifiedEventId}::uuid, ${request.caseRef})
        `)
        if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
        const row = rows[0]
        const denial = typedDenial(transitionErrorMap, row)
        if (denial) throw denial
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
      try {
        requireUuid(request.paymentId, invalidRequest)
        requireUuid(request.grantId, invalidRequest)
        requireUuid(request.revokedEventId, invalidRequest)
        requireUuid(request.resolutionEventId, invalidRequest)
      } catch (error) {
        return Promise.reject(error)
      }
      return transact(context, async (tx) => {
        const { rows } = await tx.execute<TransitionRow>(sql`
          select * from commerce_access.restore_pass(
            ${environment}, ${deploymentId}, ${request.paymentId}::uuid, ${request.grantId}::uuid,
            ${request.revokedEventId}::uuid, ${request.resolutionEventId}::uuid)
        `)
        if (rows.length !== 1) throw new CommerceError('commerce_unavailable')
        const row = rows[0]
        const denial = typedDenial(transitionErrorMap, row)
        if (denial) throw denial
        if (row.outcome !== 'restored' || !row.grant_id) {
          throw new CommerceError('commerce_unavailable')
        }
        return { status: 'restored' as const, grantId: row.grant_id }
      })
    },
  }
}

export type CommerceStore = ReturnType<typeof createCommerceStore>
