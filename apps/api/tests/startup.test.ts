import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createApi } from '../src/app.ts'

const inputs = {
  APP_ENVIRONMENT: 'test',
  PUBLIC_ORIGIN: 'http://localhost:8787',
  PORT: '10000',
  PRIVATE_VALUE: 'fixture',
}

test('starts the API only after validation and serves a non-cacheable liveness response', async (t) => {
  let ready = false
  const check = async () => {
    if (!ready) throw new Error('private database fixture information')
  }
  assert.throws(() => createApi({ ...inputs, PORT: undefined }, check), /PORT/)
  const { app, deployment } = createApi(inputs, check)
  t.after(() => app.close())

  assert.equal(deployment.port, 10000)
  const response = await app.inject({ method: 'GET', url: '/healthz' })
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.deepEqual(response.json(), { status: 'ok' })

  const unavailable = await app.inject({ method: 'GET', url: '/readyz' })
  assert.equal(unavailable.statusCode, 503)
  assert.deepEqual(unavailable.json(), { status: 'unavailable' })
  ready = true
  const readiness = await app.inject({ method: 'GET', url: '/readyz' })
  assert.equal(readiness.statusCode, 200)
  assert.deepEqual(readiness.json(), { status: 'ready' })

  const protectedRoute = await app.inject({ method: 'GET', url: '/app/resumes' })
  assert.equal(protectedRoute.statusCode, 404)
  assert.equal(protectedRoute.headers['cache-control'], 'no-store')
})
