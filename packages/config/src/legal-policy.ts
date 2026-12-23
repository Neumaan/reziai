import { z } from 'zod'
import { deploymentEnvironment } from './deployment.ts'
import { canonicalMarketCode, canonicalJson, canonicalSha256, draftMarketCode, plainTextSchema, sha256HexSchema, utcIsoTimestamp } from './sha256.ts'
import { componentVersion } from './versions.ts'

export { canonicalMarketCode } from './sha256.ts'
export const legalContractualDocumentKeys = ['terms-of-service', 'refund-pass-terms'] as const
export type LegalContractualDocumentKey = typeof legalContractualDocumentKeys[number]
export const legalChangeKinds = ['initial', 'clarification', 'material'] as const
export type LegalChangeKind = typeof legalChangeKinds[number]

export const legalTitleBytes = 256
export const legalSummaryBytes = 1024
export const legalBodyBytes = 32 * 1024
export const legalChangeSummaryBytes = 2048
export const legalScopeMaxEntries = 64

function compareStrings(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0
}

const titleText = plainTextSchema(legalTitleBytes, 'Legal document title')
const summaryText = plainTextSchema(legalSummaryBytes, 'Legal document summary')
const bodyPlainText = plainTextSchema(legalBodyBytes, 'Legal document body')
const changeSummaryText = plainTextSchema(legalChangeSummaryBytes, 'Change notice summary')

export const legalDocumentDraftSchema = z.strictObject({
  version: componentVersion,
  title: titleText,
  summary: summaryText,
  bodyPlainText,
})
export type LegalDocumentDraft = z.output<typeof legalDocumentDraftSchema>

export const legalDocumentSchema = z.strictObject({
  version: componentVersion,
  title: titleText,
  summary: summaryText,
  bodyPlainText,
  digestSha256: sha256HexSchema,
}).superRefine((doc, ctx) => {
  if (doc.digestSha256 !== legalDocumentDigest(doc)) {
    ctx.addIssue({
      code: 'custom',
      path: ['digestSha256'],
      message: 'Document SHA-256 digest does not match normalized plain-text document',
    })
  }
})
export type LegalDocument = z.output<typeof legalDocumentSchema>

/**
 * Deterministic SHA-256 digest for a governed legal document version and plain-text copy.
 */
export function legalDocumentDigest(doc: Pick<LegalDocumentDraft, 'version' | 'title' | 'summary' | 'bodyPlainText'>): string {
  return canonicalSha256({
    version: doc.version,
    title: doc.title,
    summary: doc.summary,
    bodyPlainText: doc.bodyPlainText,
  })
}

const noticeChangeNoticeSchema = z.strictObject({
  kind: z.enum(legalChangeKinds),
  summaryPlainText: changeSummaryText,
  announcedAt: utcIsoTimestamp,
  effectiveAt: utcIsoTimestamp,
  supersedesVersion: componentVersion.nullable(),
}).superRefine((notice, ctx) => {
  if (Date.parse(notice.announcedAt) > Date.parse(notice.effectiveAt)) {
    ctx.addIssue({ code: 'custom', path: ['effectiveAt'], message: 'Effective timestamp precedes announcement' })
  }
})

export const legalNoticeDraftValuesSchema = z.strictObject({
  documentVersion: componentVersion,
  title: titleText,
  summary: summaryText,
  bodyPlainText,
  changeNotice: z.strictObject({
    kind: z.enum(legalChangeKinds),
    summaryPlainText: changeSummaryText,
    announcedAt: utcIsoTimestamp,
    effectiveAt: utcIsoTimestamp,
  }).superRefine((notice, ctx) => {
    if (Date.parse(notice.announcedAt) > Date.parse(notice.effectiveAt)) {
      ctx.addIssue({ code: 'custom', path: ['effectiveAt'], message: 'Effective timestamp precedes announcement' })
    }
  }),
})

export const legalNoticeSchema = z.strictObject({
  version: componentVersion,
  documentVersion: componentVersion,
  title: titleText,
  summary: summaryText,
  bodyPlainText,
  digestSha256: sha256HexSchema,
  changeNotice: noticeChangeNoticeSchema,
}).superRefine((notice, ctx) => {
  if (notice.digestSha256 !== legalNoticeDigest(notice)) {
    ctx.addIssue({
      code: 'custom',
      path: ['digestSha256'],
      message: 'Privacy notice SHA-256 digest does not match normalized copy',
    })
  }
})
export type LegalNotice = z.output<typeof legalNoticeSchema>

/**
 * Independent canonical SHA-256 digest for the informational privacy notice track.
 */
export function legalNoticeDigest(
  notice: Pick<LegalNotice, 'documentVersion' | 'title' | 'summary' | 'bodyPlainText'>,
): string {
  return canonicalSha256({
    documentVersion: notice.documentVersion,
    title: notice.title,
    summary: notice.summary,
    bodyPlainText: notice.bodyPlainText,
  })
}

const draftMarketList = z.array(draftMarketCode).min(1).max(legalScopeMaxEntries).superRefine((markets, ctx) => {
  const seen = new Set<string>()
  for (const [index, code] of markets.entries()) {
    if (seen.has(code)) ctx.addIssue({ code: 'custom', path: [index], message: 'Duplicate market scope code' })
    seen.add(code)
  }
}).transform((markets) => [...markets].sort(compareStrings))

const storedMarketList = z.array(canonicalMarketCode).min(1).max(legalScopeMaxEntries).superRefine((markets, ctx) => {
  const seen = new Set<string>()
  for (const [index, code] of markets.entries()) {
    if (seen.has(code)) ctx.addIssue({ code: 'custom', path: [index], message: 'Duplicate market scope code' })
    seen.add(code)
  }
}).transform((markets) => [...markets].sort(compareStrings))

const storedOfferList = z.array(componentVersion).min(1).max(legalScopeMaxEntries).superRefine((offers, ctx) => {
  const seen = new Set<string>()
  for (const [index, id] of offers.entries()) {
    if (seen.has(id)) ctx.addIssue({ code: 'custom', path: [index], message: 'Duplicate offer scope identifier' })
    seen.add(id)
  }
}).transform((offers) => [...offers].sort(compareStrings))

export const legalMarketScopeDraftSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('all-qualified') }),
  z.strictObject({ kind: z.literal('explicit'), markets: draftMarketList }),
])

export const legalMarketScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('all-qualified') }),
  z.strictObject({ kind: z.literal('explicit'), markets: storedMarketList }),
])

export const legalOfferScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('all-active') }),
  z.strictObject({ kind: z.literal('explicit'), offerIds: storedOfferList }),
])

export const legalAcceptanceScopeDraftSchema = z.strictObject({
  marketScope: legalMarketScopeDraftSchema,
  offerScope: legalOfferScopeSchema,
})

export const legalAcceptanceScopeSchema = z.strictObject({
  marketScope: legalMarketScopeSchema,
  offerScope: legalOfferScopeSchema,
})
export type LegalAcceptanceScope = z.output<typeof legalAcceptanceScopeSchema>

export const linkedPrivacyNoticeSchema = z.strictObject({
  requiredNoticeDocumentVersion: componentVersion,
  requiredNoticeDigestSha256: sha256HexSchema,
})
export type LinkedPrivacyNotice = z.output<typeof linkedPrivacyNoticeSchema>

const contractualChangeNoticeDraftSchema = z.strictObject({
  kind: z.enum(legalChangeKinds),
  summaryPlainText: changeSummaryText,
  announcedAt: utcIsoTimestamp,
  effectiveAt: utcIsoTimestamp,
  reacceptanceRequired: z.boolean(),
}).superRefine((notice, ctx) => {
  if (Date.parse(notice.announcedAt) > Date.parse(notice.effectiveAt)) {
    ctx.addIssue({ code: 'custom', path: ['effectiveAt'], message: 'Effective timestamp precedes announcement' })
  }
  if ((notice.kind === 'initial' || notice.kind === 'material') && !notice.reacceptanceRequired) {
    ctx.addIssue({
      code: 'custom',
      path: ['reacceptanceRequired'],
      message: 'Initial and material contractual policy versions always require explicit acceptance',
    })
  }
})

const contractualChangeNoticeSchema = z.strictObject({
  kind: z.enum(legalChangeKinds),
  summaryPlainText: changeSummaryText,
  announcedAt: utcIsoTimestamp,
  effectiveAt: utcIsoTimestamp,
  supersedesVersion: componentVersion.nullable(),
  reacceptanceRequired: z.boolean(),
}).superRefine((notice, ctx) => {
  if (Date.parse(notice.announcedAt) > Date.parse(notice.effectiveAt)) {
    ctx.addIssue({ code: 'custom', path: ['effectiveAt'], message: 'Effective timestamp precedes announcement' })
  }
  if ((notice.kind === 'initial' || notice.kind === 'material') && !notice.reacceptanceRequired) {
    ctx.addIssue({
      code: 'custom',
      path: ['reacceptanceRequired'],
      message: 'Initial and material contractual policy versions always require explicit acceptance',
    })
  }
})

export const legalContractualDraftValuesSchema = z.strictObject({
  documents: z.strictObject({
    'terms-of-service': legalDocumentDraftSchema,
    'refund-pass-terms': legalDocumentDraftSchema,
  }),
  acceptanceScope: legalAcceptanceScopeDraftSchema,
  requiresPrivacyNoticeBinding: z.boolean(),
  changeNotice: contractualChangeNoticeDraftSchema,
})

export const legalContractualSchema = z.strictObject({
  version: componentVersion,
  materialVersion: componentVersion,
  bundleDigestSha256: sha256HexSchema,
  acceptanceScope: legalAcceptanceScopeSchema,
  linkedPrivacyNotice: linkedPrivacyNoticeSchema.nullable(),
  documents: z.strictObject({
    'terms-of-service': legalDocumentSchema,
    'refund-pass-terms': legalDocumentSchema,
  }),
  changeNotice: contractualChangeNoticeSchema,
}).superRefine((contractual, ctx) => {
  if (contractual.bundleDigestSha256 !== legalContractualBundleDigest(contractual)) {
    ctx.addIssue({
      code: 'custom',
      path: ['bundleDigestSha256'],
      message: 'Contractual bundle SHA-256 digest does not match normalized contractual content and scope',
    })
  }
  if (contractual.changeNotice.reacceptanceRequired && contractual.materialVersion !== contractual.version) {
    ctx.addIssue({
      code: 'custom',
      path: ['materialVersion'],
      message: 'Reacceptance-required contractual versions must advance materialVersion to match contractual version',
    })
  }
})
export type LegalContractualPolicy = z.output<typeof legalContractualSchema>

/**
 * Deterministic SHA-256 digest over contractual documents, scope, and optional qualified notice binding.
 */
export function legalContractualBundleDigest(contractual: {
  documents: Record<LegalContractualDocumentKey, Pick<LegalDocument, 'version' | 'digestSha256'>>
  acceptanceScope: LegalAcceptanceScope
  linkedPrivacyNotice: LinkedPrivacyNotice | null
}): string {
  const marketScope = contractual.acceptanceScope.marketScope.kind === 'explicit'
    ? { kind: 'explicit' as const, markets: [...contractual.acceptanceScope.marketScope.markets].sort(compareStrings) }
    : contractual.acceptanceScope.marketScope
  const offerScope = contractual.acceptanceScope.offerScope.kind === 'explicit'
    ? { kind: 'explicit' as const, offerIds: [...contractual.acceptanceScope.offerScope.offerIds].sort(compareStrings) }
    : contractual.acceptanceScope.offerScope
  return canonicalSha256({
    documents: {
      'refund-pass-terms': {
        version: contractual.documents['refund-pass-terms'].version,
        digestSha256: contractual.documents['refund-pass-terms'].digestSha256,
      },
      'terms-of-service': {
        version: contractual.documents['terms-of-service'].version,
        digestSha256: contractual.documents['terms-of-service'].digestSha256,
      },
    },
    acceptanceScope: { marketScope, offerScope },
    linkedPrivacyNotice: contractual.linkedPrivacyNotice,
  })
}

export const legalDraftValuesSchema = z.strictObject({
  qualification: componentVersion,
  notice: legalNoticeDraftValuesSchema,
  contractual: legalContractualDraftValuesSchema,
})
export type LegalDraftValues = z.output<typeof legalDraftValuesSchema>

export const legalPolicySchema = z.strictObject({
  schemaVersion: z.literal(1),
  version: componentVersion,
  environment: deploymentEnvironment,
  qualification: componentVersion,
  notice: legalNoticeSchema,
  contractual: legalContractualSchema,
}).superRefine((policy, ctx) => {
  const link = policy.contractual.linkedPrivacyNotice
  if (link !== null) {
    if (link.requiredNoticeDocumentVersion !== policy.notice.documentVersion) {
      ctx.addIssue({
        code: 'custom',
        path: ['contractual', 'linkedPrivacyNotice', 'requiredNoticeDocumentVersion'],
        message: 'Linked privacy notice document version must match current notice',
      })
    }
    if (link.requiredNoticeDigestSha256 !== policy.notice.digestSha256) {
      ctx.addIssue({
        code: 'custom',
        path: ['contractual', 'linkedPrivacyNotice', 'requiredNoticeDigestSha256'],
        message: 'Linked privacy notice digest must match current notice',
      })
    }
  }
})
export type LegalPolicy = z.output<typeof legalPolicySchema>

function buildLegalQualificationSchema<EnvSchema extends z.ZodType<string>, SourceSchema extends z.ZodType<unknown>>(
  environment: EnvSchema,
  source: SourceSchema,
) {
  return z.strictObject({
    kind: z.literal('legal-policy-acceptance'),
    id: componentVersion,
    environment,
    status: z.enum(['current', 'revoked', 'superseded']),
    expiresAtMs: z.int().positive().optional(),
    contractual: z.strictObject({
      bundleDigestSha256: sha256HexSchema,
      marketScope: legalMarketScopeSchema,
      offerScope: legalOfferScopeSchema,
      allowClarificationNoReacceptance: z.boolean(),
      requiresPrivacyNoticeBinding: z.boolean(),
    }),
    notice: z.strictObject({
      digestSha256: sha256HexSchema,
    }),
    source,
  })
}

export const legalQualificationSchema = buildLegalQualificationSchema(
  deploymentEnvironment,
  z.literal('local-publication').optional(),
)

export const localLegalQualification = buildLegalQualificationSchema(
  z.enum(['test', 'development']),
  z.literal('local-publication'),
)
export type LegalQualification = z.output<typeof legalQualificationSchema>

/**
 * Compares informational notice content cleanly without inspecting server-assigned version identifiers.
 */
export function sameLegalNoticeContent(left?: LegalNotice, right?: LegalNotice): boolean {
  if (!left && !right) return true
  if (!left || !right) return false
  return left.documentVersion === right.documentVersion &&
    left.title === right.title &&
    left.summary === right.summary &&
    left.bodyPlainText === right.bodyPlainText &&
    left.digestSha256 === right.digestSha256 &&
    left.changeNotice.kind === right.changeNotice.kind &&
    left.changeNotice.summaryPlainText === right.changeNotice.summaryPlainText &&
    left.changeNotice.announcedAt === right.changeNotice.announcedAt &&
    left.changeNotice.effectiveAt === right.changeNotice.effectiveAt
}

/**
 * Compares contractual policy content and scope cleanly without falsely invalidating on standalone notice edits.
 */
export function sameLegalContractualContent(left?: LegalContractualPolicy, right?: LegalContractualPolicy): boolean {
  if (!left && !right) return true
  if (!left || !right) return false
  return left.bundleDigestSha256 === right.bundleDigestSha256 &&
    canonicalJson(left.documents) === canonicalJson(right.documents) &&
    canonicalJson(left.acceptanceScope) === canonicalJson(right.acceptanceScope) &&
    canonicalJson(left.linkedPrivacyNotice) === canonicalJson(right.linkedPrivacyNotice) &&
    left.changeNotice.kind === right.changeNotice.kind &&
    left.changeNotice.summaryPlainText === right.changeNotice.summaryPlainText &&
    left.changeNotice.announcedAt === right.changeNotice.announcedAt &&
    left.changeNotice.effectiveAt === right.changeNotice.effectiveAt &&
    left.changeNotice.reacceptanceRequired === right.changeNotice.reacceptanceRequired
}

export function sameLegalPolicyContent(left?: LegalPolicy, right?: LegalPolicy): boolean {
  if (!left && !right) return true
  if (!left || !right) return false
  return left.schemaVersion === right.schemaVersion &&
    left.environment === right.environment &&
    left.qualification === right.qualification &&
    sameLegalNoticeContent(left.notice, right.notice) &&
    sameLegalContractualContent(left.contractual, right.contractual)
}

/**
 * Versions changed legal policy tracks independently while preserving unchanged contractual or notice epochs.
 */
export function versionLegalPolicy(
  candidate: LegalPolicy,
  previous: LegalPolicy | undefined,
  nextSectionVersion: string,
  nextTrackVersion: () => string,
): LegalPolicy {
  if (previous && sameLegalPolicyContent(previous, candidate)) return previous
  const noticeChanged = !previous || !sameLegalNoticeContent(previous.notice, candidate.notice)
  const contractualChanged = !previous || !sameLegalContractualContent(previous.contractual, candidate.contractual)

  const notice: LegalNotice = noticeChanged ? {
    ...candidate.notice,
    version: nextTrackVersion(),
    changeNotice: {
      ...candidate.notice.changeNotice,
      supersedesVersion: previous ? previous.notice.version : null,
    },
  } : previous.notice

  let contractual: LegalContractualPolicy
  if (!contractualChanged && previous) {
    contractual = previous.contractual
  } else {
    const nextContractualVersion = nextTrackVersion()
    const preserveEpoch = Boolean(
      previous &&
      candidate.contractual.changeNotice.kind === 'clarification' &&
      !candidate.contractual.changeNotice.reacceptanceRequired &&
      canonicalJson(previous.contractual.acceptanceScope) === canonicalJson(candidate.contractual.acceptanceScope) &&
      canonicalJson(previous.contractual.linkedPrivacyNotice) === canonicalJson(candidate.contractual.linkedPrivacyNotice),
    )
    const materialVersion = preserveEpoch && previous ? previous.contractual.materialVersion : nextContractualVersion
    contractual = {
      ...candidate.contractual,
      version: nextContractualVersion,
      materialVersion,
      changeNotice: {
        ...candidate.contractual.changeNotice,
        supersedesVersion: previous ? previous.contractual.version : null,
      },
    }
  }

  return {
    ...candidate,
    version: nextSectionVersion,
    notice,
    contractual,
  }
}

/**
 * Restores legal content monotonically without ever reviving prior contractual acceptance versions or epochs.
 */
export function rollbackLegalPolicy(
  target: LegalPolicy | undefined,
  active: LegalPolicy | undefined,
  nextSectionVersion: string,
  nextTrackVersion: () => string,
): LegalPolicy | undefined {
  if (!target) return undefined
  if (!active || (sameLegalNoticeContent(target.notice, active.notice) &&
      sameLegalContractualContent(target.contractual, active.contractual) &&
      target.qualification === active.qualification)) {
    // Still bump monotonically when active absent or exact rollback invoked cleanly.
    if (active) return active
  }

  const noticeDiffers = !active || !sameLegalNoticeContent(target.notice, active.notice)
  const contractualDiffers = !active || !sameLegalContractualContent(target.contractual, active.contractual)

  const notice: LegalNotice = noticeDiffers || !active ? {
    ...target.notice,
    version: nextTrackVersion(),
    changeNotice: {
      ...target.notice.changeNotice,
      supersedesVersion: active ? active.notice.version : null,
    },
  } : active.notice

  let contractual: LegalContractualPolicy
  if (!contractualDiffers && active) {
    contractual = active.contractual
  } else {
    const nextContractualVersion = nextTrackVersion()
    contractual = {
      ...target.contractual,
      version: nextContractualVersion,
      // Non-reviving rollback invariant: any contractual rollback invalidates prior acceptance epochs.
      materialVersion: nextContractualVersion,
      changeNotice: {
        ...target.contractual.changeNotice,
        reacceptanceRequired: true,
        supersedesVersion: active ? active.contractual.version : null,
      },
    }
  }

  return {
    ...target,
    version: nextSectionVersion,
    notice,
    contractual,
  }
}
