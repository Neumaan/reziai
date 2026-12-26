import { z } from 'zod'
import { settingsSections } from './capabilities.ts'
import { deploymentEnvironment } from './deployment.ts'
import { componentVersion } from './versions.ts'

export { settingsSections } from './capabilities.ts'
export const settingsSectionSchema = z.enum(settingsSections)
export type SettingsSection = z.output<typeof settingsSectionSchema>
export const settingsActions = ['settings.validate', 'settings.history.read', 'settings.publish', 'settings.rollback'] as const
export type SettingsAction = typeof settingsActions[number]

export const changeReason = z.string().trim().min(1).max(500)
export const operatorRequestBytes = 64 * 1024
export const roleId = componentVersion
export const roleKind = z.enum(['founder', 'operator'])

const permissionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.enum(settingsActions), section: settingsSectionSchema }),
  z.strictObject({ action: z.literal('commerce.seller.transition'), section: z.literal('commerce') }),
  z.strictObject({ action: z.enum(['governance.role.grant', 'governance.role.revoke']), role: roleId }),
  z.strictObject({ action: z.enum(['governance.owner.transfer', 'governance.policy.change', 'governance.history.read']) }),
])
export type Permission = z.output<typeof permissionSchema>
export function permissionKey(permission: Permission) {
  if ('section' in permission) return `${permission.action}/${permission.section}`
  if ('role' in permission) return `${permission.action}/${permission.role}`
  return permission.action
}
function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0
}
const maxRoles = 64
const roleSchema = z.strictObject({
  id: roleId,
  kind: roleKind,
  permissions: z.array(permissionSchema).max(settingsActions.length * settingsSections.length + 2 * maxRoles + 4),
})
export const governancePolicyDraft = z.strictObject({
  schemaVersion: z.literal(1),
  ownerRoles: z.array(roleId).min(1).max(maxRoles),
  roles: z.array(roleSchema).min(1).max(maxRoles),
})
export const governancePolicySchema = z.strictObject({
  schemaVersion: governancePolicyDraft.shape.schemaVersion,
  version: componentVersion, environment: deploymentEnvironment,
  ownerRoles: governancePolicyDraft.shape.ownerRoles, roles: governancePolicyDraft.shape.roles,
}).superRefine((policy, ctx) => {
  const roles = new Map(policy.roles.map((role) => [role.id, role]))
  if (roles.size !== policy.roles.length) ctx.addIssue({ code: 'custom', path: ['roles'], message: 'Duplicate role' })
  if (new Set(policy.ownerRoles).size !== policy.ownerRoles.length ||
      policy.ownerRoles.some((id) => roles.get(id)?.kind !== 'founder')) {
    ctx.addIssue({ code: 'custom', path: ['ownerRoles'], message: 'Require distinct eligible founder roles' })
  }
  for (const [index, role] of policy.roles.entries()) {
    if (new Set(role.permissions.map(permissionKey)).size !== role.permissions.length ||
        role.permissions.some((permission) => 'role' in permission && !roles.has(permission.role))) {
      ctx.addIssue({ code: 'custom', path: ['roles', index, 'permissions'], message: 'Duplicate or unknown permission scope' })
    }
  }
}).transform((policy) => ({
  ...policy,
  ownerRoles: policy.ownerRoles.sort(compare),
  roles: policy.roles.sort((a, b) => compare(a.id, b.id)).map((role) => ({
    ...role, permissions: role.permissions.sort((a, b) => compare(permissionKey(a), permissionKey(b))),
  })),
}))
export type GovernancePolicy = z.output<typeof governancePolicySchema>

const requestFields = { requestId: z.uuid(), reason: changeReason, expectedPolicy: componentVersion }
const revision = z.int().positive().max(2_147_483_647)
export const grantInput = z.strictObject({
  ...requestFields, accountId: z.uuid(), roleId, expectedAssignment: z.null(),
})
export const revokeInput = z.strictObject({ ...requestFields, assignmentId: z.uuid() })
export const transferInput = z.strictObject({ ...requestFields, accountId: z.uuid(), expectedDesignation: revision })
export const bootstrapInput = z.strictObject({
  environment: deploymentEnvironment,
  deploymentId: componentVersion,
  requestId: z.uuid(),
  reason: changeReason,
  expectedActivePublication: z.null(),
  ownerId: z.uuid(),
  grants: z.array(z.strictObject({ accountId: z.uuid(), roleId, founderEvidence: componentVersion.optional() })).min(1).max(maxRoles),
  runtime: z.unknown(),
}).superRefine((plan, ctx) => {
  if (new Set(plan.grants.map(({ accountId, roleId: role }) => `${accountId}/${role}`)).size !== plan.grants.length) {
    ctx.addIssue({ code: 'custom', path: ['grants'], message: 'Duplicate initial grant' })
  }
}).transform((plan) => ({ ...plan, grants: plan.grants.sort((a, b) => compare(
  `${a.accountId}/${a.roleId}`, `${b.accountId}/${b.roleId}`,
)) }))

const bootstrapApproval = z.strictObject({
  reference: componentVersion, approverId: z.uuid(), executor: componentVersion,
  expiresAtMs: z.int().positive(), current: z.boolean(), plan: z.unknown(),
})
export const bootstrapApprovalSchema = bootstrapApproval.extend({ kind: z.literal('isolated-fixture') })
export const publicationBootstrapApprovalSchema = bootstrapApproval.extend({ kind: z.literal('local-publication') })
export const policyActivationInput = z.strictObject({
  targetId: z.uuid(), requestId: z.uuid(), reason: changeReason, policy: governancePolicySchema,
})

export function delegatedPermissions(policy: GovernancePolicy, roles: readonly GovernancePolicy['roles'][number][]) {
  const registry = new Map(policy.roles.map((role) => [role.id, role]))
  const visited = new Set<string>()
  const effective = new Map<string, Permission>()
  const pending = [...roles]
  while (pending.length) {
    const role = pending.pop()!
    if (visited.has(role.id)) continue
    visited.add(role.id)
    for (const permission of role.permissions) {
      effective.set(permissionKey(permission), permission)
      if (permission.action === 'governance.role.grant') {
        const target = registry.get(permission.role)
        if (target) pending.push(target)
      }
    }
  }
  return [...effective.values()]
}
