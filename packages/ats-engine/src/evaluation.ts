/**
 * C-2 deterministic evaluation and measurement infrastructure.
 *
 * Design contract (checkpoint C-2, development-only):
 * - Work measurement is BLACK-BOX and exact: the engine threads a
 *   deterministic `WorkBudget` whose units are charged before real work
 *   (characters scanned, sorts, comparisons, semantic evaluations). The
 *   exact number of charged units for one assessment is recovered by
 *   binary-searching the smallest `maxWork` at which the assessment
 *   completes without the `work-limit` withheld reason. Because budget
 *   charging is a pure function of the input, the recovered number is
 *   deterministic, machine-independent and needs no instrumentation inside
 *   the engine — assessment results are provably unchanged (only the
 *   already-internal budget limit differs, which the engine converts into
 *   a typed withheld reason rather than an error).
 * - Timings are NEVER part of any deterministic gate. The runner reports
 *   wall-clock medians/quartiles/p95 as supplementary, machine-dependent
 *   evidence only (known wall-clock instability under parallel CPU
 *   contention is durably tracked in the C-1 closure record).
 * - Metrics count fixture-level expected-versus-observed outcome points.
 *   Synthetic expected behavior is NOT independent ground truth; the
 *   corpus manifest states this per fixture.
 * - Provenance bundles pin engine, tokenizer, detector, taxonomy, fixture
 *   corpus and experimental profile identity; deterministic gates refuse
 *   comparisons across incompatible provenance instead of guessing.
 */

import { assessDocument, assessMatch, DEVELOPMENT_PROFILE } from './index.ts'
import { resolveProfile } from './profile.ts'
import { ENGINE_NAME, ENGINE_VERSION, LANGUAGE_DETECTOR_VERSION, TAXONOMY_VERSION, TOKENIZER_VERSION } from './version.ts'
import type { DocumentAssessment, EvidenceUnit, ExtractedDocument, MatchStatus, ScoringProfile } from './types.ts'

/** Validated upper bound for bounds.maxWork (see profile.ts BOUND_CEILINGS). */
export const WORK_MEASUREMENT_CEILING = 2_000_000

export type AssessDocumentCase = Parameters<typeof assessDocument>[0]
export type AssessMatchCase = Parameters<typeof assessMatch>[0]

function hitWorkLimitDocument(result: DocumentAssessment): boolean {
  return result.readability.withheldReason === 'work-limit' || result.quality.withheldReason === 'work-limit'
}

export function withMaxWork(profile: ScoringProfile, maxWork: number): ScoringProfile {
  return resolveProfile({ ...profile, bounds: { ...profile.bounds, maxWork } })
}

/**
 * Exact number of work units an assessDocument run charges, or null when
 * the run cannot complete even at the validated ceiling. Deterministic and
 * reproducible: identical input and profile yield the identical number.
 */
export function consumedUnitsDocument(input: AssessDocumentCase, profile: ScoringProfile = DEVELOPMENT_PROFILE): number | null {
  let low = 1
  let high = WORK_MEASUREMENT_CEILING
  if (hitWorkLimitDocument(assessDocument(input, withMaxWork(profile, high)))) return null
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (hitWorkLimitDocument(assessDocument(input, withMaxWork(profile, mid)))) low = mid + 1
    else high = mid
  }
  return low
}

/** Exact number of work units an assessMatch run charges (null past the ceiling). */
export function consumedUnitsMatch(input: AssessMatchCase, profile: ScoringProfile = DEVELOPMENT_PROFILE): number | null {
  let low = 1
  let high = WORK_MEASUREMENT_CEILING
  if (assessMatch(input, withMaxWork(profile, high)).match.withheldReason === 'work-limit') return null
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (assessMatch(input, withMaxWork(profile, mid)).match.withheldReason === 'work-limit') low = mid + 1
    else high = mid
  }
  return low
}

/**
 * Behavioral-equivalence check for measurement probes: the measurement must
 * never change assessment semantics. The only permitted difference is the
 * reported engine provenance, which legitimately records the probe's
 * effective profile identity (maxWork participates in it).
 */
export function assessmentEquivalent(left: DocumentAssessment, right: DocumentAssessment): boolean {
  const strip = (assessment: DocumentAssessment) => JSON.stringify({ ...assessment, engine: undefined })
  return strip(left) === strip(right)
}

// ---------------------------------------------------------------------------
// Provenance bundles
// ---------------------------------------------------------------------------

export type ProvenanceBundle = {
  readonly name: string
  readonly engine: string
  readonly tokenizer: string
  readonly detector: string
  readonly taxonomy: string
  readonly fixtureCorpus: string
  readonly profile: Readonly<{
    readonly id: string
    readonly version: string
    readonly audience: string
    readonly experimental: boolean
    readonly effectiveIdentity: string
  }>
}

/** Complete deterministic provenance for a benchmark or baseline artifact. */
export function provenanceBundle(corpusVersion: string, profile: ScoringProfile): ProvenanceBundle {
  return {
    name: ENGINE_NAME,
    engine: ENGINE_VERSION,
    tokenizer: TOKENIZER_VERSION,
    detector: LANGUAGE_DETECTOR_VERSION,
    taxonomy: TAXONOMY_VERSION,
    fixtureCorpus: corpusVersion,
    profile: {
      id: profile.id,
      version: profile.version,
      audience: profile.audience,
      experimental: profile.experimental,
      effectiveIdentity: JSON.stringify([1, ENGINE_VERSION, LANGUAGE_DETECTOR_VERSION, TOKENIZER_VERSION, TAXONOMY_VERSION,
        { ...profile, id: undefined, version: undefined }]),
    },
  }
}

/** Field-wise provenance compatibility for deterministic comparisons. */
export function provenanceCompatible(left: ProvenanceBundle, right: ProvenanceBundle): { ok: boolean; differences: readonly string[] } {
  const differences: string[] = []
  for (const field of ['name', 'engine', 'tokenizer', 'detector', 'taxonomy', 'fixtureCorpus'] as const) {
    if (left[field] !== right[field]) differences.push(field)
  }
  if (left.profile.id !== right.profile.id || left.profile.version !== right.profile.version
    || left.profile.effectiveIdentity !== right.profile.effectiveIdentity) differences.push('profile')
  return { ok: differences.length === 0, differences }
}

// ---------------------------------------------------------------------------
// Expectation evaluation (fixture-level, synthetic expected behavior)
// ---------------------------------------------------------------------------

export type Expectation =
  | { readonly kind: 'dimension'; readonly dimension: 'readability' | 'quality' | 'overall'; readonly available: boolean; readonly withheldReason?: string }
  | { readonly kind: 'match-status'; readonly fragment: string; readonly status: MatchStatus }
  | { readonly kind: 'match-availability'; readonly available: boolean; readonly withheldReason?: string }
  | { readonly kind: 'finding-present'; readonly code: string; readonly locator?: string }
  | { readonly kind: 'rationale-includes'; readonly fragment: string; readonly includes: string }
  | { readonly kind: 'match-score'; readonly value: number }

export type ExpectationOutcome = {
  readonly fixtureId: string
  readonly expectation: Expectation
  readonly met: boolean
  readonly observed: string
}

export type Fixture = {
  /** Stable identifier (lowercase kebab, unique across the corpus). */
  readonly id: string
  /** One of the mandated C-2 coverage categories. */
  readonly category: FixtureCategory
  readonly purpose: string
  /** Synthetic-fixture governance declaration. */
  readonly provenance: Readonly<{
    readonly synthetic: true
    readonly origin: 'ats-track-c2'
    readonly realCandidateData: false
    readonly lockedSetMaterial: false
  }>
  readonly case: Readonly<{ readonly kind: 'document'; readonly input: AssessDocumentCase } | { readonly kind: 'match'; readonly input: AssessMatchCase }>
  readonly expectations: readonly Expectation[]
}

export type FixtureCategory =
  | 'readability-preservation'
  | 'extraction-conjunction'
  | 'negation-attribution'
  | 'provenance-duration'
  | 'duplicates-stuffing'
  | 'language-withholding'
  | 'malformed-oversized'

export const FIXTURE_CATEGORIES: readonly FixtureCategory[] = [
  'readability-preservation', 'extraction-conjunction', 'negation-attribution', 'provenance-duration',
  'duplicates-stuffing', 'language-withholding', 'malformed-oversized',
]

function describeExpectation(expectation: Expectation): string {
  switch (expectation.kind) {
    case 'dimension': return `${expectation.dimension} available=${expectation.available}${expectation.withheldReason ? ` (${expectation.withheldReason})` : ''}`
    case 'match-status': return `status of "${expectation.fragment}" = ${expectation.status}`
    case 'match-availability': return `match available=${expectation.available}${expectation.withheldReason ? ` (${expectation.withheldReason})` : ''}`
    case 'finding-present': return `finding ${expectation.code}${expectation.locator ? `@${expectation.locator}` : ''} present`
    case 'rationale-includes': return `rationale of "${expectation.fragment}" includes "${expectation.includes}"`
    case 'match-score': return `match score = ${expectation.value}`
  }
}

/** Evaluate one fixture's expectations against the live engine. */
export function evaluateFixture(fixture: Fixture, profile: ScoringProfile = DEVELOPMENT_PROFILE): readonly ExpectationOutcome[] {
  const outcomes: ExpectationOutcome[] = []
  if (fixture.case.kind === 'document') {
    const assessment = assessDocument(fixture.case.input, profile)
    for (const expectation of fixture.expectations) {
      let met = false
      let observed = ''
      switch (expectation.kind) {
        case 'dimension': {
          if (expectation.dimension === 'overall') {
            // `overall` is present only when both dimension scores exist; it
            // carries no withheld-reason field of its own.
            met = expectation.available ? assessment.overall !== undefined : assessment.overall === undefined
            observed = assessment.overall
              ? `available score ${assessment.overall.score}`
              : `unavailable (${assessment.quality.withheldReason ?? assessment.readability.withheldReason ?? 'unknown'})`
          } else {
            const dimension = assessment[expectation.dimension] as { available: boolean; withheldReason?: string; score?: number }
            met = dimension.available === expectation.available
              && (expectation.withheldReason === undefined || dimension.withheldReason === expectation.withheldReason)
            observed = dimension.available ? `available score ${dimension.score}` : `unavailable (${dimension.withheldReason})`
          }
          break
        }
        case 'finding-present': {
          const finding = assessment.findings.find((candidate) => candidate.code === expectation.code && (expectation.locator === undefined || candidate.target?.locator === expectation.locator))
          met = Boolean(finding)
          observed = finding ? `present: ${finding.rationale.slice(0, 100)}` : 'absent'
          break
        }
        default: {
          met = false
          observed = 'document fixtures do not evaluate match expectations'
        }
      }
      outcomes.push({ fixtureId: fixture.id, expectation, met, observed })
    }
    return outcomes
  }
  const result = assessMatch(fixture.case.input, profile)
  for (const expectation of fixture.expectations) {
    let met = false
    let observed = ''
    switch (expectation.kind) {
      case 'match-status': {
        const requirement = result.requirements.find((candidate) => candidate.text.includes(expectation.fragment))
        const match = requirement ? result.matches.find((candidate) => candidate.requirementId === requirement.id) : undefined
        met = match?.status === expectation.status
        observed = match ? match.status : 'requirement not found'
        break
      }
      case 'match-availability': {
        met = result.match.available === expectation.available
          && (expectation.withheldReason === undefined || result.match.withheldReason === expectation.withheldReason)
        observed = result.match.available ? `available score ${result.match.score}` : `unavailable (${result.match.withheldReason})`
        break
      }
      case 'finding-present': {
        const finding = result.findings.find((candidate) => candidate.code === expectation.code && (expectation.locator === undefined || candidate.target?.locator === expectation.locator))
        met = Boolean(finding)
        observed = finding ? 'present' : 'absent'
        break
      }
      case 'rationale-includes': {
        const requirement = result.requirements.find((candidate) => candidate.text.includes(expectation.fragment))
        const match = requirement ? result.matches.find((candidate) => candidate.requirementId === requirement.id) : undefined
        met = Boolean(match?.rationale.includes(expectation.includes))
        observed = match ? match.rationale.slice(0, 140) : 'requirement not found'
        break
      }
      case 'match-score': {
        met = result.match.available && result.match.score === expectation.value
        observed = result.match.available ? String(result.match.score) : `unavailable (${result.match.withheldReason})`
        break
      }
      default: {
        met = false
        observed = 'match fixtures do not evaluate document expectations'
      }
    }
    outcomes.push({ fixtureId: fixture.id, expectation, met, observed })
  }
  return outcomes
}

export type CategorySummary = {
  readonly category: FixtureCategory
  readonly total: number
  readonly matched: number
  /** null when the denominator is zero — never a misleading 0% or 100%. */
  readonly rate: number | null
}

/** Aggregate per-category tallies with explicit denominators. */
export function categorySummaries(outcomes: readonly ExpectationOutcome[], byCategory: ReadonlyMap<string, FixtureCategory>): readonly CategorySummary[] {
  const summaries = new Map<FixtureCategory, { total: number; matched: number }>()
  for (const outcome of outcomes) {
    const category = byCategory.get(outcome.fixtureId)
    if (!category) continue
    const bucket = summaries.get(category) ?? { total: 0, matched: 0 }
    bucket.total += 1
    if (outcome.met) bucket.matched += 1
    summaries.set(category, bucket)
  }
  return FIXTURE_CATEGORIES.map((category) => {
    const bucket = summaries.get(category) ?? { total: 0, matched: 0 }
    return { category, total: bucket.total, matched: bucket.matched, rate: bucket.total === 0 ? null : bucket.matched / bucket.total }
  })
}

// ---------------------------------------------------------------------------
// Deterministic complexity verification
// ---------------------------------------------------------------------------

export type LadderStep = { readonly label: string; readonly size: number; readonly units: number }

export type ScalingReport = {
  readonly ladder: readonly LadderStep[]
  /** work(2N)/work(N) between consecutive steps, when both exist. */
  readonly ratios: readonly (number | null)[]
  /** Hard bound for consecutive-doubling growth (quasilinear tolerance). */
  readonly maxRatio: number
  /** True when every computable ratio respects the bound. */
  readonly linear: boolean
}

/**
 * Deterministic scaling report over a graduated input ladder. `measure`
 * must be a deterministic function of size (e.g., consumedUnits over a
 * synthetic generated input). Steps with null measurements are reported as
 * null ratios and never guessed.
 */
export function scalingReport(steps: readonly { label: string; size: number; measure: () => number | null }[], maxRatio = 2.6): ScalingReport {
  const ladder: LadderStep[] = []
  for (const step of steps) {
    const units = step.measure()
    if (units !== null) ladder.push({ label: step.label, size: step.size, units })
  }
  const ratios: (number | null)[] = []
  let linear = true
  for (let index = 1; index < ladder.length; index += 1) {
    const previous = ladder[index - 1]
    const current = ladder[index]
    const ratio = previous.units > 0 && current.size === previous.size * 2 ? current.units / previous.units : null
    if (ratio !== null && ratio > maxRatio) linear = false
    ratios.push(ratio)
  }
  return { ladder, ratios, maxRatio, linear }
}

// ---------------------------------------------------------------------------
// Deterministic baseline gate
// ---------------------------------------------------------------------------

export type BaselineWorkEntry = { readonly fixtureId: string; readonly units: number }

export type BaselineArtifact = {
  readonly provenance: ProvenanceBundle
  readonly work: readonly BaselineWorkEntry[]
  readonly expectations: Readonly<Record<string, readonly { expectation: string; met: boolean }[]>>
  readonly scaling: ReadonlyArray<{ readonly ladder: readonly { readonly label: string; readonly size: number; readonly units: number }[]; readonly maxRatio: number }>
}

export type GateViolation =
  | { readonly kind: 'provenance-mismatch'; readonly differences: readonly string[] }
  | { readonly kind: 'work-budget-exceeded'; readonly fixtureId: string; readonly baseline: number; readonly current: number }
  | { readonly kind: 'work-budget-under-run'; readonly fixtureId: string; readonly baseline: number; readonly current: number }
  | { readonly kind: 'metric-regression'; readonly fixtureId: string; readonly expectation: string; readonly observed: string }
  | { readonly kind: 'complexity-regression'; readonly ladderLabel: string; readonly ratio: number; readonly maxRatio: number }
  | { readonly kind: 'baseline-outdated'; readonly detail: string }

export type GateOptions = { readonly tolerance?: number }

/**
 * Pure deterministic gate. Compares current measurements against a
 * committed baseline and returns every violation; never mutates either
 * side. Wall-clock evidence is structurally excluded (it is not part of
 * BaselineArtifact), so machine-dependent timing can never gate.
 */
export function checkBaseline(
  current: { provenance: ProvenanceBundle; work: readonly BaselineWorkEntry[]; outcomes: readonly ExpectationOutcome[]; scaling: readonly ScalingReport[] },
  baseline: BaselineArtifact,
  options: GateOptions = {},
): readonly GateViolation[] {
  const tolerance = options.tolerance ?? 0.10
  const violations: GateViolation[] = []
  const compatibility = provenanceCompatible(current.provenance, baseline.provenance)
  if (!compatibility.ok) return [{ kind: 'provenance-mismatch', differences: compatibility.differences }]
  const baselineWork = new Map(baseline.work.map((entry) => [entry.fixtureId, entry.units]))
  const currentWork = new Map(current.work.map((entry) => [entry.fixtureId, entry.units]))
  for (const [fixtureId, units] of baselineWork) {
    const measured = currentWork.get(fixtureId)
    if (measured === undefined) { violations.push({ kind: 'baseline-outdated', detail: `fixture ${fixtureId} missing from current corpus` }); continue }
    if (measured > units * (1 + tolerance)) violations.push({ kind: 'work-budget-exceeded', fixtureId, baseline: units, current: measured })
    else if (measured < units * (1 - tolerance)) violations.push({ kind: 'work-budget-under-run', fixtureId, baseline: units, current: measured })
  }
  for (const fixtureId of currentWork.keys()) {
    if (!baselineWork.has(fixtureId)) violations.push({ kind: 'baseline-outdated', detail: `fixture ${fixtureId} not present in baseline` })
  }
  const baselineExpectations = new Map(Object.entries(baseline.expectations).map(([fixtureId, entries]) => [fixtureId, new Set(entries.map((entry) => `${entry.expectation}|met`))]))
  for (const outcome of current.outcomes) {
    const previously = baselineExpectations.get(outcome.fixtureId)
    if (previously === undefined) continue
    if (previously.has(`${describeExpectation(outcome.expectation)}|met`) && !outcome.met) {
      violations.push({ kind: 'metric-regression', fixtureId: outcome.fixtureId, expectation: describeExpectation(outcome.expectation), observed: outcome.observed })
    }
  }
  for (let index = 0; index < current.scaling.length; index += 1) {
    const report = current.scaling[index]
    const reference = baseline.scaling[index]
    if (!reference || report.maxRatio !== reference.maxRatio) continue
    for (let step = 1; step < report.ladder.length; step += 1) {
      const previous = report.ladder[step - 1]
      const currentStep = report.ladder[step]
      if (currentStep.size !== previous.size * 2) continue
      const ratio = currentStep.units / previous.units
      if (ratio > report.maxRatio) violations.push({ kind: 'complexity-regression', ladderLabel: currentStep.label, ratio, maxRatio: report.maxRatio })
    }
  }
  return violations
}

/** Build a fresh baseline artifact from current deterministic measurements. */
export function baselineFrom(current: {
  provenance: ProvenanceBundle
  work: readonly BaselineWorkEntry[]
  outcomes: readonly ExpectationOutcome[]
  scaling: readonly ScalingReport[]
}): BaselineArtifact {
  const byFixture = new Map<string, { expectation: string; met: boolean }[]>()
  for (const outcome of current.outcomes) {
    const bucket = byFixture.get(outcome.fixtureId) ?? []
    bucket.push({ expectation: describeExpectation(outcome.expectation), met: outcome.met })
    byFixture.set(outcome.fixtureId, bucket)
  }
  const expectations: Record<string, { expectation: string; met: boolean }[]> = {}
  for (const [fixtureId, entries] of byFixture) expectations[fixtureId] = entries
  return {
    provenance: current.provenance,
    work: [...current.work].sort((left, right) => left.fixtureId.localeCompare(right.fixtureId, 'en')),
    expectations,
    scaling: current.scaling.map((report) => ({ ladder: report.ladder, maxRatio: report.maxRatio })),
  }
}
