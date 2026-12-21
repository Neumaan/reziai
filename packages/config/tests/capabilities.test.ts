import assert from 'node:assert/strict'
import { test } from 'node:test'
import { capabilityRegistry, orderCapabilities } from '../src/capabilities.ts'

test('orders dependencies before consumers and rejects cyclic or invalid declarations', () => {
  const ordered = orderCapabilities(capabilityRegistry)
  assert.ok(ordered.indexOf('identity.session') < ordered.indexOf('identity.restricted-enrollment'))
  assert.ok(ordered.indexOf('identity.session') < ordered.indexOf('eligibility.adult-market'))
  assert.throws(() => orderCapabilities({
    ...capabilityRegistry,
    'identity.session': { dependencies: ['identity.restricted-enrollment'] },
  }), /dependency cycle/)
  assert.throws(() => orderCapabilities({
    ...capabilityRegistry,
    'public.presentation': { dependencies: ['public.presentation'] },
  }), /dependency cycle/)
  const { 'identity.session': removed, ...broken } = capabilityRegistry
  assert.throws(() => orderCapabilities(broken as typeof capabilityRegistry), /Unknown capability dependency/)
})
