import { createPublicKey } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { verifyToken } from '@clerk/backend'
import { decodeJwt } from '@clerk/backend/jwt'
import type { ServerAuthDeployment } from '@resume-studio/config/deployment'
import { authProtocolLimits } from '@resume-studio/config/auth-policy'
import type { IdentityPolicy } from '@resume-studio/config/auth-policy'
import { z } from 'zod'

const subject = z.string().regex(/^user_[A-Za-z0-9_]{1,128}$/)
const sessionId = z.string().regex(/^sess_[A-Za-z0-9_]{1,128}$/)
const claims = z.object({
  sub: subject,
  sid: sessionId,
  iss: z.string(),
  azp: z.string(),
  exp: z.int().positive().max(8_640_000_000_000),
  iat: z.int().positive().max(8_640_000_000_000),
  nbf: z.int().positive().max(8_640_000_000_000),
  sts: z.literal('active').optional(),
  act: z.never().optional(),
})
const milliseconds = z.int().min(1_000_000_000_000).max(8_640_000_000_000_000)
const sessionRecord = z.object({
  id: sessionId,
  user_id: subject,
  status: z.enum(['active', 'pending', 'ended', 'expired', 'removed', 'replaced', 'revoked', 'abandoned']),
  created_at: milliseconds,
  last_active_at: milliseconds,
  expire_at: milliseconds,
  abandon_at: milliseconds,
  actor: z.null().optional(),
})
const jwks = z.object({
  keys: z.array(z.object({ kty: z.literal('RSA'), n: z.string(), e: z.string() })).min(1).max(10),
})
const environmentRecord = z.object({
  user_settings: z.object({ sign_up: z.object({ mode: z.enum(['public', 'restricted', 'waitlist']) }) }),
})

export type VerifiedIdentity = Readonly<{ provider: 'clerk'; issuer: string; subject: string }>
export type SessionCheck =
  | { status: 'verified'; identity: VerifiedIdentity; expiresAt: number }
  | { status: 'sign_in_required' | 'session_expired' }

class ProviderUnavailable extends Error {
  readonly retryable: boolean

  constructor(retryable: boolean) {
    super('Identity provider unavailable')
    this.retryable = retryable
  }
}

export type ClerkTiming = {
  now?: () => number
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>
}

function publicKeyId(key: Parameters<typeof createPublicKey>[0]) {
  return createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64')
}

export function createClerkVerifier(deployment: ServerAuthDeployment, transport: typeof fetch = fetch,
  timing: ClerkTiming = {}) {
  const now = timing.now ?? Date.now
  const wait = timing.wait ?? ((milliseconds: number, signal: AbortSignal) =>
    sleep(milliseconds, undefined, { signal }))
  // Resolve all configured PEMs now. Signature verification uses the Clerk SDK in networkless mode.
  const configured = deployment.jwtKeys.map((key) => {
    const publicKey = createPublicKey(key)
    if (publicKey.asymmetricKeyType !== 'rsa' || (publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
      throw new Error('Invalid Clerk signing key')
    }
    return publicKeyId(publicKey.export({ format: 'pem', type: 'spki' }))
  })

  async function readKeys(url: URL, signal: AbortSignal, authorization?: string) {
    const result = await transport(url, {
      headers: authorization ? { Authorization: `Bearer ${authorization}` } : undefined,
      signal, redirect: 'error',
    })
    if (!result.ok) throw new Error('Unavailable')
    return jwks.parse(await result.json()).keys.map((key) => publicKeyId({ key, format: 'jwk' }))
  }

  async function hasRestrictedEnrollment(signal: AbortSignal) {
    const response = await transport(new URL('/v1/environment', deployment.issuer), {
      signal, redirect: 'error', cache: 'no-store',
    })
    if (!response.ok) throw new ProviderUnavailable(false)
    const { user_settings } = environmentRecord.parse(await response.json())
    return user_settings.sign_up.mode === 'restricted'
  }

  async function verifyBinding(policy: IdentityPolicy) {
    try {
      const signal = AbortSignal.timeout(policy.providerAttemptTimeoutMs)
      const [frontend, backend, restricted] = await Promise.all([
        readKeys(new URL('/.well-known/jwks.json', deployment.issuer), signal),
        readKeys(new URL('/v1/jwks', deployment.providerApiOrigin), signal, deployment.secretKey),
        hasRestrictedEnrollment(signal),
      ])
      if (!restricted || !configured.every((key) => frontend.includes(key) && backend.includes(key))) throw new Error()
    } catch {
      throw new Error('Clerk signing keys or invite-only enrollment could not be verified for the bound instance')
    }
  }

  async function readSession(sid: string, signal: AbortSignal) {
    let response: Response
    try {
      response = await transport(new URL(`/v1/sessions/${sid}`, deployment.providerApiOrigin), {
        headers: { Authorization: `Bearer ${deployment.secretKey}` },
        signal,
        redirect: 'error',
        cache: 'no-store',
      })
    } catch {
      throw new ProviderUnavailable(true)
    }
    if (response.status === 404) return null
    if (!response.ok) throw new ProviderUnavailable(response.status >= 500)
    try {
      return sessionRecord.parse(await response.json())
    } catch {
      throw new ProviderUnavailable(false)
    }
  }

  async function verifyLocalJwt(token: string, clockSkewMs: number, checkImmediateExpiry: boolean): Promise<
    | { status: 'verified'; data: z.output<typeof claims> }
    | { status: 'sign_in_required' | 'session_expired' }
  > {
    if (token.length > 8192) return { status: 'sign_in_required' }
    let payload: Awaited<ReturnType<typeof verifyToken>>
    try {
      const { header } = decodeJwt(token)
      // The SDK also accepts template JWTs. Require the pinned SDK's browser session category.
      if (header.cat !== 'cl_B7d4PD111AAA' || !header.kid) return { status: 'sign_in_required' }
      payload = await verifyToken(token, {
        jwtKey: [...deployment.jwtKeys],
        issuer: deployment.issuer,
        authorizedParties: [deployment.origin],
        audience: deployment.audience,
        clockSkewInMs: clockSkewMs,
      })
    } catch (error) {
      const expired = error instanceof Error && 'reason' in error && error.reason === 'token-expired'
      return { status: expired ? 'session_expired' : 'sign_in_required' }
    }
    const parsed = claims.safeParse(payload)
    if (!parsed.success) return { status: 'sign_in_required' }
    const { iss, azp, exp, iat, nbf } = parsed.data
    if (iss !== deployment.issuer || azp !== deployment.origin || exp <= Math.max(iat, nbf) ||
        (exp - iat) * 1000 > deployment.providerTokenLifetimeMs) return { status: 'sign_in_required' }
    if (checkImmediateExpiry ? exp * 1000 <= now() : exp * 1000 + clockSkewMs <= now()) {
      return { status: 'session_expired' }
    }
    return { status: 'verified', data: parsed.data }
  }

  async function preVerify(token: string): Promise<{ status: 'verified' | 'sign_in_required' | 'session_expired' }> {
    const local = await verifyLocalJwt(token, authProtocolLimits.maxClockSkewMs, false)
    return { status: local.status }
  }

  async function verify(
    token: string, policy: IdentityPolicy, signal: AbortSignal,
    callProvider: <T>(action: (signal: AbortSignal) => Promise<T>) => Promise<T>,
  ): Promise<SessionCheck> {
    const local = await verifyLocalJwt(token, policy.clockSkewMs, true)
    if (local.status !== 'verified') return local
    const { iss, sub, sid, exp } = local.data

    let session: Awaited<ReturnType<typeof readSession>>
    try {
      session = await callProvider((attemptSignal) => readSession(sid, attemptSignal))
    } catch (error) {
      if (!(error instanceof ProviderUnavailable) || !error.retryable || !policy.retry.maxRetries) throw error
      await wait(policy.retry.backoffMs, signal)
      if (exp * 1000 <= now()) return { status: 'session_expired' }
      session = await callProvider((attemptSignal) => readSession(sid, attemptSignal))
    }
    if (session?.status !== 'active' || session.id !== sid || session.user_id !== sub) {
      return { status: 'sign_in_required' }
    }
    const current = now()
    if (session.created_at > current + policy.clockSkewMs || session.last_active_at > current + policy.clockSkewMs ||
        session.last_active_at < session.created_at) return { status: 'sign_in_required' }
    const idleExpiry = policy.maxProviderIdleMs === undefined ? Infinity : session.last_active_at + policy.maxProviderIdleMs
    const expiresAt = Math.min(exp * 1000, session.expire_at, session.abandon_at,
      session.created_at + policy.maxSessionAgeMs, idleExpiry)
    if (current >= expiresAt) return { status: 'session_expired' }
    return { status: 'verified', expiresAt, identity: { provider: 'clerk', issuer: iss, subject: sub } }
  }

  return { preVerify, verify, verifyBinding, hasRestrictedEnrollment }
}
