import assert from 'node:assert/strict'
import { test } from 'node:test'
import { foundationPresentation } from '@resume-studio/config/presentation'
import { projectionSnapshot, seedPresentationProjection } from '@resume-studio/config/projection'
import { loadMarketingPresentation } from '../src/presentation.ts'

test('R-3 marketing SSR loader consumes live same-environment presentation projection and falls back safely', async () => {
  const valid = projectionSnapshot('development', 3, {
    ...foundationPresentation,
    version: 'presentation.3',
    brand: { ...foundationPresentation.brand, '--rs-brand-highlight': '#FFEAA7' },
  })
  const loaded = await loadMarketingPresentation(
    {
      APP_ENVIRONMENT: 'development',
      PUBLIC_ORIGIN: 'http://localhost:8787',
      PRESENTATION_API_ORIGIN: 'http://127.0.0.1:10123',
    },
    async () => Response.json(valid),
  )
  assert.equal(loaded.publicationVersion, 3)
  assert.equal(loaded.presentation.brand['--rs-brand-highlight'], '#FFEAA7')

  // Cross-environment mismatch or API outage falls back to validated seed
  const wrongEnv = projectionSnapshot('test', 7, valid.projection.presentation)
  assert.deepEqual(
    await loadMarketingPresentation(
      {
        APP_ENVIRONMENT: 'development',
        PUBLIC_ORIGIN: 'http://localhost:8787',
        PRESENTATION_API_ORIGIN: 'http://127.0.0.1:10123',
      },
      async () => Response.json(wrongEnv),
    ),
    seedPresentationProjection,
  )
  assert.deepEqual(
    await loadMarketingPresentation(
      {
        APP_ENVIRONMENT: 'development',
        PUBLIC_ORIGIN: 'http://localhost:8787',
        PRESENTATION_API_ORIGIN: 'http://127.0.0.1:10123',
      },
      async () => { throw new Error('network down') },
    ),
    seedPresentationProjection,
  )
})
