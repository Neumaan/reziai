/**
 * Date parsing, duration interpretation and chronology checks.
 *
 * Deterministic parsers for the date notations the architecture table lists:
 * month/year, year-only, and current roles ("Present"). Impossible ranges and
 * format inconsistency are flagged; concurrent roles are allowed (not a
 * defect); legitimate career gaps are never penalized (fairness rule).
 */

import type { DateRange } from './types.ts'

const MONTHS: ReadonlyMap<string, number> = new Map([
  ['jan', 1], ['january', 1], ['feb', 2], ['february', 2], ['mar', 3], ['march', 3],
  ['apr', 4], ['april', 4], ['may', 5], ['jun', 6], ['june', 6], ['jul', 7], ['july', 7],
  ['aug', 8], ['august', 8], ['sep', 9], ['sept', 9], ['september', 9], ['oct', 10], ['october', 10],
  ['nov', 11], ['november', 11], ['dec', 12], ['december', 12],
])

/** Resolve a month name or abbreviation token to its number. */
export function monthToken(token: string): number | undefined {
  const key = token.toLowerCase().replace(/\.$/, '')
  return MONTHS.get(key) ?? MONTHS.get(key.slice(0, 3)) ?? (key === 'sept' ? 9 : undefined)
}

/**
 * Report whether `text` contains an ongoing range marker ("- Present") or a
 * date strictly after `now` (or an unmonth-qualified year equal to `now.year`
 * when `allowCurrentYearWithoutMonth` is false). Deterministic against `now`.
 */
export function hasFutureOrOngoingDate(
  text: string,
  now: { readonly year: number; readonly month: number },
  allowCurrentYearWithoutMonth = false,
): boolean {
  if (/(?:-|–|—|\bto\b)\s*(?:present|current|now)\b/i.test(text)) return true
  const pattern = new RegExp(`(?:${MONTH_GROUP}\\s+)?\\b(19\\d{2}|20\\d{2}|21\\d{2})\\b`, 'gi')
  for (const match of text.matchAll(pattern)) {
    const month = match[1] ? monthToken(match[1]) : undefined
    const year = Number(match[2])
    if (year > now.year) return true
    if (year === now.year) {
      if (month !== undefined && month > now.month) return true
      if (month === undefined && !allowCurrentYearWithoutMonth) return true
    }
  }
  return false
}

const MONTH_GROUP = String.raw`((?:jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*)\.?`
const YEAR_GROUP = String.raw`(\d{4})`

export type DateParseFailure = { readonly raw: string; readonly reason: 'unrecognized-date-format' }

/** Parse a single resume-style date or date range string. */
export function parseDateRange(raw: string): DateRange | DateParseFailure {
  const text = raw.trim().replace(/[\u2013\u2014]/g, '-')
  const range = new RegExp(
    `^\\s*(?:${MONTH_GROUP}\\s+)?${YEAR_GROUP}\\s*(?:-|to)\\s*(?:(present|current|now)|(?:${MONTH_GROUP}\\s+)?${YEAR_GROUP})?\\s*$`,
    'i',
  ).exec(text)
  if (range) {
    const startMonth = range[1] ? monthToken(range[1]) : undefined
    const startYear = Number(range[2])
    const present = Boolean(range[3])
    const endMonth = range[4] ? monthToken(range[4]) : undefined
    const endYear = range[5] !== undefined ? Number(range[5]) : undefined
    return { startYear, startMonth, endYear, endMonth, present, raw }
  }
  const single = new RegExp(`^\\s*(?:${MONTH_GROUP}\\s+)?${YEAR_GROUP}\\s*(?:-|to)?\\s*$`, 'i').exec(text)
  if (single) {
    const month = single[1] ? monthToken(single[1]) : undefined
    const year = Number(single[2])
    return { startYear: year, startMonth: month, endYear: year, endMonth: month, present: false, raw }
  }
  return { raw, reason: 'unrecognized-date-format' }
}

/** Months of experience covered by a range (approximation when months are absent). */
export function rangeMonths(range: DateRange, now: { year: number; month: number }): number | undefined {
  if (!range.startYear) return undefined
  const startMonth = range.startMonth ?? 1
  const endYear = range.present ? now.year : range.endYear
  if (endYear === undefined) return undefined
  const endMonth = range.present ? now.month : (range.endMonth ?? 12)
  const months = (endYear - range.startYear) * 12 + (endMonth - startMonth)
  return months >= 0 ? months : undefined
}

export type ChronologyIssue =
  | { readonly kind: 'impossible-range'; readonly raw: string }
  | { readonly kind: 'future-start'; readonly raw: string }
  | { readonly kind: 'inconsistent-formats' }

/**
 * Chronology consistency over parsed entry date ranges. Concurrent roles and
 * career gaps are explicitly NOT issues (fairness rule).
 */
export function checkChronology(ranges: readonly DateRange[], now: { year: number; month: number }): ChronologyIssue[] {
  const issues: ChronologyIssue[] = []
  const formats = new Set<string>()
  for (const range of ranges) {
    if (range.startYear && range.endYear && !range.present && range.endYear < range.startYear) {
      issues.push({ kind: 'impossible-range', raw: range.raw })
    }
    if (range.startYear && (range.startYear > now.year || (range.startYear === now.year && (range.startMonth ?? 1) > now.month))) {
      issues.push({ kind: 'future-start', raw: range.raw })
    }
    const hasMonths = range.startMonth !== undefined && (range.endMonth !== undefined || range.present)
    formats.add(hasMonths ? 'month-year' : 'year-only')
  }
  if (formats.size > 1) issues.push({ kind: 'inconsistent-formats' })
  return issues
}

/**
 * Total covered months across date ranges with OVERLAPS MERGED (independent
 * review finding: overlapping employment periods, concurrent roles and
 * multiple bullets describing the same period must each count once).
 * Adjacent months still count individually; only true overlaps collapse.
 * Present-ending open ranges are capped at the supplied `now`.
 */
export function totalMonthsMerged(ranges: readonly DateRange[], now: { year: number; month: number }): number {
  const asOf = now.year * 12 + now.month
  const intervals = ranges.flatMap((range) => {
    if (range.startYear === undefined || (!range.present && range.endYear === undefined)) return []
    const start = range.startYear * 12 + (range.startMonth ?? 1)
    const end = range.present ? asOf : Math.min(asOf, range.endYear! * 12 + (range.endMonth ?? 12))
    return start <= end ? [{ start, end }] : []
  }).sort((left, right) => left.start - right.start)
  let total = 0
  let current: { start: number; end: number } | undefined
  for (const interval of intervals) {
    if (!current || interval.start > current.end + 1) {
      if (current) total += current.end - current.start + 1
      current = { ...interval }
    } else if (interval.end > current.end) {
      current.end = interval.end
    }
  }
  if (current) total += current.end - current.start + 1
  return total
}
