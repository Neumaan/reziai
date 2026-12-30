import { randomUUID } from 'node:crypto'
import { connect as connectSocket, createServer as createNetServer, type Server, type Socket } from 'node:net'
import { chmod, lstat, stat, unlink } from 'node:fs/promises'

// Topic 7.8 §3.5: the private commerce-to-verifier invocation. One operation
// per socket connection, with two request/response exchanges only for a
// checkout plan and its continuation. Strict UTF-8 JSON objects are framed
// by an unsigned 32-bit big-endian payload length, 1–4,096 bytes per frame.
//
// Caller identity is authenticated by the kernel's pathname socket access
// check: the deployment-specific directory is provisioned by the trusted
// launcher (traversable only by the verifier and the per-deployment caller
// group, never writable by that group) and the socket is owned by the
// verifier with mode 0660 and that group. The client verifies the configured
// absolute non-symlink socket path, ownership and modes before connecting;
// request fields never confer caller identity, and there is no abstract
// socket, TCP fallback or public forwarding.
export const privateFrameMaxBytes = 4_096
export const privateHardCeilingMs = 10_000
export const privateConnectionCeiling = 4
const socketFileName = 'dodo-verifier.sock'

export const privateOperations = ['checkout_prepare', 'checkout_create', 'reconcile_checkout',
  'reconcile_receipt', 'reconcile_observation'] as const
export type PrivateOperation = typeof privateOperations[number]

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const digestPattern = /^[0-9a-f]{64}$/

export type PrivateRequest = {
  version: 1
  operation: PrivateOperation
  invocationId: string
  localId: string
  deadlineMs: number
  planDigest?: string
}

export type PrivateResponse = {
  version: 1
  operation: PrivateOperation
  invocationId: string
  localId: string
  status: string
  /** Internal: a prepared plan the server holds for this connection's continuation. Never framed to the caller. */
  held?: unknown
  checkoutRequestId?: string
  merchantAccountId?: string
  planDigest?: string
  sendByUtc?: string
  providerCheckoutRef?: string
  sessionExpiresAtUtc?: string
  checkoutUrl?: string
  eventId?: string
  conflictId?: string
  observationId?: string
}

export function parsePrivateRequest(frame: string): { request: PrivateRequest; error?: undefined } | { request?: undefined; error: 'invalid_request' } {
  let decoded: unknown
  try {
    decoded = JSON.parse(frame)
  } catch {
    return { error: 'invalid_request' }
  }
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) return { error: 'invalid_request' }
  const object = decoded as Record<string, unknown>
  const keys = Object.keys(object)
  const operation = object.operation as PrivateOperation
  if (object.version !== 1 || !privateOperations.includes(operation) ||
      !['operation', 'invocationId', 'localId'].every((key) =>
        typeof object[key] === 'string' && object[key].length > 0 && object[key].length <= 256)) {
    return { error: 'invalid_request' }
  }
  // Duplicate or unknown keys are rejected: exactly the base fields, plus
  // planDigest only on a checkout_create continuation.
  const allowedKeys = new Set(['version', 'operation', 'invocationId', 'localId', 'deadlineMs',
    ...(operation === 'checkout_create' ? ['planDigest'] : [])])
  if (keys.length !== new Set(keys).size || keys.some((key) => !allowedKeys.has(key))) {
    return { error: 'invalid_request' }
  }
  if (operation === 'checkout_create' && !Object.hasOwn(object, 'planDigest')) {
    return { error: 'invalid_request' }
  }
  if (!uuidPattern.test(object.invocationId as string) || !uuidPattern.test(object.localId as string)) {
    return { error: 'invalid_request' }
  }
  // deadlineMs is a positive safe-integer UTC epoch millisecond deadline,
  // carried as a canonical JSON number.
  if (typeof object.deadlineMs !== 'number' || !Number.isSafeInteger(object.deadlineMs) ||
      object.deadlineMs <= 0) {
    return { error: 'invalid_request' }
  }
  const deadlineMs = object.deadlineMs
  const request: PrivateRequest = {
    version: 1, operation,
    invocationId: object.invocationId as string, localId: object.localId as string, deadlineMs,
  }
  if (Object.hasOwn(object, 'planDigest')) {
    if (typeof object.planDigest !== 'string' || !digestPattern.test(object.planDigest)) {
      return { error: 'invalid_request' }
    }
    request.planDigest = object.planDigest
  }
  return { request }
}

export function encodePrivateFrame(value: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(value), 'utf8')
  if (payload.length < 1 || payload.length > privateFrameMaxBytes) {
    throw new Error('Private frame out of bounds')
  }
  const header = Buffer.alloc(4)
  header.writeUInt32BE(payload.length, 0)
  return Buffer.concat([header, payload])
}

type Frame = { payload: Buffer } | 'closed' | 'oversized' | 'malformed' | 'timeout'

function readFrame(socket: Socket): Promise<Frame> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let expected = 0
    let settled = false
    const finish = (value: Frame) => {
      if (settled) return
      settled = true
      cleanup()
      if (value !== 'timeout') socket.destroy()
      resolve(value)
    }
    const cleanup = () => {
      socket.off('data', onData)
      socket.off('close', onClose)
      socket.off('error', onClose)
      socket.off('timeout', onTimeout)
    }
    const onData = (chunk: Buffer) => {
      chunks.push(chunk)
      size += chunk.length
      if (size > 4 + privateFrameMaxBytes) return finish('oversized')
      const merged = Buffer.concat(chunks)
      if (expected === 0) {
        if (merged.length < 4) return
        expected = merged.readUInt32BE(0)
        if (expected < 1 || expected > privateFrameMaxBytes) return finish('oversized')
      }
      if (size === 4 + expected) {
        const payload = merged.subarray(4)
        settled = true
        cleanup()
        resolve({ payload })
      } else if (size > 4 + expected) {
        finish('malformed')
      }
    }
    const onClose = () => finish('closed')
    const onTimeout = () => finish('timeout')
    socket.on('data', onData)
    socket.once('close', onClose)
    socket.once('error', onClose)
    socket.once('timeout', onTimeout)
  })
}

// The caller-side client. The socket directory is deployment-specific; the
// client verifies the absolute non-symlink path, the socket's ownership and
// its 0660 mode before connecting, and refuses a mismatched deployment
// binding instead of falling back to any other socket.
export function createDodoPrivateClient(options: {
  socketDirectory: string
  deployment: { environment: 'test' | 'development'; deploymentId: string }
  expectedVerifierUid?: number
  remainingBudgetMs?: () => number
}) {
  const socketPath = `${options.socketDirectory.replace(/\/+$/, '')}/${socketFileName}`
  const refused = 'provider_unavailable'

  async function verifySocketPath(): Promise<boolean> {
    if (!socketPath.startsWith('/')) return false
    const segments = socketPath.slice(1).split('/')
    let walked = ''
    for (const [index, segment] of segments.slice(0, -1).entries()) {
      walked += `/${segment}`
      try {
        const entry = await lstat(walked)
        if (entry.isSymbolicLink() || !entry.isDirectory()) return false
        // The deployment-specific socket directory is never writable by the
        // caller group; system ancestors rely on their own protections.
        if (index === segments.length - 2 && (entry.mode & 0o022) !== 0) return false
      } catch {
        return false
      }
    }
    try {
      const socket = await stat(socketPath)
      if (!socket.isSocket() || (socket.mode & 0o777) !== 0o660) return false
      if (options.expectedVerifierUid !== undefined && socket.uid !== options.expectedVerifierUid) return false
    } catch {
      return false
    }
    return true
  }

  async function openSocket(): Promise<Socket | undefined> {
    const socket = connectSocket(socketPath)
    socket.setTimeout(privateHardCeilingMs)
    const connected = await new Promise<boolean>((resolve) => {
      socket.once('connect', () => resolve(true))
      socket.once('error', () => resolve(false))
      const timer = setTimeout(() => resolve(false), privateHardCeilingMs)
      timer.unref?.()
    })
    if (!connected) {
      socket.destroy()
      return undefined
    }
    return socket
  }

  async function exchange(socket: Socket, request: PrivateRequest): Promise<PrivateResponse | undefined> {
    socket.write(encodePrivateFrame(request))
    const frame = await readFrame(socket)
    if (typeof frame === 'object') {
      let decoded: unknown
      try {
        decoded = JSON.parse(frame.payload.toString('utf8'))
      } catch {
        return undefined
      }
      const object = decoded as Record<string, unknown>
      if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded) || object.version !== 1 ||
          typeof object.status !== 'string' || object.operation !== request.operation ||
          object.invocationId !== request.invocationId || object.localId !== request.localId) {
        // A response from another invocation, phase or malformed shape is
        // discarded and the outcome stays unavailable.
        return undefined
      }
      return object as PrivateResponse
    }
    return undefined
  }

  async function invoke(operation: PrivateOperation, localId: string, extra: {
    invocationId?: string
    planDigest?: string
  } = {}): Promise<PrivateResponse> {
    if (!(await verifySocketPath())) {
      return { version: 1, operation, invocationId: extra.invocationId ?? '', localId, status: refused }
    }
    const invocationId = extra.invocationId ?? randomUUID()
    const budget = options.remainingBudgetMs?.() ?? privateHardCeilingMs
    const request: PrivateRequest = {
      version: 1, operation, invocationId, localId,
      deadlineMs: Math.min(Date.now() + budget, Date.now() + privateHardCeilingMs),
      ...(extra.planDigest !== undefined ? { planDigest: extra.planDigest } : {}),
    }
    const socket = await openSocket()
    if (!socket) return { version: 1, operation, invocationId, localId, status: refused }
    const response = await exchange(socket, request)
    if (response === undefined) return { version: 1, operation, invocationId, localId, status: refused }
    return response
  }

  // The checkout protocol: the caller asks for a plan, then commits its
  // own dispatch_started_uncertain transition, and only then sends the
  // continuation on the same connection with the exact plan digest. The
  // start hook runs between the exchanges; a failed hook leaves the
  // not_dispatched expiry path intact, and a lost response after the start
  // keeps the dispatch uncertain with no session released.
  async function checkoutSession(checkoutId: string, onStart: () => Promise<void>): Promise<PrivateResponse> {
    const answer = (status: string, invocationId: string, operation: PrivateOperation): PrivateResponse =>
      ({ version: 1, operation, invocationId, localId: checkoutId, status })
    if (!(await verifySocketPath())) return answer(refused, '', 'checkout_prepare')
    const invocationId = randomUUID()
    const budget = options.remainingBudgetMs?.() ?? privateHardCeilingMs
    const deadlineMs = Math.min(Date.now() + budget, Date.now() + privateHardCeilingMs)
    const socket = await openSocket()
    if (!socket) return answer(refused, '', 'checkout_prepare')
    const plan = await exchange(socket, { version: 1, operation: 'checkout_prepare',
      invocationId, localId: checkoutId, deadlineMs })
    if (plan === undefined) return answer(refused, invocationId, 'checkout_prepare')
    if (plan.status !== 'prepared' || typeof plan.planDigest !== 'string') return plan
    let started = false
    try {
      await onStart()
      started = true
    } catch {
      socket.destroy()
      return answer('checkout_unavailable', invocationId, 'checkout_prepare')
    }
    if (!started) return answer('checkout_unavailable', invocationId, 'checkout_prepare')
    const result = await exchange(socket, { version: 1, operation: 'checkout_create',
      invocationId, localId: checkoutId, deadlineMs, planDigest: plan.planDigest })
    if (result === undefined) return answer('dispatch_uncertain', invocationId, 'checkout_create')
    return result
  }

  return { invoke, checkoutSession, socketPath }
}

// Topic 7.8 §3.4: the reconciliation driver's private fetchAndRecord client.
// The verifier resolves the scoped target, performs the authenticated fetch
// and records the evidence under its own authority; only the committed
// disposition crosses back over the socket boundary.
export function createBillingReconciliationPrivateClient(client: {
  invoke(operation: 'reconcile_checkout' | 'reconcile_receipt' | 'reconcile_observation', localId: string): Promise<PrivateResponse>
}): {
  fetchAndRecord(operation: 'reconcile_checkout' | 'reconcile_receipt' | 'reconcile_observation', localId: string): Promise<{
    status: string; eventId?: string; conflictId?: string; observationId?: string
  }>
} {
  return {
    async fetchAndRecord(operation, localId) {
      const response = await client.invoke(operation, localId)
      return { status: response.status, eventId: response.eventId, conflictId: response.conflictId,
        observationId: response.observationId }
    },
  }
}

export type PrivateOperationHandlers = {
  handleOperation(request: PrivateRequest, heldPlan?: unknown): Promise<PrivateResponse | 'close'>
}

// The verifier-side listener. The socket is created with mode 0660 inside
// the deployment-specific directory; the kernel's pathname access check
// admits only the provisioned caller group. At most four connections are
// admitted concurrently, the framing is bounded, and the socket is closed on
// malformed size, unknown keys, extra frames, invalid types or an unexpected
// phase.
export function createDodoPrivateServer(options: {
  socketDirectory: string
  deployment: { environment: 'test' | 'development'; deploymentId: string }
  handlers: PrivateOperationHandlers
  now?: () => number
}) {
  const socketPath = `${options.socketDirectory.replace(/\/+$/, '')}/${socketFileName}`
  const now = options.now ?? Date.now
  let server: Server | undefined
  let closing = false
  const admitted = new Set<Socket>()
  const inFlight = new Set<Promise<unknown>>()

  async function serveConnection(socket: Socket, state: {
    phase: 'expect-request' | 'expect-continuation' | 'closed'
    invocationId?: string
    localId?: string
    heldPlan?: unknown
  }) {
    socket.setTimeout(privateHardCeilingMs)
    while (state.phase !== 'closed') {
      const frame = await readFrame(socket)
      if (typeof frame !== 'object') return
      const parsed = parsePrivateRequest(frame.payload.toString('utf8'))
      if (!parsed.request) return
      const request = parsed.request
      // A checkout creation is reachable only as the continuation of the
      // original invocation and checkout on this connection.
      if (state.phase === 'expect-request' && request.operation === 'checkout_create') return
      if (state.phase === 'expect-continuation' &&
          (request.operation !== 'checkout_create' || request.invocationId !== state.invocationId ||
            request.localId !== state.localId || request.planDigest === undefined)) {
        return
      }
      // The monotonic remaining budget is clamped at admission and never
      // extended, even if the wall clock changes.
      const effectiveDeadline = Math.min(request.deadlineMs, now() + privateHardCeilingMs)
      if (effectiveDeadline <= now()) return
      const operation = options.handlers.handleOperation(
        { ...request, deadlineMs: effectiveDeadline }, state.heldPlan)
      const tracked = operation.finally(() => {
        inFlight.delete(tracked)
      })
      inFlight.add(tracked)
      const response = await tracked
      if (response === 'close' || response === undefined) return
      if (state.phase === 'expect-request' && request.operation === 'checkout_prepare') {
        state.phase = response.status === 'prepared' ? 'expect-continuation' : 'closed'
        state.invocationId = request.invocationId
        state.localId = request.localId
        state.heldPlan = response.held
      } else {
        state.phase = 'closed'
        state.heldPlan = undefined
      }
      const { held: _held, ...framed } = response
      void _held
      await new Promise<void>((resolve) => socket.write(encodePrivateFrame(framed), () => resolve()))
      if (state.phase === 'closed') {
        socket.end()
        return
      }
    }
  }

  return {
    socketPath,
    async listen() {
      const created = await new Promise<Server>((resolve, reject) => {
        const candidate = createNetServer()
        candidate.once('error', reject)
        candidate.listen(socketPath, () => resolve(candidate))
      })
      server = created
      await chmod(socketPath, 0o660)
      created.on('connection', (socket: Socket) => {
        if (closing || admitted.size >= privateConnectionCeiling) {
          socket.destroy()
          return
        }
        admitted.add(socket)
        socket.once('close', () => admitted.delete(socket))
        void serveConnection(socket, { phase: 'expect-request' })
          .catch(() => undefined)
          .finally(() => {
            admitted.delete(socket)
            socket.destroy()
          })
      })
      return socketPath
    },
    async close() {
      closing = true
      await Promise.allSettled([...inFlight])
      await new Promise<void>((resolve) => {
        if (!server) return resolve()
        server.close(() => resolve())
        for (const socket of admitted) socket.destroy()
      })
      await unlink(socketPath).catch(() => undefined)
    },
    admittedCount: () => admitted.size,
  }
}
