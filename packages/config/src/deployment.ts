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
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(20).optional(),
})
const serverDatabaseBindings = databaseBindings.extend({
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(20).default(4),
  GOVERNANCE_DATABASE_URL: z.url().optional(),
  GOVERNANCE_AUTHORITY_DATABASE_URL: z.url().optional(),
  GOVERNANCE_AUTHORITY_CONNECTION_BUDGET: z.string().optional(),
  PRIVACY_DATABASE_URL: z.url().optional(),
  ELIGIBILITY_DATABASE_URL: z.url().optional(),
  POLICY_DATABASE_URL: z.url().optional(),
  COMMERCE_DATABASE_URL: z.url().optional(),
  DEPLOYMENT_ID: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,63}$/).optional(),
  OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(100).max(60_000).default(1000),
  OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(25),
})
const presentationSourceBindings = siteBindings.extend({
  PRESENTATION_API_ORIGIN: origin.optional(),
  PRESENTATION_TIMEOUT_MS: z.coerce.number().int().min(100).max(5000).default(400),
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

function validateDatabaseUrl(
  rawUrl: string,
  environment: z.infer<typeof deploymentEnvironment>,
  timeoutMs: number,
  poolMax: number | undefined,
  field: string,
) {
  const url = new URL(rawUrl)
  const isHosted = environment === 'staging' || environment === 'production'
  const allowedOptions = ['sslmode', 'channel_binding']
  const isLocal = loopback.includes(url.hostname)
  const hostsMatch = Boolean(url.hostname) && (isHosted ? !isLocal : isLocal)
  const optionsMatch = [...url.searchParams.keys()].every(
    (key) => allowedOptions.includes(key) && url.searchParams.getAll(key).length === 1,
  )
  const tlsVerified = !isHosted || (url.username && url.password && url.searchParams.get('sslmode') === 'verify-full')

  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !hostsMatch || !url.pathname.slice(1) ||
    url.hash || !optionsMatch || !tlsVerified) {
    throw new DeploymentConfigError([field])
  }

  return Object.freeze({
    connectionUrl: rawUrl,
    timeoutMs,
    ...(poolMax !== undefined ? { poolMax } : {}),
  })
}

export function readDatabaseDeployment(bindings: unknown) {
  const inputs = validate(databaseBindings, bindings)
  return validateDatabaseUrl(inputs.DATABASE_URL, inputs.APP_ENVIRONMENT, inputs.DATABASE_TIMEOUT_MS,
    inputs.DATABASE_POOL_MAX, 'DATABASE_URL')
}

export type DatabaseDeployment = Readonly<{ connectionUrl: string; timeoutMs: number; poolMax?: number }>

const authorityBudget = z.strictObject({
  peakProcesses: z.int().positive(),
  otherConnections: z.int().nonnegative(),
  reservedConnections: z.int().positive(),
  connectionLimit: z.int().positive(),
})

export function readServerDatabaseDeployments(bindings: unknown) {
  const inputs = validate(serverDatabaseBindings, bindings)
  const identity = validateDatabaseUrl(inputs.DATABASE_URL, inputs.APP_ENVIRONMENT, inputs.DATABASE_TIMEOUT_MS,
    inputs.DATABASE_POOL_MAX, 'DATABASE_URL')
  const roleEntries = [
    ['DATABASE_URL', identity],
    ...(inputs.GOVERNANCE_DATABASE_URL
      ? [['GOVERNANCE_DATABASE_URL', validateDatabaseUrl(inputs.GOVERNANCE_DATABASE_URL, inputs.APP_ENVIRONMENT,
        inputs.DATABASE_TIMEOUT_MS, inputs.DATABASE_POOL_MAX, 'GOVERNANCE_DATABASE_URL')] as const]
      : []),
    ...(inputs.PRIVACY_DATABASE_URL
      ? [['PRIVACY_DATABASE_URL', validateDatabaseUrl(inputs.PRIVACY_DATABASE_URL, inputs.APP_ENVIRONMENT,
        inputs.DATABASE_TIMEOUT_MS, inputs.DATABASE_POOL_MAX, 'PRIVACY_DATABASE_URL')] as const]
      : []),
    ...(inputs.ELIGIBILITY_DATABASE_URL
      ? [['ELIGIBILITY_DATABASE_URL', validateDatabaseUrl(inputs.ELIGIBILITY_DATABASE_URL, inputs.APP_ENVIRONMENT,
        inputs.DATABASE_TIMEOUT_MS, inputs.DATABASE_POOL_MAX, 'ELIGIBILITY_DATABASE_URL')] as const]
      : []),
    ...(inputs.POLICY_DATABASE_URL
      ? [['POLICY_DATABASE_URL', validateDatabaseUrl(inputs.POLICY_DATABASE_URL, inputs.APP_ENVIRONMENT,
        inputs.DATABASE_TIMEOUT_MS, inputs.DATABASE_POOL_MAX, 'POLICY_DATABASE_URL')] as const]
      : []),
    ...(inputs.COMMERCE_DATABASE_URL
      ? [['COMMERCE_DATABASE_URL', validateDatabaseUrl(inputs.COMMERCE_DATABASE_URL, inputs.APP_ENVIRONMENT,
        inputs.DATABASE_TIMEOUT_MS, inputs.DATABASE_POOL_MAX, 'COMMERCE_DATABASE_URL')] as const]
      : []),
  ] as const

  const hasCapabilityStore = Boolean(
    inputs.GOVERNANCE_DATABASE_URL || inputs.PRIVACY_DATABASE_URL ||
    inputs.ELIGIBILITY_DATABASE_URL || inputs.POLICY_DATABASE_URL || inputs.COMMERCE_DATABASE_URL,
  )
  if (hasCapabilityStore && !inputs.DEPLOYMENT_ID && inputs.GOVERNANCE_DATABASE_URL
      && (inputs.APP_ENVIRONMENT === 'test' || inputs.APP_ENVIRONMENT === 'development')) {
    throw new DeploymentConfigError(['DEPLOYMENT_ID'])
  }
  const governanceCommands = Boolean(inputs.GOVERNANCE_DATABASE_URL && inputs.APP_ENVIRONMENT === 'test')
  if (inputs.GOVERNANCE_AUTHORITY_DATABASE_URL && !inputs.GOVERNANCE_DATABASE_URL) {
    throw new DeploymentConfigError(['GOVERNANCE_DATABASE_URL'])
  }
  if (inputs.GOVERNANCE_AUTHORITY_DATABASE_URL && !['test', 'development'].includes(inputs.APP_ENVIRONMENT)) {
    throw new DeploymentConfigError(['APP_ENVIRONMENT'])
  }
  if (governanceCommands && !inputs.GOVERNANCE_AUTHORITY_DATABASE_URL) {
    throw new DeploymentConfigError(['GOVERNANCE_AUTHORITY_DATABASE_URL'])
  }
  const authority = inputs.GOVERNANCE_AUTHORITY_DATABASE_URL && validateDatabaseUrl(
    inputs.GOVERNANCE_AUTHORITY_DATABASE_URL, inputs.APP_ENVIRONMENT, inputs.DATABASE_TIMEOUT_MS,
    undefined, 'GOVERNANCE_AUTHORITY_DATABASE_URL',
  )
  let budget: z.infer<typeof authorityBudget> | undefined
  if (authority && inputs.GOVERNANCE_DATABASE_URL) {
    const writer = new URL(authority.connectionUrl)
    const settings = new URL(inputs.GOVERNANCE_DATABASE_URL)
    const target = (url: URL) => [url.hostname, url.port || '5432', decodeURIComponent(url.pathname)].join('/')
    if (!writer.username || target(writer) !== target(settings) || roleEntries.some(([, entry]) =>
      decodeURIComponent(new URL(entry.connectionUrl).username) === decodeURIComponent(writer.username))) {
      throw new DeploymentConfigError(['GOVERNANCE_AUTHORITY_DATABASE_URL'])
    }
    try {
      budget = authorityBudget.parse(JSON.parse(inputs.GOVERNANCE_AUTHORITY_CONNECTION_BUDGET ?? 'null'))
    } catch {
      throw new DeploymentConfigError(['GOVERNANCE_AUTHORITY_CONNECTION_BUDGET'])
    }
    const localPools = roleEntries.filter(([, entry]) => target(new URL(entry.connectionUrl)) === target(writer)).length
    if (budget.peakProcesses * (localPools * inputs.DATABASE_POOL_MAX + 1) + budget.otherConnections +
        budget.reservedConnections > budget.connectionLimit) {
      throw new DeploymentConfigError(['GOVERNANCE_AUTHORITY_CONNECTION_BUDGET'])
    }
  }
  if (hasCapabilityStore) {
    if (inputs.APP_ENVIRONMENT === 'staging' || inputs.APP_ENVIRONMENT === 'production') {
      throw new DeploymentConfigError(['APP_ENVIRONMENT'])
    }
    if (!inputs.GOVERNANCE_DATABASE_URL) {
      throw new DeploymentConfigError(['GOVERNANCE_DATABASE_URL'])
    }
    if (!inputs.DEPLOYMENT_ID) {
      throw new DeploymentConfigError(['DEPLOYMENT_ID'])
    }
    const usernames = new Set<string>()
    for (const [field, entry] of roleEntries) {
      const username = decodeURIComponent(new URL(entry.connectionUrl).username)
      if (!username || usernames.has(username)) {
        throw new DeploymentConfigError([field])
      }
      usernames.add(username)
    }
  }

  return Object.freeze({
    environment: inputs.APP_ENVIRONMENT,
    timeoutMs: inputs.DATABASE_TIMEOUT_MS,
    poolMax: inputs.DATABASE_POOL_MAX,
    deploymentId: inputs.DEPLOYMENT_ID,
    outboxPollIntervalMs: inputs.OUTBOX_POLL_INTERVAL_MS,
    outboxBatchSize: inputs.OUTBOX_BATCH_SIZE,
    identity,
    governance: roleEntries.find(([field]) => field === 'GOVERNANCE_DATABASE_URL')?.[1],
    authority: authority || undefined,
    authorityBudget: budget,
    privacy: roleEntries.find(([field]) => field === 'PRIVACY_DATABASE_URL')?.[1],
    eligibility: roleEntries.find(([field]) => field === 'ELIGIBILITY_DATABASE_URL')?.[1],
    policy: roleEntries.find(([field]) => field === 'POLICY_DATABASE_URL')?.[1],
    commerce: roleEntries.find(([field]) => field === 'COMMERCE_DATABASE_URL')?.[1],
  })
}

export type ServerDatabaseDeployments = ReturnType<typeof readServerDatabaseDeployments>

// Topic 7.8 §3.5: the private commerce-to-verifier socket lives in a
// deployment-specific directory provisioned by the trusted service launcher.
// Only the syntactic contract is checked here; ownership, modes and the
// no-symlink rule are verified against the live filesystem at use time.
const socketDirectoryPath = z.string().min(1).max(512).refine((value) => {
  if (!value.startsWith('/')) return false
  const segments = value.slice(1).split('/')
  return segments.length > 0 && segments.every((segment) =>
    segment.length > 0 && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(segment)) && !value.endsWith('/')
})

const verifierBindings = z.strictObject({
  APP_ENVIRONMENT: z.enum(['development', 'test']),
  DEPLOYMENT_ID: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,63}$/),
  COMMERCE_DATABASE_ENDPOINT: z.url(),
  COMMERCE_VERIFIER_DATABASE_URL: z.url(),
  COMMERCE_VERIFIER_SOCKET_DIR: socketDirectoryPath,
  DATABASE_TIMEOUT_MS: z.coerce.number().int().min(250).max(30_000).default(5000),
})

// Topic 7.8 §§1.1–2: the verifier database login is a distinct authenticated
// user on the same local database and deployment as the ordinary commerce pool.
// It never receives pool settings: the composition holds one short-lived
// connection per command (§2 fixture composition).
export function readVerifierDeployment(bindings: unknown) {
  const inputs = validate(verifierBindings, bindings)
  const commerce = validateDatabaseUrl(inputs.COMMERCE_DATABASE_ENDPOINT, inputs.APP_ENVIRONMENT,
    inputs.DATABASE_TIMEOUT_MS, undefined, 'COMMERCE_DATABASE_ENDPOINT')
  const database = validateDatabaseUrl(inputs.COMMERCE_VERIFIER_DATABASE_URL, inputs.APP_ENVIRONMENT,
    inputs.DATABASE_TIMEOUT_MS, undefined, 'COMMERCE_VERIFIER_DATABASE_URL')
  const commerceUrl = new URL(commerce.connectionUrl)
  const verifierUrl = new URL(database.connectionUrl)
  const sameLocalDatabase = commerceUrl.protocol === verifierUrl.protocol &&
    commerceUrl.hostname === verifierUrl.hostname && commerceUrl.port === verifierUrl.port &&
    decodeURIComponent(commerceUrl.pathname) === decodeURIComponent(verifierUrl.pathname)
  if (commerceUrl.password || !commerceUrl.username || !sameLocalDatabase || !verifierUrl.username ||
    decodeURIComponent(verifierUrl.username) === decodeURIComponent(commerceUrl.username)) {
    throw new DeploymentConfigError(['COMMERCE_VERIFIER_DATABASE_URL'])
  }
  return Object.freeze({
    environment: inputs.APP_ENVIRONMENT,
    deploymentId: inputs.DEPLOYMENT_ID,
    database,
    socketDirectory: inputs.COMMERCE_VERIFIER_SOCKET_DIR,
  })
}

export type VerifierDeployment = ReturnType<typeof readVerifierDeployment>

export function readVerifierSocketDirectory(bindings: unknown): string | undefined {
  const inputs = validate(z.strictObject({
    COMMERCE_VERIFIER_SOCKET_DIR: socketDirectoryPath.optional(),
  }), bindings)
  return inputs.COMMERCE_VERIFIER_SOCKET_DIR
}

export function readPresentationSourceDeployment(bindings: unknown) {
  const site = readSiteDeployment(bindings)
  const inputs = validate(presentationSourceBindings, bindings)
  if (!inputs.PRESENTATION_API_ORIGIN) return undefined
  siteDeployment({ APP_ENVIRONMENT: site.environment, PUBLIC_ORIGIN: inputs.PRESENTATION_API_ORIGIN })
  if (inputs.PRESENTATION_API_ORIGIN === site.origin) {
    throw new DeploymentConfigError(['PRESENTATION_API_ORIGIN'])
  }
  return Object.freeze({
    environment: site.environment,
    apiOrigin: inputs.PRESENTATION_API_ORIGIN,
    timeoutMs: inputs.PRESENTATION_TIMEOUT_MS,
  })
}

export function readPresentationSourceTimeoutMs(bindings: unknown): number {
  readSiteDeployment(bindings)
  return validate(presentationSourceBindings, bindings).PRESENTATION_TIMEOUT_MS
}

export type PresentationSourceDeployment = NonNullable<ReturnType<typeof readPresentationSourceDeployment>>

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
