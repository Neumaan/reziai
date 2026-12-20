import { privacyPolicySchema } from '../src/privacy-policy.ts'
import type { RuntimeEnvironment } from '../src/runtime.ts'

export const syntheticNoticeText = 'SYNTHETIC TEST NOTICE - local verification fixture only. Not legal text.'

export function privacyPolicyFixture(environment: Exclude<RuntimeEnvironment, 'production'> = 'test') {
  return privacyPolicySchema.parse({
    schemaVersion: 1,
    version: 'privacy.1',
    environment,
    notice: { version: 'synthetic-notice.1', text: syntheticNoticeText },
    purposes: {
      'optional-analytics': {
        consent: 'explicit-opt-in',
        defaultDecision: 'denied',
        withdrawal: 'immediate',
        noticeVersion: 'synthetic-notice.1',
      },
    },
  })
}

export function privacyQualificationFixture(environment: 'test' | 'development', source?: 'local-publication') {
  return {
    kind: 'privacy-controls' as const,
    id: 'privacy-controls.1',
    environment,
    status: 'current' as const,
    ...(source ? { source } : {}),
  }
}
