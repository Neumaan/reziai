import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { governanceAudit, governanceContract, governanceStatus, operatorReceipt, settingsHistory } from '@resume-studio/api-contract/governance'
import { parseSettingsJson } from '@resume-studio/config/draft'
import { operatorRequestBytes } from '@resume-studio/config/governance'
import { GovernanceError } from '@resume-studio/db/governance'
import type { createGovernance } from '@resume-studio/db/governance'
import { authenticatedHandler } from './auth.ts'
import type { AuthDependencies } from './auth.ts'

type Modules = ReturnType<typeof createGovernance>
class SettingsJsonBody {
  readonly source: string
  readonly value: unknown

  constructor(source: string, value: unknown) {
    this.source = source
    this.value = value
  }
}

const errors = { invalid_request: 400, access_denied: 403, not_found: 404, conflict: 409, unavailable: 503 } as const

export function registerGovernanceRoutes(app: FastifyInstance, auth: AuthDependencies, governance: Modules) {
  // Hosted settings, governance and deployment bootstrap remain outside this composition.
  if (auth.deployment.environment !== 'test') throw new Error('Governance HTTP fixture requires test deployment')
  const authenticate = authenticatedHandler(auth, governance.readPublishedRuntime)

  const post = { bodyLimit: operatorRequestBytes }
  const wrap = (run: NonNullable<Parameters<typeof authenticate>[3]>) =>
    (request: FastifyRequest, reply: FastifyReply) => authenticate(request, reply, 'governance', async (req, res, actor) => {
      try {
        return await run(req, res, actor)
      } catch (error) {
        const status = error instanceof GovernanceError ? error.status : 'unavailable'
        return res.code(errors[status]).send({ status: governanceStatus.parse(status) })
      }
    })

  app.addHook('onReady', async () => governance.checkReadiness())
  app.setErrorHandler((_error, _request, reply) => {
    void reply.code(400).send({ status: 'invalid_request' })
  })
  app.addHook('onRequest', (_request, reply, done) => {
    reply.header('cache-control', 'no-store')
    reply.header('x-robots-tag', 'noindex, nofollow')
    reply.header('content-security-policy', "frame-ancestors 'none'; object-src 'none'; base-uri 'none'")
    done()
  })
  const { grant, revoke, transfer, history, validate, publish } = governanceContract
  const validatePath = validate['~orpc'].route.path!
  const publishPath = publish['~orpc'].route.path!
  // Keep Fastify's secure JSON decode and per-route body limit. Only the two
  // settings routes also need the original spelling for exact numeric validation.
  const defaultJson = app.getDefaultJsonParser('error', 'error')
  app.removeContentTypeParser('application/json')
  app.addContentTypeParser<string>('application/json', { parseAs: 'string' }, (request, source, done) =>
    defaultJson(request, source, (error, value) => {
      if (error) return done(error)
      const path = request.routeOptions.url
      if (path !== validatePath && path !== publishPath) return done(null, value)
      // Match the secure decoder's existing acceptance of a leading BOM.
      const json = source.charCodeAt(0) === 0xFEFF ? source.slice(1) : source
      done(null, new SettingsJsonBody(json, value))
    }))
  app.post(grant['~orpc'].route.path!, post, wrap(async (request, reply, actor) =>
    reply.send(await governance.grant(actor, request.body))))
  app.post(revoke['~orpc'].route.path!, post, wrap(async (request, reply, actor) =>
    reply.send(await governance.revoke(actor, request.body))))
  app.post(transfer['~orpc'].route.path!, post, wrap(async (request, reply, actor) =>
    reply.send(await governance.transfer(actor, request.body))))
  app.post(validatePath, post, wrap(async (request, reply, actor) => {
    if (!(request.body instanceof SettingsJsonBody)) throw new GovernanceError('invalid_request')
    const result = await governance.validateSettings(actor, request.body.source)
    const statuses = { valid: 200, invalid: 400, stale: 409, unavailable: 503 }
    return reply.code(statuses[result.status]).send(result)
  }))
  app.get(history['~orpc'].route.path!, { exposeHeadRoute: false }, wrap(async (_request, reply, actor) =>
    reply.send(governanceAudit.parse(await auditProjection(governance, actor)))))
  if (governance.readPublishedRuntime) {
    const { rollback, settingsHistory: publicationHistory, publishGovernance, approveCommerce } = governanceContract
    app.post(publishPath, post, wrap(async (request, reply, actor) => {
      if (!(request.body instanceof SettingsJsonBody)) throw new GovernanceError('invalid_request')
      try {
        parseSettingsJson(request.body.source, 'publish')
      } catch {
        throw new GovernanceError('invalid_request')
      }
      return reply.send(operatorReceipt.parse(await governance.publishSettings(actor, request.body.value)))
    }))
    app.post(rollback['~orpc'].route.path!, post, wrap(async (request, reply, actor) =>
      reply.send(operatorReceipt.parse(await governance.rollbackSettings(actor, request.body)))))
    app.post(publicationHistory['~orpc'].route.path!, post, wrap(async (request, reply, actor) =>
      reply.send(settingsHistory.parse(await governance.publicationHistory(actor, request.body)))))
    app.post(publishGovernance['~orpc'].route.path!, post, wrap(async (request, reply, actor) =>
      reply.send(operatorReceipt.parse(await governance.publishGovernance(actor, request.body)))))
    app.post(approveCommerce['~orpc'].route.path!, post, wrap(async (request, reply, actor) =>
      reply.send(operatorReceipt.parse(await governance.approveCommerce(actor, request.body)))))
  }
}

async function auditProjection(governance: Modules, actor: Parameters<Modules['governanceHistory']>[0]) {
  return (await governance.governanceHistory(actor)).map((entry) => ({ ...entry, occurredAt: entry.occurredAt.toISOString() }))
}
