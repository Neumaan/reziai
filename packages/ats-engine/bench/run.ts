/**
 * C-2 reproducible benchmark runner (development-only).
 *
 * Two evidence classes, strictly separated:
 * - DETERMINISTIC (machine-independent, gates): exact consumed work units
 *   per fixture (black-box exact binary search over the engine's own
 *   WorkBudget), fixture expectation outcomes, and scaling-ladder ratios.
 *   `--check` compares these against the committed baseline and fails on
 *   drift or regressions. Timing is structurally absent from the gate.
 * - SUPPLEMENTARY (machine-dependent, reported only): wall-clock median,
 *   quartiles, p95 and throughput per fixture. Known wall-clock instability
 *   under parallel CPU contention is durably tracked in the C-1 closure
 *   record; these numbers never gate and must not be cited as hosted
 *   latency, production capacity or scoring accuracy.
 *
 * Usage:
 *   node bench/run.ts                        # full run: timings + deterministic, writes results/latest.json
 *   node bench/run.ts --check               # deterministic regression gate against bench/baseline.json
 *   node bench/run.ts --update-baseline     # explicit baseline refresh (documented procedure)
 *   node bench/run.ts --iterations 50 --warmup 5
 *
 * No environment variables are read (repository boundary rule); all
 * configuration is via command-line flags. Fixture order is the manifest
 * order and never shuffled. The engine has no clock; the corpus pins `now`.
 */

import { cpus, hostname, totalmem } from 'node:os'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FIXTURES, FIXTURE_CORPUS_VERSION } from '../fixtures/corpus.ts'
import {
  baselineFrom, categorySummaries, checkBaseline, consumedUnitsDocument, consumedUnitsMatch,
  evaluateFixture, provenanceBundle, type BaselineArtifact, type ExpectationOutcome,
  type GateViolation, type ScalingReport,
} from '../src/evaluation.ts'
import { assessDocument, assessMatch, DEVELOPMENT_PROFILE } from '../src/index.ts'

const here = dirname(fileURLToPath(import.meta.url))
const pkg = dirname(here)
const baselinePath = join(pkg, 'bench', 'baseline.json')
const resultsPath = join(pkg, 'bench', 'results', 'latest.json')

const args = process.argv.slice(2)
const has = (flag: string) => args.includes(flag)
const numberFlag = (flag: string, fallback: number) => {
  const index = args.indexOf(flag)
  if (index === -1 || index + 1 >= args.length) return fallback
  const value = Number(args[index + 1])
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

const iterations = numberFlag('--iterations', 25)
const warmup = numberFlag('--warmup', 3)
const check = has('--check') || has('--update-baseline')
const updateBaseline = has('--update-baseline')
const allowProvenanceChange = has('--allow-provenance-change')

// ---------------------------------------------------------------------------
// Deterministic synthetic scaling ladders (shared with the behavioral suites)
// ---------------------------------------------------------------------------

import { buildScalingLadders } from './ladders.ts'

const scalingReports: readonly ScalingReport[] = buildScalingLadders()

// ---------------------------------------------------------------------------
// Deterministic measurements over the fixture corpus (manifest order)
// ---------------------------------------------------------------------------

const measuredWork = FIXTURES.map((fixture) => ({
  fixtureId: fixture.id,
  units: fixture.case.kind === 'document' ? consumedUnitsDocument(fixture.case.input) : consumedUnitsMatch(fixture.case.input),
}))
const unmeasured = measuredWork.filter((entry) => entry.units === null)
if (unmeasured.length > 0) {
  console.error('work measurement failed (exceeded the validated ceiling) for: ' + unmeasured.map((entry) => entry.fixtureId).join(', '))
  process.exit(1)
}
const work = measuredWork as ReadonlyArray<{ fixtureId: string; units: number }>
const outcomes: readonly ExpectationOutcome[] = FIXTURES.flatMap((fixture) => evaluateFixture(fixture))
const byCategory = new Map(FIXTURES.map((fixture) => [fixture.id, fixture.category]))
const summaries = categorySummaries(outcomes, byCategory)
const provenance = provenanceBundle(FIXTURE_CORPUS_VERSION, DEVELOPMENT_PROFILE)

const unmet = outcomes.filter((outcome) => !outcome.met)

// ---------------------------------------------------------------------------
// Supplementary, machine-dependent timing evidence (never gates)
// ---------------------------------------------------------------------------

type TimingSample = { readonly fixtureId: string; readonly median: number; readonly q1: number; readonly q3: number; readonly p95: number; readonly throughput: number; readonly iterations: number }

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))
  return sorted[index]
}

function measureTimings(): readonly TimingSample[] {
  if (check) return [] // the gate never measures or compares wall-clock evidence
  const samples: TimingSample[] = []
  for (const fixture of FIXTURES) {
    const run = () => fixture.case.kind === 'document'
      ? assessDocument(fixture.case.input)
      : assessMatch(fixture.case.input)
    for (let index = 0; index < warmup; index += 1) run()
    const durations: number[] = []
    const totalStart = process.hrtime.bigint()
    for (let index = 0; index < iterations; index += 1) {
      const start = process.hrtime.bigint()
      run()
      durations.push(Number(process.hrtime.bigint() - start) / 1e6)
    }
    const totalSeconds = Number(process.hrtime.bigint() - totalStart) / 1e9
    const sorted = [...durations].sort((left, right) => left - right)
    samples.push({
      fixtureId: fixture.id,
      median: percentile(sorted, 0.5),
      q1: percentile(sorted, 0.25),
      q3: percentile(sorted, 0.75),
      p95: percentile(sorted, 0.95),
      throughput: iterations / Math.max(1e-9, totalSeconds),
      iterations,
    })
  }
  return samples
}

// ---------------------------------------------------------------------------
// Report assembly
// ---------------------------------------------------------------------------

const environment = {
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  cpuModel: cpus()[0]?.model ?? 'unknown',
  cpuCount: cpus().length,
  totalMemoryBytes: totalmem(),
  host: hostname(),
  timestamp: new Date().toISOString(),
}

const timings = measureTimings()

const report = {
  provenance,
  deterministic: {
    fixtureCorpusVersion: FIXTURE_CORPUS_VERSION,
    fixtureOrder: 'manifest',
    work,
    expectations: summaries,
    unmetOutcomes: unmet.map((outcome) => ({ fixtureId: outcome.fixtureId, observed: outcome.observed })),
    scaling: scalingReports.map((scaling) => ({ ladderLabel: scaling.ladder[0]?.label.split('-').slice(0, 2).join('-') ?? 'ladder', maxRatio: scaling.maxRatio, linear: scaling.linear, ladder: scaling.ladder, ratios: scaling.ratios })),
  },
  supplementary: {
    class: 'machine-dependent-wall-clock-evidence',
    notice: 'Never gates. Not hosted latency, production capacity or scoring accuracy.',
    settings: { iterations, warmup },
    environment,
    timings,
  },
}

function printHumanSummary() {
  console.log('ATS engine C-2 benchmark (development-only, synthetic fixtures)')
  console.log('provenance:', JSON.stringify(provenance))
  console.log('\nexpected-versus-observed (synthetic expected behavior, not ground truth):')
  for (const summary of summaries) {
    const rate = summary.rate === null ? 'n=0 (no misleading percentage)' : `${(summary.rate * 100).toFixed(1)}% (${summary.matched}/${summary.total})`
    console.log(`  ${summary.category.padEnd(24)} ${rate}`)
  }
  console.log(`\ndeterministic work units: ${work.length} fixtures, max ${Math.max(...work.map((entry) => entry.units))}`)
  for (const scaling of report.deterministic.scaling) {
    const ratios = scaling.ratios.map((ratio) => ratio === null ? '—' : ratio.toFixed(2)).join(', ')
    console.log(`  ${scaling.ladderLabel.padEnd(16)} ratios [${ratios}] bound ${scaling.maxRatio} linear=${scaling.linear}`)
  }
  if (!check) {
    console.log(`\nsupplementary timings (${iterations} iterations after ${warmup} warmup, machine-dependent):`)
    for (const sample of timings) console.log(`  ${sample.fixtureId.padEnd(32)} median ${sample.median.toFixed(3)}ms  p95 ${sample.p95.toFixed(3)}ms  throughput ${sample.throughput.toFixed(0)}/s`)
  }
}

// ---------------------------------------------------------------------------
// Gate and baseline handling
// ---------------------------------------------------------------------------

function loadBaseline(): BaselineArtifact | null {
  try {
    return JSON.parse(readFileSync(baselinePath, 'utf8')) as BaselineArtifact
  } catch {
    return null
  }
}

function describeViolations(violations: readonly GateViolation[]): string[] {
  return violations.map((violation) => {
    switch (violation.kind) {
      case 'provenance-mismatch': return `provenance mismatch (different: ${violation.differences.join(', ')}) — regenerate the baseline through the documented procedure`
      case 'work-budget-exceeded': return `${violation.fixtureId}: work ${violation.current} exceeds baseline ${violation.baseline} beyond tolerance`
      case 'work-budget-under-run': return `${violation.fixtureId}: work ${violation.current} dropped below baseline ${violation.baseline} — verify no checks were skipped`
      case 'metric-regression': return `${violation.fixtureId}: expectation "${violation.expectation}" regressed (observed: ${violation.observed})`
      case 'complexity-regression': return `${violation.ladderLabel}: growth ratio ${violation.ratio.toFixed(2)} exceeds bound ${violation.maxRatio}`
      case 'baseline-outdated': return violation.detail
    }
  })
}

printHumanSummary()

if (updateBaseline) {
  const previous = loadBaseline()
  const fresh = baselineFrom({ provenance, work, outcomes, scaling: scalingReports })
  if (previous) {
    const violations = checkBaseline({ provenance, work, outcomes, scaling: scalingReports }, previous)
    if (violations.length > 0) {
      console.log('\nbaseline changes (review these before committing the refresh):')
      for (const line of describeViolations(violations)) console.log(`  ${line}`)
    } else {
      console.log('\nbaseline refresh produces no changes')
    }
  }
  writeFileSync(baselinePath, JSON.stringify(fresh, null, 2) + '\n')
  console.log(`\nbaseline written: bench/baseline.json (${work.length} fixtures, ${outcomes.length} expectation points, ${scalingReports.length} ladders)`)
  if (unmet.length > 0) {
    console.log('\nWARNING: unmet expectations exist in the corpus — a baseline over failing behavior conceals regressions. Fix the engine or the fixture expectations before committing.')
    process.exitCode = 1
  }
} else if (check) {
  const baseline = loadBaseline()
  if (!baseline) {
    console.error('\nno committed baseline found — run the documented baseline initialization once')
    process.exitCode = 1
  } else {
    const violations = checkBaseline({ provenance, work, outcomes, scaling: scalingReports }, baseline)
    const provenanceBlocked = violations.some((violation) => violation.kind === 'provenance-mismatch')
    if (provenanceBlocked && !allowProvenanceChange) {
      console.error('\ngate: refusing to compare across incompatible provenance')
      for (const line of describeViolations(violations)) console.error(`  ${line}`)
      process.exitCode = 1
    } else if (violations.length > 0) {
      console.error('\ngate: deterministic regressions detected')
      for (const line of describeViolations(violations)) console.error(`  ${line}`)
      console.error('\nresolve the regressions, or refresh the baseline through the documented procedure after review')
      process.exitCode = 1
    } else {
      console.log(`\ngate: PASS (${work.length} fixtures, ${outcomes.length} expectation points, ${scalingReports.length} ladders within deterministic budgets)`)
    }
  }
  if (unmet.length > 0) {
    console.error('\ngate: unmet corpus expectations — these are behavioral regressions, not baseline drift')
    for (const outcome of unmet) console.error(`  ${outcome.fixtureId}: ${outcome.observed.slice(0, 140)}`)
    process.exitCode = 1
  }
} else {
  mkdirSync(dirname(resultsPath), { recursive: true })
  writeFileSync(resultsPath, JSON.stringify(report, null, 2) + '\n')
  console.log(`\nresults written: bench/results/latest.json (machine-readable; timings are supplementary only)`)
  if (unmet.length > 0) {
    console.log('\nWARNING: unmet expectations — see deterministic.unmetOutcomes in the results file')
  }
}
