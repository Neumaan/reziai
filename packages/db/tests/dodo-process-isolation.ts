// Run only inside an isolated disposable Linux guest with a local SCRAM cluster.
// The fixture launcher is the only privileged process. Never use host accounts.
import { checkDistinctServices } from '../src/dodo-service-identity.ts'
import { verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { chmod, chown, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { sql } from 'drizzle-orm'
import { installBillingWorld } from './commerce-billing-fixture.ts'

test('distinct Linux services exercise real ingress, committed checkout and pool-one reconciliation', { timeout: 300_000 }, async t => {
  assert.equal(process.platform, 'linux')
  assert.equal(process.getuid!(), 0, 'requires the disposable guest launcher')
  process.setgroups!([])
  const children = new Set<ReturnType<typeof spawn>>()
  let socketRoot: string | undefined
  // Stop the ordinary pool and verifier before the database fixture drops
  // their logins, including when a guest assertion fails mid-operation.
  t.after(async () => {
    try {
      await Promise.all([...children].map(async child => {
        if (child.exitCode != null || child.signalCode != null) return
        const exited = once(child, 'exit')
        child.kill('SIGKILL')
        await exited
      }))
    } finally {
      if (socketRoot !== undefined) await rm(socketRoot, { recursive: true, force: true })
    }
  })
  const world = await installBillingWorld(t, 'dodproc', { providerPolicy: true, withoutCredentials: true })
  const buyer = await world.newBuyer('isolated')
  const checkoutId = await world.admit(buyer)
  // Topic 12.3 §3.3 (checkpoint 12.3.2): both quote pins are frozen at admission,
  // so the dispatch windows come from the published 60-minute fixture policy and
  // no expiry is mutated afterwards; the later refusals are the dispatch-state
  // boundaries (prepare refuses any row past not_dispatched).
  const { rows: [row] } = await world.admin.db.execute<{ request_id: string }>(sql`
    select request_id::text as request_id from public.checkouts where id = ${checkoutId}`)
  await world.admin.db.execute(sql`insert into commerce_access.provider_webhook_keysets
    (environment,merchant_account_id,generation,current_slot_ref) values ('test',${world.merchantId},1,'fixture.current')`)
  const uncertainBuyer = await world.newBuyer('uncertain')
  const uncertainId = await world.admit(uncertainBuyer)
  const { rows: [uncertainRow] } = await world.admin.db.execute<{ request_id: string }>(sql`
    select request_id::text as request_id from public.checkouts where id = ${uncertainId}`)
  const { verifierUrl, commerceUrl, context } = await world.isolatedServices()
  const endpoint = new URL(commerceUrl)
  const verifierIdentity = new URL(verifierUrl)
  assert.notEqual(endpoint.username, verifierIdentity.username, 'commerce and verifier use separate restricted logins')
  assert.notEqual(endpoint.password, verifierIdentity.password)
  endpoint.password = ''
  const root = await mkdtemp('/tmp/rs-l-')
  socketRoot = root
  const deployment = { deploymentId: world.deploymentId, environment: 'test' as const }
  const socketDirectory = root + '/test/' + world.deploymentId + '/verifier'
  const binding = { deployment, socketDirectory, expectedVerifierUid: 41001, callerGid: 42002, commerceUid: 41002, launcherUid: 0 }
  checkDistinctServices(binding)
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
  const admission = { checkoutId, checkoutRequestId: row.request_id }
  const uncertainAdmission = { checkoutId: uncertainId, checkoutRequestId: uncertainRow.request_id }
  const identityPolicyVersion = verificationRuntimeFixture('test').policies.identity!.policy.version
  const sessionExpiresAtMs = Date.now() + 10 * 60_000
  const dispatchCommand = (target: { checkoutId: string; checkoutRequestId: string }, operation = 'dispatch') => ({
    operation, admission: target, uncertainId, actor: { identity: buyer.identity, accountId: buyer.account.id },
    identityPolicyVersion, sessionExpiresAtMs,
  })
  function launch(role: 'verifier' | 'commerce' | 'unrelated') {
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
    const input = verifier ? { role, binding, databaseUrl: verifierUrl, endpoint: endpoint.href, credentialJson, product, payment, reference, uncertainId }
      : unrelated ? { role, binding } : { role, binding, databaseUrl: commerceUrl, context }
    child.stdin.on('error', () => {})
    child.stdin.write(JSON.stringify(input) + '\n')
    if (unrelated) child.stdin.end()
    async function receive(expected: string, details: { exposed?: boolean; uncertain?: string;
      counts?: { reads: number; creates: number } } = {}) {
      const line = await messages.next()
      assert.ok(!line.done, 'service closed before ' + expected)
      const reply = JSON.parse(line.value)
      assert.equal(reply.uid, uid)
      assert.equal(reply.gid, gid)
      assert.equal(reply.pid, child.pid)
      t.diagnostic(`${role} pid=${reply.pid} uid=${reply.uid} gid=${reply.gid} ${reply.status}${reply.counts ? ' ' + JSON.stringify(reply.counts) : ''}`)
      assert.equal(reply.status, expected)
      if (details.exposed !== undefined) assert.equal(reply.exposed, details.exposed)
      if (details.uncertain !== undefined) {
        assert.equal(reply.uncertain, details.uncertain, 'the reference-less checkout is denied before provider I/O')
      }
      if (details.counts) assert.deepEqual(reply.counts, details.counts, 'mock reads and creation starts are counted independently')
      return reply.port as number
    }
    return { receive, pid: child.pid!, send(command: object) {
      child.stdin.write(JSON.stringify(command) + '\n')
    }, async stop(code = 0) {
      if (!unrelated) child.stdin.end()
      const [status] = await exited
      assert.equal(status, code)
    } }
  }
  async function checkUnauthorizedCaller() {
    const child = launch('unrelated')
    await child.receive('denied')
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
  await checkUnauthorizedCaller()
  // Keep the ordinary process and its size-one pool alive across both
  // verifier lifetimes. Each operation still gets a fresh bounded budget.
  const commerce = launch('commerce')
  await commerce.receive('ready')
  async function dispatch(expected: string, target = admission) {
    commerce.send(dispatchCommand(target))
    await commerce.receive(expected, { exposed: expected === 'verified_session' })
  }
  async function reconcile(expected: string) {
    commerce.send(dispatchCommand(admission, 'reconcile'))
    await commerce.receive(expected, { uncertain: 'access_denied' })
  }
  await dispatch('verified_session')
  const stored = (await world.admin.db.execute(sql`select provider_checkout_ref from public.checkouts where id = ${checkoutId}`)).rows[0]
  assert.equal(stored.provider_checkout_ref, reference)
  await dispatch('dispatch_uncertain', uncertainAdmission)
  const readUncertain = async () => (await world.admin.db.execute(sql`
    select c.state, d.dispatch_state, d.provider_checkout_ref, d.updated_at::text as dispatch_updated_at
    from public.checkouts c join public.checkout_dispatch_state d on d.checkout_id = c.id
    where c.id = ${uncertainId}`)).rows[0]
  const uncertain = await readUncertain()
  assert.equal(uncertain.state, 'pending')
  assert.equal(uncertain.dispatch_state, 'dispatch_started_uncertain')
  assert.equal(uncertain.provider_checkout_ref, null, 'a lost provider reply leaves no session reference')
  // #242 R3c — the restart occurs at the meaningful recovery boundary: the
  // first reconciliation runs through the ORIGINAL verifier process, its
  // durable evidence is verified before the shutdown, and only then is the
  // original process terminated. The replay and the signed ingress below run
  // against a genuinely distinct restarted process, so recovery can depend
  // only on persisted state — never on in-memory tracking, cached
  // credentials or the original process identity.
  await reconcile('recorded')
  const receipts = async () => (await world.admin.db.execute<{ id: string }>(sql`
    select id from public.webhook_events order by id`)).rows
  const recorded = await receipts()
  assert.equal(recorded.length, 1, 'durable receipt evidence exists before the original process is terminated')
  await service.stop()
  assert.throws(() => process.kill(service.pid, 0), { code: 'ESRCH' }, 'the original verifier has terminated')
  await service.receive('drained', { counts: { reads: 2, creates: 2 } })
  const restarted = launch('verifier')
  const port = await restarted.receive('listening')
  assert.notEqual(restarted.pid, service.pid)
  await checkUnauthorizedCaller()
  await dispatch('checkout_unavailable')
  await reconcile('duplicate')
  assert.deepEqual(await receipts(), recorded, 'the restarted verifier keeps the original receipt identity')
  await dispatch('checkout_unavailable', uncertainAdmission)
  await dispatch('checkout_unavailable', uncertainAdmission)
  assert.deepEqual(await readUncertain(), uncertain,
    'the restarted verifier preserves the reference-less uncertain obligation without replay or exposure')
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
  await restarted.receive('drained', { counts: { reads: 2, creates: 0 } })
  await commerce.stop()
  assert.equal((await world.admin.db.execute(sql`select count(*)::int as n from public.webhook_events`)).rows[0].n, 2)
  await world.worker.processBatch()
  assert.deepEqual(await world.storedCounts(checkoutId, buyer.account.id), { state: 'resolved', payments: 1, grants: 1, ledger: 1 })
  assert.deepEqual(await world.storedCounts(uncertainId, uncertainBuyer.account.id), { state: 'pending', payments: 0, grants: 0, ledger: 0 })
})
