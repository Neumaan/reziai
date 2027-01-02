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
  /** Topic 12.3 §5.2: the original server-derived wire deadline, retained unchanged at socket decode before any clipping. */
  originalDeadlineMs?: number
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
        // Topic 12.3 §5.2 (checkpoint 12.3.2): retain the original wire deadline
        // separately at decode; the handler-facing deadlineMs is the clipped
        // execution cap and the original integer is what the start SQL, the
        // evidence record and the final comparison pin.
        deadlineMs, originalDeadlineMs: deadlineMs,
        ...(create ? { planDigest: value.planDigest as string } : {}) } }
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

// Topic 12.3 §§1.3/5.1-5.3 (checkpoint 12.3.2, approved D8): the commerce-side
// seam for the first-dispatch orchestration. The private client drives the four
// commerce-owned stages - the zero-write prepare gate, the committed authorized
// start, the confirmed reference persistence and the zero-write exposure gate -
// through these narrowly scoped store calls; no browser selector reaches any of
// them. Every typed denial commits zero writes; the closed start/exposure inputs
// carry the original deadline integer, the verified gateway session expiry and
// the current verified identity-policy version.
export type CheckoutDispatchGateOutcome =
  | { outcome: 'allowed'; merchantAccountId: string }
  | { outcome: 'recorded' }
  | { outcome: string }

type CheckoutDispatchBaseInput = {
  checkoutId: string; checkoutRequestId: string; invocationId: string
  deadlineMs: number; sessionExpiresAtMs: number; identityPolicyVersion: string
}

export type CheckoutDispatchSeam = {
  prepare(context: IdentityContext, input: CheckoutDispatchBaseInput): Promise<CheckoutDispatchGateOutcome>
  start(context: IdentityContext, input: CheckoutDispatchBaseInput & {
    planDigest: string; sendByUtc: string; expectedMerchantAccountId: string
  }): Promise<CheckoutDispatchGateOutcome>
  saveReference(context: IdentityContext, input: { checkoutId: string; providerCheckoutRef: string }): Promise<CheckoutDispatchGateOutcome>
  expose(context: IdentityContext, input: CheckoutDispatchBaseInput & {
    planDigest: string; sendByUtc: string; expectedMerchantAccountId: string
    expectedProviderCheckoutRef: string; providerSessionExpiresAtUtc: string
  }): Promise<CheckoutDispatchGateOutcome>
}

// The request-scoped RS-002 observation surface (§1.3): the two live checks run
// outside database transactions within the original operation budget, invoke the
// same RS-002 verifier with its current validated policy and existing limiter,
// and bind each successful observation to the identity-policy version used by the
// gateway. A pre-start recheck expiry earlier than the original private deadline
// refuses before start.
export type CheckoutSessionRecheck = { status: 'verified'; expiresAtMs?: number } | { status: string }

// The optional rechecked session expiry: present only on a verified observation.
function recheckedExpiryAtMs(recheck: CheckoutSessionRecheck): number | undefined {
  if (recheck.status !== 'verified') return undefined
  const { expiresAtMs } = recheck as { expiresAtMs?: number }
  return typeof expiresAtMs === 'number' ? expiresAtMs : undefined
}

export type CheckoutSessionContext = IdentityContext & {
  sessionExpiresAtMs: number
  identityPolicyVersion: string
  recheckBeforeStart: () => Promise<CheckoutSessionRecheck>
  recheckBeforeExposure: () => Promise<CheckoutSessionRecheck>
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

  // Topic 12.3 §§1.3/5.2-5.3 (checkpoint 12.3.2, approved D8): the first-dispatch
  // orchestration. The stages run in order - the zero-write prepare gate, the
  // private prepare frame, the request-scoped RS-002 recheck, the committed
  // authorized start, the same-connection continuation (verifier evidence + final
  // authorization + the single send), the confirmed reference persistence, the
  // disclosure recheck and the zero-write exposure gate - and only the original
  // validated response can carry the URL. Every post-start failure retains
  // uncertainty with zero re-dispatch; the original deadline integer is pinned
  // through start, evidence and disclosure unchanged.
  async function checkoutSession(admission: {
    checkoutId: string; checkoutRequestId: string
  }, seam: CheckoutDispatchSeam, session: CheckoutSessionContext): Promise<PrivateResponse> {
    const { checkoutId, checkoutRequestId } = admission
    const context: IdentityContext = session
    const invocationId = randomUUID()
    const deadlineMs = Math.min(context.deadline, Date.now() + Math.min(privateHardCeilingMs,
      options.remainingBudgetMs?.() ?? privateHardCeilingMs))
    const base = { version: 1 as const, invocationId, localId: checkoutId }
    const uncertain = { ...base, operation: 'checkout_create' as const, status: 'dispatch_uncertain' }
    if (context.signal.aborted || !Number.isSafeInteger(session.sessionExpiresAtMs) ||
        session.sessionExpiresAtMs <= 0 || deadlineMs > session.sessionExpiresAtMs) {
      return { ...base, operation: 'checkout_prepare' as const, status: 'checkout_unavailable' }
    }
    // Stage: the zero-write prepare gate resolves the originating merchant before
    // the private socket opens (§5.1 check-only prepare mode).
    const gate = await seam.prepare({ deadline: deadlineMs, signal: context.signal }, {
      checkoutId, checkoutRequestId, invocationId, deadlineMs,
      sessionExpiresAtMs: session.sessionExpiresAtMs, identityPolicyVersion: session.identityPolicyVersion,
    })
    const gateMerchant = 'merchantAccountId' in gate ? gate.merchantAccountId : undefined
    if (gate.outcome !== 'allowed' || typeof gateMerchant !== 'string' || !uuid(gateMerchant)) {
      return { ...base, operation: 'checkout_prepare' as const, status: gate.outcome }
    }
    if (!await verifySocketPath()) return { ...base, operation: 'checkout_prepare' as const, status: 'checkout_unavailable' }
    const socket = await openSocket(deadlineMs)
    if (!socket) return { ...base, operation: 'checkout_prepare' as const, status: 'checkout_unavailable' }
    const abort = () => socket.destroy()
    context.signal.addEventListener('abort', abort, { once: true })
    const budget = { deadline: deadlineMs, signal: context.signal }
    const live = () => !context.signal.aborted && Date.now() < deadlineMs
    const baseInput = {
      checkoutId, checkoutRequestId, invocationId, deadlineMs,
      sessionExpiresAtMs: session.sessionExpiresAtMs,
      identityPolicyVersion: session.identityPolicyVersion,
    }
    const startInput = (planDigest: string, sendByUtc: string) => ({
      ...baseInput, planDigest, sendByUtc, expectedMerchantAccountId: gateMerchant,
    })
    try {
      // Stage: the private prepare frame. The verifier holds the plan on this
      // connection; a restart or a new connection can never adopt it.
      const plan = await exchange(socket, { ...base, operation: 'checkout_prepare', deadlineMs })
      if (!plan || plan.status !== 'prepared' || plan.checkoutRequestId !== checkoutRequestId ||
          plan.merchantAccountId !== gateMerchant || !plan.planDigest || !plan.sendByUtc ||
          !live() || Date.now() >= Date.parse(plan.sendByUtc)) {
        return { ...base, operation: 'checkout_prepare' as const, status: 'checkout_unavailable' }
      }
      // Stage: the request-scoped RS-002 live check before the start transaction
      // (§1.3). A recheck expiry earlier than the original private deadline
      // refuses before start; a new authorized invocation can use the shorter
      // budget.
      const beforeStart = await session.recheckBeforeStart()
      if (beforeStart.status !== 'verified' || !live()) {
        return { ...base, operation: 'checkout_prepare' as const, status: 'checkout_unavailable' }
      }
      const startExpiry = recheckedExpiryAtMs(beforeStart)
      if (startExpiry !== undefined && startExpiry < deadlineMs) {
        return { ...base, operation: 'checkout_prepare' as const, status: 'checkout_unavailable' }
      }
      // Stage: the committed authorized start (§5.1 start mode) - the
      // linearization point for admission to dispatch.
      const start = await seam.start(budget, startInput(plan.planDigest, plan.sendByUtc))
      if (start.outcome !== 'recorded' || !live() || Date.now() >= Date.parse(plan.sendByUtc)) return uncertain
      // Stage: the same original continuation - the verifier consumes the held
      // plan, records the one-use dispatch evidence, performs the final locked
      // authorization and sends once (§5.2).
      const result = await exchange(socket, { ...base, operation: 'checkout_create', deadlineMs, planDigest: plan.planDigest })
      if (!result || result.status !== 'verified_session' || result.checkoutRequestId !== checkoutRequestId ||
          result.merchantAccountId !== gateMerchant || result.planDigest !== plan.planDigest ||
          !result.providerCheckoutRef || !result.sessionExpiresAtUtc || !result.checkoutUrl || !live()) return uncertain
      // Stage: reference persistence - only a confirmed commit enables disclosure
      // checks; the durable reference contains no URL (§5.3).
      const saved = await seam.saveReference(budget, { checkoutId, providerCheckoutRef: result.providerCheckoutRef })
      if (saved.outcome !== 'recorded' || !live() ||
          Date.now() >= Date.parse(result.sessionExpiresAtUtc!)) return uncertain
      // Stage: the disclosure-time RS-002 observation, then the zero-write
      // exposure gate with the exact confirmed reference and the qualified
      // session expiry (§1.3/§5.1 check_exposure mode). A rechecked expiry
      // earlier than the original operation budget shortens it: the URL never
      // emits at or past the shorter expiry.
      const beforeExposure = await session.recheckBeforeExposure()
      if (beforeExposure.status !== 'verified' || !live()) return uncertain
      const disclosureExpiry = recheckedExpiryAtMs(beforeExposure) ?? Infinity
      if (Date.now() >= disclosureExpiry) return uncertain
      const exposure = await seam.expose(budget, {
        ...startInput(plan.planDigest, plan.sendByUtc),
        expectedProviderCheckoutRef: result.providerCheckoutRef,
        providerSessionExpiresAtUtc: result.sessionExpiresAtUtc!,
      })
      if (exposure.outcome !== 'allowed' || !live() ||
          Date.now() >= disclosureExpiry ||
          Date.now() >= Date.parse(result.sessionExpiresAtUtc!)) return uncertain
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
