import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DatabaseDeployment } from '@resume-studio/config/deployment'
import { canonicalDodoTime, verifyDodoWebhook } from './dodo-webhook.ts'
import { dodoWebhookEvidence } from './dodo-vocabulary.ts'
import {
  openVerifierConnection, readVerifierScope, recordVerifierEvidence, verifierSigningCandidates,
} from './dodo-verifier.ts'
import { DodoIngressLimited, type DodoIngressLimiter } from './dodo-ingress-limiter.ts'

// Topic 7.8 §§3.1–3.2: the verifier-only signed ingress. The exact raw body is
// verified before any JSON parsing influence on authority; the candidate set
// is read on one short-lived connection which closes before HMAC work; the
// receipt is committed on its own short-lived connection; and the delivery is
// acknowledged only after the confirmed commit. No synchronous provider call
// is made for a webhook receipt.
export type DodoWebhookDelivery = {
  method: string
  headers: readonly (readonly [string, string])[]
  body: Uint8Array
  source: string
  now: number
  deadlineMs: number
  signal?: AbortSignal
}

export type DodoIngressResult = {
  status: 200 | 400 | 403 | 429 | 503
  retryAfterSeconds?: number
  disposition: 'accepted' | 'ignored' | 'rejected' | 'denied' | 'limited' | 'unavailable'
}

const maxBodyBytes = 256 * 1024
const maxHeaderBytes = 8 * 1024
const maxHeaderFields = 32
const utc = (time: number) => new Date(time).toISOString().replace('Z', '000Z')

export type DodoWebhookIngress = ReturnType<typeof createDodoWebhookIngress>

export function createDodoWebhookIngress(options: {
  database: DatabaseDeployment
  deployment: { environment: 'test' | 'development'; deploymentId: string }
  credentials: { resolve(apiRef: string, webhookRef: string): { readonly apiKey: string; readonly webhookSecret: string } | undefined }
  limiter: DodoIngressLimiter
  // D9: the bounded zero-tax verification is fixture-only. A real test
  // composition keeps 'unqualified' until the market tax and frozen-quote
  // contract is separately qualified, so a positive-tax or unqualified capture
  // never reaches a zero-tax settlement.
  chargeTaxSemantics?: 'qualified' | 'unqualified'
  report?: (finding: { event: string; detail: string }) => void
}) {
  const { database, deployment, credentials, limiter } = options
  const chargeTaxSemantics = options.chargeTaxSemantics ?? 'unqualified'
  const report = options.report ?? (() => {})
  const unavailable = (): DodoIngressResult => ({ status: 503, disposition: 'unavailable' })

  async function handle(delivery: DodoWebhookDelivery): Promise<DodoIngressResult> {
    const startedAt = delivery.now
    // §3.1: validate method and transport budgets before parsing.
    if (delivery.method !== 'POST') return { status: 400, disposition: 'rejected' }
    if (delivery.body.length < 1 || delivery.body.length > maxBodyBytes) {
      return { status: 400, disposition: 'rejected' }
    }
    if (delivery.headers.length > maxHeaderFields) return { status: 400, disposition: 'rejected' }
    let headerBytes = 0
    for (const [name, value] of delivery.headers) {
      headerBytes += Buffer.byteLength(name) + Buffer.byteLength(value)
    }
    if (headerBytes > maxHeaderBytes) return { status: 400, disposition: 'rejected' }

    // §2.1: the immutable ingress ceilings are applied before raw body work.
    const remaining = () => Math.max(0, delivery.deadlineMs - Date.now())
    let release: (() => Promise<void>) | undefined
    try {
      release = await limiter.reserve(delivery.source, deployment.deploymentId, {
        ingressSourcePerMinute: 60,
        ingressDeploymentPerMinute: 120,
        ingressConcurrent: 4,
      }, remaining(), delivery.signal ?? AbortSignal.timeout(remaining()))
    } catch (error) {
      if (error instanceof DodoIngressLimited) {
        return { status: 429, retryAfterSeconds: error.retryAfterSeconds, disposition: 'limited' }
      }
      report({ event: 'provider.ingress.limiter_unavailable', detail: deployment.deploymentId })
      return unavailable()
    }

    try {
      // §3.1: fetch the bounded candidate set before parsing the body, then
      // close the database connection before any HMAC work.
      let scope: Awaited<ReturnType<typeof readVerifierScope>>
      try {
        const connection = await openVerifierConnection(database, {
          deadlineMs: Math.min(delivery.deadlineMs, startedAt + Math.floor(remaining() / 2)),
          signal: delivery.signal,
        })
        try {
          scope = await readVerifierScope(connection.db)
        } finally {
          await connection.close()
        }
      } catch (error) {
        report({ event: 'provider.ingress.scope_unavailable', detail: (error as Error).message })
        return unavailable()
      }

      const signing = verifierSigningCandidates(scope, credentials)
      if (!signing.length) {
        // The provisioned scope exists but the verifier map holds no material
        // for its refs: the verifier is misconfigured, never a signature verdict.
        report({ event: 'provider.inggress.credentials_unavailable', detail: deployment.deploymentId })
        return unavailable()
      }

      // Verify the exact raw body. No parsed field selects a key.
      const verified = verifyDodoWebhook(delivery.headers, delivery.body, signing, delivery.now)
      if (verified.status !== 'verified') {
        if (verified.status === 'invalid_request') return { status: 400, disposition: 'rejected' }
        if (verified.status === 'access_denied') return { status: 403, disposition: 'denied' }
        return unavailable()
      }
      const matched = signing.find((candidate) => candidate.merchantAccountId === verified.delivery.candidate.merchantAccountId)
      if (!matched) return unavailable()

      // §4.2: the verified delivery itself supplies the capture qualification —
      // the signed provider statements about the payment, session and update
      // version, bound to the matched merchant's immutable business reference.
      // The fixture composition carries the bounded D9 zero-tax verification.
      const data = verified.delivery.data
      const version = canonicalDodoTime(data.updated_at)
      const transactionRef = typeof data.payment_id === 'string' ? data.payment_id : undefined
      const checkoutRef = typeof data.checkout_session_id === 'string' ? data.checkout_session_id : undefined
      const mapped = dodoWebhookEvidence(verified.delivery, transactionRef !== undefined && checkoutRef !== undefined && version !== undefined
        ? { transactionRef, checkoutRef, businessRef: matched.businessRef, comparableVersion: version, chargeTaxSemantics }
        : undefined)
      if (mapped.status !== 'ready_to_record') {
        if (mapped.status === 'ignored') {
          report({ event: 'provider.ingress.out_of_scope', detail: verified.delivery.type })
          return { status: 200, disposition: 'ignored' }
        }
        return { status: 400, disposition: 'rejected' }
      }

      // §3.2: record on the verifier's own short-lived connection and
      // acknowledge only after the confirmed commit.
      let receipt: Awaited<ReturnType<typeof recordVerifierEvidence>>
      try {
        const connection = await openVerifierConnection(database, {
          deadlineMs: delivery.deadlineMs, signal: delivery.signal,
        })
        try {
          receipt = await recordVerifierEvidence(connection.db, matched.merchantAccountId,
            scope.publicationId, mapped.evidence)
        } finally {
          await connection.close()
        }
      } catch (error) {
        report({ event: 'provider.ingress.commit_unavailable', detail: (error as Error).message })
        return unavailable()
      }
      if (receipt.outcome === 'access_denied') return { status: 403, disposition: 'denied' }
      if (receipt.outcome === 'invalid_request') return { status: 400, disposition: 'rejected' }
      if (receipt.outcome === 'binding_changed') {
        // A changed generation or publication pointer is retryable from fresh
        // verification: never acknowledge an uncommitted or stale delivery.
        return unavailable()
      }
      return { status: 200, disposition: 'accepted' }
    } finally {
      await release().catch(() => undefined)
    }
  }

  return { handle, deployment }
}

// The node:http adapter for the trusted same-origin ingress: identity content
// encoding, strict UTF-8, bounded header fields and a streamed raw body that
// stops on overflow. The handler never logs bodies, signatures or secrets.
export function createDodoWebhookHttpHandler(ingress: DodoWebhookIngress) {
  return (request: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      const reply = (result: DodoIngressResult) => {
        if (response.headersSent) {
          response.destroy()
          return
        }
        const headers: Record<string, string> = { 'content-type': 'application/json' }
        if (result.retryAfterSeconds !== undefined) headers['retry-after'] = String(result.retryAfterSeconds)
        response.writeHead(result.status, headers)
        response.end(JSON.stringify({ status: result.status }))
      }
      if (request.method !== 'POST' || !/identity/i.test(String(request.headers['content-encoding'] ?? 'identity')) ||
          request.headers.expect !== undefined || request.headers.trailer !== undefined) {
        reply({ status: 400, disposition: 'rejected' })
        return
      }
      // The exact raw header pairs (duplicates preserved verbatim for the
      // verifier) under the §2.1 field and byte ceilings.
      const headerList = pairsFromRawHeaders(request.rawHeaders)
      if (headerList.length > maxHeaderFields) {
        reply({ status: 400, disposition: 'rejected' })
        return
      }
      const body = await new Promise<Uint8Array | 'overflow'>((resolve) => {
        const chunks: Buffer[] = []
        let size = 0
        request.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > maxBodyBytes) {
            request.destroy()
            resolve('overflow')
            return
          }
          chunks.push(chunk)
        })
        request.on('end', () => resolve(Buffer.concat(chunks)))
        request.on('error', () => resolve(Buffer.concat(chunks)))
      })
      if (body === 'overflow') {
        reply({ status: 400, disposition: 'rejected' })
        return
      }
      const deadlineMs = Date.now() + 5_000
      const result = await ingress.handle({
        method: request.method ?? 'GET',
        headers: headerList,
        body,
        source: request.socket.remoteAddress ?? 'unknown',
        now: Date.now(),
        deadlineMs,
      })
      reply(result)
    })().catch(() => {
      if (!response.headersSent) {
        response.writeHead(503, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ status: 503 }))
      } else {
        response.destroy()
      }
    })
  }
}

function pairsFromRawHeaders(raw: string[]): [string, string][] {
  const pairs: [string, string][] = []
  for (let index = 0; index + 1 < raw.length; index += 2) pairs.push([raw[index], raw[index + 1]])
  return pairs
}


export { utc as dodoIngressUtc }
