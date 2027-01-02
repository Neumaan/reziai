import { createHash } from 'node:crypto'
import type { VerifierCredentials } from '@resume-studio/config/commerce-deployment'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import { createGovernanceAuthorityConnection } from './governance-connection.ts'
import { sql } from 'drizzle-orm'
import { providerOperationsSchema, type ProviderOperations } from '@resume-studio/config/provider-operations'
import type { DatabaseDeployment } from '@resume-studio/config/deployment'
import * as schema from './schema.ts'

// Topic 7.8 §2 (fixture composition): the verifier holds one short-lived
// connection per command — one waiter per verifier process, no idle session.
// Every command runs in its own READ COMMITTED transaction with fresh
// statement snapshots, and the connection is closed before any provider I/O.
export type VerifierConnection = NodePgDatabase<typeof schema>

// One short-lived backend and one waiter, shared by HTTP, private calls and
// readiness. Reuse the authority connection's remote-FIN and shutdown fences.
export function createVerifierCommands(database: DatabaseDeployment) {
  const authority = createGovernanceAuthorityConnection(database)
  async function run<T>(budget: { deadlineMs: number; signal?: AbortSignal },
    command: (db: VerifierConnection) => Promise<T>) {
    const deadline = Math.min(budget.deadlineMs, Date.now() + database.timeoutMs)
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error('Verifier deadline expired')
    const timeout = AbortSignal.timeout(remaining)
    const signal = budget.signal ? AbortSignal.any([budget.signal, timeout]) : timeout
    const value = await authority.run({ deadline, signal }, async tx => {
      // Leave time for rollback and confirmed transport close. An interrupted
      // backend with no remote FIN takes the authority out of service.
      const available = deadline - Date.now()
      if (available <= 1) throw new Error('Verifier deadline expired')
      const duration = String(Math.max(1, available - Math.min(50, Math.ceil(available / 5))))
      await tx.execute(sql`select set_config('statement_timeout', ${duration}, true),
        set_config('lock_timeout', ${duration}, true)`)
      const result = await command(tx as unknown as VerifierConnection)
      signal.throwIfAborted()
      return result
    })
    signal.throwIfAborted()
    if (Date.now() >= deadline) throw new Error('Verifier deadline expired')
    return value
  }
  return { run, close: authority.close }
}

export type VerifierCommands = ReturnType<typeof createVerifierCommands>

// Topic 7.8 §2.2: the only verifier policy reader is
// read_dodo_verifier_candidates(). The snapshot resolves the provisioned
// scope and the authoritative publication in one statement on the
// short-lived connection, and validates the provider operation slice against
// the same versioned TypeScript contract used by publication.
export type VerifierCandidate = {
  environment: 'test' | 'development'
  deploymentId: string
  merchantAccountId: string
  providerMerchantRef: string
  apiCredentialRef: string
  webhookSecretRef: string
  keyGeneration: string
  currentSlotRef: string
  previousSlotRef: string | null
  previousValidUntil: string | null
  bindingGeneration: string
  publicationId: string
  settingsSchemaVersion: number
  providerOperations: ProviderOperations
}

export type VerifierScope = {
  publicationId: string
  providerOperations: ProviderOperations
  candidates: readonly VerifierCandidate[]
}

type CandidateRow = {
  environment: string
  deployment_id: string
  merchant_account_id: string
  provider_merchant_ref: string
  api_credential_ref: string
  webhook_secret_ref: string
  key_generation: string | bigint
  current_slot_ref: string
  previous_slot_ref: string | null
  previous_cutoff: string | null
  binding_generation: string | bigint
  publication_id: string
  settings_schema_version: number
  provider_operations: unknown
}

export async function readVerifierScope(db: VerifierConnection): Promise<VerifierScope> {
  const { rows } = await db.execute<CandidateRow>(sql`select c.*, to_char(c.previous_valid_until AT TIME ZONE 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as previous_cutoff from commerce_access.read_dodo_verifier_candidates() c`)
  if (rows.length < 1 || rows.length > 8) throw new Error('Provider verifier scope unavailable')
  const publicationId = rows[0].publication_id
  if (typeof publicationId !== 'string' || publicationId.length !== 36) throw new Error('Provider verifier scope unavailable')
  const candidates: VerifierCandidate[] = []
  for (const row of rows) {
    const operations = providerOperationsSchema.safeParse(row.provider_operations)
    if (!operations.success || row.environment !== rows[0].environment || row.deployment_id !== rows[0].deployment_id ||
        row.publication_id !== publicationId || row.settings_schema_version !== 1 ||
        typeof row.merchant_account_id !== 'string' || typeof row.provider_merchant_ref !== 'string' ||
        typeof row.api_credential_ref !== 'string' || typeof row.webhook_secret_ref !== 'string' ||
        typeof row.current_slot_ref !== 'string') {
      throw new Error('Provider verifier scope unavailable')
    }
    candidates.push({
      environment: row.environment as 'test' | 'development',
      deploymentId: row.deployment_id,
      merchantAccountId: row.merchant_account_id,
      providerMerchantRef: row.provider_merchant_ref,
      apiCredentialRef: row.api_credential_ref,
      webhookSecretRef: row.webhook_secret_ref,
      keyGeneration: String(row.key_generation),
      currentSlotRef: row.current_slot_ref,
      previousSlotRef: row.previous_slot_ref,
      previousValidUntil: row.previous_cutoff,
      bindingGeneration: String(row.binding_generation),
      publicationId,
      settingsSchemaVersion: row.settings_schema_version,
      providerOperations: operations.data,
    })
  }
  if (new Set(candidates.map((candidate) => candidate.merchantAccountId)).size !== candidates.length) {
    throw new Error('Provider verifier scope unavailable')
  }
  return { publicationId, providerOperations: candidates[0].providerOperations, candidates }
}

// The candidate set the signed ingress needs: exactly the provisioned
// deployment's candidates with their resolved signing material. Credentials
// are resolved in memory only and never leave the verifier process.
export function verifierSigningCandidates(scope: VerifierScope, credentials: VerifierCredentials) {
  return scope.candidates.map(candidate => {
    const resolved = credentials.resolve(candidate)
    const current = resolved?.slot(candidate.currentSlotRef)
    const previous = candidate.previousSlotRef ? resolved?.slot(candidate.previousSlotRef) : undefined
    if (!current || (candidate.previousSlotRef && (!previous || !candidate.previousValidUntil)) ||
        (previous && Buffer.from(previous.slice(6), 'base64').equals(Buffer.from(current.slice(6), 'base64')))) {
      throw new Error('Incomplete verifier credentials')
    }
    return {
      merchantAccountId: candidate.merchantAccountId,
      businessRef: candidate.providerMerchantRef,
      bindingGeneration: candidate.bindingGeneration,
      keyGeneration: candidate.keyGeneration,
      current: { ref: candidate.currentSlotRef, secret: current },
      ...(candidate.previousSlotRef && candidate.previousValidUntil && previous
        ? { previous: { ref: candidate.previousSlotRef, secret: previous, validUntil: candidate.previousValidUntil } }
        : {}),
    }
  })
}

export type VerifierEvidenceReceipt = {
  outcome: 'recorded' | 'duplicate' | 'conflict' | 'evidence_only' | 'access_denied' | 'invalid_request' | 'binding_changed' | 'binding_conflict'
  eventId: string | null
  conflictId: string | null
  observationId: string | null
}

// Topic 12.3 §5.2 (checkpoint 12.3.2, approved D8): the versioned complete-scope
// digest. Scope version 1 hashes the compact UTF-8 JSON array
// [version, environment, deploymentId, publicationId, settingsSchemaVersion,
// operations, candidates] with the fixed provider-operations order as canonical
// decimal strings and each candidate (sorted by lowercase merchant UUID) as
// [merchantAccountId, providerMerchantRef, apiCredentialRef, webhookSecretRef,
// bindingGeneration, keyGeneration, currentSlotRef, previousSlotRef,
// previousValidUntil] - generations as exact unsigned decimal strings, JSON nulls
// for an absent previous slot/cutoff and the same six-fraction UTC text as
// read_dodo_verifier_candidates. Byte-identical to the SQL producer
// commerce_access.dodo_checkout_scope (sha256 over the compact canonical JSON).
const scopeOperationsOrder: ReadonlyArray<keyof ProviderOperations> = Object.freeze([
  'ingressSourcePerMinute', 'ingressDeploymentPerMinute', 'ingressConcurrent', 'ingressDeadlineMs',
  'providerDeadlineMs', 'providerConnectMs', 'providerAttemptMs', 'providerAttempts',
  'providerStartsPerSecond', 'providerStartsPerMinute', 'providerConcurrent',
] as const)

export function computeVerifierScopeDigest(scope: VerifierScope): string | undefined {
  if (scope.candidates.length < 1 || scope.candidates.length > 8) return undefined
  const candidates = [...scope.candidates]
    .sort((left, right) => left.merchantAccountId < right.merchantAccountId ? -1
      : Number(left.merchantAccountId > right.merchantAccountId))
    .map((candidate) => [
      candidate.merchantAccountId, candidate.providerMerchantRef, candidate.apiCredentialRef,
      candidate.webhookSecretRef, candidate.bindingGeneration, candidate.keyGeneration,
      candidate.currentSlotRef, candidate.previousSlotRef, candidate.previousValidUntil,
    ])
  const operations = scopeOperationsOrder.map((key) => String(scope.providerOperations[key]))
  const digestInput = ['1', scope.candidates[0].environment, scope.candidates[0].deploymentId,
    scope.publicationId, String(scope.candidates[0].settingsSchemaVersion), operations, candidates]
  return createHash('sha256').update(JSON.stringify(digestInput), 'utf8').digest('hex')
}

// Topic 12.3 §5.2: the sole verifier writer for the one-use dispatch request
// evidence. The closed outcome set is
// recorded | invalid_request | access_denied | binding_changed | expired |
// already_recorded; every non-recorded outcome supplies zero send permits.
export type VerifierDispatchRequestReceipt = {
  outcome: 'recorded' | 'invalid_request' | 'access_denied' | 'binding_changed' | 'expired' | 'already_recorded'
}

export async function recordVerifierDispatchRequest(db: VerifierConnection, checkoutId: string,
  request: Record<string, unknown>): Promise<VerifierDispatchRequestReceipt> {
  const { rows } = await db.execute<VerifierDispatchRequestReceipt>(sql`
    select outcome from commerce_access.record_dodo_dispatch_request(
      ${checkoutId}::uuid, ${JSON.stringify(request)}::jsonb)`)
  const receipt = rows[0]
  if (!receipt || !['recorded', 'invalid_request', 'access_denied', 'binding_changed', 'expired',
    'already_recorded'].includes(receipt.outcome)) {
    throw new Error('Provider dispatch request receipt unavailable')
  }
  return receipt
}

export async function recordVerifierEvidence(db: VerifierConnection, merchantAccountId: string,
  expectedPublicationId: string, evidence: unknown): Promise<VerifierEvidenceReceipt> {
  const { rows: [receipt] } = await db.execute<VerifierEvidenceReceipt>(sql`
    select outcome, event_id as "eventId", conflict_id as "conflictId", observation_id as "observationId"
    from commerce_access.record_dodo_evidence(
      ${merchantAccountId}::uuid, ${expectedPublicationId}::uuid, ${JSON.stringify(evidence)}::jsonb)`)
  if (!receipt || !['recorded', 'duplicate', 'conflict', 'evidence_only', 'access_denied',
      'invalid_request', 'binding_changed', 'binding_conflict'].includes(receipt.outcome) ||
      (receipt.eventId !== null && typeof receipt.eventId !== 'string') ||
      (receipt.conflictId !== null && typeof receipt.conflictId !== 'string') ||
      (receipt.observationId !== null && typeof receipt.observationId !== 'string') ||
      (['access_denied', 'invalid_request', 'binding_changed', 'binding_conflict'].includes(receipt.outcome) &&
        (receipt.eventId !== null || receipt.conflictId !== null || receipt.observationId !== null))) {
    throw new Error('Provider evidence receipt unavailable')
  }
  return receipt
}

export type VerifierInvocationTarget = {
  kind: 'checkout_prepare' | 'checkout_create' | 'checkout_send' | 'reconcile_checkout' | 'reconcile_receipt' | 'reconcile_observation'
  merchantAccountId: string
  providerCheckoutRef: string | null
  providerTransactionRef: string | null
  checkoutRequestId: string | null
  routeVersionId: string | null
  catalogPriceId: string | null
  amountMinor: string | null
  currency: string | null
  providerProductRef: string | null
  quoteExpiresAtUtc: string | null
  dispatchUpdatedAtUtc: string | null
  bindingGeneration: string | null
  publicationId: string | null
}

export async function readVerifierInvocationTarget(db: VerifierConnection,
  targetKind: VerifierInvocationTarget['kind'], localId: string): Promise<VerifierInvocationTarget | undefined> {
  const { rows } = await db.execute<VerifierInvocationTarget>(sql`
    select kind, merchant_account_id as "merchantAccountId", provider_checkout_ref as "providerCheckoutRef",
      provider_transaction_ref as "providerTransactionRef", checkout_request_id as "checkoutRequestId",
      route_version_id as "routeVersionId", catalog_price_id as "catalogPriceId",
      amount_minor::text as "amountMinor", currency::text as "currency",
      provider_product_ref as "providerProductRef", quote_expires_at_utc as "quoteExpiresAtUtc",
      dispatch_updated_at_utc as "dispatchUpdatedAtUtc", binding_generation::text as "bindingGeneration",
      publication_id as "publicationId"
    from commerce_access.read_dodo_invocation_target(${targetKind}, ${localId}::uuid)`)
  // A scoped-out target produces no row at all: the caller decides the
  // typed denial. Only a malformed row is a verifier failure.
  if (rows.length === 0) return undefined
  const target = rows[0]
  if (target.kind !== targetKind || typeof target.merchantAccountId !== 'string') {
    throw new Error('Provider verifier target unavailable')
  }
  return target
}
