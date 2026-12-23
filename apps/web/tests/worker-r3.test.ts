import assert from 'node:assert/strict'
import { test } from 'node:test'
import { foundationPresentation } from '@resume-studio/config/presentation'
import {
  legalProjectionSnapshot, projectionSnapshot, publicLegalProjection, seedPresentationProjection,
} from '@resume-studio/config/projection'
import { routes } from '@resume-studio/config/routes'
import { legalPolicyFixture } from '../../../packages/config/tests/legal-fixture.ts'
import { createWorkspaceWorker } from '../worker.ts'

test('R-3 workspace worker serves live validated presentation projection and fails closed on outages or downgrades', async () => {
  let upstreamPayload: unknown = seedPresentationProjection
  let upstreamOk = true
  const worker = createWorkspaceWorker(async () => {
    if (!upstreamOk) return new Response('unavailable', { status: 503 })
    return Response.json(upstreamPayload)
  })

  const env = {
    APP_ENVIRONMENT: 'development',
    PUBLIC_ORIGIN: 'http://localhost:8787',
    PRESENTATION_API_ORIGIN: 'http://127.0.0.1:10123',
    ASSETS: { fetch: async () => new Response('ok', { status: 200 }) },
  }

  const req = () => new Request(`${env.PUBLIC_ORIGIN}${routes.workspacePresentation}`)

  // 1. Live updated snapshot from API admits monotonically and reaches /app/presentation
  upstreamPayload = projectionSnapshot('development', 4, {
    ...foundationPresentation,
    version: 'presentation.4',
    brand: { ...foundationPresentation.brand, '--rs-brand-highlight': '#FFDF94' },
  })
  const first = await worker.fetch(req(), env)
  assert.equal(first.status, 200)
  assert.deepEqual(await first.json(), {
    schemaVersion: 1,
    publicationVersion: 4,
    presentation: {
      schemaVersion: 1,
      version: 'presentation.4',
      brand: { ...foundationPresentation.brand, '--rs-brand-highlight': '#FFDF94' },
    },
  })

  // 2. Downgrade (publicationVersion 2 < 4) and API outage preserve last valid projection (v4)
  upstreamPayload = projectionSnapshot('development', 2, foundationPresentation)
  assert.equal((await (await worker.fetch(req(), env)).json()).publicationVersion, 4)

  upstreamOk = false
  assert.equal((await (await worker.fetch(req(), env)).json()).publicationVersion, 4)

  // 3. Cloudflare service binding env.API works even without PRESENTATION_API_ORIGIN
  const workerViaBinding = createWorkspaceWorker()
  const v5 = projectionSnapshot('development', 5, {
    ...foundationPresentation,
    version: 'presentation.5',
  })
  const bound = await workerViaBinding.fetch(req(), {
    APP_ENVIRONMENT: 'development',
    PUBLIC_ORIGIN: 'http://localhost:8787',
    API: { fetch: async () => Response.json(v5) },
    ASSETS: env.ASSETS,
  })
  assert.equal((await bound.json()).publicationVersion, 5)

  // 4. Invalid PRESENTATION_API_ORIGIN in env fails closed at worker boundary (503)
  const misconfigured = await worker.fetch(req(), {
    ...env,
    PRESENTATION_API_ORIGIN: 'https://api.example.com',
  })
  assert.equal(misconfigured.status, 503)

  // 5. /app/legal serves monotonic legal projection and ignores downgrades/outages
  let legalPayload: unknown = undefined
  let legalUpstreamOk = true
  const legalWorker = createWorkspaceWorker(async () => {
    if (!legalUpstreamOk) return new Response('down', { status: 503 })
    return Response.json(legalPayload)
  })
  const legalReq = () => new Request(`${env.PUBLIC_ORIGIN}${routes.workspaceLegal}`)
  const lp4 = legalPolicyFixture('development')
  legalPayload = legalProjectionSnapshot('development', publicLegalProjection(4, lp4))
  const legalFirst = await legalWorker.fetch(legalReq(), env)
  assert.equal(legalFirst.status, 200)
  assert.equal(legalFirst.headers.get('Cache-Control'), 'no-store')
  const legalJson4 = await legalFirst.json()
  assert.equal(legalJson4.status, 'available')
  assert.equal(legalJson4.publicationVersion, 4)

  // Regressing publicationVersion 2 < 4 or API outage retains v4 in monotonic cache
  legalPayload = legalProjectionSnapshot('development', publicLegalProjection(2, lp4))
  assert.equal((await (await legalWorker.fetch(legalReq(), env)).json()).publicationVersion, 4)
  legalUpstreamOk = false
  assert.equal((await (await legalWorker.fetch(legalReq(), env)).json()).publicationVersion, 4)

  // Service binding env.API works for /app/legal without PRESENTATION_API_ORIGIN
  const lp5 = { ...lp4, version: 'legal.5' }
  const legalV5 = legalProjectionSnapshot('development', publicLegalProjection(5, lp5))
  const boundLegal = await createWorkspaceWorker().fetch(legalReq(), {
    APP_ENVIRONMENT: 'development',
    PUBLIC_ORIGIN: 'http://localhost:8787',
    API: { fetch: async () => Response.json(legalV5) },
    ASSETS: env.ASSETS,
  })
  assert.equal((await boundLegal.json()).publicationVersion, 5)
})
