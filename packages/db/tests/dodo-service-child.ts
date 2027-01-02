import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { connect } from 'node:net'
import { once } from 'node:events'
import type { DodoServiceBinding } from '../src/dodo-service-identity.ts'

const input = createInterface({ input: process.stdin })
const messages = input[Symbol.asyncIterator]()
const report = (status: string, details: { port?: number; exposed?: boolean; uncertain?: string;
  counts?: { reads: number; creates: number } } = {}) =>
  console.log(JSON.stringify({ uid: process.getuid!(), gid: process.getgid!(), pid: process.pid, status, ...details }))
const budget = () => ({ deadline: Date.now() + 10_000, signal: AbortSignal.timeout(10_000) })

async function main() {
  const payload = JSON.parse((await messages.next()).value)
  const binding: DodoServiceBinding = payload.binding
  if (process.getuid!() === 0 || process.send || readFileSync('/proc/self/environ').length) throw new Error()
  if (payload.role === 'unrelated') {
    const socket = connect(binding.socketDirectory + '/dodo-verifier.sock')
    try {
      await once(socket, 'connect')
      throw new Error()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EACCES') throw new Error()
      report('denied')
    } finally { socket.destroy() }
    return
  }
  if (payload.role === 'verifier') {
    const { startDodoVerifier } = await import('../src/dodo-verifier-runtime.ts')
    const { product, payment, reference, uncertainId } = payload
    const credentials = JSON.parse(payload.credentialJson)['key.1']
    const counts = { reads: 0, creates: 0 }
    const verifier = await startDodoVerifier(binding, payload.databaseUrl, payload.endpoint, payload.credentialJson, {
      products: [product], financialProof: [{ businessRef: product.businessRef, comparablePaymentVersion: true,
        taxInclusiveCharge: true, completeCumulativeRefund: true, comparableDisputeTransition: true }],
      providerOrigin: 'https://api.dodopayments.test', returnUrlBase: 'https://checkout.resume-studio.test',
      async transport(request, capability) {
        request.connected()
        const kind = request.method === 'POST' ? 'checkout' : 'read'
        if (capability.permission !== kind || capability.apiKey !== credentials[kind] ||
            capability.businessRef !== product.businessRef || capability.merchantAccountId !== product.merchantAccountId) throw new Error()
        const creation = kind === 'checkout' ? JSON.parse(request.body!) : undefined
        if (creation) counts.creates++
        else counts.reads++
        const session = creation ? 'cs_' + creation.metadata.checkout_id : undefined
        const body = creation ? {
          business_id: product.businessRef, id: session, expires_at: new Date(Date.now() + creation.ttl_minutes * 60_000).toISOString(),
          url: 'https://api.dodopayments.test/checkout/' + session,
        } : request.path === '/checkouts/' + reference ? {
          checkout_session_id: reference, business_id: product.businessRef, payment_id: payment.payment_id,
        } : request.path === '/payments/' + payment.payment_id ? payment : undefined
        if (!body) throw new Error()
        if (creation?.metadata.checkout_id === uncertainId) return { ok: false, reason: 'timeout' }
        return { ok: true, status: 200, complete: true, body: Buffer.from(JSON.stringify(body)) }
      },
    })
    try {
      report('listening', { port: verifier.port })
      await messages.next()
    } finally { await verifier.close() }
    report('drained', { counts })
    return
  }
  if (payload.role !== 'commerce' || Object.keys(payload).sort().join() !== 'binding,context,databaseUrl,role') throw new Error()
  const { startDodoCommerce } = await import('../src/dodo-commerce-runtime.ts')
  const commerce = await startDodoCommerce(binding, payload.databaseUrl, payload.context)
  try {
    report('ready')
    for (;;) {
      const next = await messages.next()
      if (next.done) break
      const command = JSON.parse(next.value)
      if (Object.keys(command).sort().join() !== 'actor,admission,identityPolicyVersion,operation,sessionExpiresAtMs,uncertainId') throw new Error()
      if (command.operation === 'dispatch') {
        // Topic 12.3 §1.3 (checkpoint 12.3.2): the request-scoped RS-002 observation
        // surface. The isolated-service fixture supplies affirmative rechecks and the
        // gateway-observed identity-policy version; the SQL boundary compares the
        // version against the authoritative policy under #1.
        const session = { ...budget(), sessionExpiresAtMs: command.sessionExpiresAtMs,
          identityPolicyVersion: command.identityPolicyVersion,
          recheckBeforeStart: async () => ({ status: 'verified' as const }),
          recheckBeforeExposure: async () => ({ status: 'verified' as const }) }
        const result = await commerce.checkout(command.admission, command.actor, session)
        report(result.status, { exposed: result.checkoutUrl !== undefined })
      } else if (command.operation === 'reconcile') {
        const pass = await commerce.driver.reconcileObligations(budget(), 10)
        const status = (id: string) => pass.handled.find(item => item.obligation.recordId === id)?.status ?? 'absent'
        report(status(command.admission.checkoutId), { uncertain: status(command.uncertainId) })
      } else throw new Error()
    }
  } finally { await commerce.close() }
}

main().catch(() => { report('failed'); process.exitCode = 1 }).finally(() => { input.close(); process.stdin.destroy() })
