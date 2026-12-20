import { generateKeyPairSync, sign } from 'node:crypto'
import { readServerAuthDeployment } from '@resume-studio/config/deployment'
import { identityVerificationFixture } from '@resume-studio/config/auth-fixture'

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 })
export const fixtureJwk = publicKey.export({ format: 'jwk' })
const pem = publicKey.export({ format: 'pem', type: 'spki' }).toString()
export const fixtureBindings = {
  APP_ENVIRONMENT: 'test',
  PUBLIC_ORIGIN: 'http://localhost:8787',
  PORT: '10000',
  AUTH_MODE: 'verification',
  CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from('verification.clerk.accounts.dev$').toString('base64url')}`,
  CLERK_SECRET_KEY: 'sk_test_' + 'a'.repeat(35),
  CLERK_JWT_KEYS: pem,
  CLERK_AUDIENCE: 'resume-studio:verification',
  CLERK_TOKEN_LIFETIME_MS: '60000',
  CLERK_MAX_SESSION_AGE_MS: '3600000',
  AUTH_GATEWAY_SECRET: 'b'.repeat(35),
  UPSTASH_REDIS_REST_URL: 'http://localhost:55453',
  UPSTASH_REDIS_REST_TOKEN: 'c'.repeat(35),
}
export const deployment = readServerAuthDeployment(fixtureBindings)!
export const policy = identityVerificationFixture('test')

export function sessionToken(overrides: Record<string, unknown> = {}, headers: Record<string, unknown> = {}) {
  const current = Math.floor(Date.now() / 1000)
  const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const head = segment({ typ: 'JWT', alg: 'RS256', kid: 'test-key', cat: 'cl_B7d4PD111AAA', ...headers })
  const payload = segment({
    sub: 'user_candidateA', sid: 'sess_fixtureA', iss: deployment.issuer, azp: deployment.origin,
    aud: deployment.audience, iat: current - 2, nbf: current - 2, exp: current + 58, ...overrides,
  })
  const body = `${head}.${payload}`
  return `${body}.${sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url')}`
}

export function providerSession(overrides: Record<string, unknown> = {}) {
  const now = Date.now()
  return {
    object: 'session', id: 'sess_fixtureA', user_id: 'user_candidateA', status: 'active',
    created_at: now - 120_000, last_active_at: now - 15_000, expire_at: now + 60_000,
    abandon_at: now + 120_000, actor: null, ...overrides,
  }
}
