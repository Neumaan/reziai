import assert from 'node:assert/strict'
import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net'
import { test } from 'node:test'
import { createGovernanceAuthorityConnection } from '../src/governance-connection.ts'
import { settings } from './settings.ts'

test('authority acquisition bounds the waiter and closes a stalled database handshake', async (t) => {
  let connected!: () => void
  const accepted = new Promise<void>((resolve) => { connected = resolve })
  const sockets = new Set<Socket>()
  let connections = 0
  const server = createServer((socket) => {
    sockets.add(socket)
    connections += 1
    socket.on('close', () => sockets.delete(socket))
    socket.resume()
    connected()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const authority = createGovernanceAuthorityConnection({
    connectionUrl: `postgresql://fixture@127.0.0.1:${port}/fixture`,
    timeoutMs: 650,
  })
  t.after(async () => {
    await authority.close()
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const probe = assert.rejects(authority.probe(async () => assert.fail('handshake should remain pending')))
  await accepted
  const waiterSignal = new AbortController()
  const rejectedWaiter = assert.rejects(authority.run({
    deadline: Date.now() + 2000, signal: waiterSignal.signal,
  }, async () => assert.fail('cancelled waiter reached SQL')))
  await assert.rejects(authority.probe(async () => assert.fail('authority queue limit exceeded')), /Authority connection busy/)
  waiterSignal.abort()
  await rejectedWaiter
  await probe
  assert.equal(connections, 1)
  await assert.rejects(authority.probe(async () => assert.fail('backend closure is unconfirmed')))
  assert.equal(connections, 1)
})

test('authority teardown stays unavailable until a stalled transport closure is reconciled', async (t) => {
  const target = new URL(settings.connectionUrl)
  const upstream = { host: target.hostname, port: Number(target.port || '5432') }
  const sockets = new Set<Socket>()
  let connections = 0
  let holdClose = true
  let ended!: () => void
  const backendClosed = new Promise<void>((resolve) => { ended = resolve })
  const server = createServer({ allowHalfOpen: true }, (frontend) => {
    connections += 1
    const backend = createConnection(upstream)
    const relay = [frontend, backend]
    for (const socket of relay) {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      socket.on('error', () => { for (const peer of relay) peer.destroy() })
    }
    frontend.pipe(backend)
    backend.pipe(frontend, { end: !holdClose })
    backend.on('end', ended)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  target.hostname = '127.0.0.1'
  target.port = String((server.address() as AddressInfo).port)
  const options = { connectionUrl: target.href, timeoutMs: 600 }
  const authority = createGovernanceAuthorityConnection(options)
  let replacement: typeof authority | undefined
  t.after(async () => {
    await Promise.all([authority.close(), replacement?.close()])
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  assert.equal(await authority.probe(async () => 'done'), 'done')
  await backendClosed
  await assert.rejects(authority.probe(async () => assert.fail('teardown confirmation did not reach the adapter')))
  assert.equal(connections, 1)
  await authority.close()
  holdClose = false
  replacement = createGovernanceAuthorityConnection(options)
  assert.equal(await replacement.probe(async () => 'recovered'), 'recovered')
  assert.equal(connections, 2)
})
