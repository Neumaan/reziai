import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { connect } from 'node:net'
import { once } from 'node:events'
import type { DodoServiceBinding } from '../src/dodo-service-identity.ts'

const input = createInterface({ input: process.stdin })
const messages = input[Symbol.asyncIterator]()
const report = (status: string, count = 0, exposed = false) =>
  console.log(JSON.stringify({ uid: process.getuid!(), gid: process.getgid!(), pid: process.pid, status, count, exposed }))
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
    let starts = 0
    const verifier = await startDodoVerifier(binding, payload.databaseUrl, payload.endpoint, payload.credentialJson, {
      products: [product], financialProof: [{ businessRef: product.businessRef, comparablePaymentVersion: true,
        taxInclusiveCharge: true, completeCumulativeRefund: true, comparableDisputeTransition: true }],
      providerOrigin: 'https://api.dodopayments.test', returnUrlBase: 'https://checkout.resume-studio.test',
      async transport(request, capability) {
        request.connected()
        const kind = request.method === 'POST' ? 'checkout' : 'read'
        if (capability.permission !== kind || capability.apiKey !== credentials[kind] ||
            capability.businessRef !== product.businessRef || capability.merchantAccountId !== product.merchantAccountId) throw new Error()
        starts++
        if (kind === 'checkout' && JSON.parse(request.body!).metadata.checkout_id === uncertainId) {
          return { ok: false, reason: 'timeout' }
        }
        const body = kind === 'checkout' ? {
          business_id: product.businessRef, id: reference, expires_at: new Date(Date.now() + JSON.parse(request.body!).ttl_minutes * 60_000).toISOString(),
          url: 'https://api.dodopayments.test/checkout/' + reference,
        } : request.path === '/checkouts/' + reference ? {
          checkout_session_id: reference, business_id: product.businessRef, payment_id: payment.payment_id,
        } : request.path === '/payments/' + payment.payment_id ? payment : undefined
        if (!body) throw new Error()
        return { ok: true, status: 200, complete: true, body: Buffer.from(JSON.stringify(body)) }
      },
    })
    try {
      report('listening', verifier.port)
      await messages.next()
    } finally { await verifier.close() }
    report('drained', starts)
    return
  }
  if (Object.keys(payload).sort().join() !== 'admission,binding,context,databaseUrl,role') throw new Error()
  const { startDodoCommerce } = await import('../src/dodo-commerce-runtime.ts')
  const commerce = await startDodoCommerce(binding, payload.databaseUrl, payload.context)
  try {
    if (payload.role === 'dispatch') {
      const result = await commerce.checkout(payload.admission, budget(), async () => true)
      report(result.status, 0, result.checkoutUrl !== undefined)
    } else {
      const pass = await commerce.driver.reconcileObligations(budget(), 10)
      report(pass.handled.find(item => item.obligation.recordId === payload.admission.checkoutId)?.status ?? 'absent')
    }
  } finally { await commerce.close() }
}

main().catch(() => { report('failed'); process.exitCode = 1 }).finally(() => { input.close(); process.stdin.destroy() })
