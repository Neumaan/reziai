import { z } from 'zod'
import { optionalAnalyticsPurpose } from './privacy-policy.ts'
import { componentVersion } from './versions.ts'

export const telemetryMetadataSchema = z.strictObject({
  surface: z.enum(['workspace', 'checker', 'account', 'privacy', 'export']),
  outcome: z.enum(['completed', 'failed', 'cancelled', 'unavailable']),
  count: z.int().min(1).max(100).optional(),
  durationMs: z.int().min(0).max(600_000).optional(),
})
export type TelemetryMetadata = z.output<typeof telemetryMetadataSchema>

export const optionalAnalyticsCandidateSchema = z.strictObject({
  purpose: z.literal(optionalAnalyticsPurpose),
  metadata: telemetryMetadataSchema,
})
export type OptionalAnalyticsCandidate = z.output<typeof optionalAnalyticsCandidateSchema>

export type AdmissionConsent = {
  decision: 'granted' | 'withdrawn'
  policyVersion: string | null
}

export type AdmissionState = {
  /** Current publication exposes an available, qualified privacy capability and valid section. */
  policyAvailable: boolean
  policyVersion: string | null
  /** Latest ledger event by account revision, or null when no decision exists. */
  latestConsent: AdmissionConsent | null
}

export type AdmissionDenial =
  | 'invalid_candidate'
  | 'policy_unavailable'
  | 'consent_missing'
  | 'consent_withdrawn'
  | 'policy_stale'
  | 'purpose_mismatch'
  | 'access_denied'
  | 'unavailable'

export type OptionalAnalyticsAdmission =
  | { admitted: true; purpose: typeof optionalAnalyticsPurpose; policyVersion: string; metadata: TelemetryMetadata }
  | { admitted: false; reason: AdmissionDenial }

function deny(reason: AdmissionDenial): OptionalAnalyticsAdmission {
  return { admitted: false, reason }
}

/**
 * Pure per-operation admission decision. Callers must supply the current authoritative state on
 * every operation; the returned decision is never reusable authorization for a later operation.
 */
export function admitOptionalAnalytics(input: unknown, state: AdmissionState): OptionalAnalyticsAdmission {
  const parsed = optionalAnalyticsCandidateSchema.safeParse(input)
  if (!parsed.success) return deny('invalid_candidate')
  if (parsed.data.purpose !== optionalAnalyticsPurpose) return deny('purpose_mismatch')
  const policyVersion = componentVersion.safeParse(state.policyVersion)
  if (!state.policyAvailable || !policyVersion.success) return deny('policy_unavailable')
  if (!state.latestConsent) return deny('consent_missing')
  if (state.latestConsent.decision !== 'granted') return deny('consent_withdrawn')
  if (state.latestConsent.policyVersion !== policyVersion.data) return deny('policy_stale')
  return {
    admitted: true,
    purpose: optionalAnalyticsPurpose,
    policyVersion: policyVersion.data,
    metadata: parsed.data.metadata,
  }
}
