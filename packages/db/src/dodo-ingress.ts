import type { VerifierCredentials } from '@resume-studio/config/commerce-deployment'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { providerOperationCeilings } from '@resume-studio/config/provider-operations'
import { canonicalDodoTime, verifyDodoWebhook } from './dodo-webhook.ts'
import { dodoWebhookEvidence } from './dodo-vocabulary.ts'
import {
  type VerifierCommands, readVerifierScope, recordVerifierEvidence, verifierSigningCandidates,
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
  body: Uint8Array | ((signal: AbortSignal) => Promise<Uint8Array>)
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
  commands: VerifierCommands
  deployment: { environment: 'test' | 'development'; deploymentId: string }
  credentials: VerifierCredentials
  limiter: DodoIngressLimiter
  // D9: the bounded zero-tax verification is fixture-only. A real test
  // composition keeps 'unqualified' until the market tax and frozen-quote
  // contract is separately qualified, so a positive-tax or unqualified capture
  // never reaches a zero-tax settlement.
  chargeTaxSemantics?: 'qualified' | 'unqualified'
  report?: (finding: { event: string; detail: string }) => void
}) {
  const { commands, deployment, credentials, limiter } = options
  const chargeTaxSemantics = options.chargeTaxSemantics ?? 'unqualified'
  const report = options.report ?? (() => {})
  const unavailable = (): DodoIngressResult => ({ status: 503, disposition: 'unavailable' })

  async function handle(delivery: DodoWebhookDelivery): Promise<DodoIngressResult> {
    const startedAt = delivery.now
    // §3.1: validate method and transport budgets before parsing.
    if (delivery.method !== 'POST') return { status: 400, disposition: 'rejected' }
    if (typeof delivery.body !== 'function' && (delivery.body.length < 1 || delivery.body.length > maxBodyBytes)) {
      return { status: 400, disposition: 'rejected' }
    }
    if (delivery.headers.length > maxHeaderFields) return { status: 400, disposition: 'rejected' }
    let headerBytes = 0
    for (const [name, value] of delivery.headers) {
      headerBytes += Buffer.byteLength(name) + Buffer.byteLength(value)
    }
    if (headerBytes > maxHeaderBytes) return { status: 400, disposition: 'rejected' }

    // §2.1: the immutable ingress ceilings are applied before raw body work.
    let deadlineMs = Math.min(delivery.deadlineMs, startedAt + providerOperationCeilings.ingressDeadlineMs)
    const remaining = () => Math.max(0, deadlineMs - Date.now())
    const signal = AbortSignal.any([...(delivery.signal ? [delivery.signal] : []), AbortSignal.timeout(remaining())])
    let release: Awaited<ReturnType<DodoIngressLimiter['reserve']>> | undefined
    try {
      release = await limiter.reserve(delivery.source, deployment.deploymentId, providerOperationCeilings, remaining(), signal)
      const scope = await commands.run({ deadlineMs, signal }, readVerifierScope)
      if (scope.candidates.some(c => c.environment !== deployment.environment || c.deploymentId !== deployment.deploymentId)) {
        return unavailable()
      }
      release.apply(scope.providerOperations)
      deadlineMs = Math.min(deadlineMs, startedAt + scope.providerOperations.ingressDeadlineMs)
      if (!remaining()) return unavailable()
      const active = AbortSignal.any([signal, AbortSignal.timeout(remaining())])
      const signing = verifierSigningCandidates(scope, credentials)
      const body = typeof delivery.body === 'function' ? await delivery.body(active) : delivery.body
      active.throwIfAborted()
      if (!remaining()) return unavailable()
      // Verify the exact raw body. No parsed field selects a key.
      const verified = verifyDodoWebhook(delivery.headers, body, signing, Math.max(delivery.now, Date.now()))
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
      const receipt = await commands.run({ deadlineMs, signal: active }, db =>
        recordVerifierEvidence(db, matched.merchantAccountId, scope.publicationId, mapped.evidence))
      if (receipt.outcome === 'access_denied') return { status: 403, disposition: 'denied' }
      if (receipt.outcome === 'invalid_request') return { status: 400, disposition: 'rejected' }
      if (receipt.outcome === 'binding_changed') {
        // A changed generation or publication pointer is retryable from fresh
        // verification: never acknowledge an uncommitted or stale delivery.
        return unavailable()
      }
      return { status: 200, disposition: 'accepted' }
    } catch (error) {
      if (error instanceof DodoIngressLimited) return { status: 429, retryAfterSeconds: error.retryAfterSeconds, disposition: 'limited' }
      if (error instanceof InvalidStream) return { status: 400, disposition: 'rejected' }
      report({ event: 'provider.ingress.unavailable', detail: 'dependency_unavailable' })
      return unavailable()
    } finally {
      await release?.()
    }
  }

  return { handle, deployment }
}

class InvalidStream extends Error {}

function readBody(request: IncomingMessage, signal: AbortSignal): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    function finish(error?: Error) {
      request.pause()
      request.off('data', data)
      request.off('end', end)
      request.off('error', fail)
      request.off('aborted', fail)
      signal.removeEventListener('abort', abort)
      if (error) reject(error)
      else resolve(Buffer.concat(chunks))
    }
    const fail = () => finish(new InvalidStream())
    const abort = () => finish(new Error('Body deadline'))
    const end = () => request.complete && !request.rawTrailers.length ? finish() : fail()
    function data(chunk: Buffer) {
      size += chunk.length
      if (size > maxBodyBytes) return fail()
      chunks.push(chunk)
    }
    if (signal.aborted) return abort()
    if (request.destroyed || request.aborted) return fail()
    signal.addEventListener('abort', abort, { once: true })
    request.once('error', fail)
    request.once('aborted', fail)
    request.once('end', end)
    request.on('data', data)
    request.resume()
  })
}

export function createDodoWebhookHttpHandler(ingress: DodoWebhookIngress) {
  return (request: IncomingMessage, response: ServerResponse) => {
    const now = Date.now()
    const cancel = new AbortController()
    const abort = () => cancel.abort()
    request.once('error', abort)
    request.once('aborted', abort)
    response.once('close', abort)
    function reply(status: number, retry?: number) {
      if (response.destroyed || response.headersSent) return
      if (!request.readableEnded) response.setHeader('connection', 'close')
      if (retry) response.setHeader('retry-after', retry)
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ status }))
    }
    if (request.url !== '/api/webhooks/dodo' || request.method !== 'POST' ||
        String(request.headers['content-encoding'] ?? 'identity').toLowerCase() !== 'identity' ||
        request.headers.expect !== undefined || request.headers.trailer !== undefined ||
        Number(request.headers['content-length']) > maxBodyBytes || !request.socket.remoteAddress) {
      reply(400)
      return
    }
    request.pause()
    void ingress.handle({
      method: request.method, headers: pairsFromRawHeaders(request.rawHeaders),
      body: signal => readBody(request, signal), source: request.socket.remoteAddress, now,
      deadlineMs: now + providerOperationCeilings.ingressDeadlineMs, signal: cancel.signal,
    }).then(result => reply(result.status, result.retryAfterSeconds), () => reply(503))
  }
}

function pairsFromRawHeaders(raw: string[]): [string, string][] {
  const pairs: [string, string][] = []
  for (let index = 0; index + 1 < raw.length; index += 2) pairs.push([raw[index], raw[index + 1]])
  return pairs
}


export { utc as dodoIngressUtc }
