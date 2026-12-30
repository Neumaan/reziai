import { createHash, timingSafeEqual } from 'node:crypto'
import { Webhook } from 'standardwebhooks'

const maxBodyBytes = 256 * 1024
const maxHeaderBytes = 8 * 1024
const skewMs = 300_000
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export type DodoSigningCandidate = {
  merchantAccountId: string
  businessRef: string
  bindingGeneration: string
  keyGeneration: string
  current: { ref: string; secret: string }
  previous?: { ref: string; secret: string; validUntil: string }
}

type SignedHeaders = { id: string; timeMs: number; signatures: Buffer[] }

const requiredHeaders = new Set(['webhook-id', 'webhook-timestamp', 'webhook-signature'])

export function dodoText(value: unknown, maxBytes = 256): value is string {
  return typeof value === 'string' && !/[\uD800-\uDFFF]/u.test(value) && Buffer.byteLength(value) > 0 &&
    Buffer.byteLength(value) <= maxBytes && !/[\x00-\x1f\x7f]/u.test(value)
}

function canonicalBase64(value: string): Buffer | undefined {
  if (value.length === 0 || value.length > 512 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return undefined
  const buffer = Buffer.from(value, 'base64')
  if (!buffer.length || ![buffer.toString('base64'), buffer.toString('base64').replace(/=+$/, '')].includes(value)) return undefined
  return buffer
}

function signedHeaders(raw: readonly (readonly [string, string])[], nowMs: number): SignedHeaders | undefined {
  if (raw.length > 32 || !Number.isSafeInteger(nowMs)) return undefined
  const values = new Map<string, string>()
  let size = 0
  for (const [name, value] of raw) {
    size += Buffer.byteLength(name) + Buffer.byteLength(value)
    if (size > maxHeaderBytes) return undefined
    const lower = name.toLowerCase()
    if (!requiredHeaders.has(lower)) continue
    if (values.has(lower)) return undefined
    values.set(lower, value)
  }
  const id = values.get('webhook-id')
  const timestamp = values.get('webhook-timestamp')
  const header = values.get('webhook-signature')
  if (!dodoText(id) || !timestamp || !/^(0|[1-9][0-9]{0,11})$/.test(timestamp) ||
      !header || Buffer.byteLength(header) > 512) return undefined
  const timeMs = Number(timestamp) * 1000
  if (Math.abs(nowMs - timeMs) > skewMs) return undefined
  const encoded = header.split(' ')
  if (encoded.length > 4) return undefined
  const signatures: Buffer[] = []
  for (const value of encoded) {
    if (!value.startsWith('v1,')) return undefined
    const signature = canonicalBase64(value.slice(3))
    if (signature?.length !== 32) return undefined
    signatures.push(signature)
  }
  return { id, timeMs, signatures }
}

export type StrictJsonObject = { [key: string]: StrictJson }
class JsonNumber {
  readonly token: string
  constructor(token: string) {
    this.token = token
  }
}
type StrictJson = string | boolean | null | JsonNumber | StrictJson[] | StrictJsonObject

export function jsonObject(value: unknown): value is StrictJsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof JsonNumber)
}

export function dodoMinor(value: unknown): string | undefined {
  const token = value instanceof JsonNumber ? value.token : value
  return typeof token === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(token) &&
    BigInt(token) <= 9223372036854775807n ? token : undefined
}

// Provider wire amounts arrive as unquoted JSON number tokens. A quoted decimal
// string is a normalized value from another surface, not a wire observation, so it
// never establishes the authoritative zero on the capture path: only a numeric
// JSON token can produce an actionable tax amount (P1-4 wire-type discipline).
export function dodoWireMinor(value: unknown): string | undefined {
  return value instanceof JsonNumber ? dodoMinor(value) : undefined
}

export function canonicalDodoTime(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?Z$/.exec(value)
  if (!match || match[1].startsWith('0000-')) return undefined
  const fraction = (match[2] ?? '').padEnd(6, '0')
  const msText = `${match[1]}.${fraction.slice(0, 3)}Z`
  const time = new Date(msText)
  return Number.isFinite(time.getTime()) && time.toISOString() === msText ? `${match[1]}.${fraction}Z` : undefined
}

// Tokenize numbers before native JSON parsing could round them, and reject
// duplicate decoded keys at every depth. Size is bounded by the raw transport.
export function parseStrictJson(raw: Uint8Array): StrictJson {
  const text = utf8.decode(raw)
  const token = /[\x20\x09\x0a\x0d]*("(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null|[\[\]{},:])/y
  let position = 0
  let current = ''
  function next() {
    token.lastIndex = position
    const match = token.exec(text)
    if (!match) {
      if (/^[\x20\x09\x0a\x0d]*$/.test(text.slice(position))) {
        current = ''
        return
      }
      throw new SyntaxError('Invalid provider JSON')
    }
    position = token.lastIndex
    current = match[1]
  }
  function consume(expected: string) {
    if (current !== expected) throw new SyntaxError('Invalid provider JSON')
    next()
  }
  function decodedString() {
    if (!current.startsWith('"')) throw new SyntaxError('Invalid provider JSON string')
    const value = JSON.parse(current) as string
    if (/[\uD800-\uDFFF]/u.test(value)) throw new SyntaxError('Invalid provider JSON string')
    next()
    return value
  }
  function value(depth: number): StrictJson {
    if (depth > 32 || !current) throw new SyntaxError('Invalid provider JSON depth')
    if (current === '{') {
      consume('{')
      const object: StrictJsonObject = Object.create(null)
      if ((current as string) !== '}') {
        while (true) {
          const key = decodedString()
          if (Object.hasOwn(object, key)) throw new SyntaxError('Duplicate provider JSON key')
          consume(':')
          object[key] = value(depth + 1)
          if ((current as string) !== ',') break
          consume(',')
        }
      }
      consume('}')
      return object
    }
    if (current === '[') {
      consume('[')
      const array: StrictJson[] = []
      if ((current as string) !== ']') {
        while (true) {
          array.push(value(depth + 1))
          if ((current as string) !== ',') break
          consume(',')
        }
      }
      consume(']')
      return array
    }
    if (current.startsWith('"')) return decodedString()
    const currentToken = current
    next()
    if (currentToken === 'true') return true
    if (currentToken === 'false') return false
    if (currentToken === 'null') return null
    if (/^-?[0-9]/.test(currentToken)) return new JsonNumber(currentToken)
    throw new SyntaxError('Invalid provider JSON value')
  }
  next()
  const result = value(0)
  if (current) throw new SyntaxError('Trailing provider JSON')
  return result
}

const verifiedDelivery = Symbol('verified Dodo delivery')
export type VerifiedDodoDelivery = {
  readonly [verifiedDelivery]: true
  readonly candidate: Pick<DodoSigningCandidate, 'merchantAccountId' | 'businessRef' | 'bindingGeneration' | 'keyGeneration'>
  readonly webhookId: string
  readonly deliveryTime: string
  readonly occurredAt: string
  readonly matchedSlotRefs: readonly string[]
  readonly payloadDigest: string
  readonly type: string
  readonly data: Readonly<StrictJsonObject>
}

type Verification = { status: 'verified'; delivery: VerifiedDodoDelivery } |
  { status: 'invalid_request' | 'access_denied' | 'provider_unavailable' }

export function verifyDodoWebhook(rawHeaders: readonly (readonly [string, string])[], body: Uint8Array,
  candidates: readonly DodoSigningCandidate[], nowMs: number): Verification {
  const headers = signedHeaders(rawHeaders, nowMs)
  if (!headers || body.length < 1 || body.length > maxBodyBytes) return { status: 'invalid_request' }
  if (!candidates.length || candidates.length > 8 ||
      new Set(candidates.map((candidate) => candidate.merchantAccountId)).size !== candidates.length) {
    return { status: 'provider_unavailable' }
  }
  const keys = new Map<string, string>()
  const matched: { candidate: DodoSigningCandidate; slots: string[] }[] = []
  const deliveryTime = new Date(headers.timeMs)
  for (const candidate of candidates) {
    const slots: string[] = []
    for (const slot of [candidate.current, candidate.previous]) {
      if (!slot) continue
      const key = slot.secret.startsWith('whsec_') ? canonicalBase64(slot.secret.slice(6)) : undefined
      const cutoff = 'validUntil' in slot ? canonicalDodoTime(slot.validUntil) : undefined
      if (!key || !dodoText(slot.ref, 64) || ('validUntil' in slot && !cutoff)) return { status: 'provider_unavailable' }
      const alias = key.toString('base64')
      if (keys.has(alias) && keys.get(alias) !== candidate.merchantAccountId) return { status: 'provider_unavailable' }
      keys.set(alias, candidate.merchantAccountId)
      if (cutoff && new Date(nowMs).toISOString().replace('Z', '000Z') >= cutoff) continue
      // The Standard Webhooks verifier can short-circuit and parse JSON.
      // Compute its raw-byte signature once and check every bounded v1 value.
      const signature = new Webhook(`whsec_${alias}`).sign(headers.id, deliveryTime, body)
      const expected = Buffer.from(signature.slice(3), 'base64')
      let slotMatched = 0
      for (const supplied of headers.signatures) slotMatched |= Number(timingSafeEqual(expected, supplied))
      if (slotMatched) slots.push(slot.ref)
    }
    if (slots.length) matched.push({ candidate, slots })
  }
  if (matched.length !== 1) return { status: 'invalid_request' }
  try {
    const envelope = parseStrictJson(body)
    if (!jsonObject(envelope) || !jsonObject(envelope.data) || !dodoText(envelope.type, 64) ||
        !/^[a-z][a-z0-9_.]{0,63}$/.test(envelope.type) || !dodoText(envelope.business_id, 128)) {
      return { status: 'invalid_request' }
    }
    const occurredAt = canonicalDodoTime(envelope.timestamp)
    if (!occurredAt) return { status: 'invalid_request' }
    const { candidate, slots } = matched[0]
    if (envelope.business_id !== candidate.businessRef ||
        (Object.hasOwn(envelope.data, 'business_id') && envelope.data.business_id !== candidate.businessRef)) {
      return { status: 'access_denied' }
    }
    const { merchantAccountId, businessRef, bindingGeneration, keyGeneration } = candidate
    return { status: 'verified', delivery: {
      [verifiedDelivery]: true, candidate: { merchantAccountId, businessRef, bindingGeneration, keyGeneration },
      webhookId: headers.id, deliveryTime: deliveryTime.toISOString().replace('Z', '000Z'),
      occurredAt, matchedSlotRefs: slots, payloadDigest: createHash('sha256').update(body).digest('hex'),
      type: envelope.type, data: envelope.data,
    } }
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return { status: 'invalid_request' }
    throw error
  }
}
