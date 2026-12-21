import {
  eligibilityPolicySchema, eligibilityStatementDigest, localEligibilityQualification,
} from '../src/eligibility-policy.ts'
import type { EligibilityPolicy, EligibilityQualification } from '../src/eligibility-policy.ts'
import type { RuntimeEnvironment } from '../src/runtime.ts'

export const syntheticMarketA = 'MKT-ALPHA'
export const syntheticMarketB = 'MKT-BETA'
export const syntheticMarketC = 'MKT-GAMMA'

export const syntheticStatementTextA =
  'SYNTHETIC TEST STATEMENT (MKT-ALPHA) - local verification fixture only. Not legal copy.'
export const syntheticStatementTextB =
  'SYNTHETIC TEST STATEMENT (MKT-BETA) - local verification fixture only. Not legal copy.'
export const syntheticStatementTextC =
  'SYNTHETIC TEST STATEMENT (MKT-GAMMA) - local verification fixture only. Not legal copy.'

export function eligibilityMarketEntryFixture(options: {
  code?: string
  policyVersion?: string
  minimumAgeYears?: number
  statementVersion?: string
  statementText?: string
  qualification?: string
} = {}) {
  return {
    code: options.code ?? syntheticMarketA,
    policyVersion: options.policyVersion ?? 'elig-mkt-alpha.1',
    minimumAgeYears: options.minimumAgeYears ?? 18,
    statement: {
      version: options.statementVersion ?? 'synthetic-stmt-a.1',
      text: options.statementText ?? syntheticStatementTextA,
    },
    qualification: options.qualification ?? 'qual-mkt-alpha.1',
  }
}

export function eligibilityPolicyFixture(
  environment: Exclude<RuntimeEnvironment, 'production'> = 'test',
): EligibilityPolicy {
  return eligibilityPolicySchema.parse({
    schemaVersion: 1,
    version: 'eligibility.1',
    environment,
    evidenceClass: 'self-attestation',
    defaultDecision: 'denied',
    markets: [
      eligibilityMarketEntryFixture({
        code: syntheticMarketA,
        policyVersion: 'elig-mkt-alpha.1',
        minimumAgeYears: 18,
        statementVersion: 'synthetic-stmt-a.1',
        statementText: syntheticStatementTextA,
        qualification: 'qual-mkt-alpha.1',
      }),
      eligibilityMarketEntryFixture({
        code: syntheticMarketB,
        policyVersion: 'elig-mkt-beta.1',
        minimumAgeYears: 21,
        statementVersion: 'synthetic-stmt-b.1',
        statementText: syntheticStatementTextB,
        qualification: 'qual-mkt-beta.1',
      }),
    ],
  })
}

export function eligibilityQualificationRecordFixture(options: {
  id: string
  environment?: 'test' | 'development'
  status?: 'current' | 'revoked' | 'superseded'
  expiresAtMs?: number
  source?: 'local-publication'
  markets: readonly {
    code: string
    minimumAgeYears: number
    statementVersion: string
    statementText: string
  }[]
}): EligibilityQualification {
  const base = {
    kind: 'market-adult-eligibility' as const,
    id: options.id,
    environment: options.environment ?? ('test' as const),
    evidenceClass: 'self-attestation' as const,
    status: options.status ?? ('current' as const),
    ...(options.expiresAtMs !== undefined ? { expiresAtMs: options.expiresAtMs } : {}),
    markets: options.markets.map((market) => ({
      code: market.code,
      minimumAgeYears: market.minimumAgeYears,
      statementVersion: market.statementVersion,
      statementDigest: eligibilityStatementDigest(market.statementText),
    })),
    ...(options.source ? { source: options.source } : {}),
  }
  return options.source ? localEligibilityQualification.parse(base) : base
}

export function eligibilityQualificationsFixture(
  environment: 'test' | 'development' = 'test',
  source?: 'local-publication',
): EligibilityQualification[] {
  return [
    eligibilityQualificationRecordFixture({
      id: 'qual-mkt-alpha.1',
      environment,
      source,
      markets: [{
        code: syntheticMarketA,
        minimumAgeYears: 18,
        statementVersion: 'synthetic-stmt-a.1',
        statementText: syntheticStatementTextA,
      }],
    }),
    eligibilityQualificationRecordFixture({
      id: 'qual-mkt-beta.1',
      environment,
      source,
      markets: [{
        code: syntheticMarketB,
        minimumAgeYears: 21,
        statementVersion: 'synthetic-stmt-b.1',
        statementText: syntheticStatementTextB,
      }],
    }),
  ]
}
