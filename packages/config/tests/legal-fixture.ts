import {
  legalAcceptanceScopeSchema,
  legalContractualBundleDigest,
  legalDocumentDigest,
  legalNoticeDigest,
  legalPolicySchema,
  legalQualificationSchema,
  localLegalQualification,
} from '../src/legal-policy.ts'
import type { LegalAcceptanceScope, LegalDraftValues, LegalPolicy } from '../src/legal-policy.ts'

export const legalQualificationId = 'legal-policy-acceptance.1'

export function legalDraftFixture(overrides: {
  qualification?: string
  noticeDocumentVersion?: string
  noticeText?: string
  noticeKind?: 'initial' | 'clarification' | 'material'
  tosVersion?: string
  tosText?: string
  refundVersion?: string
  refundText?: string
  contractualKind?: 'initial' | 'clarification' | 'material'
  reacceptanceRequired?: boolean
  requiresPrivacyNoticeBinding?: boolean
  acceptanceScope?: LegalAcceptanceScope
} = {}): LegalDraftValues {
  return {
    qualification: overrides.qualification ?? legalQualificationId,
    notice: {
      documentVersion: overrides.noticeDocumentVersion ?? 'synthetic-privacy-notice.1',
      title: 'Synthetic Privacy Notice',
      summary: 'Synthetic informational privacy notice fixture summary.',
      bodyPlainText: overrides.noticeText ?? 'SYNTHETIC TEST NOTICE - not production legal copy.',
      changeNotice: {
        kind: overrides.noticeKind ?? 'initial',
        summaryPlainText: 'Synthetic informational notice changelog entry.',
        announcedAt: '2026-12-20T00:00:00.000Z',
        effectiveAt: '2026-12-21T00:00:00.000Z',
      },
    },
    contractual: {
      documents: {
        'terms-of-service': {
          version: overrides.tosVersion ?? 'synthetic-tos.1',
          title: 'Synthetic Terms of Service',
          summary: 'Synthetic candidate terms fixture summary.',
          bodyPlainText: overrides.tosText ?? 'SYNTHETIC TEST TERMS - not production legal copy.',
        },
        'refund-pass-terms': {
          version: overrides.refundVersion ?? 'synthetic-refund.1',
          title: 'Synthetic Pass & Refund Rules',
          summary: 'Synthetic 30-day pass & refund fixture summary.',
          bodyPlainText: overrides.refundText ?? 'SYNTHETIC TEST PASS RULES - not production legal copy.',
        },
      },
      acceptanceScope: overrides.acceptanceScope ?? {
        marketScope: { kind: 'all-qualified' },
        offerScope: { kind: 'all-active' },
      },
      requiresPrivacyNoticeBinding: overrides.requiresPrivacyNoticeBinding ?? false,
      changeNotice: {
        kind: overrides.contractualKind ?? 'initial',
        summaryPlainText: 'Synthetic initial contractual legal baseline.',
        announcedAt: '2026-12-20T00:00:00.000Z',
        effectiveAt: '2026-12-21T00:00:00.000Z',
        reacceptanceRequired: overrides.reacceptanceRequired ?? true,
      },
    },
  }
}

export function legalPolicyFixture(
  environment: 'test' | 'development',
  overrides: Parameters<typeof legalDraftFixture>[0] & {
    sectionVersion?: string
    noticeVersion?: string
    contractualVersion?: string
    materialVersion?: string
  } = {},
): LegalPolicy {
  const draft = legalDraftFixture(overrides)
  const noticeDigest = legalNoticeDigest(draft.notice)
  const tosDoc = { ...draft.contractual.documents['terms-of-service'], digestSha256: legalDocumentDigest(draft.contractual.documents['terms-of-service']) }
  const refundDoc = { ...draft.contractual.documents['refund-pass-terms'], digestSha256: legalDocumentDigest(draft.contractual.documents['refund-pass-terms']) }
  const linkedPrivacyNotice = draft.contractual.requiresPrivacyNoticeBinding ? {
    requiredNoticeDocumentVersion: draft.notice.documentVersion,
    requiredNoticeDigestSha256: noticeDigest,
  } : null
  const contractualVersion = overrides.contractualVersion ?? 'legal-contract.1'
  const materialVersion = overrides.materialVersion ?? contractualVersion
  const acceptanceScope = legalAcceptanceScopeSchema.parse(draft.contractual.acceptanceScope)
  const bundleDigestSha256 = legalContractualBundleDigest({
    documents: { 'terms-of-service': tosDoc, 'refund-pass-terms': refundDoc },
    acceptanceScope,
    linkedPrivacyNotice,
  })
  return legalPolicySchema.parse({
    schemaVersion: 1,
    version: overrides.sectionVersion ?? 'legal.1',
    environment,
    qualification: draft.qualification,
    notice: {
      version: overrides.noticeVersion ?? 'legal-notice.1',
      documentVersion: draft.notice.documentVersion,
      title: draft.notice.title,
      summary: draft.notice.summary,
      bodyPlainText: draft.notice.bodyPlainText,
      digestSha256: noticeDigest,
      changeNotice: { ...draft.notice.changeNotice, supersedesVersion: null },
    },
    contractual: {
      version: contractualVersion,
      materialVersion,
      bundleDigestSha256,
      acceptanceScope,
      linkedPrivacyNotice,
      documents: { 'terms-of-service': tosDoc, 'refund-pass-terms': refundDoc },
      changeNotice: { ...draft.contractual.changeNotice, supersedesVersion: null },
    },
  })
}

export function legalQualificationFixture(
  environment: 'test' | 'development',
  policy: LegalPolicy = legalPolicyFixture(environment),
  options: {
    status?: 'current' | 'revoked' | 'superseded'
    expiresAtMs?: number
    allowClarificationNoReacceptance?: boolean
    source?: 'local-publication'
  } = {},
) {
  const payload = {
    kind: 'legal-policy-acceptance' as const,
    id: policy.qualification,
    environment,
    status: options.status ?? 'current',
    ...(options.expiresAtMs !== undefined ? { expiresAtMs: options.expiresAtMs } : {}),
    contractual: {
      bundleDigestSha256: policy.contractual.bundleDigestSha256,
      marketScope: policy.contractual.acceptanceScope.marketScope,
      offerScope: policy.contractual.acceptanceScope.offerScope,
      allowClarificationNoReacceptance: options.allowClarificationNoReacceptance ?? false,
      requiresPrivacyNoticeBinding: policy.contractual.linkedPrivacyNotice !== null,
    },
    notice: {
      digestSha256: policy.notice.digestSha256,
    },
    ...(options.source ? { source: options.source } : {}),
  }
  return options.source ? localLegalQualification.parse(payload) : legalQualificationSchema.parse(payload)
}
