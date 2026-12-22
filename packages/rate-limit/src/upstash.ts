import { createHmac, randomUUID } from 'node:crypto'
import type { AuthRate } from '@resume-studio/config/auth-policy'
import type { ServerAuthDeployment } from '@resume-studio/config/deployment'
import { z } from 'zod'

const acquire = `
local clock = redis.call('TIME')
local now = clock[1] * 1000 + math.floor(clock[2] / 1000)
local window, limit, concurrent, duration = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
if redis.call('ZCARD', KEYS[1]) >= limit then
  local first = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  return math.max(1, tonumber(first[2]) + window - now)
end
if redis.call('ZCARD', KEYS[2]) >= concurrent then
  local first = redis.call('ZRANGE', KEYS[2], 0, 0, 'WITHSCORES')
  return math.max(1, tonumber(first[2]) - now)
end
redis.call('ZADD', KEYS[1], now, ARGV[5])
redis.call('ZADD', KEYS[2], now + duration, ARGV[5])
redis.call('PEXPIRE', KEYS[1], window)
if redis.call('PTTL', KEYS[2]) < duration then
  redis.call('PEXPIRE', KEYS[2], duration)
end
return 0
`

export class AuthRateLimited extends Error {
  readonly retryAfterSeconds: number

  constructor(retryAfterSeconds: number) {
    super('Identity request limit reached')
    this.retryAfterSeconds = retryAfterSeconds
  }
}

export type AuthLimiter = {
  reserve(bucket: string, key: string, settings: AuthRate, durationMs: number, signal: AbortSignal): Promise<() => void>
}

const redisResponse = z.object({ result: z.int().nonnegative() })

export function createAuthLimiter(deployment: ServerAuthDeployment, transport: typeof fetch = fetch): AuthLimiter {
  async function command(command: (string | number)[], signal: AbortSignal) {
    const response = await transport(deployment.limiter.origin, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deployment.limiter.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
      signal,
      redirect: 'error',
      cache: 'no-store',
    })
    if (!response.ok) throw new Error('Identity limiter unavailable')
    return redisResponse.parse(await response.json()).result
  }

  return {
    async reserve(bucket, key, settings, durationMs, signal) {
      const digest = createHmac('sha256', deployment.gatewaySecret)
        .update(JSON.stringify([deployment.environment, deployment.issuer, bucket, key])).digest('hex')
      const scope = `identity:{${digest}}`
      const events = `${scope}:requests`
      const leases = `${scope}:leases`
      const requestId = randomUUID()
      const retry = await command(['EVAL', acquire, 2, events, leases,
        settings.windowMs, settings.limit, settings.concurrency, durationMs, requestId], signal)
      if (retry) throw new AuthRateLimited(Math.ceil(retry / 1000))
      return () => {
        void command(['ZREM', leases, requestId], AbortSignal.timeout(Math.min(Math.max(1, durationMs), 2000))).catch(() => undefined)
      }
    },
  }
}
