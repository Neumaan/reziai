import { z } from 'zod'

export const deploymentEnvironments = ['development', 'test', 'staging', 'production'] as const
export const deploymentEnvironment = z.enum(deploymentEnvironments)
const origin = z.url().refine((value) => {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value
}, 'Use a canonical HTTP origin without credentials, path, query, or fragment')

const siteBindings = z.object({
  APP_ENVIRONMENT: deploymentEnvironment,
  PUBLIC_ORIGIN: origin,
})
const apiBindings = siteBindings.extend({
  PORT: z.union([z.number(), z.string().regex(/^\d+$/).transform(Number)]).pipe(
    z.int().min(1).max(65535),
  ),
})
const databaseBindings = z.object({
  APP_ENVIRONMENT: deploymentEnvironment,
  DATABASE_URL: z.url(),
  DATABASE_TIMEOUT_MS: z.coerce.number().int().min(250).max(30_000).default(5000),
})
const loopback = ['localhost', '127.0.0.1', '[::1]']

export class DeploymentConfigError extends Error {
  constructor(fields: readonly string[]) {
    super(`Invalid deployment bindings: ${fields.join(', ')}`)
    this.name = 'DeploymentConfigError'
  }
}

function validate<T>(schema: z.ZodType<T>, bindings: unknown): T {
  const result = schema.safeParse(bindings)
  if (!result.success) {
    const fields = result.error.issues.map(({ path }) => path.join('.') || 'bindings')
    throw new DeploymentConfigError([...new Set(fields)])
  }
  return result.data
}

function siteDeployment(bindings: z.infer<typeof siteBindings>) {
  const { APP_ENVIRONMENT: environment, PUBLIC_ORIGIN: origin } = bindings
  const url = new URL(origin)
  const isLocal = loopback.includes(url.hostname)
  const isHosted = environment === 'staging' || environment === 'production'

  if (isHosted ? (url.protocol !== 'https:' || isLocal) : !isLocal) {
    throw new DeploymentConfigError(['PUBLIC_ORIGIN'])
  }

  return Object.freeze({ environment, origin })
}

export function readSiteDeployment(bindings: unknown) {
  return siteDeployment(validate(siteBindings, bindings))
}

export function readApiDeployment(bindings: unknown) {
  const inputs = validate(apiBindings, bindings)
  return Object.freeze({ ...siteDeployment(inputs), port: inputs.PORT })
}

export function readDatabaseDeployment(bindings: unknown) {
  const inputs = validate(databaseBindings, bindings)
  const url = new URL(inputs.DATABASE_URL)
  const isHosted = inputs.APP_ENVIRONMENT === 'staging' || inputs.APP_ENVIRONMENT === 'production'
  const allowedOptions = ['sslmode', 'channel_binding']
  const isLocal = loopback.includes(url.hostname)
  const hostsMatch = Boolean(url.hostname) && (isHosted ? !isLocal : isLocal)
  const optionsMatch = [...url.searchParams.keys()].every(
    (key) => allowedOptions.includes(key) && url.searchParams.getAll(key).length === 1,
  )
  const tlsVerified = !isHosted || (url.username && url.password && url.searchParams.get('sslmode') === 'verify-full')

  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !hostsMatch || !url.pathname.slice(1) ||
    url.hash || !optionsMatch || !tlsVerified) {
    throw new DeploymentConfigError(['DATABASE_URL'])
  }

  return Object.freeze({ connectionUrl: inputs.DATABASE_URL, timeoutMs: inputs.DATABASE_TIMEOUT_MS })
}

export type DatabaseDeployment = ReturnType<typeof readDatabaseDeployment>

// An auth-enabled deployment before publication is an isolated verification deployment.
const authToggle = z.object({ AUTH_MODE: z.literal('verification').optional() })
const verificationEnvironment = deploymentEnvironment.exclude(['production'])
const secretBinding = z.string().min(32).max(512).regex(/^[!-~]+$/)
const browserAuthBindings = siteBindings.extend({
  APP_ENVIRONMENT: verificationEnvironment,
  AUTH_MODE: z.literal('verification'),
  CLERK_PUBLISHABLE_KEY: z.string().regex(/^pk_test_[A-Za-z0-9_-]+$/).max(512),
})
const gatewayAuthBindings = siteBindings.extend({
  APP_ENVIRONMENT: verificationEnvironment,
  AUTH_MODE: z.literal('verification'),
  AUTH_API_ORIGIN: origin,
  AUTH_GATEWAY_SECRET: secretBinding,
})
const serverAuthBindings = browserAuthBindings.extend({
  CLERK_SECRET_KEY: z.string().regex(/^sk_test_[A-Za-z0-9_-]+$/).max(512),
  CLERK_JWT_KEYS: z.string().min(1).max(8192),
  CLERK_AUDIENCE: z.string().min(1).max(256).optional(),
  CLERK_TOKEN_LIFETIME_MS: z.coerce.number().int().min(1000).max(300_000),
  CLERK_MAX_SESSION_AGE_MS: z.coerce.number().int().positive().max(86_400_000 * 365),
  CLERK_ACTIVITY_QUALIFIED: z.enum(['true', 'false']).default('false'),
  AUTH_GATEWAY_SECRET: secretBinding,
  UPSTASH_REDIS_REST_URL: origin,
  UPSTASH_REDIS_REST_TOKEN: secretBinding,
})

function clerkIssuer(publishableKey: string) {
  try {
    const host = atob(publishableKey.slice('pk_test_'.length).replaceAll('-', '+').replaceAll('_', '/'))
    if (!/^[a-z0-9][a-z0-9-]*\.clerk\.accounts\.dev\$$/.test(host)) throw new Error()
    return `https://${host.slice(0, -1)}`
  } catch {
    throw new DeploymentConfigError(['CLERK_PUBLISHABLE_KEY'])
  }
}

export function readBrowserAuthDeployment(bindings: unknown) {
  if (!validate(authToggle, bindings).AUTH_MODE) return undefined
  const inputs = validate(browserAuthBindings, bindings)
  return Object.freeze({ ...siteDeployment(inputs), environment: inputs.APP_ENVIRONMENT,
    publishableKey: inputs.CLERK_PUBLISHABLE_KEY, issuer: clerkIssuer(inputs.CLERK_PUBLISHABLE_KEY) })
}

export function clerkAuthContentSecurityPolicy(deployment: NonNullable<ReturnType<typeof readBrowserAuthDeployment>>) {
  const { issuer } = deployment
  const challenge = 'https://challenges.cloudflare.com'
  const protection = 'https://*.protect.clerk.com'
  return [
    "default-src 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    `script-src 'self' ${issuer} ${challenge} ${protection}`,
    `connect-src 'self' ${issuer} ${protection}:*`,
    `frame-src ${issuer} ${challenge} ${protection}`,
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https://img.clerk.com",
  ].join('; ')
}

export function readGatewayAuthDeployment(bindings: unknown) {
  if (!validate(authToggle, bindings).AUTH_MODE) return undefined
  const inputs = validate(gatewayAuthBindings, bindings)
  const site = siteDeployment(inputs)
  siteDeployment({ APP_ENVIRONMENT: inputs.APP_ENVIRONMENT, PUBLIC_ORIGIN: inputs.AUTH_API_ORIGIN })
  if (inputs.AUTH_API_ORIGIN === site.origin) throw new DeploymentConfigError(['AUTH_API_ORIGIN'])
  return Object.freeze({ ...site, apiOrigin: inputs.AUTH_API_ORIGIN, gatewaySecret: inputs.AUTH_GATEWAY_SECRET })
}

export function readServerAuthDeployment(bindings: unknown) {
  const browser = readBrowserAuthDeployment(bindings)
  if (!browser) return undefined
  const inputs = validate(serverAuthBindings, bindings)
  const limiter = new URL(inputs.UPSTASH_REDIS_REST_URL)
  const hosted = browser.environment === 'staging'
  if (hosted ? limiter.protocol !== 'https:' || !limiter.hostname.endsWith('.upstash.io') :
      !(loopback.includes(limiter.hostname) || limiter.protocol === 'https:' && limiter.hostname.endsWith('.upstash.io'))) {
    throw new DeploymentConfigError(['UPSTASH_REDIS_REST_URL'])
  }
  const jwtKeys = inputs.CLERK_JWT_KEYS.split(',').map((key) => key.trim())
  if (jwtKeys.length > 2 || jwtKeys.some((key) => !/^-----BEGIN PUBLIC KEY-----[\sA-Za-z0-9+/=]+-----END PUBLIC KEY-----$/.test(key))) {
    throw new DeploymentConfigError(['CLERK_JWT_KEYS'])
  }
  return Object.freeze({
    ...browser,
    providerApiOrigin: 'https://api.clerk.com',
    audience: inputs.CLERK_AUDIENCE,
    jwtKeys: Object.freeze(jwtKeys),
    providerTokenLifetimeMs: inputs.CLERK_TOKEN_LIFETIME_MS,
    providerMaxSessionAgeMs: inputs.CLERK_MAX_SESSION_AGE_MS,
    providerActivityQualified: inputs.CLERK_ACTIVITY_QUALIFIED === 'true',
    secretKey: inputs.CLERK_SECRET_KEY,
    gatewaySecret: inputs.AUTH_GATEWAY_SECRET,
    limiter: Object.freeze({ origin: limiter.origin, token: inputs.UPSTASH_REDIS_REST_TOKEN }),
  })
}

export type ServerAuthDeployment = NonNullable<ReturnType<typeof readServerAuthDeployment>>
