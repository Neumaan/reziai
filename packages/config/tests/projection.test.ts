import assert from 'node:assert/strict'
import { test } from 'node:test'
import { foundationPresentation } from '../src/presentation.ts'
import {
  admitPresentationProjection, createPresentationCache, presentationProjection, presentationProjectionSchema,
  projectionSnapshot, safePresentationProjection, seedPresentationProjection, seedProjectionSnapshot,
} from '../src/projection.ts'

const presentation = (version: string, primary = '#112D55', highlight = '#F2C65F') => ({
  schemaVersion: 1 as const,
  version,
  brand: { ...foundationPresentation.brand, '--rs-brand-primary': primary, '--rs-brand-highlight': highlight },
})

test('validates a strict allowlisted public presentation projection and rejects actionable fields', () => {
  assert.equal(seedPresentationProjection.publicationVersion, 0)
  assert.equal(seedPresentationProjection.presentation.version, 'presentation.1')
  const published = presentationProjection(2, presentation('presentation.2'))
  assert.deepEqual(published, {
    schemaVersion: 1, publicationVersion: 2,
    presentation: presentation('presentation.2'),
  })
  for (const input of [
    { ...published, offers: [] },
    { ...published, capabilities: ['identity.session'] },
    { ...published, qualification: 'identity-verification.1' },
    { ...published, presentation: { ...published.presentation, capabilities: ['checkout'] } },
    { ...published, presentation: { ...published.presentation, extra: true } },
  ]) {
    assert.equal(presentationProjectionSchema.safeParse(input).success, false, JSON.stringify(input))
  }
  assert.throws(() => presentationProjection(2, presentation('presentation.2', '#FFFFFF')), /invalid|Validation/i)
  assert.throws(() => presentationProjection(-1, presentation('presentation.2')))
})

test('admits publication versions monotonically and preserves unchanged component versions', () => {
  let current = seedPresentationProjection
  assert.equal(admitPresentationProjection(current, seedPresentationProjection).status, 'duplicate')
  const unrelated = presentationProjection(2, foundationPresentation)
  const preserved = admitPresentationProjection(current, unrelated)
  assert.equal(preserved.status, 'admitted')
  if (preserved.status !== 'admitted') return
  assert.equal(preserved.changed, false)
  assert.equal(preserved.preservedComponent, true)
  assert.equal(preserved.current.publicationVersion, 2)
  assert.equal(preserved.current.presentation.version, 'presentation.1')
  current = preserved.current

  const changed = presentationProjection(3, presentation('presentation.2'))
  const next = admitPresentationProjection(current, changed)
  assert.equal(next.status, 'admitted')
  if (next.status !== 'admitted') return
  assert.equal(next.changed, true)
  assert.equal(next.preservedComponent, false)
  current = next.current

  const stale = admitPresentationProjection(current, presentationProjection(1, presentation('presentation.3')))
  assert.equal(stale.status, 'stale')
  assert.deepEqual(stale.current, current)
  const differentContent = presentationProjection(3, presentation('presentation.2', '#0F2E57'))
  assert.equal(admitPresentationProjection(current, differentContent).status, 'conflict')
  assert.equal(admitPresentationProjection(current, presentationProjection(3, presentation('presentation.3'))).status, 'conflict')
  assert.equal(admitPresentationProjection(current, changed).status, 'duplicate')
})

test('scopes the cache by environment, rejects reordered events and protects immutable component versions', () => {
  const cache = createPresentationCache('test')
  assert.deepEqual(cache.read(), seedProjectionSnapshot('test'))
  assert.throws(() => createPresentationCache('test', projectionSnapshot('development', 0, foundationPresentation)),
    /Invalid presentation cache seed/)

  const wrongEnvironment = cache.admit(projectionSnapshot('development', 2, presentation('presentation.2')))
  assert.equal(wrongEnvironment.status, 'environment_mismatch')
  const wrongScope = cache.admit({ ...projectionSnapshot('test', 2, presentation('presentation.2')),
    scope: 'private.presentation' as 'public.presentation' })
  assert.equal(wrongScope.status, 'scope_mismatch')
  assert.equal(cache.read().publicationVersion, 0)

  const first = cache.admit(projectionSnapshot('test', 2, presentation('presentation.2')))
  assert.equal(first.status, 'admitted')
  assert.equal(cache.admit(projectionSnapshot('test', 2, presentation('presentation.2'))).status, 'duplicate')
  assert.equal(cache.admit(projectionSnapshot('test', 1, foundationPresentation)).status, 'stale')
  assert.equal(cache.admit(projectionSnapshot('test', 1, presentation('presentation.3'))).status, 'stale')
  assert.equal(cache.admit(projectionSnapshot('test', 2, presentation('presentation.2', '#0F2E57'))).status, 'conflict')
  assert.equal(cache.read().publicationVersion, 2)
  assert.equal(cache.read().componentVersion, 'presentation.2')

  const rollback = cache.admit(projectionSnapshot('test', 3, foundationPresentation))
  assert.equal(rollback.status, 'admitted')
  if (rollback.status === 'admitted') {
    assert.equal(rollback.changed, true)
    assert.equal(cache.read().projection.presentation.version, 'presentation.1')
  }
  // A previously seen component version cannot change content under a later publication.
  const forged = cache.admit(projectionSnapshot('test', 4, presentation('presentation.2', '#0F2E57')))
  assert.equal(forged.status, 'conflict')
  assert.equal(cache.read().publicationVersion, 3)
  assert.equal(cache.admit(projectionSnapshot('test', 0, foundationPresentation)).status, 'stale')
  assert.deepEqual(cache.safeFallback(), cache.projection())
  assert.deepEqual(Object.keys(cache.safeFallback()).sort(), ['presentation', 'publicationVersion', 'schemaVersion'])
  assert.deepEqual(safePresentationProjection(undefined, 'test'), seedPresentationProjection)
  assert.deepEqual(safePresentationProjection(projectionSnapshot('development', 5, presentation('presentation.5')), 'test'),
    seedPresentationProjection)
  assert.deepEqual(safePresentationProjection(cache.read(), 'test'), cache.projection())
})

test('reordered delivery orders converge on the newest publication version', () => {
  const snapshots = [
    projectionSnapshot('test', 1, presentation('presentation.1', '#112D55')),
    projectionSnapshot('test', 2, presentation('presentation.2', '#0F2E57')),
    projectionSnapshot('test', 3, presentation('presentation.3', '#173A66')),
  ]
  for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0], [2, 0, 1], [1, 0, 2]]) {
    const cache = createPresentationCache('test')
    for (const index of order) cache.admit(snapshots[index])
    assert.equal(cache.read().publicationVersion, 3)
    assert.equal(cache.read().componentVersion, 'presentation.3')
    assert.equal(cache.read().projection.presentation.brand['--rs-brand-primary'], '#173A66')
  }
})
