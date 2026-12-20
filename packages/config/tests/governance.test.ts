import assert from 'node:assert/strict'
import { test } from 'node:test'
import { governancePolicySchema } from '../src/governance.ts'

const policy = {
  schemaVersion: 1, version: 'roles.1', environment: 'test',
  ownerRoles: ['founder-policy'],
  roles: [
    { id: 'operator-demo', kind: 'operator', permissions: [{ action: 'settings.validate', section: 'presentation' }] },
    { id: 'founder-policy', kind: 'founder', permissions: [
      { action: 'governance.policy.change' },
      { action: 'governance.role.grant', role: 'operator-demo' },
    ] },
  ],
}

test('normalizes a typed role policy and rejects privileges outside the deployed contract', () => {
  const parsed = governancePolicySchema.parse(policy)
  assert.deepEqual(parsed.roles.map(({ id }) => id), ['founder-policy', 'operator-demo'])
  assert.deepEqual(parsed, governancePolicySchema.parse({ ...policy, roles: [...policy.roles].reverse() }))
  assert.equal(governancePolicySchema.safeParse({ ...policy, ownerRoles: ['operator-demo'] }).success, false)
  for (const permission of [{ action: 'settings.*' }, { action: 'settings.publish', section: '*' },
    { action: 'settings.rollback', section: 'governance' }, { action: 'governance.role.grant', role: 'unknown' },
    { action: 'release.approve' }, { action: 'governance.policy.change', accountId: 'foreign' }]) {
    assert.equal(governancePolicySchema.safeParse({ ...policy, roles: [
      ...policy.roles, { id: 'invalid', kind: 'founder', permissions: [permission] },
    ] }).success, false)
  }
})
