import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  legalProjectionSnapshot, publicLegalProjection, seedLegalProjection,
} from '@resume-studio/config/projection'
import { legalPolicyFixture } from '../../../packages/config/tests/legal-fixture.ts'
import { loadMarketingLegal } from '../src/legal.ts'

test('loadMarketingLegal admits valid same-environment legal projection and fails closed on errors', async () => {
  const legalPolicy = legalPolicyFixture('development')
  const validSnapshot = legalProjectionSnapshot('development', publicLegalProjection(4, legalPolicy))
  const bindings = {
    APP_ENVIRONMENT: 'development',
    PUBLIC_ORIGIN: 'http://localhost:8787',
    PRESENTATION_API_ORIGIN: 'http://127.0.0.1:10123',
  }

  const loaded = await loadMarketingLegal(bindings, async () => Response.json(validSnapshot))
  assert.equal(loaded.status, 'available')
  if (loaded.status !== 'available') assert.fail()
  assert.equal(loaded.publicationVersion, 4)
  assert.equal(loaded.contractual.version, legalPolicy.contractual.version)
  assert.equal(loaded.notice.version, legalPolicy.notice.version)

  // Foreign environment, outage, malformed JSON, or invalid bindings fail closed to unavailable
  const foreignEnv = legalProjectionSnapshot('test', publicLegalProjection(9, legalPolicyFixture('test')))
  assert.deepEqual(await loadMarketingLegal(bindings, async () => Response.json(foreignEnv)), seedLegalProjection)
  assert.deepEqual(await loadMarketingLegal(bindings, async () => { throw new Error('ECONNREFUSED') }), seedLegalProjection)
  assert.deepEqual(await loadMarketingLegal(bindings, async () => new Response('{bad', { status: 200 })), seedLegalProjection)
  assert.deepEqual(
    await loadMarketingLegal({ ...bindings, APP_ENVIRONMENT: 'invalid-env' }, async () => Response.json(validSnapshot)),
    seedLegalProjection,
  )
})
