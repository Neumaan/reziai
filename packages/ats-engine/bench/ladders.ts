/**
 * Deterministic scaling ladders shared by the benchmark runner and the
 * behavioral suites. Sizes graduate by doubling so consecutive-step work
 * ratios are computable; every step stays inside the development profile's
 * admission bounds (pages, items, characters, evidence units).
 */

import { consumedUnitsDocument, consumedUnitsMatch, scalingReport, type ScalingReport } from '../src/evaluation.ts'
import type { EvidenceUnit, ExtractedItem } from '../src/types.ts'

const documentLine = (index: number) => index % 12 === 0
  ? 'Experience'
  : index % 12 === 6 ? `- Led research and shipped reliable tools for team ${index % 9}.`
  : index % 3 === 0 ? `Built systems for our team and improved the process ${index % 13}.`
  : `Improved our customer process and shipped tools ${index % 17}.`

const documentLadder = [100, 200, 400, 800, 1600].map((size) => ({
  label: `document-${size}-items`,
  size,
  measure: () => consumedUnitsDocument({
    document: {
      items: Array.from({ length: size }, (_, index): ExtractedItem => ({
        text: documentLine(index), x: 100, y: 700 - (index % 400) * 1.6, page: 1 + Math.floor(index / 400),
      })),
      metadata: { format: 'pdf', pageCount: 1 + Math.floor(size / 400), itemCount: size },
    },
    now: { year: 2027, month: 1 },
  }),
}))

const postingShapes: ReadonlyArray<readonly [string, (n: number) => string]> = [
  ['spaces', (n) => 'Python' + ' '.repeat(n) + 'required.'],
  ['bangs', (n) => 'Python' + '!'.repeat(n) + 'a'],
  ['suffixes', (n) => ' required'.repeat(Math.floor(n / 9)) + ' x'],
  ['commas', (n) => 'Python' + ','.repeat(n) + 'required.'],
  ['tokens', (n) => 'react to '.repeat(Math.floor(n / 9))],
]

const postingLadders: readonly ScalingReport[] = postingShapes.map(([shape, build]) => scalingReport(
  [4_000, 8_000, 16_000, 32_000].map((size) => ({
    label: `posting-${shape}-${size}`,
    size,
    measure: () => consumedUnitsMatch({ posting: build(size), evidence: [], now: { year: 2027, month: 1 } }),
  })),
))

const evidenceUnit = (index: number): EvidenceUnit => ({
  id: `ev-${String(index).padStart(4, '0')}`,
  text: `Built customer systems and shipped reliable services for team ${index % 13} with Python.`,
  kind: 'bullet',
  section: 'experience',
})

const evidenceLadder: ScalingReport = scalingReport(
  [50, 100, 200, 400].map((size) => ({
    label: `evidence-${size}-units`,
    size,
    measure: () => consumedUnitsMatch({
      posting: 'Requirements:\n- Python required.\n- 2+ years of Python experience required.',
      evidence: Array.from({ length: size }, (_, index) => evidenceUnit(index)),
      now: { year: 2027, month: 1 },
    }),
  })),
)

/** All deterministic scaling ladders, in fixed order. */
export function buildScalingLadders(): readonly ScalingReport[] {
  return [scalingReport(documentLadder), ...postingLadders, evidenceLadder]
}

export { postingShapes }
