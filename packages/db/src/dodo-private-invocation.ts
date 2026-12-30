import type { CommerceStore } from './commerce.ts'
import type { IdentityContext } from './identity.ts'
import { canonicalDodoTime, dodoText, dodoWireMinor, jsonObject, parseStrictJson } from './dodo-webhook.ts'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { connect as connectSocket, createServer as createNetServer, type Server, type Socket } from 'node:net'
import { chmod, lstat } from 'node:fs/promises'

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
  signal?: AbortSignal
  receivedMs?: number
  limitDuration?: (duration: number) => void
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

function decode(frame: Uint8Array) {
  if (frame.length < 1 || frame.length > privateFrameMaxBytes) throw new Error('Invalid private frame')
  const value = parseStrictJson(frame)
  if (!jsonObject(value) || dodoWireMinor(value.version) !== '1') throw new Error('Invalid private message')
  return value
}

function exact(value: object, fields: string[]) {
  const keys = ['version', 'operation', 'invocationId', 'localId', ...fields]
  return keys.length === Object.keys(value).length && keys.every(key => Object.hasOwn(value, key))
}

const uuid = (value: unknown): value is string => typeof value === 'string' && uuidPattern.test(value)
const digest = (value: unknown): value is string => typeof value === 'string' && digestPattern.test(value)
const instant = (value: unknown): value is string => typeof value === 'string' && canonicalDodoTime(value) === value

export function parsePrivateRequest(frame: string | Uint8Array): { request: PrivateRequest; error?: undefined } |
    { request?: undefined; error: 'invalid_request' } {
  try {
    const value = decode(typeof frame === 'string' ? Buffer.from(frame) : frame)
    const operation = value.operation as PrivateOperation
    const create = operation === 'checkout_create'
    const deadlineMs = Number(dodoWireMinor(value.deadlineMs))
    if (privateOperations.includes(operation) && uuid(value.invocationId) && uuid(value.localId) &&
        exact(value, create ? ['deadlineMs', 'planDigest'] : ['deadlineMs']) &&
        Number.isSafeInteger(deadlineMs) && deadlineMs > 0 && (!create || digest(value.planDigest))) {
      return { request: { version: 1, operation, invocationId: value.invocationId, localId: value.localId,
        deadlineMs, ...(create ? { planDigest: value.planDigest as string } : {}) } }
    }
  } catch { /* All malformed wire inputs share one denial. */ }
  return { error: 'invalid_request' }
}

export function parsePrivateResponse(frame: Uint8Array, request: PrivateRequest): PrivateResponse | undefined {
  try {
    const value = decode(frame)
    if (value.operation !== request.operation || value.localId !== request.localId ||
        value.invocationId !== request.invocationId || typeof value.status !== 'string') return
    const fields = (...keys: string[]) => exact(value, ['status', ...keys])
    const status = value.status
    const checkout = request.operation.startsWith('checkout_')
    const binding = uuid(value.checkoutRequestId) && uuid(value.merchantAccountId) && digest(value.planDigest)
    const reference = ['checkoutRequestId', 'merchantAccountId', 'planDigest']
    if (['invalid_request', 'access_denied', 'binding_conflict', 'provider_unavailable'].includes(status) ||
        (status === 'dispatch_uncertain' && request.operation === 'checkout_create') ||
        (status === 'checkout_unavailable' && request.operation === 'checkout_prepare')) {
      if (!fields()) return
    } else if (request.operation === 'checkout_prepare') {
      if (status !== 'prepared' || !binding || !fields(...reference, 'sendByUtc') || !instant(value.sendByUtc)) return
    } else if (request.operation === 'checkout_create') {
      if (status !== 'verified_session' || !binding || value.planDigest !== request.planDigest ||
          !fields(...reference, 'providerCheckoutRef', 'sessionExpiresAtUtc', 'checkoutUrl') ||
          !instant(value.sessionExpiresAtUtc) || !dodoText(value.providerCheckoutRef) ||
          !dodoText(value.checkoutUrl, 2048) || URL.parse(value.checkoutUrl)?.protocol !== 'https:') return
    } else if (!checkout) {
      const id = status === 'recorded' || status === 'duplicate' ? 'eventId' :
        status === 'conflict' ? 'conflictId' : status === 'evidence_only' ? 'observationId' : undefined
      if (!id || !fields(id) || !uuid(value[id])) return
    }
    return { ...value, version: 1 } as unknown as PrivateResponse
  } catch { return }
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

export type PrivateSocketBinding = {
  socketDirectory: string
  deployment: { environment: 'test' | 'development'; deploymentId: string }
  expectedVerifierUid: number
  callerGid: number
  launcherUid: number
}

async function validPath(binding: PrivateSocketBinding, existing: boolean) {
  const { socketDirectory, deployment, expectedVerifierUid, callerGid, launcherUid } = binding
  const path = socketDirectory + '/' + socketFileName
  if (process.platform !== 'linux' || expectedVerifierUid <= 0 || callerGid <= 0 ||
      !socketDirectory.endsWith(`/${deployment.environment}/${deployment.deploymentId}/verifier`) ||
      !path.startsWith('/') || Buffer.byteLength(path) > 107) return false
  let walked = ''
  try {
    for (const part of socketDirectory.slice(1).split('/')) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(part)) return false
      walked += '/' + part
      const entry = await lstat(walked)
      if (!entry.isDirectory() || ![0, launcherUid, expectedVerifierUid].includes(entry.uid)) return false
      // A root-owned sticky temporary root protects the launcher-owned child.
      if (walked === '/tmp' && entry.uid === 0 && (entry.mode & 0o1000)) continue
      if ((entry.mode & 0o022) !== 0) return false
      if (walked === socketDirectory && (entry.uid !== expectedVerifierUid || entry.gid !== callerGid ||
          (entry.mode & 0o755) !== 0o750)) return false
    }
    if (!existing) return true
    const socket = await lstat(path)
    if (!socket.isSocket() || (socket.mode & 0o777) !== 0o660) return false
    return socket.uid === expectedVerifierUid && socket.gid === callerGid
  } catch { return false }
}

function readFrame(socket: Socket): Promise<Buffer | undefined> {
  if (socket.destroyed || socket.readableEnded) return Promise.resolve(undefined)
  return new Promise(resolve => {
    const bytes = Buffer.allocUnsafe(4 + privateFrameMaxBytes)
    let size = 0
    function finish(payload?: Buffer) {
      socket.off('data', data)
      socket.off('close', closed)
      socket.off('end', closed)
      socket.pause()
      resolve(payload)
    }
    const closed = () => finish()
    function data(chunk: Buffer) {
      if (size + chunk.length > bytes.length) return finish()
      size += chunk.copy(bytes, size)
      if (size < 4) return
      const expected = bytes.readUInt32BE()
      if (expected === 0 || expected > privateFrameMaxBytes || size > expected + 4) return finish()
      if (size === expected + 4) finish(bytes.subarray(4, size))
    }
    socket.once('close', closed)
    socket.once('end', closed)
    socket.on('data', data)
    socket.resume()
  })
}

function guard(socket: Socket, duration: number) {
  const abort = new AbortController()
  const stop = () => { abort.abort(); socket.destroy() }
  const timer = setTimeout(stop, Math.max(0, duration))
  socket.on('error', stop)
  socket.once('close', () => { clearTimeout(timer); abort.abort() })
  return abort.signal
}

export function createDodoPrivateClient(options: PrivateSocketBinding & { remainingBudgetMs?: () => number }) {
  const socketPath = options.socketDirectory + '/' + socketFileName
  const refused = 'provider_unavailable'
  const verifySocketPath = () => validPath(options, true)

  async function openSocket(deadline: number): Promise<Socket | undefined> {
    if (Date.now() >= deadline) return
    const socket = connectSocket(socketPath)
    const signal = guard(socket, deadline - Date.now())
    try {
      await once(socket, 'connect', { signal })
      if (Date.now() < deadline) return socket
    } catch { /* Unavailable listener. */ }
    socket.destroy()
  }

  async function exchange(socket: Socket, request: PrivateRequest): Promise<PrivateResponse | undefined> {
    if (socket.destroyed || Date.now() >= request.deadlineMs) return
    try {
      socket.write(encodePrivateFrame(request))
      const frame = await readFrame(socket)
      if (frame && Date.now() < request.deadlineMs) return parsePrivateResponse(frame, request)
    } catch { /* A lost response conveys no authority. */ }
  }

  async function invoke(operation: Exclude<PrivateOperation, 'checkout_create'>, localId: string, extra: {
    context?: IdentityContext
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
      deadlineMs: Math.min(extra.context?.deadline ?? Infinity, Date.now() + budget, Date.now() + privateHardCeilingMs),
      ...(extra.planDigest !== undefined ? { planDigest: extra.planDigest } : {}),
    }
    const socket = await openSocket(request.deadlineMs)
    if (!socket) return { version: 1, operation, invocationId, localId, status: refused }
    const abort = () => socket.destroy()
    extra.context?.signal.addEventListener('abort', abort, { once: true })
    if (extra.context?.signal.aborted) abort()
    const response = await exchange(socket, request)
    extra.context?.signal.removeEventListener('abort', abort)
    socket.destroy()
    if (response === undefined) return { version: 1, operation, invocationId, localId, status: refused }
    return response
  }

  async function checkoutSession(admission: {
    checkoutId: string; checkoutRequestId: string; merchantAccountId: string
  }, store: Pick<CommerceStore, 'recordDispatchTransition'>, context: IdentityContext,
  canExpose: (context: IdentityContext) => Promise<boolean>): Promise<PrivateResponse> {
    const { checkoutId, checkoutRequestId, merchantAccountId } = admission
    const invocationId = randomUUID()
    const deadlineMs = Math.min(context.deadline, Date.now() + Math.min(privateHardCeilingMs,
      options.remainingBudgetMs?.() ?? privateHardCeilingMs))
    const base = { version: 1 as const, invocationId, localId: checkoutId }
    const unavailable = { ...base, operation: 'checkout_prepare' as const, status: 'checkout_unavailable' }
    const uncertain = { ...base, operation: 'checkout_create' as const, status: 'dispatch_uncertain' }
    if (context.signal.aborted || !await verifySocketPath()) return unavailable
    const socket = await openSocket(deadlineMs)
    if (!socket) return unavailable
    const abort = () => socket.destroy()
    context.signal.addEventListener('abort', abort, { once: true })
    const budget = { deadline: deadlineMs, signal: context.signal }
    const live = () => !context.signal.aborted && Date.now() < deadlineMs
    try {
      const plan = await exchange(socket, { ...base, operation: 'checkout_prepare', deadlineMs })
      if (!plan || plan.status !== 'prepared' || plan.checkoutRequestId !== checkoutRequestId ||
          plan.merchantAccountId !== merchantAccountId || !plan.planDigest || !live() ||
          Date.now() >= Date.parse(plan.sendByUtc!)) return unavailable
      const start = await store.recordDispatchTransition(budget, {
        checkoutId, targetState: 'dispatch_started_uncertain', providerCheckoutRef: null,
      })
      if (start.status !== 'recorded' || start.dispatchState !== 'dispatch_started_uncertain' ||
          !live() || Date.now() >= Date.parse(plan.sendByUtc!)) return uncertain
      const result = await exchange(socket, { ...base, operation: 'checkout_create', deadlineMs, planDigest: plan.planDigest })
      if (!result || result.status !== 'verified_session' || result.checkoutRequestId !== checkoutRequestId ||
          result.merchantAccountId !== merchantAccountId || result.planDigest !== plan.planDigest ||
          !result.providerCheckoutRef || !live()) return uncertain
      const saved = await store.recordDispatchTransition(budget, {
        checkoutId, targetState: 'dispatched', providerCheckoutRef: result.providerCheckoutRef,
      })
      if (saved.status !== 'recorded' || saved.dispatchState !== 'dispatched' || !live() ||
          !await canExpose(budget) || !live() || Date.now() >= Date.parse(result.sessionExpiresAtUtc!)) return uncertain
      return result
    } catch { return uncertain }
    finally {
      context.signal.removeEventListener('abort', abort)
      socket.destroy()
    }
  }

  return { invoke, checkoutSession, socketPath }
}

// Topic 7.8 §3.4: the reconciliation driver's private fetchAndRecord client.
// The verifier resolves the scoped target, performs the authenticated fetch
// and records the evidence under its own authority; only the committed
// disposition crosses back over the socket boundary.
export function createBillingReconciliationPrivateClient(client: {
  invoke(operation: 'reconcile_checkout' | 'reconcile_receipt' | 'reconcile_observation', localId: string, extra: { context: IdentityContext }): Promise<PrivateResponse>
}): {
  fetchAndRecord(operation: 'reconcile_checkout' | 'reconcile_receipt' | 'reconcile_observation', localId: string, context: IdentityContext): Promise<{
    status: string; eventId?: string; conflictId?: string; observationId?: string
  }>
} {
  return {
    async fetchAndRecord(operation, localId, context) {
      const response = await client.invoke(operation, localId, { context })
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
export function createDodoPrivateServer(options: PrivateSocketBinding & { handlers: PrivateOperationHandlers }) {
  const socketPath = options.socketDirectory + '/' + socketFileName
  let server: Server | undefined
  let closing = false
  const admitted = new Map<Socket, Promise<void>>()
  const preparations = new Set<string>()

  async function serve(socket: Socket) {
    const started = performance.now()
    const receivedMs = Date.now()
    let deadline = receivedMs + privateHardCeilingMs
    let elapsedLimit = privateHardCeilingMs
    const signal = guard(socket, privateHardCeilingMs)
    let first: PrivateRequest | undefined
    let held: unknown
    let reserved: string | undefined
    let timer: NodeJS.Timeout | undefined
    function limitDuration(duration: number) {
      deadline = Math.min(deadline, receivedMs + duration)
      elapsedLimit = Math.min(elapsedLimit, duration)
      clearTimeout(timer)
      const left = Math.min(deadline - Date.now(), elapsedLimit - (performance.now() - started))
      if (left <= 0) socket.destroy()
      else timer = setTimeout(() => socket.destroy(), left)
    }
    try {
      for (let phase = 0; phase < 2; phase++) {
        const frame = await readFrame(socket)
        if (!frame || closing || signal.aborted) return
        const { request } = parsePrivateRequest(frame)
        if (!request) return
        if (!first) {
          if (request.operation === 'checkout_create') return
          first = request
          limitDuration(request.deadlineMs - receivedMs)
        } else if (request.operation !== 'checkout_create' || request.localId !== first.localId ||
          request.invocationId !== first.invocationId || request.deadlineMs !== first.deadlineMs) return
        const deadlineMs = Math.min(request.deadlineMs, deadline)
        if (socket.destroyed || deadlineMs <= Date.now() || performance.now() - started >= elapsedLimit) return
        const preparing = request.operation === 'checkout_prepare'
        if (preparing) {
          if (preparations.has(request.localId)) return
          reserved = request.localId
          preparations.add(reserved)
        }
        const plan = held
        held = undefined
        // Keep reading FIN and reject pipelining while the handler is running.
        const unexpected = () => socket.destroy()
        socket.once('data', unexpected)
        socket.resume()
        const response = await options.handlers.handleOperation({ ...request, deadlineMs, signal, receivedMs, limitDuration }, plan)
        socket.pause()
        socket.off('data', unexpected)
        if (signal.aborted || closing || socket.destroyed || Date.now() >= deadline || performance.now() - started >= elapsedLimit || response === 'close') return
        const { held: next, ...wire } = response
        const encoded = encodePrivateFrame(wire)
        if (!parsePrivateResponse(encoded.subarray(4), request)) return
        await new Promise<void>(resolve => socket.write(encoded, () => resolve()))
        if (!preparing || response.status !== 'prepared') return
        held = next
      }
    } finally {
      clearTimeout(timer)
      if (reserved) preparations.delete(reserved)
    }
  }

  return {
    socketPath,
    async listen() {
      if (server || closing || process.getuid?.() !== options.expectedVerifierUid || !await validPath(options, false)) {
        throw new Error('Invalid verifier socket provisioning')
      }
      // Never reclaim another instance's socket or unlink a stale path.
      const candidate = createNetServer()
      candidate.on('connection', socket => {
        if (closing || server !== candidate || admitted.size >= privateConnectionCeiling) {
          socket.destroy()
          return
        }
        const done = serve(socket).catch(() => {}).finally(() => {
          socket.destroy()
          admitted.delete(socket)
        })
        admitted.set(socket, done)
      })
      candidate.listen(socketPath)
      await once(candidate, 'listening')
      try {
        await chmod(socketPath, 0o660)
        if (!await validPath(options, true)) throw new Error('Invalid socket owner or mode')
        server = candidate
        return socketPath
      } catch (error) {
        candidate.close()
        throw error
      }
    },
    async close() {
      closing = true
      const stopped = new Promise<void>(resolve => {
        if (server?.listening) server.close(() => resolve())
        else resolve()
      })
      for (const socket of admitted.keys()) socket.destroy()
      await Promise.all([stopped, ...admitted.values()])
    },
    admittedCount: () => admitted.size,
  }
}
