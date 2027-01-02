import { parseDateRange } from './dates.ts'
import type { DateRange, EvidenceUnit, ExtractedDocument, ScoringProfile } from './types.ts'

type Limits = ScoringProfile['bounds']
export type AdmissionIssue = 'empty-input' | 'unassessable-input' | 'evidence-oversized' | 'invalid-evidence'

export class WorkLimitError extends Error {}

/** A deterministic budget. Units are charged before the corresponding work. */
export class WorkBudget {
  private remaining: number
  constructor(remaining: number) { this.remaining = remaining }
  sort(count: number): void {
    this.use(count * (1 + Math.ceil(Math.log2(Math.max(1, count)))))
  }
  use(units: number): void {
    this.remaining -= units
    if (this.remaining < 0) throw new WorkLimitError('experimental assessment work limit reached')
  }
}

export function documentIssue(document: ExtractedDocument, limits: Limits, budget: WorkBudget): AdmissionIssue | undefined {
  if (!document || !Array.isArray(document.items) || !document.metadata || typeof document.metadata !== 'object') {
    return 'unassessable-input'
  }
  if (document.items.length > limits.maxItems) return 'unassessable-input'
  budget.use(document.items.length)
  let chars = 0
  let selectable = false
  for (const item of document.items) {
    if (!item || typeof item.text !== 'string' || !Number.isSafeInteger(item.page) || item.page < 1 || item.page > limits.maxPages
      || !Number.isFinite(item.x) || !Number.isFinite(item.y) || (item.width !== undefined && !Number.isFinite(item.width))) {
      return 'unassessable-input'
    }
    chars += item.text.length
    if (item.text.length > limits.maxItemChars || chars > limits.maxDocumentChars) return 'unassessable-input'
    budget.use(item.text.length)
    selectable ||= /[\p{L}\p{N}]/u.test(item.text)
  }
  return selectable ? undefined : 'empty-input'
}

const EVIDENCE_KINDS = new Set(['bullet', 'project-bullet', 'skill-entry', 'summary', 'headline',
  'education-entry', 'certification-entry', 'confirmed-fact'])
const SOURCE_LABELS = new Set(['mention', 'claim', 'attested-fact', 'verified-fact'])

function shortString(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && value.trim().length > 0
}

export function validNow(now: { year: number; month: number }): boolean {
  return !!now && validYear(now.year) && validMonth(now.month)
}

function validYear(year: unknown): year is number {
  return typeof year === 'number' && Number.isInteger(year) && year >= 1900 && year <= 2200
}

function validMonth(month: unknown): month is number {
  return typeof month === 'number' && Number.isInteger(month) && month >= 1 && month <= 12
}

function sameSourceDates(range: DateRange): boolean {
  const source = parseDateRange(range.raw)
  return !('reason' in source) && source.startYear === range.startYear && source.endYear === range.endYear
    && (source.startMonth ?? 1) === (range.startMonth ?? 1) && (source.endMonth ?? 12) === (range.endMonth ?? 12)
    && Boolean(source.present) === Boolean(range.present)
}

function validDate(range: DateRange, budget: WorkBudget): boolean {
  if (!range || typeof range !== 'object' || typeof range.raw !== 'string' || range.raw.length > 256) return false
  budget.use(range.raw.length * 2 + 1)
  return (range.present === undefined || typeof range.present === 'boolean')
    && !(range.present && (range.endYear !== undefined || range.endMonth !== undefined))
    && (range.startYear === undefined || validYear(range.startYear))
    && (range.endYear === undefined || validYear(range.endYear))
    && (range.startMonth === undefined || validMonth(range.startMonth))
    && (range.endMonth === undefined || validMonth(range.endMonth))
    && sameSourceDates(range)
}

export function evidenceIssue(evidence: readonly EvidenceUnit[], limits: Limits, budget: WorkBudget): AdmissionIssue | undefined {
  if (!Array.isArray(evidence)) return 'invalid-evidence'
  if (evidence.length > limits.maxEvidenceUnits) return 'evidence-oversized'
  budget.use(evidence.length)
  const ids = new Set<string>()
  let chars = 0
  for (const unit of evidence) {
    if (!unit || !shortString(unit.id) || unit.id.trim() !== unit.id || ids.has(unit.id) || !shortString(unit.section)
      || typeof unit.text !== 'string' || !EVIDENCE_KINDS.has(unit.kind)
      || (unit.provenance !== undefined && !SOURCE_LABELS.has(unit.provenance))
      || (unit.entryId !== undefined && !shortString(unit.entryId))) {
      return 'invalid-evidence'
    }
    ids.add(unit.id)
    chars += unit.text.length
    if (unit.text.length > limits.maxEvidenceUnitChars || chars > limits.maxEvidenceChars) return 'evidence-oversized'
    budget.use(unit.text.length + unit.id.length + unit.section.length + (unit.entryId?.length ?? 0))
    if (unit.dates !== undefined && !validDate(unit.dates, budget)) return 'invalid-evidence'
  }
  return undefined
}
