import { z } from 'zod'
import { deploymentEnvironment } from './deployment.ts'
import { componentVersion } from './versions.ts'

export const privacyNoticeBytes = 16 * 1024
export const optionalAnalyticsPurpose = 'optional-analytics' as const

const encoder = new TextEncoder()

const noticeText = z.string().max(privacyNoticeBytes).superRefine((text, ctx) => {
  if (!text.trim() || encoder.encode(text).byteLength > privacyNoticeBytes) {
    ctx.addIssue({ code: 'custom', path: [], message: 'Notice text must be bounded plain text' })
  }
  if (/[<>]/.test(text) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
    ctx.addIssue({ code: 'custom', path: [], message: 'Notice text must not contain markup or control characters' })
  }
})

export const privacyNoticeSchema = z.strictObject({
  version: componentVersion,
  text: noticeText,
})

const optionalAnalyticsSchema = z.strictObject({
  consent: z.literal('explicit-opt-in'),
  defaultDecision: z.literal('denied'),
  withdrawal: z.literal('immediate'),
  noticeVersion: componentVersion,
})

const purposesSchema = z.strictObject({
  [optionalAnalyticsPurpose]: optionalAnalyticsSchema,
})

export const privacyDraftValuesSchema = z.strictObject({
  notice: privacyNoticeSchema,
  purposes: purposesSchema,
}).superRefine((values, ctx) => {
  if (values.purposes[optionalAnalyticsPurpose].noticeVersion !== values.notice.version) {
    ctx.addIssue({ code: 'custom', path: ['purposes', optionalAnalyticsPurpose, 'noticeVersion'],
      message: 'Purpose must reference the current notice version' })
  }
})

export const privacyPolicySchema = z.strictObject({
  schemaVersion: z.literal(1),
  version: componentVersion,
  environment: deploymentEnvironment,
  notice: privacyNoticeSchema,
  purposes: purposesSchema,
}).superRefine((policy, ctx) => {
  if (policy.purposes[optionalAnalyticsPurpose].noticeVersion !== policy.notice.version) {
    ctx.addIssue({ code: 'custom', path: ['purposes', optionalAnalyticsPurpose, 'noticeVersion'],
      message: 'Purpose must reference the current notice version' })
  }
})

export type PrivacyPolicy = z.output<typeof privacyPolicySchema>
export type PrivacyDraftValues = z.output<typeof privacyDraftValuesSchema>
