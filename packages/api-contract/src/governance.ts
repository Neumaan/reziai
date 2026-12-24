import { oc } from '@orpc/contract'
import { z } from 'zod'
import { commerceApprovalInput } from '@resume-studio/config/commerce-route'
import { grantInput, revokeInput, transferInput } from '@resume-studio/config/governance'
import {
  draftValidationResultSchema, proposalSchema, publicationDiff, publishGovernanceInput, publishSettingsInput,
  rollbackSettingsInput, settingsHistoryInput,
} from '@resume-studio/config/draft'
import { routes } from '@resume-studio/config/routes'

const prefix = `/api${routes.operations}` as const
export const validateSettingsInput = proposalSchema
export const validateSettingsResult = draftValidationResultSchema
export const operatorReceipt = z.strictObject({ auditId: z.uuid(), targetId: z.uuid() })
const auditFields = z.strictObject({
  id: z.uuid(), actorId: z.uuid(), action: z.string(), targetId: z.uuid(),
  requestId: z.uuid(), reason: z.string(), occurredAt: z.iso.datetime(),
  summary: z.strictObject({
    accountId: z.uuid().optional(), roleId: z.string().optional(), policyVersion: z.string().optional(),
    deploymentId: z.string().optional(), approval: z.string().optional(), executor: z.string().optional(),
    assignments: z.array(z.strictObject({
      id: z.uuid(), accountId: z.uuid(), roleId: z.string(), founderEvidence: z.string().optional(),
    })).optional(),
    founderEvidence: z.string().optional(),
    outgoingId: z.uuid().optional(), incomingId: z.uuid().optional(),
    priorDesignationVersion: z.int().optional(), designationVersion: z.int().optional(),
    priorPolicyVersion: z.string().optional(),
    sections: publicationDiff.shape.sections.optional(), versions: publicationDiff.shape.versions.optional(),
    markets: publicationDiff.shape.markets,
  }),
})
export const governanceAudit = z.array(auditFields)
export const settingsHistory = z.array(z.strictObject({
  id: z.uuid(), version: z.int().positive(),
  action: z.enum(['settings.publish', 'settings.rollback']), occurredAt: z.iso.datetime(), changes: publicationDiff,
}))
export const governanceContract = {
  grant: oc.route({ method: 'POST', path: `${prefix}/access/grant` }).input(grantInput).output(operatorReceipt),
  revoke: oc.route({ method: 'POST', path: `${prefix}/access/revoke` }).input(revokeInput).output(operatorReceipt),
  transfer: oc.route({ method: 'POST', path: `${prefix}/access/transfer` }).input(transferInput)
    .output(z.union([operatorReceipt, z.strictObject({ status: z.literal('unchanged') })])),
  history: oc.route({ method: 'GET', path: `${prefix}/access/history` }).output(governanceAudit),
  validate: oc.route({ method: 'POST', path: `${prefix}/settings/validate` })
    .input(validateSettingsInput).output(validateSettingsResult),
  publish: oc.route({ method: 'POST', path: `${prefix}/settings/publish` }).input(publishSettingsInput).output(operatorReceipt),
  rollback: oc.route({ method: 'POST', path: `${prefix}/settings/rollback` }).input(rollbackSettingsInput).output(operatorReceipt),
  settingsHistory: oc.route({ method: 'POST', path: `${prefix}/settings/history` }).input(settingsHistoryInput).output(settingsHistory),
  publishGovernance: oc.route({ method: 'POST', path: `${prefix}/access/policy` }).input(publishGovernanceInput).output(operatorReceipt),
  approveCommerce: oc.route({ method: 'POST', path: routes.apiApproveCommerce }).input(commerceApprovalInput).output(operatorReceipt),
}
export const governanceStatus = z.enum(['invalid_request', 'access_denied', 'not_found', 'conflict', 'unavailable'])
