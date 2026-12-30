import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { Client } from 'pg'
import { sql } from 'drizzle-orm'
import { providerOperationsSchema, type ProviderOperations } from '@resume-studio/config/provider-operations'
import type { DatabaseDeployment } from '@resume-studio/config/deployment'
import * as schema from './schema.ts'

// Topic 7.8 §2 (fixture composition): the verifier holds one short-lived
// connection per command — one waiter per verifier process, no idle session.
// Every command runs in its own READ COMMITTED transaction with fresh
// statement snapshots, and the connection is closed before any provider I/O.
export type VerifierConnection = NodePgDatabase<typeof schema>

export async function openVerifierConnection(settings: DatabaseDeployment, budget: {
  deadlineMs: number
  signal?: AbortSignal
}): Promise<{ db: VerifierConnection; close: () => Promise<void> }> {
  const client = new Client({ connectionString: settings.connectionUrl })
  const remaining = Math.max(0, budget.deadlineMs - Date.now())
  const signal = budget.signal ? AbortSignal.any([budget.signal, AbortSignal.timeout(remaining)]) : AbortSignal.timeout(remaining)
  const opened = client.connect()
  try {
    await Promise.race([opened, new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }))])
  } catch (error) {
    void client.end().catch(() => {})
    throw error
  }
  let closed = false
  return {
    db: drizzle(client, { schema }),
    close: async () => {
      if (closed) return
      closed = true
      try {
        await client.end()
      } catch {
        // Teardown is best effort; a failed end() still destroys the socket on
        // error inside pg, so no idle session survives a failed teardown.
      }
    },
  }
}

export async function verifierTransaction<T>(db: VerifierConnection, budget: {
  deadlineMs: number
  signal?: AbortSignal
}, run: (tx: VerifierConnection) => Promise<T>): Promise<T> {
  const remaining = Math.max(0, budget.deadlineMs - Date.now())
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('statement_timeout', ${String(remaining)}, true),
      set_config('lock_timeout', ${String(remaining)}, true)`)
    const result = await run(tx as unknown as VerifierConnection)
    budget.signal?.throwIfAborted()
    return result
  }, { isolationLevel: 'read committed' })
}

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
  previous_valid_until: Date | string | null
  binding_generation: string | bigint
  publication_id: string
  settings_schema_version: number
  provider_operations: unknown
}

// node-postgres through drizzle returns timestamptz values as strings to
// preserve precision. Normalize either representation to the canonical
// six-fraction UTC instant used across the provider contracts.
const canonicalInstant = (value: Date | string | null): string | null => {
  if (value === null) return null
  let date: Date
  if (value instanceof Date) {
    date = value
  } else {
    // PostgreSQL renders a bare ±HH offset without minutes; ISO-8601 needs
    // the explicit ±HH:MM form for Date parsing.
    const text = value.trim().replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00')
    date = new Date(text)
  }
  if (!Number.isFinite(date.getTime())) throw new Error('Provider verifier scope unavailable')
  return date.toISOString().replace('Z', '000Z')
}

export async function readVerifierScope(db: VerifierConnection): Promise<VerifierScope> {
  const { rows } = await db.execute<CandidateRow>(sql`select * from commerce_access.read_dodo_verifier_candidates()`)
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
      previousValidUntil: canonicalInstant(row.previous_valid_until),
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
export function verifierSigningCandidates(scope: VerifierScope, credentials: {
  resolve(apiRef: string, webhookRef: string): { readonly apiKey: string; readonly webhookSecret: string } | undefined
}) {
  return scope.candidates.flatMap((candidate) => {
    const resolved = credentials.resolve(candidate.apiCredentialRef, candidate.webhookSecretRef)
    if (!resolved) return []
    return [{
      merchantAccountId: candidate.merchantAccountId,
      businessRef: candidate.providerMerchantRef,
      bindingGeneration: candidate.bindingGeneration,
      keyGeneration: candidate.keyGeneration,
      current: { ref: candidate.currentSlotRef, secret: resolved.webhookSecret },
      ...(candidate.previousSlotRef !== null && candidate.previousValidUntil !== null
        ? { previous: { ref: candidate.previousSlotRef, secret: resolved.webhookSecret,
            validUntil: candidate.previousValidUntil } }
        : {}),
    }]
  })
}

export type VerifierEvidenceReceipt = {
  outcome: 'recorded' | 'duplicate' | 'conflict' | 'evidence_only' | 'access_denied' | 'invalid_request' | 'binding_changed'
  eventId: string | null
  conflictId: string | null
  observationId: string | null
}

export async function recordVerifierEvidence(db: VerifierConnection, merchantAccountId: string,
  expectedPublicationId: string, evidence: unknown): Promise<VerifierEvidenceReceipt> {
  const { rows: [receipt] } = await db.execute<VerifierEvidenceReceipt>(sql`
    select outcome, event_id as "eventId", conflict_id as "conflictId", observation_id as "observationId"
    from commerce_access.record_dodo_evidence(
      ${merchantAccountId}::uuid, ${expectedPublicationId}::uuid, ${JSON.stringify(evidence)}::jsonb)`)
  if (!receipt || !['recorded', 'duplicate', 'conflict', 'evidence_only', 'access_denied',
      'invalid_request', 'binding_changed'].includes(receipt.outcome) ||
      (receipt.eventId !== null && typeof receipt.eventId !== 'string') ||
      (receipt.conflictId !== null && typeof receipt.conflictId !== 'string') ||
      (receipt.observationId !== null && typeof receipt.observationId !== 'string') ||
      (['access_denied', 'invalid_request', 'binding_changed'].includes(receipt.outcome) &&
        (receipt.eventId !== null || receipt.conflictId !== null || receipt.observationId !== null))) {
    throw new Error('Provider evidence receipt unavailable')
  }
  return receipt
}

export type VerifierInvocationTarget = {
  kind: 'checkout_prepare' | 'checkout_create' | 'reconcile_checkout' | 'reconcile_receipt' | 'reconcile_observation'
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
