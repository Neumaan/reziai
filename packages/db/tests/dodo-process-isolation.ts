// Run only inside an isolated disposable Linux guest with a local SCRAM cluster.
// The fixture launcher is the only privileged process. Never use host accounts.
import { checkDistinctServices } from '../src/dodo-service-identity.ts'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { chmod, chown, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { sql } from 'drizzle-orm'
import { installBillingWorld } from './commerce-billing-fixture.ts'

test('distinct Linux services exercise real ingress, committed checkout and pool-one reconciliation', { timeout: 120_000 }, async t => {
  assert.equal(process.platform, 'linux')
  assert.equal(process.getuid!(), 0, 'requires the disposable guest launcher')
  process.setgroups!([])
  const world = await installBillingWorld(t, 'dodproc', { providerPolicy: true, withoutCredentials: true })
  const buyer = await world.newBuyer('isolated')
  const checkoutId = await world.admit(buyer)
  const { rows: [row] } = await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() + interval '2 hours'
    where id = ${checkoutId} returning request_id`)
  await world.admin.db.execute(sql`insert into commerce_access.provider_webhook_keysets
    (environment,merchant_account_id,generation,current_slot_ref) values ('test',${world.merchantId},1,'fixture.current')`)
  const { verifierUrl, commerceUrl, context } = await world.isolatedServices()
  const endpoint = new URL(commerceUrl)
  assert.ok(endpoint.password !== new URL(verifierUrl).password)
  endpoint.password = ''
  const root = await mkdtemp('/tmp/rs-l-')
  const deployment = { deploymentId: world.deploymentId, environment: 'test' as const }
  const socketDirectory = root + '/test/' + world.deploymentId + '/verifier'
  const binding = { deployment, socketDirectory, expectedVerifierUid: 41001, callerGid: 42002, commerceUid: 41002, launcherUid: 0 }
  checkDistinctServices(binding)
  const children = new Set<ReturnType<typeof spawn>>()
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode == null && child.signalCode == null) {
        const exited = once(child, 'exit')
        child.kill('SIGKILL')
        await exited
      }
    }
    await rm(root, { recursive: true, force: true })
  })
  await chmod(root, 0o755)
  await mkdir(socketDirectory, { recursive: true, mode: 0o755 })
  await chown(socketDirectory, binding.expectedVerifierUid, binding.callerGid)
  await chmod(socketDirectory, 0o2750)
  const leaf = socketDirectory + '/dodo-verifier.sock'
  const reference = 'cs_' + checkoutId
  const version = new Date().toISOString()
  const payment = { business_id: world.businessRef, checkout_session_id: reference, payment_id: randomUUID(),
    status: 'succeeded', total_amount: 1000, tax: 0, currency: 'CAD', updated_at: version, created_at: version }
  const key = randomBytes(32)
  const credentialJson = JSON.stringify({ 'key.1': { provider: 'dodo', merchantAccountId: world.merchantId,
    bindingGeneration: '1', webhookRef: 'hook.1', read: 'dodo_test_' + randomBytes(24).toString('hex'),
    checkout: 'dodo_test_' + randomBytes(24).toString('hex'), slots: { 'fixture.current': 'whsec_' + key.toString('base64') } } })
  const product = { businessRef: world.businessRef, merchantAccountId: world.merchantId, routeVersionId: world.routeVersionId,
    catalogPriceId: world.price.id, providerProductRef: 'fixture_price_1', currency: 'CAD', amountMinor: '1000',
    fixedOneTimeCharge: true, discounts: false, addedTax: false, adaptivePricing: false, addOns: false }
  const admission = { checkoutId, checkoutRequestId: row.request_id, merchantAccountId: world.merchantId }
  function launch(role: 'verifier' | 'dispatch' | 'reconcile' | 'unrelated') {
    const verifier = role === 'verifier'
    const unrelated = role === 'unrelated'
    const uid = verifier ? binding.expectedVerifierUid : unrelated ? 41003 : binding.commerceUid
    const gid = verifier ? 42001 : unrelated ? 42003 : binding.callerGid
    const child = spawn(process.execPath, ['tests/dodo-service-child.ts'], {
      uid, gid, env: {}, stdio: ['pipe', 'pipe', 'ignore'], timeout: 60_000,
    })
    children.add(child)
    const exited = once(child, 'exit')
    const messages = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const input = verifier ? { role, binding, databaseUrl: verifierUrl, endpoint: endpoint.href, credentialJson, product, payment, reference }
      : unrelated ? { role, binding } : { role, binding, databaseUrl: commerceUrl, context, admission }
    child.stdin.on('error', () => {})
    child.stdin.write(JSON.stringify(input) + '\n')
    if (!verifier) child.stdin.end()
    async function receive(expected: string) {
      const line = await messages.next()
      assert.ok(!line.done, 'service closed before ' + expected)
      const reply = JSON.parse(line.value)
      assert.equal(reply.uid, uid)
      assert.equal(reply.status, expected)
      return reply.count as number
    }
    return { receive, async stop(code = 0) {
      if (verifier) child.stdin.end()
      const [status] = await exited
      assert.equal(status, code)
    } }
  }
  async function ordinary(role: 'dispatch' | 'reconcile' | 'unrelated', result: string) {
    const child = launch(role)
    await child.receive(result)
    await child.stop()
  }
  await writeFile(leaf, 'stale')
  const refused = launch('verifier')
  await refused.receive('failed')
  await refused.stop(1)
  assert.ok((await lstat(leaf)).isFile())
  await rm(leaf)
  const service = launch('verifier')
  await service.receive('listening')
  const stat = await lstat(leaf)
  assert.ok(stat.isSocket() && stat.uid === 41001 && stat.gid === 42002 && (stat.mode & 0o777) === 0o660)
  await ordinary('unrelated', 'denied')
  await ordinary('dispatch', 'verified_session')
  const stored = (await world.admin.db.execute(sql`select provider_checkout_ref from public.checkouts where id = ${checkoutId}`)).rows[0]
  assert.equal(stored.provider_checkout_ref, reference)
  // #242 R3c — the restart occurs at the meaningful recovery boundary: the
  // first reconciliation runs through the ORIGINAL verifier process, its
  // durable evidence is verified before the shutdown, and only then is the
  // original process terminated. The replay and the signed ingress below run
  // against a genuinely distinct restarted process, so recovery can depend
  // only on persisted state — never on in-memory tracking, cached
  // credentials or the original process identity.
  await world.admin.db.execute(sql`update public.checkouts set expires_at = clock_timestamp() - interval '1 minute' where id = ${checkoutId}`)
  await ordinary('reconcile', 'recorded')
  const recorded = (await world.admin.db.execute<{ n: number }>(sql`select count(*)::int as n from public.webhook_events`)).rows[0]
  assert.equal(recorded.n, 1, 'durable receipt evidence exists before the original process is terminated')
  await service.stop()
  assert.equal(await service.receive('drained'), 3, 'one checkout creation and one authenticated lookup pair')
  const restarted = launch('verifier')
  const port = await restarted.receive('listening')
  await ordinary('dispatch', 'checkout_unavailable')
  await ordinary('reconcile', 'duplicate')
  const body = JSON.stringify({ type: 'payment.succeeded', timestamp: version, business_id: world.businessRef,
    data: { ...payment, payload_type: 'Payment' } })
  const timestamp = Math.floor(Date.now() / 1000)
  const id = randomUUID()
  const signature = createHmac('sha256', key).update(id + '.' + timestamp + '.' + body).digest('base64')
  const response = await fetch('http://127.0.0.1:' + port + '/api/webhooks/dodo', { method: 'POST', body, headers: {
    'webhook-id': id, 'webhook-timestamp': String(timestamp), 'webhook-signature': 'v1,' + signature,
  } })
  assert.equal(response.status, 200)
  await response.text()
  await restarted.stop()
  assert.equal(await restarted.receive('drained'), 2, 'the replayed lookup pair through the restarted process')
  assert.equal((await world.admin.db.execute(sql`select count(*)::int as n from public.webhook_events`)).rows[0].n, 2)
  await world.worker.processBatch()
  assert.deepEqual(await world.storedCounts(checkoutId, buyer.account.id), { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
})
