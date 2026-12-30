import { setTimeout as delay } from 'node:timers/promises'
import type { VerifierCredentials } from '@resume-studio/config/commerce-deployment'
import type { PrivateRequest } from './dodo-private-invocation.ts'
import { jsonObject, parseStrictJson } from './dodo-webhook.ts'
import { readVerifierScope, verifierSigningCandidates, type VerifierCandidate, type VerifierCommands } from './dodo-verifier.ts'

export type DodoProviderTransportRequest = {
  origin: string; method: 'GET' | 'POST'; path: string; idempotencyKey?: string; body?: string
  deadlineMs: number; signal: AbortSignal; connected(): void
}
type Capability = { merchantAccountId: string; businessRef: string; permission: 'checkout' | 'read'; apiKey: string }
export type DodoProviderTransport = (request: DodoProviderTransportRequest, capability: Capability) => Promise<
  | { ok: true; status: number; body: Uint8Array; complete: boolean }
  | { ok: false; reason: 'unavailable' | 'timeout' | 'malformed'; retryAfterMs?: number }
>

// Only the verifier owns this transport. The fixture adapter explicitly signals
// connect and body completion. Its promise settles after cancellation cleanup.
export function createDodoOutbound(options: {
  commands: VerifierCommands; credentials: VerifierCredentials; transport: DodoProviderTransport; providerOrigin: string
}) {
  const businesses = new Map<string, { starts: number[]; active: number }>()
  return (request: PrivateRequest, original: VerifierCandidate) => {
    const start = request.receivedMs ?? Date.now()
    let deadlineMs = Math.min(request.deadlineMs, start + original.providerOperations.providerDeadlineMs)
    return async function send(input: Pick<DodoProviderTransportRequest, 'method' | 'path' | 'body' | 'idempotencyKey'>,
      lastSend = deadlineMs) {
      const permission = input.method === 'POST' ? 'checkout' : 'read'
      if (options.providerOrigin !== 'https://api.dodopayments.test') return
      for (let attempt = 1; attempt <= original.providerOperations.providerAttempts; attempt++) {
        const scope = await options.commands.run({ deadlineMs, signal: request.signal }, readVerifierScope)
        verifierSigningCandidates(scope, options.credentials)
        const limits = scope.providerOperations
        deadlineMs = Math.min(deadlineMs, start + limits.providerDeadlineMs)
        const candidate = scope.candidates.find(c => c.merchantAccountId === original.merchantAccountId)
        if (!candidate || candidate.environment !== original.environment || candidate.deploymentId !== original.deploymentId ||
            candidate.bindingGeneration !== original.bindingGeneration || candidate.apiCredentialRef !== original.apiCredentialRef ||
            candidate.providerMerchantRef !== original.providerMerchantRef || scope.publicationId !== original.publicationId ||
            attempt > limits.providerAttempts) return
        const apiKey = options.credentials.resolve(candidate)?.[permission]
        if (!apiKey) return
        const businessRef = candidate.providerMerchantRef
        const quota = businesses.get(businessRef) ?? { active: 0, starts: [] }
        businesses.set(businessRef, quota)
        const now = performance.now()
        quota.starts = quota.starts.filter(t => now - t < 60_000)
        if (quota.active >= limits.providerConcurrent || quota.starts.length >= limits.providerStartsPerMinute ||
            quota.starts.filter(t => now - t < 1000).length >= limits.providerStartsPerSecond) return
        const sent = Date.now()
        const end = Math.min(deadlineMs, sent + limits.providerAttemptMs)
        if (request.signal?.aborted || sent >= lastSend || end <= sent) return
        const stop = new AbortController()
        const signal = request.signal ? AbortSignal.any([request.signal, stop.signal]) : stop.signal
        const connect = setTimeout(() => stop.abort(), limits.providerConnectMs)
        const attemptTimeout = setTimeout(() => stop.abort(), end - sent)
        let connected = false
        let retry = 0
        quota.active++
        quota.starts.push(now)
        try {
          const response = await options.transport({ ...input, origin: options.providerOrigin, deadlineMs: end, signal,
            connected() {
              if (performance.now() - now >= limits.providerConnectMs) stop.abort()
              clearTimeout(connect)
              connected = true
            },
          }, { permission, apiKey, businessRef, merchantAccountId: candidate.merchantAccountId })
          if (signal.aborted || Date.now() >= end || performance.now() - now >= end - sent) return
          if (response.ok) {
            if (!connected || !response.complete || response.status < 200 || response.status >= 300 ||
                response.body.byteLength > 256 * 1024) return
            const body = parseStrictJson(response.body)
            return jsonObject(body) ? body : undefined
          }
          if (permission !== 'read' || response.reason !== 'unavailable' || !Number.isSafeInteger(response.retryAfterMs) ||
              response.retryAfterMs! < 0 || attempt >= limits.providerAttempts) return
          retry = Math.max(250, response.retryAfterMs!)
        } finally {
          clearTimeout(connect)
          clearTimeout(attemptTimeout)
          quota.active--
        }
        if (Date.now() + retry >= deadlineMs) return
        await delay(retry, undefined, { signal: request.signal })
      }
    }
  }
}
