import { z } from 'zod'
import { identityDraftValuesSchema, storedIdentityPolicySchema } from './auth-policy.ts'
import { capabilityIds, capabilityRegistry } from './capabilities.ts'
import type { CapabilityId, PolicySection } from './capabilities.ts'
import { commerceDraftSchema, commercePolicySchema, commerceTransitionSchema, sameCommercePolicyContent, versionCommercePolicy } from './commerce-route.ts'
import {
  canonicalMarketCode, eligibilityDraftValuesSchema, eligibilityPolicySchema, sameEligibilityMarketContent,
  sameEligibilityPolicyContent, versionEligibilityPolicy,
} from './eligibility-policy.ts'
import { changeReason, governancePolicyDraft, operatorRequestBytes, settingsSections } from './governance.ts'
import {
  legalContractualBundleDigest, legalDocumentDigest, legalDraftValuesSchema, legalNoticeDigest, legalPolicySchema,
  sameLegalContractualContent, sameLegalNoticeContent, sameLegalPolicyContent, versionLegalPolicy,
} from './legal-policy.ts'
import { brandSchema } from './presentation.ts'
import { privacyDraftValuesSchema, privacyPolicySchema } from './privacy-policy.ts'
import { assessCapabilities, baseReference, baseReferenceSchema, decodeRuntime, projectRuntime, publicationReference } from './runtime.ts'
import type { BaseReference, RuntimeContext, RuntimePolicies } from './runtime.ts'
import { canonicalJson } from './sha256.ts'
import { componentVersion } from './versions.ts'

export const proposalSchema = z.strictObject({
  schemaVersion: z.literal(1),
  expectedActivePublication: baseReferenceSchema.nullable(),
  reason: changeReason,
  changes: z.array(z.unknown()).min(1).max(settingsSections.length).pipe(z.array(z.discriminatedUnion('section', [
    z.strictObject({ section: z.literal('presentation'), values: z.unknown() }),
    z.strictObject({ section: z.literal('identity'), values: z.unknown(), qualification: componentVersion.optional() }),
    z.strictObject({ section: z.literal('privacy'), values: z.unknown() }),
    z.strictObject({ section: z.literal('eligibility'), values: z.unknown() }),
    z.strictObject({ section: z.literal('legal'), values: z.unknown() }),
    z.strictObject({ section: z.literal('commerce'), values: z.unknown() }),
  ]))),
})

export const publishSettingsInput = z.strictObject({ requestId: z.uuid(), proposal: proposalSchema,
  commerceTransition: commerceTransitionSchema.optional(),
})
export const rollbackSettingsInput = z.strictObject({
  requestId: z.uuid(), reason: changeReason, expectedActivePublication: publicationReference, target: publicationReference,
  commerceTransition: commerceTransitionSchema.optional(),
})
export const publishGovernanceInput = z.strictObject({
  requestId: z.uuid(), reason: changeReason, expectedActivePublication: publicationReference, policy: governancePolicyDraft,
})
export const settingsHistoryInput = z.strictObject({
  sections: z.array(z.enum(settingsSections)).min(1).max(settingsSections.length)
    .refine((sections) => new Set(sections).size === sections.length),
})
const publicationSection = z.enum([...settingsSections, 'governance'])
export const publicationDiff = z.strictObject({
  sections: z.array(publicationSection).min(1),
  versions: z.array(z.strictObject({
    section: publicationSection, before: componentVersion.nullable(), after: componentVersion.nullable(),
  })).min(1),
  markets: z.array(z.strictObject({
    code: canonicalMarketCode, before: componentVersion.nullable(), after: componentVersion.nullable(),
  })).optional(),
  offers: z.strictObject({ before: componentVersion.nullable(), after: componentVersion.nullable() }).optional(),
})

const maxFindings = 100
const encoder = new TextEncoder()
const previewVersion = 'draft-preview.1'
const messages = {
  unknown_field: 'Remove fields outside the configuration contract.',
  invalid_type: 'Supply the required value in the expected format.',
  unsupported_schema: 'Use a supported configuration schema version.',
  unsafe_bound: 'Use a value within the approved bounds.',
  policy_conflict: 'Resolve the conflicting or repeated policy values.',
  dependency_unavailable: 'The capability requires an available dependency.',
  deployment_mismatch: 'The change is incompatible with the current deployment.',
  qualification_missing: 'Supply applicable qualification for this change.',
  qualification_stale: 'The qualification is no longer current.',
  projection_invalid: 'The result would produce an invalid projection.',
  restricted_change: 'This change requires a different authorization scope.',
  stale_base: 'Review the changes against the current publication.',
  current_context_unavailable: 'Current configuration context is unavailable.',
  no_change: 'Supply a change to effective policy.',
} as const

export const draftFindingCodes = [
  'unknown_field',
  'invalid_type',
  'unsupported_schema',
  'unsafe_bound',
  'policy_conflict',
  'dependency_unavailable',
  'deployment_mismatch',
  'qualification_missing',
  'qualification_stale',
  'projection_invalid',
  'restricted_change',
  'stale_base',
  'current_context_unavailable',
  'no_change',
] as const

export const draftEffectSchema = z.strictObject({
  section: z.enum(settingsSections),
  scope: z.enum(['public', 'server']),
  capabilities: z.array(z.enum(capabilityIds)),
})

export const draftFindingSchema = z.strictObject({
  code: z.enum(draftFindingCodes),
  path: z.string(),
  message: z.string(),
  capability: z.enum(capabilityIds).optional(),
})

export const draftValidationResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('valid'),
    base: baseReferenceSchema.nullable(),
    effects: z.array(draftEffectSchema),
  }),
  z.strictObject({
    status: z.enum(['invalid', 'stale', 'unavailable']),
    findings: z.array(draftFindingSchema),
    truncated: z.boolean(),
  }),
])

type Code = keyof typeof messages
type Finding = { code: Code; path: string; message: string; capability?: CapabilityId }
type Effect = {
  section: PolicySection
  scope: 'public' | 'server'
  capabilities: CapabilityId[]
}
type DraftResult = {
  status: 'valid'
  base: BaseReference | null
  effects: Effect[]
  candidate: RuntimePolicies
} | {
  status: 'invalid' | 'stale' | 'unavailable'
  findings: Finding[]
  truncated: boolean
}
type DraftContext = {
  base: unknown
  runtime: RuntimeContext
  allowedSections: readonly PolicySection[]
  bootstrap?: boolean
}

function finding(code: Code, path: string, capability?: CapabilityId): Finding {
  return { code, path, message: messages[code], ...(capability ? { capability } : {}) }
}

function reject(status: Exclude<DraftResult['status'], 'valid'>, findings: Finding[]): DraftResult {
  findings.sort((a, b) => {
    const first = `${a.path}:${a.code}:${a.capability ?? ''}`
    const second = `${b.path}:${b.code}:${b.capability ?? ''}`
    return first < second ? -1 : first > second ? 1 : 0
  })
  return { status, findings: findings.slice(0, maxFindings), truncated: findings.length > maxFindings }
}

function schemaFindings(issues: z.core.$ZodIssue[], prefix?: PolicySection) {
  // Paths come from the closed schemas. Preserve object keys and numeric array indices cleanly.
  return issues.map(({ code, path }) => {
    const knownPath = path.filter((part) => typeof part === 'string' || typeof part === 'number').map(String)
    const name = [prefix, ...knownPath].filter(Boolean).join('.') || 'proposal'
    if (code === 'unrecognized_keys') return finding('unknown_field', name)
    if (code === 'too_small' || code === 'too_big') return finding('unsafe_bound', name)
    if (code === 'invalid_value' && name === 'schemaVersion') return finding('unsupported_schema', name)
    if (code === 'custom') return finding(prefix === 'presentation' ? 'projection_invalid' : 'policy_conflict', name)
    return finding('invalid_type', name)
  })
}

function versionsMatch(left: BaseReference | null, right: BaseReference | null) {
  return canonicalJson(left) === canonicalJson(right)
}

function unchanged<T extends { version: string }>(base: T | undefined, candidate: T) {
  return base !== undefined && canonicalJson(base) === canonicalJson({ ...candidate, version: base.version })
}

function exactIntegerToken(value: number, source: string | undefined) {
  if (!Number.isSafeInteger(value) || source === undefined) return false
  // JSON.parse has already matched the token to the JSON number grammar.
  // Compare the decimal scale to the trailing zeroes without expanding the exponent.
  const match = /^-?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(source)
  if (!match) return false
  const [, whole, fraction = '', exponent = '0'] = match
  const digits = whole + fraction
  let end = digits.length
  while (end > 0 && digits[end - 1] === '0') end--
  return end === 0 || Number(exponent) >= fraction.length - (digits.length - end)
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
}

// The bounded draft/publish ingress uses the original JSON token. The native
// parser keeps the established decoded-key and last-duplicate-wins semantics.
// Structural recognition never rejects an inexact numeric token: provenance is
// carried into draft validation and the protected publish boundary instead, so
// authorization and section scope are decided before numeric findings. The exact
// numeric contract (Topic 12.3 §3.4/§3.6) covers the polling slice and the two
// 0020 slices: quoteWindowMinutes and the expiry-sweep intervalMs/batchSize.
const exactNumericTokenPaths: Readonly<Record<string, string>> = Object.freeze({
  initialMs: 'commerce.checkoutStatusPolling.initialMs',
  maxDelayMs: 'commerce.checkoutStatusPolling.maxDelayMs',
  maxDurationMs: 'commerce.checkoutStatusPolling.maxDurationMs',
  quoteWindowMinutes: 'commerce.checkout.quoteWindowMinutes',
  intervalMs: 'commerce.checkoutExpirySweep.intervalMs',
  batchSize: 'commerce.checkoutExpirySweep.batchSize',
})

type ParsedSettingsJson = {
  value: unknown
  inexactTokens: WeakMap<object, Set<string>>
}

function parseSettingsJsonDetailed(json: string): ParsedSettingsJson {
  const inexactTokens = new WeakMap<object, Set<string>>()
  const value: unknown = JSON.parse(json, function (this: object, key: string, fieldValue: unknown,
    context?: { source?: string }) {
    const path = Object.hasOwn(exactNumericTokenPaths, key) ? exactNumericTokenPaths[key] : undefined
    if (path !== undefined && typeof fieldValue === 'number' &&
        !exactIntegerToken(fieldValue, context?.source)) {
      let keys = inexactTokens.get(this)
      if (!keys) {
        keys = new Set()
        inexactTokens.set(this, keys)
      }
      keys.add(path)
    }
    return fieldValue
  })
  return { value, inexactTokens }
}

function inexactTokenKeys(change: unknown, inexactTokens: WeakMap<object, Set<string>>): string[] {
  const values = record(record(change)?.values)
  const slices = [record(values?.checkoutStatusPolling), record(values?.checkout), record(values?.checkoutExpirySweep)]
  const keys = new Set<string>()
  for (const slice of slices) {
    if (!slice) continue
    for (const path of inexactTokens.get(slice) ?? []) keys.add(path)
  }
  return [...keys].sort()
}

// Decode a protected HTTP command and check the exact same object that will
// reach the typed writer. The caller uses this flag after action/section scope
// checks and never uses an inexact request as a replay candidate.
export function parsePublishSettingsJson(json: string) {
  if (json.length > operatorRequestBytes || encoder.encode(json).byteLength > operatorRequestBytes) {
    throw new SyntaxError('Settings request exceeds the transport bound')
  }
  const parsed = parseSettingsJsonDetailed(json)
  const proposal = record(record(parsed.value)?.proposal)
  const exact = !Array.isArray(proposal?.changes) || !proposal.changes.some((change) =>
    record(change)?.section === 'commerce' && inexactTokenKeys(change, parsed.inexactTokens).length > 0)
  return { value: parsed.value, exact }
}

function parseDraft(json: string, inspectTokens = false) {
  if (typeof json !== 'string') return { error: 'invalid_type' as const }
  if (json.length > operatorRequestBytes || encoder.encode(json).byteLength > operatorRequestBytes) {
    return { error: 'unsafe_bound' as const }
  }
  try {
    if (!inspectTokens) return { proposal: proposalSchema.safeParse(JSON.parse(json)) }
    const parsed = parseSettingsJsonDetailed(json)
    return { proposal: proposalSchema.safeParse(parsed.value), inexactTokens: parsed.inexactTokens }
  } catch {
    return { error: 'invalid_type' as const }
  }
}

export function draftSections(json: string): readonly PolicySection[] | undefined {
  const { proposal } = parseDraft(json)
  return proposal?.success ? proposal.data.changes.map(({ section }) => section) : undefined
}

export function draftQualification(json: string) {
  const { proposal } = parseDraft(json)
  if (!proposal?.success) return undefined
  const identity = proposal.data.changes.find(({ section }) => section === 'identity')
  return identity?.section === 'identity' ? identity.qualification : undefined
}

export function draftEligibilityQualifications(json: string) {
  const { proposal } = parseDraft(json)
  if (!proposal?.success) return []
  const change = proposal.data.changes.find(({ section }) => section === 'eligibility')
  if (!change || change.section !== 'eligibility' || !change.values || typeof change.values !== 'object') return []
  const markets = (change.values as { markets?: unknown }).markets
  if (!Array.isArray(markets)) return []
  const ids = markets
    .map((entry) => entry && typeof entry === 'object' ? (entry as { qualification?: unknown }).qualification : undefined)
    .map((id) => componentVersion.safeParse(id))
    .filter((parsed): parsed is { success: true; data: string } => parsed.success)
    .map(({ data }) => data)
  return [...new Set(ids)].sort()
}

export function draftLegalQualification(json: string) {
  const { proposal } = parseDraft(json)
  if (!proposal?.success) return undefined
  const change = proposal.data.changes.find(({ section }) => section === 'legal')
  if (!change || change.section !== 'legal' || !change.values || typeof change.values !== 'object') return undefined
  const parsed = componentVersion.safeParse((change.values as { qualification?: unknown }).qualification)
  return parsed.success ? parsed.data : undefined
}

export function draftCommerceQualifications(json: string) {
  const { proposal } = parseDraft(json)
  if (!proposal?.success) return []
  const parsed = commerceDraftSchema.safeParse(proposal.data.changes.find(({ section }) => section === 'commerce')?.values)
  return parsed.success ? parsed.data.routes.map(({ qualification }) => qualification) : []
}

function tokenFindings(change: unknown, inexactTokens: WeakMap<object, Set<string>> | undefined): Finding[] {
  if (!inexactTokens) return []
  return inexactTokenKeys(change, inexactTokens)
    .map((path) => finding('invalid_type', path))
}

export function validateDraft(json: string, context: DraftContext): DraftResult {
  const draft = parseDraft(json, true)
  if (!draft.proposal) return reject('invalid', [finding(draft.error, 'proposal')])
  const { proposal } = draft
  if (!proposal.success) return reject('invalid', schemaFindings(proposal.error.issues))

  const changes = proposal.data.changes
  if (changes.some(({ section }) => !context.allowedSections.includes(section))) {
    return reject('invalid', [finding('restricted_change', 'changes')])
  }
  if (new Set(changes.map(({ section }) => section)).size !== changes.length) {
    return reject('invalid', [finding('policy_conflict', 'changes')])
  }

  const environment = context.runtime.environment
  const decoded = context.base === null && context.bootstrap ? undefined : decodeRuntime(context.base)
  if (decoded && (!decoded.success || decoded.data.environment !== environment ||
      (environment === 'production' && decoded.data.source.kind === 'fixture'))) {
    return reject('unavailable', [finding('current_context_unavailable', 'expectedActivePublication')])
  }
  const current = decoded?.data
  const expected = current ? baseReference(current) : null
  if (!versionsMatch(proposal.data.expectedActivePublication, expected)) {
    return reject('stale', [finding('stale_base', 'expectedActivePublication')])
  }

  let presentation = current?.policies.presentation
  let identity = current?.policies.identity
  let privacy = current?.policies.privacy
  let eligibility = current?.policies.eligibility
  let legal = current?.policies.legal
  let commerce = current?.policies.commerce
  const edited = new Set<PolicySection>()
  const issues: Finding[] = []
  for (const change of changes) {
    if (change.section === 'presentation') {
      const parsed = brandSchema.safeParse(change.values)
      if (!parsed.success) {
        issues.push(...schemaFindings(parsed.error.issues, 'presentation'))
        continue
      }
      const normalized = brandSchema.parse(Object.fromEntries(
        Object.entries(parsed.data).map(([role, color]) => [role, color.toUpperCase()]),
      ))
      const proposed = { schemaVersion: 1 as const, version: previewVersion, brand: normalized }
      if (unchanged(presentation, proposed)) continue
      presentation = proposed
    } else if (change.section === 'identity') {
      const authored = identityDraftValuesSchema.safeParse(change.values)
      if (!authored.success) {
        issues.push(...schemaFindings(authored.error.issues, 'identity'))
        continue
      }
      const parsed = storedIdentityPolicySchema.safeParse({
        ...authored.data, schemaVersion: 1, version: previewVersion, environment,
      })
      if (!parsed.success) {
        issues.push(...schemaFindings(parsed.error.issues, 'identity'))
        continue
      }
      const qualification = change.qualification ?? identity?.qualification
      if (!qualification) {
        issues.push(finding('qualification_missing', 'identity.qualification', 'identity.session'))
        continue
      }
      const samePolicy = unchanged(identity?.policy, parsed.data)
      if (samePolicy && qualification === identity?.qualification) continue
      identity = { policy: samePolicy && identity ? identity.policy : parsed.data, qualification }
    } else if (change.section === 'privacy') {
      const authored = privacyDraftValuesSchema.safeParse(change.values)
      if (!authored.success) {
        issues.push(...schemaFindings(authored.error.issues, 'privacy'))
        continue
      }
      const parsed = privacyPolicySchema.safeParse({
        ...authored.data, schemaVersion: 1, version: previewVersion, environment,
      })
      if (!parsed.success) {
        issues.push(...schemaFindings(parsed.error.issues, 'privacy'))
        continue
      }
      if (unchanged(privacy, parsed.data)) continue
      privacy = parsed.data
    } else if (change.section === 'eligibility') {
      const authored = eligibilityDraftValuesSchema.safeParse(change.values)
      if (!authored.success) {
        issues.push(...schemaFindings(authored.error.issues, 'eligibility'))
        continue
      }
      const currentMarkets = new Map((eligibility?.markets ?? []).map((market) => [market.code, market]))
      const sharedUnchanged = eligibility !== undefined && eligibility.schemaVersion === 1 &&
        eligibility.environment === environment &&
        eligibility.evidenceClass === authored.data.evidenceClass &&
        eligibility.defaultDecision === authored.data.defaultDecision
      const parsed = eligibilityPolicySchema.safeParse({
        schemaVersion: 1,
        version: previewVersion,
        environment,
        evidenceClass: authored.data.evidenceClass,
        defaultDecision: authored.data.defaultDecision,
        markets: authored.data.markets.map((market) => {
          const prior = sharedUnchanged ? currentMarkets.get(market.code) : undefined
          return {
            ...market,
            policyVersion: prior && sameEligibilityMarketContent(prior, market) ? prior.policyVersion : previewVersion,
          }
        }),
      })
      if (!parsed.success) {
        issues.push(...schemaFindings(parsed.error.issues, 'eligibility'))
        continue
      }
      if (sameEligibilityPolicyContent(eligibility, parsed.data)) continue
      eligibility = parsed.data
    } else if (change.section === 'commerce') {
      const tokens = tokenFindings(change, draft.inexactTokens)
      const authored = commerceDraftSchema.safeParse(change.values)
      if (!authored.success) {
        const schema = schemaFindings(authored.error.issues, 'commerce')
        issues.push(...schema)
        for (const tokenFinding of tokens) {
          if (!issues.some(({ code, path }) => code === tokenFinding.code && path === tokenFinding.path)) {
            issues.push(tokenFinding)
          }
        }
        continue
      }
      if (tokens.length) {
        issues.push(...tokens)
        continue
      }
      const { offers, ...routes } = authored.data
      const offerPolicy = offers ? { ...offers, version: previewVersion } : commerce?.offers
      const parsed = commercePolicySchema.safeParse({
        ...routes, schemaVersion: 1, version: previewVersion, environment,
        ...(offerPolicy ? { offers: offerPolicy } : {}),
      })
      if (!parsed.success) {
        issues.push(...schemaFindings(parsed.error.issues, 'commerce'))
        continue
      }
      if (sameCommercePolicyContent(commerce, parsed.data)) continue
      commerce = parsed.data
    } else {
      const authored = legalDraftValuesSchema.safeParse(change.values)
      if (!authored.success) {
        issues.push(...schemaFindings(authored.error.issues, 'legal'))
        continue
      }
      const noticeDigest = legalNoticeDigest(authored.data.notice)
      const noticeCandidate = {
        version: previewVersion,
        documentVersion: authored.data.notice.documentVersion,
        title: authored.data.notice.title,
        summary: authored.data.notice.summary,
        bodyPlainText: authored.data.notice.bodyPlainText,
        digestSha256: noticeDigest,
        changeNotice: {
          ...authored.data.notice.changeNotice,
          supersedesVersion: legal ? legal.notice.version : null,
        },
      }
      const effectiveNotice = legal && sameLegalNoticeContent(legal.notice, noticeCandidate)
        ? legal.notice
        : noticeCandidate

      if (legal && effectiveNotice.documentVersion === legal.notice.documentVersion &&
          effectiveNotice.digestSha256 !== legal.notice.digestSha256) {
        issues.push(finding('policy_conflict', 'legal.notice.documentVersion'))
        continue
      }

      const tosDraft = authored.data.contractual.documents['terms-of-service']
      const refundDraft = authored.data.contractual.documents['refund-pass-terms']
      const docs = {
        'terms-of-service': { ...tosDraft, digestSha256: legalDocumentDigest(tosDraft) },
        'refund-pass-terms': { ...refundDraft, digestSha256: legalDocumentDigest(refundDraft) },
      }
      if (legal && tosDraft.version === legal.contractual.documents['terms-of-service'].version &&
          docs['terms-of-service'].digestSha256 !== legal.contractual.documents['terms-of-service'].digestSha256) {
        issues.push(finding('policy_conflict', 'legal.contractual.documents.terms-of-service.version'))
        continue
      }
      if (legal && refundDraft.version === legal.contractual.documents['refund-pass-terms'].version &&
          docs['refund-pass-terms'].digestSha256 !== legal.contractual.documents['refund-pass-terms'].digestSha256) {
        issues.push(finding('policy_conflict', 'legal.contractual.documents.refund-pass-terms.version'))
        continue
      }
      const linkedPrivacyNotice = authored.data.contractual.requiresPrivacyNoticeBinding ? {
        requiredNoticeDocumentVersion: effectiveNotice.documentVersion,
        requiredNoticeDigestSha256: effectiveNotice.digestSha256,
      } : null
      const bundleDigestSha256 = legalContractualBundleDigest({
        documents: docs,
        acceptanceScope: authored.data.contractual.acceptanceScope,
        linkedPrivacyNotice,
      })
      if (authored.data.contractual.changeNotice.kind === 'clarification' &&
          !authored.data.contractual.changeNotice.reacceptanceRequired) {
        if (!legal?.contractual ||
            canonicalJson(legal.contractual.acceptanceScope) !== canonicalJson(authored.data.contractual.acceptanceScope) ||
            canonicalJson(legal.contractual.linkedPrivacyNotice) !== canonicalJson(linkedPrivacyNotice)) {
          issues.push(finding('policy_conflict', 'legal.contractual.changeNotice.reacceptanceRequired'))
          continue
        }
      }
      const contractualCandidate = {
        version: previewVersion,
        materialVersion: !authored.data.contractual.changeNotice.reacceptanceRequired && legal?.contractual
          ? legal.contractual.materialVersion
          : previewVersion,
        bundleDigestSha256,
        acceptanceScope: authored.data.contractual.acceptanceScope,
        linkedPrivacyNotice,
        documents: docs,
        changeNotice: {
          ...authored.data.contractual.changeNotice,
          supersedesVersion: legal ? legal.contractual.version : null,
        },
      }
      const effectiveContractual = legal && sameLegalContractualContent(legal.contractual, contractualCandidate)
        ? legal.contractual
        : contractualCandidate

      const parsed = legalPolicySchema.safeParse({
        schemaVersion: 1,
        version: previewVersion,
        environment,
        qualification: authored.data.qualification,
        notice: effectiveNotice,
        contractual: effectiveContractual,
      })
      if (!parsed.success) {
        issues.push(...schemaFindings(parsed.error.issues, 'legal'))
        continue
      }
      if (sameLegalPolicyContent(legal, parsed.data)) continue
      legal = parsed.data
    }
    edited.add(change.section)
  }
  if (!presentation) issues.push(finding('invalid_type', 'presentation'))
  if (issues.length || !presentation) return reject('invalid', issues)
  if (!edited.size) return reject('invalid', [finding('no_change', 'changes')])

  const governance = current?.policies.governance
  const candidate: RuntimePolicies = {
    presentation,
    ...(identity ? { identity } : {}),
    ...(governance ? { governance } : {}),
    ...(privacy ? { privacy } : {}),
    ...(eligibility ? { eligibility } : {}),
    ...(legal ? { legal } : {}),
    ...(commerce ? { commerce } : {}),
  }
  const { available, findings: assessedFindings } = assessCapabilities(candidate, context.runtime, current?.source.kind === 'fixture')
  const findings = assessedFindings.filter(({ path }) => path !== 'commerce' || edited.has('commerce'))
  if (findings.length) {
    return reject(findings.some(({ code }) => code === 'current_context_unavailable') ? 'unavailable' : 'invalid',
      findings.map(({ code, path, capability }) => finding(code, path, capability)))
  }

  const projected = projectRuntime(candidate, available)
  if (!projected) return reject('invalid', [finding('projection_invalid', 'presentation')])
  const effects: Effect[] = []
  for (const section of ['presentation', 'identity', 'privacy', 'eligibility', 'legal', 'commerce'] as const) {
    if (!edited.has(section) || !projected[section]) continue
    const capabilities = capabilityIds.filter((id) => capabilityRegistry[id].policy === section &&
      (available.has(id) || (id === 'identity.restricted-enrollment' &&
        current?.policies.identity?.policy.enrollment === 'restricted-verification')))
    effects.push({ section, scope: section === 'presentation' ? 'public' : 'server', capabilities })
  }
  return { status: 'valid', base: expected, effects, candidate }
}

function defaultMarketVersionAllocator(version: string) {
  return (code: string) => {
    const normalized = code.toLowerCase()
    const prefix = version.slice(0, Math.max(1, 63 - normalized.length))
    return `${prefix}-${normalized}`
  }
}

function defaultLegalTrackAllocator(version: string) {
  let count = 0
  return () => {
    count += 1
    const suffix = `-t${count}`
    const prefix = version.slice(0, Math.max(1, 64 - suffix.length))
    return `${prefix}${suffix}`
  }
}

export function versionDraftPolicies(
  candidate: RuntimePolicies,
  previous: RuntimePolicies,
  effects: readonly Effect[],
  version: string,
  nextMarketVersion: (marketCode: string) => string = defaultMarketVersionAllocator(version),
  nextLegalTrackVersion: () => string = defaultLegalTrackAllocator(version),
): RuntimePolicies {
  return {
    ...candidate,
    presentation: effects.some(({ section }) => section === 'presentation') ?
      { ...candidate.presentation, version } : candidate.presentation,
    ...(candidate.identity && effects.some(({ section }) => section === 'identity') &&
      !unchanged(previous.identity?.policy, candidate.identity.policy) ? {
        identity: { ...candidate.identity, policy: { ...candidate.identity.policy, version } },
      } : {}),
    ...(candidate.privacy && effects.some(({ section }) => section === 'privacy') &&
      !unchanged(previous.privacy, candidate.privacy) ? {
        privacy: { ...candidate.privacy, version },
      } : {}),
    ...(candidate.eligibility && effects.some(({ section }) => section === 'eligibility') &&
      !sameEligibilityPolicyContent(previous.eligibility, candidate.eligibility) ? {
        eligibility: versionEligibilityPolicy(candidate.eligibility, previous.eligibility, version, nextMarketVersion),
      } : {}),
    ...(candidate.legal && effects.some(({ section }) => section === 'legal') &&
      !sameLegalPolicyContent(previous.legal, candidate.legal) ? {
        legal: versionLegalPolicy(candidate.legal, previous.legal, version, nextLegalTrackVersion),
      } : {}),
    ...(candidate.commerce && effects.some(({ section }) => section === 'commerce') ? {
      commerce: versionCommercePolicy(candidate.commerce, previous.commerce, version),
    } : {}),
  }
}
