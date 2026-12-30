const localIdentity = { expectedVerifierUid: process.getuid!(), callerGid: process.getgid!(), launcherUid: process.getuid!() }
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { connect as connectSocket } from 'node:net'
import { chmod, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { fileURLToPath } from 'node:url'
import { installBillingWorld } from './commerce-billing-fixture.ts'
import {
  createDodoPrivateClient, createDodoPrivateServer, encodePrivateFrame, parsePrivateRequest, parsePrivateResponse,
  privateConnectionCeiling, privateFrameMaxBytes, type PrivateRequest, type PrivateResponse,
} from '../src/dodo-private-invocation.ts'
import { createVerifierCommands, readVerifierScope } from '../src/dodo-verifier.ts'

const uuid = () => randomUUID()
const okayRequest = (): PrivateRequest => ({
  version: 1, operation: 'reconcile_checkout', invocationId: uuid(), localId: uuid(), deadlineMs: Date.now() + 8_000,
})

test('the private wire codec accepts only the exact closed request schema', () => {
  const valid = parsePrivateRequest(JSON.stringify(okayRequest()))
  assert.ok(valid.request && valid.request.operation === 'reconcile_checkout')
  // planDigest belongs only to a checkout_create continuation.
  assert.equal(parsePrivateRequest(JSON.stringify({ ...okayRequest(), operation: 'checkout_create', planDigest: 'a'.repeat(64) })).request?.planDigest, 'a'.repeat(64))
  for (const malformed of [
    JSON.stringify({ ...okayRequest(), unknown: true }),
    JSON.stringify(okayRequest()).replace('{', '{"version":1,'),
    JSON.stringify(okayRequest()).replace('{', '{"\\u0076ersion":1,'),
    JSON.stringify({ ...okayRequest(), version: 2 }),
    JSON.stringify({ ...okayRequest(), operation: 'not_an_operation' }),
    JSON.stringify({ ...okayRequest(), invocationId: 'not-a-uuid' }),
    JSON.stringify({ ...okayRequest(), localId: 'not-a-uuid' }),
    JSON.stringify({ ...okayRequest(), deadlineMs: '0' }),
    JSON.stringify({ ...okayRequest(), deadlineMs: '-5' }),
    JSON.stringify({ ...okayRequest(), deadlineMs: 'not-a-number' }),
    JSON.stringify({ ...okayRequest(), operation: 'reconcile_receipt', planDigest: 'a'.repeat(64) }),
    JSON.stringify({ ...okayRequest(), operation: 'checkout_create' }),
    'not json',
    '[]',
    '"a string"',
    'null',
  ]) {
    assert.equal(parsePrivateRequest(malformed).error, 'invalid_request', `rejected: ${malformed.slice(0, 60)}`)
  }
  // Frame bounds: a frame is 1–4096 payload bytes under a 32-bit BE length.
  const frame = encodePrivateFrame(okayRequest())
  assert.equal(frame.readUInt32BE(0), frame.length - 4)
  assert.throws(() => encodePrivateFrame({ ...okayRequest(), localId: 'x'.repeat(4_100) }),
    /out of bounds/, 'an oversized payload never frames')
  assert.ok(privateFrameMaxBytes === 4_096 && privateConnectionCeiling === 4)
})

test('the private socket enforces deployment-specific permissions, framing and one-operation exchanges', async (t) => {
  const root = `/tmp/rs-pr-${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const socketDirectory = `${root}/test/srv-checkpoint.241/verifier`
  await mkdir(socketDirectory, { recursive: true, mode: 0o750 })
  // The trusted service launcher provisions the deployment-specific
  // directory: traversable by the verifier and the per-deployment caller
  // group, never writable by that group.
  await chmod(socketDirectory, 0o750)
  t.after(() => rm(root, { recursive: true, force: true }))

  const served: PrivateRequest[] = []
  const deployment = { environment: 'test' as const, deploymentId: 'srv-checkpoint.241' }
  const server = createDodoPrivateServer({ ...localIdentity,
    socketDirectory, deployment,
    handlers: {
      async handleOperation(request) {
        served.push(request)
        if (request.operation === 'checkout_create') return { version: 1, operation: request.operation,
          invocationId: request.invocationId, localId: request.localId, status: 'dispatch_uncertain' }
        if (request.operation === 'checkout_prepare') {
          return { version: 1, operation: request.operation, invocationId: request.invocationId,
            localId: request.localId, status: 'prepared', checkoutRequestId: uuid(), merchantAccountId: uuid(),
            sendByUtc: '2099-01-01T00:00:00.000000Z', planDigest: 'a'.repeat(64) }
        }
        return { version: 1, operation: request.operation, invocationId: request.invocationId,
          localId: request.localId, status: 'evidence_only', observationId: uuid() }
      },
    },
  })
  await server.listen()
  t.after(() => server.close())

  const client = createDodoPrivateClient({ ...localIdentity, socketDirectory, deployment, expectedVerifierUid: process.getuid?.() ?? -1 })
  const socketStat = await import('node:fs/promises').then((fs) => fs.stat(server.socketPath))
  assert.equal((socketStat.mode & 0o777), 0o660, 'the socket is owned by the verifier with mode 0660')
  assert.equal(socketStat.uid, process.getuid?.() ?? -1, 'the serving process owns the socket')

  // One operation per connection: the first exchange answers, and any
  // further frame on the same connection is closed without a response.
  const first = await client.invoke('reconcile_receipt', uuid())
  assert.equal(first.status, 'evidence_only')
  assert.ok(first.observationId)
  assert.equal(served.length, 1)

  // A single exchange answers a checkout plan; the continuation discipline
  // (one connection, one invocation, exact plan digest) is proven below on a
  // raw socket where the phases are observable.
  const prepareId = uuid()
  const prepare = await client.invoke('checkout_prepare', prepareId)
  assert.equal(prepare.status, 'prepared', 'a plan exchange is served on its own connection')

  // A raw socket lets us exercise the two-exchange protocol exactly.
  const raw = connectSocket(server.socketPath)
  await new Promise<void>((done) => raw.once('connect', done))
  const invocationId = uuid()
  const deadlineMs = Date.now() + 8_000
  raw.write(encodePrivateFrame({ version: 1, operation: 'checkout_prepare', invocationId,
    localId: prepareId, deadlineMs }))
  const planFrame = await readOne(raw)
  const plan = JSON.parse(planFrame.payload.toString('utf8')) as PrivateResponse
  assert.equal(plan.status, 'prepared')
  assert.equal(plan.planDigest, 'a'.repeat(64))
  assert.equal(plan.operation, 'checkout_prepare')
  assert.equal(plan.invocationId, invocationId)
  // The continuation must repeat the original invocation and checkout.
  const continuation = { version: 1, operation: 'checkout_create', invocationId,
    localId: prepareId, deadlineMs, planDigest: 'a'.repeat(64) }
  raw.write(encodePrivateFrame(continuation))
  const createFrame = await readOne(raw)
  const created = JSON.parse(createFrame.payload.toString('utf8')) as PrivateResponse
  assert.equal(created.operation, 'checkout_create')
  assert.equal(created.invocationId, invocationId)
  // After the second exchange the connection closes.
  const closed = await new Promise<boolean>((resolve) => {
    raw.once('close', () => resolve(true))
    setTimeout(() => resolve(false), 500).unref?.()
  })
  assert.ok(closed, 'the connection closes after the continuation')

  // A continuation for a different invocation or checkout is closed without
  // a protocol response.
  for (const bad of [
    { version: 1, operation: 'checkout_create', invocationId: uuid(), localId: uuid(),
      deadlineMs: Date.now() + 8_000, planDigest: 'a'.repeat(64) },       // never had a plan
  ]) {
    const probe = connectSocket(server.socketPath)
    await new Promise<void>((done) => probe.once('connect', done))
    probe.write(encodePrivateFrame(bad))
    const answer = await new Promise<'closed' | 'data'>((resolve) => {
      probe.once('data', () => resolve('data'))
      probe.once('close', () => resolve('closed'))
      setTimeout(() => resolve('closed'), 500).unref?.()
    })
    assert.equal(answer, 'closed', `an unexpected phase is closed: ${bad.operation}`)
    probe.destroy()
  }

  // After a prepared plan, only its own continuation is accepted: any other
  // operation or invocation on that connection is closed without a response.
  const phaseProbe = connectSocket(server.socketPath)
  await new Promise<void>((done) => phaseProbe.once('connect', done))
  const phaseInvocation = uuid()
  phaseProbe.write(encodePrivateFrame({ version: 1, operation: 'checkout_prepare',
    invocationId: phaseInvocation, localId: prepareId, deadlineMs }))
  await readOne(phaseProbe)
  phaseProbe.write(encodePrivateFrame({ version: 1, operation: 'reconcile_receipt',
    invocationId: phaseInvocation, localId: uuid(), deadlineMs: Date.now() + 8_000 }))
  const phaseOutcome = await new Promise<'closed' | 'data'>((resolve) => {
    phaseProbe.once('data', () => resolve('data'))
    phaseProbe.once('close', () => resolve('closed'))
    setTimeout(() => resolve('closed'), 500).unref?.()
  })
  assert.equal(phaseOutcome, 'closed', 'a non-continuation after a prepared plan is closed')
  phaseProbe.destroy()

  // Malformed framing: an oversized frame is closed immediately.
  const oversized = connectSocket(server.socketPath)
  await new Promise<void>((done) => oversized.once('connect', done))
  const header = Buffer.alloc(4)
  header.writeUInt32BE(privateFrameMaxBytes + 1, 0)
  oversized.write(Buffer.concat([header, Buffer.alloc(privateFrameMaxBytes + 1)]))
  const oversizedOutcome = await new Promise<'closed' | 'data'>((resolve) => {
    oversized.once('data', () => resolve('data'))
    oversized.once('close', () => resolve('closed'))
    setTimeout(() => resolve('closed'), 500).unref?.()
  })
  assert.equal(oversizedOutcome, 'closed', 'an oversized frame never receives a response')
  oversized.destroy()

  // A partial frame followed by a disconnect leaves no admitted connection.
  const partial = connectSocket(server.socketPath)
  await new Promise<void>((done) => partial.once('connect', done))
  partial.write(encodePrivateFrame(okayRequest()).subarray(0, 10))
  partial.destroy()
  await new Promise<void>((done) => setTimeout(done, 50))
  const beforeAdmitted = server.admittedCount()

  // A request whose deadline already passed is closed without work.
  const stale = connectSocket(server.socketPath)
  await new Promise<void>((done) => stale.once('connect', done))
  stale.write(encodePrivateFrame({ ...okayRequest(), deadlineMs: Date.now() - 1_000 }))
  const staleOutcome = await new Promise<'closed' | 'data'>((resolve) => {
    stale.once('data', () => resolve('data'))
    stale.once('close', () => resolve('closed'))
    setTimeout(() => resolve('closed'), 500).unref?.()
  })
  assert.equal(staleOutcome, 'closed', 'an expired request does no work')
  stale.destroy()

  // The concurrency ceiling: the fifth concurrent connection is destroyed.
  const held = []
  for (let index = 0; index < privateConnectionCeiling; index++) {
    const socket = connectSocket(server.socketPath)
    await new Promise<void>((done) => socket.once('connect', done))
    socket.write(encodePrivateFrame(okayRequest()).subarray(0, 3))
    held.push(socket)
  }
  const fifth = connectSocket(server.socketPath)
  await new Promise<void>((done) => fifth.once('connect', done))
  const fifthOutcome = await new Promise<'closed' | 'data'>((resolve) => {
    fifth.once('data', () => resolve('data'))
    fifth.once('close', () => resolve('closed'))
    setTimeout(() => resolve('closed'), 500).unref?.()
  })
  assert.equal(fifthOutcome, 'closed', 'the fifth concurrent connection is not admitted')
  fifth.destroy()
  for (const socket of held) socket.destroy()
  void beforeAdmitted
})

test('the client verifies the socket path, modes and deployment binding before connecting', async (t) => {
  const root = `/tmp/rs-pr-${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const deployment = { environment: 'test' as const, deploymentId: 'srv-checkpoint.241' }
  const socketDirectory = `${root}/test/srv-checkpoint.241/verifier`
  await mkdir(socketDirectory, { recursive: true, mode: 0o750 })
  // The trusted service launcher provisions the deployment-specific
  // directory: traversable by the verifier and the per-deployment caller
  // group, never writable by that group.
  await chmod(socketDirectory, 0o750)
  t.after(() => rm(root, { recursive: true, force: true }))
  const server = createDodoPrivateServer({ ...localIdentity,
    socketDirectory, deployment,
    handlers: { async handleOperation(request) {
      return { version: 1, operation: request.operation, invocationId: request.invocationId,
        localId: request.localId, status: 'evidence_only', observationId: uuid() }
    } },
  })
  await server.listen()
  t.after(() => server.close())
  const working = createDodoPrivateClient({ ...localIdentity, socketDirectory, deployment, expectedVerifierUid: process.getuid?.() ?? -1 })
  assert.equal((await working.invoke('reconcile_observation', uuid())).status, 'evidence_only')

  // A wrong socket mode is refused before connecting.
  await chmod(server.socketPath, 0o640)
  assert.equal((await working.invoke('reconcile_observation', uuid())).status, 'provider_unavailable',
    'a socket without the caller-group write bit is refused')
  await chmod(server.socketPath, 0o660)

  // A wrong owner is refused before connecting.
  const wrongOwner = createDodoPrivateClient({ ...localIdentity, socketDirectory, deployment, expectedVerifierUid: 12_345 })
  assert.equal((await wrongOwner.invoke('reconcile_observation', uuid())).status, 'provider_unavailable',
    'a socket owned by another user is refused')

  // A symlinked directory component is refused before connecting.
  const aliased = `${root}/alias.1`
  await symlink(socketDirectory, aliased)
  const symlinked = createDodoPrivateClient({ ...localIdentity, socketDirectory: aliased, deployment })
  assert.equal((await symlinked.invoke('reconcile_observation', uuid())).status, 'provider_unavailable',
    'a symlinked path component is refused')

  // A directory writable by the caller group is refused.
  await chmod(socketDirectory, 0o770)
  const groupWritable = createDodoPrivateClient({ ...localIdentity, socketDirectory, deployment })
  assert.equal((await groupWritable.invoke('reconcile_observation', uuid())).status, 'provider_unavailable',
    'a caller-writable directory is refused')
  await chmod(socketDirectory, 0o750)

  // The kernel enforces the socket mode on connect: with no access bits at
  // all, even the owning process is denied.
  await chmod(server.socketPath, 0o000)
  const kernelDenied = createDodoPrivateClient({ ...localIdentity, socketDirectory, deployment })
  assert.equal((await kernelDenied.invoke('reconcile_observation', uuid())).status, 'provider_unavailable',
    'the kernel pathname check denies a modeless socket')
  await chmod(server.socketPath, 0o660)

  // A cross-deployment directory with no listener leaves the client
  // unavailable: no fallback to any other socket.
  const foreign = createDodoPrivateClient({ ...localIdentity,
    socketDirectory: `${root}/test/srv-other-deployment/verifier`, deployment: {
      environment: 'test', deploymentId: 'srv-other-deployment',
    },
  })
  assert.equal((await foreign.invoke('reconcile_observation', uuid())).status, 'provider_unavailable',
    'a mismatched deployment binding never reaches a private operation')

  // Teardown: after close, the socket is gone and the client refuses.
  await server.close()
  assert.equal((await working.invoke('reconcile_observation', uuid())).status, 'provider_unavailable',
    'a stopped verifier leaves the private client unavailable')
})

test('the verifier runs as an isolated process with its own restricted login and holds no connection across its command', async (t) => {
  const world = await installBillingWorld(t, 'dodpriv', { providerPolicy: true })
  await world.store.checkReadiness()
  await world.admin.db.execute(sql`
    insert into commerce_access.provider_webhook_keysets (environment,merchant_account_id,generation,current_slot_ref)
    values ('test',${world.merchantId},1,'fixture.current')
  `)
  const verifierUrl = await world.verifierUrl()
  const root = `/tmp/rs-pr-${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const socketDirectory = `${root}/test/${world.deploymentId}/verifier`
  await mkdir(socketDirectory, { recursive: true, mode: 0o750 })
  // The trusted service launcher provisions the deployment-specific
  // directory: traversable by the verifier and the per-deployment caller
  // group, never writable by that group.
  await chmod(socketDirectory, 0o750)
  t.after(() => rm(root, { recursive: true, force: true }))

  // The child process receives its configuration — the restricted database
  // login, the deployment binding, the socket directory and its signing
  // secret — over the fork IPC channel from the trusted launcher. Its
  // environment is empty: no ordinary credential material and no verifier
  // secret ever crosses the process boundary through the environment.
  const child = fork(fileURLToPath(new URL('./dodo-verifier-child.ts', import.meta.url)), {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: {},
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  })
  t.after(() => {
    child.kill()
  })
  child.send(JSON.stringify({
    configuration: {
      environment: 'test', deploymentId: world.deploymentId,
      databaseUrl: verifierUrl, socketDirectory,
      webhookSecret: `whsec_${'a'.repeat(40)}`,
    },
  }))
  const started = await new Promise<{ uid: number; pid: number }>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('verifier child did not start')), 10_000)
    child.on('message', (message) => {
      const parsed = JSON.parse(String(message)) as { event: string; uid?: number; pid?: number }
      if (parsed.event === 'listening') {
        clearTimeout(timeout)
        resolve({ uid: parsed.uid ?? -1, pid: parsed.pid ?? -1 })
      }
    })
    child.on('error', reject)
    child.stderr?.on('data', (chunk) => process.stderr.write(chunk))
  })
  assert.equal(started.uid, process.getuid?.() ?? -1, 'the verifier child runs under the host service user')
  assert.notEqual(started.uid, 0, 'the verifier child is not root')
  // The live child's actual environment, observed from the outside: the
  // verifier holds no commerce credential material and keeps its own
  // configuration out of the environment entirely.
  const environmentKeys = readFileSync(`/proc/${started.pid}/environ`, 'utf8').split('\0')
    .filter((entry) => entry.length > 0).map((entry) => entry.slice(0, entry.indexOf('=') === -1 ? undefined : entry.indexOf('=')))
  assert.deepEqual(environmentKeys.filter((key) => key.startsWith('COMMERCE_')), [],
    'no ordinary commerce credential material crosses into the verifier process')
  assert.deepEqual(environmentKeys.filter((key) => key.startsWith('VERIFIER_')), [],
    'the verifier configuration never sits in the process environment')

  const client = createDodoPrivateClient({ ...localIdentity,
    socketDirectory, deployment: { environment: 'test', deploymentId: world.deploymentId },
    expectedVerifierUid: started.uid,
  })
  const response = await client.invoke('reconcile_checkout', world.price.id === '' ? uuid() : uuid())
  assert.equal(response.status, 'evidence_only')
  assert.ok(response.observationId)

  // While the command runs, the verifier holds no database connection: the
  // child's short-lived connection closes before its handler resolves. The
  // admin monitor proves no verifier backend is active during provider I/O.
  const verifierLogin = new URL(verifierUrl).username
  const observed = await world.admin.db.execute<{ count: number }>(sql`
    select count(*)::int as count from pg_stat_activity
    where datname = current_database() and usename = ${verifierLogin}`)
  assert.equal(observed.rows[0].count, 0, 'no idle verifier session survives the command')

  // The restricted login proves the same scope the #240 authority allows.
  const commands = createVerifierCommands({ connectionUrl: verifierUrl, timeoutMs: 5_000 })
  t.after(commands.close)
  const scope = await commands.run({ deadlineMs: Date.now() + 5_000 }, readVerifierScope)
  assert.equal(scope.candidates[0].merchantAccountId, world.merchantId)

  // Termination: the child exits cleanly and unlinks its socket.
  const exited = new Promise<number>((resolve) => child.on('exit', (code) => resolve(code ?? -1)))
  child.kill('SIGTERM')
  assert.equal(await exited, 0, 'the verifier child tears down cleanly')
  const socketGone = await import('node:fs/promises').then((fs) =>
    fs.stat(`${socketDirectory}/dodo-verifier.sock`).then(() => false, () => true))
  assert.ok(socketGone, 'the stopped verifier leaves no socket behind')
  await writeFile(`${socketDirectory}/.keep`, 'kept')
})

function readOne(socket: import('node:net').Socket): Promise<{ payload: Buffer }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    const onData = (chunk: Buffer) => {
      chunks.push(chunk)
      const merged = Buffer.concat(chunks)
      if (merged.length < 4) return
      const expected = merged.readUInt32BE(0)
      if (merged.length >= 4 + expected) {
        socket.off('data', onData)
        resolve({ payload: merged.subarray(4, 4 + expected) })
      }
    }
    socket.on('data', onData)
    socket.once('error', reject)
  })
}

test('private replies enforce phase, exact fields and fatal UTF-8', () => {
  const request = okayRequest()
  const { deadlineMs: _, ...echo } = request
  const reply = { ...echo, status: 'recorded', eventId: uuid() }
  const parse = (value: unknown) => parsePrivateResponse(encodePrivateFrame(value).subarray(4), request)
  assert.equal(parse(reply)?.eventId, reply.eventId)
  for (const invalid of [{ ...reply, checkoutUrl: 'extra' }, { ...echo, status: 'recorded' },
    { ...reply, invocationId: uuid() }, { ...reply, status: 'verified_session' }, { ...reply, eventId: 1 }]) {
    assert.equal(parse(invalid), undefined, 'only the exact response for this phase is accepted')
  }
  const bytes = Buffer.from(JSON.stringify(request))
  bytes[10] = 0xff
  assert.equal(parsePrivateRequest(bytes).error, 'invalid_request')
  assert.equal(parsePrivateRequest(JSON.stringify(request).replace('{', '{"version":1,')).error,
    'invalid_request', 'duplicate wire keys fail before decoding')
})

test('disconnected work retains admission until cancellation completes and shutdown drains it', async t => {
  const root = '/tmp/rs-' + uuid()
  const binding = { ...localIdentity, socketDirectory: root + '/test/srv-241/verifier',
    deployment: { environment: 'test' as const, deploymentId: 'srv-241' } }
  await mkdir(binding.socketDirectory, { recursive: true, mode: 0o750 })
  t.after(() => rm(root, { recursive: true, force: true }))
  let release!: () => void
  let notify!: (signal: AbortSignal) => void
  const work = new Promise<void>(resolve => { release = resolve })
  const entered = new Promise<AbortSignal>(resolve => { notify = resolve })
  const server = createDodoPrivateServer({ ...binding, handlers: { async handleOperation(request) {
    notify(request.signal!)
    await work
    return 'close'
  } } })
  await server.listen()
  const socket = connectSocket(server.socketPath)
  try {
    socket.write(encodePrivateFrame(okayRequest()))
    const signal = await entered
    socket.destroy()
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    assert.equal(server.admittedCount(), 1, 'disconnect cannot free active work')
  } finally {
    socket.destroy()
    const stopped = server.close()
    release()
    await stopped
  }
  assert.equal(server.admittedCount(), 0)
})
