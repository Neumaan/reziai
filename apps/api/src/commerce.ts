import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  commerceOfferContract, commercePassContract, commerceOfferError, commercePassError,
  offerQuote, passStatus,
} from '@resume-studio/api-contract/commerce'
import { CommerceError } from '@resume-studio/db/commerce'
import type { createCommerceStore } from '@resume-studio/db/commerce'
import { canonicalMarketCode } from '@resume-studio/config/eligibility-policy'
import { authenticatedHandler } from './auth.ts'
import type { AuthDependencies, PublishedRuntimeReader } from './auth.ts'
import type { Identity, IdentityContext } from '@resume-studio/db/identity'

export type CommerceStoreApi = Pick<ReturnType<typeof createCommerceStore>,
  'environment' | 'issuer' | 'checkReadiness' | 'resolveCatalogPrice' | 'effectivePass'>

type Actor = IdentityContext & { accountId: string; identity: Identity }

// Typed error parity (Topic 12.1 §5 12.1.3): every commerce outcome maps to the approved
// HTTP status. Domain outcomes are typed denials; infrastructure failures map to
// 503 commerce_unavailable with a trace, never leaking internals.
const commerceOfferStatuses = {
  invalid_request: 400,
  access_denied: 403,
  offer_unavailable: 403,
  active_pass: 409,
  pending_checkout: 409,
  commerce_unavailable: 503,
} as const

const commercePassStatuses = {
  invalid_request: 400,
  access_denied: 403,
  stale_policy: 409,
  offer_unavailable: 403,
  active_pass: 409,
  pending_checkout: 409,
  conflict: 409,
  authority_unavailable: 503,
  not_found: 404,
  commerce_unavailable: 503,
} as const

// The offer and pass routes carry distinct error contracts; the mapper takes the
// matching status table and zod schema so a typed outcome never serializes against the
// wrong contract (offer errors never carry pass-only statuses and vice versa).
function commerceFailure(
  reply: FastifyReply, request: FastifyRequest, error: unknown,
  statuses: typeof commerceOfferStatuses | typeof commercePassStatuses,
  errorSchema: typeof commerceOfferError | typeof commercePassError,
) {
  if (reply.sent) return
  if (error instanceof CommerceError && error.status in statuses) {
    const status = error.status as keyof typeof statuses
    const code = statuses[status]
    if (code === 503) {
      return reply.code(503).send(errorSchema.parse({ status, trace: request.id }))
    }
    return reply.code(code).send(errorSchema.parse({ status }))
  }
  return reply.code(503).send(errorSchema.parse({ status: 'commerce_unavailable', trace: request.id }))
}

export function registerCommerceRoutes(
  app: FastifyInstance,
  auth: AuthDependencies,
  commerce: CommerceStoreApi,
  publishedRuntime?: PublishedRuntimeReader,
) {
  if (commerce.environment !== auth.deployment.environment || commerce.issuer !== auth.deployment.issuer) {
    throw new Error('Commerce HTTP requires matching identity deployment')
  }
  const authenticate = authenticatedHandler(auth, publishedRuntime)

  app.addHook('onReady', async () => commerce.checkReadiness())
  app.setErrorHandler((_error, _request, reply) => {
    void reply.code(400).send(commercePassError.parse({ status: 'invalid_request' }))
  })
  app.addHook('onRequest', (_request, reply, done) => {
    reply.header('cache-control', 'no-store')
    reply.header('x-robots-tag', 'noindex, nofollow')
    reply.header('content-security-policy', "frame-ancestors 'none'; object-src 'none'; base-uri 'none'")
    done()
  })

  const wrap = (
    run: (request: FastifyRequest, reply: FastifyReply, actor: Actor) => Promise<unknown>,
    statuses: typeof commerceOfferStatuses | typeof commercePassStatuses,
    errorSchema: typeof commerceOfferError | typeof commercePassError,
  ) =>
    (request: FastifyRequest, reply: FastifyReply) => authenticate(request, reply, 'protected', async (req, res, actor) => {
      try {
        return await run(req, res, actor)
      } catch (error) {
        return commerceFailure(res, req, error, statuses, errorSchema)
      }
    })

  // GET /api/commerce/offer — early-resolution offer quote (advisory fast path).
  // The response carries the resolved frozen price row's commercial identity for checkout
  // preparation (Topic 12.1 §3 item 6); admission authority stays inside admit_checkout.
  app.get(commerceOfferContract.resolve['~orpc'].route.path!, { exposeHeadRoute: false }, wrap(async (request, reply, actor) => {
    const query = request.query as Record<string, unknown> | undefined
    const market = typeof query?.market === 'string' ? query.market : undefined
    const sku = typeof query?.sku === 'string' ? query.sku : undefined
    const currency = typeof query?.currency === 'string' ? query.currency : undefined
    if (!market || !canonicalMarketCode.safeParse(market).success || !sku || !currency) {
      return reply.code(400).send(commerceOfferError.parse({ status: 'invalid_request' }))
    }
    const quote = await commerce.resolveCatalogPrice(actor, actor, { market, sku, currency })
    return reply.send(offerQuote.parse(quote))
  }, commerceOfferStatuses, commerceOfferError))

  // GET /api/commerce/pass — pass-status read (Topic 12.1 §1.4.9 ownership binding).
  // access_denied maps to HTTP 403 with zero pass fields.
  app.get(commercePassContract.status['~orpc'].route.path!, { exposeHeadRoute: false }, wrap(async (_request, reply, actor) => {
    const status = await commerce.effectivePass(actor, actor)
    return reply.send(passStatus.parse(status))
  }, commercePassStatuses, commercePassError))
}
