/**
 * Layer B — resume structure and writing-quality checks.
 *
 * The quality rubric covers content completeness and measurable writing
 * practices (bullet quality, repetitive wording). Checks run over content
 * blocks, which are either derived from the extracted document (public
 * checker path) or supplied as structured evidence units (editor path).
 * Fairness invariants: legitimate career gaps, nontraditional backgrounds
 * and inapplicable optional sections are never deducted; a language coverage
 * limitation is a zero-deduction withholding condition.
 */

import type { CoverageSource, DateRange, EvidenceUnit, ExtractedLine, Finding, LanguageCoverage } from './types.ts'
import type { SectionCandidate as Section } from './sections.ts'
import { checkChronology, parseDateRange, type ChronologyIssue } from './dates.ts'
import { assessBlockLanguage } from './language.ts'
import { findSkillMentions, isTechnicalTerm } from './taxonomy.ts'
import type { WorkBudget } from './bounds.ts'
import { normalizeKey, wordTokens } from './unicode.ts'

export type ContentBlockKind = 'bullet' | 'paragraph' | 'skill-list' | 'entry-header' | 'other'

export type ContentBlock = {
  readonly id: string
  readonly text: string
  readonly kind: ContentBlockKind
  readonly section: string
  readonly source: CoverageSource
  readonly dates?: DateRange
  readonly incidental?: boolean
  readonly allowHeaderEntity?: boolean
}

const ENTRY_HEADER_SECTIONS = new Set(['experience', 'education', 'projects', 'certifications'])
const HEADER_STATEMENT_LEAD = /^(?:i|we|built|used|developed|led|managed|designed|implemented|created|worked|deployed|configured|wrote|maintained|shipped|tested|ran|operated|analyzed|automated|improved|increased|reduced|delivered|collaborated|supported|contributed|earned|completed)\b/

function isDocumentEntryHeaderLine(section: string, bulletLike: boolean, isDateLine: boolean, content: string): boolean {
  if (bulletLike || isDateLine || !ENTRY_HEADER_SECTIONS.has(section) || !content.includes('|')) return false
  const parts = content.split(/\s*\|\s*/).map((part) => part.trim()).filter(Boolean)
  if (parts.length < 2 || parts.length > 4) return false
  if ('reason' in parseDateRange(parts[parts.length - 1])) return false
  const lead = parts[0]
  if (/[.!?]$/.test(lead) || lead.split(/\s+/).length > 8) return false
  return !HEADER_STATEMENT_LEAD.test(normalizeKey(lead))
}

/**
 * Derive content blocks from extracted lines for the public checker path
 * (no structured resume available): map lines to sections, mark bullet-like
 * lines, parse entry date ranges.
 */
export function deriveContentBlocks(lines: readonly ExtractedLine[], sections: readonly Section[], name?: { readonly page: number; readonly line: number; readonly text: string }): ContentBlock[] {
  const sorted = sections.slice().sort((left, right) => left.page - right.page || left.line - right.line)
  const blocks: ContentBlock[] = []
  let currentSection = 'header'
  let lineIndex = 0
  const headings = new Set(sections.map(({ page, line }) => `${page}:${line}`))
  for (const line of lines) {
    while (lineIndex < sorted.length && (sorted[lineIndex].page < line.page
      || (sorted[lineIndex].page === line.page && sorted[lineIndex].line <= line.line))) {
      currentSection = sorted[lineIndex].section
      lineIndex += 1
    }
    const trimmed = line.text.trim()
    if (!trimmed) continue
    const bulletLike = /^[-•▪●*·◦o]\s+/.test(trimmed)
    const parsed = parseDateRange(trimmed)
    const isDateLine = !('reason' in parsed)
    const isNameLine = name?.page === line.page && name.line === line.line
    const content = isNameLine ? trimmed.slice(name.text.length).replace(/^\s*\|\s*/, '') : trimmed
    const incidental = headings.has(`${line.page}:${line.line}`) || (isNameLine && !content)
    const kind: ContentBlockKind = bulletLike && !isDateLine ? 'bullet'
      : isDateLine ? 'entry-header'
      : currentSection === 'skills' ? 'skill-list'
      : currentSection === 'summary' ? 'paragraph'
      : 'other'
    const allowHeaderEntity = isDocumentEntryHeaderLine(currentSection, bulletLike, isDateLine, content)
    blocks.push({
      id: `line-${line.page}-${line.line}`,
      text: content.replace(/^[-•▪●*·◦o]\s+/, ''),
      kind,
      section: currentSection,
      source: { kind: 'line', page: line.page, line: line.line },
      dates: isDateLine ? parsed : undefined, incidental, allowHeaderEntity,
    })
  }
  return blocks
}

/** Convert structured evidence units (editor path) to content blocks. */
export function evidenceToBlocks(units: readonly EvidenceUnit[]): ContentBlock[] {
  return units.map((unit) => ({
    id: unit.id,
    text: unit.text,
    kind: unit.kind === 'bullet' || unit.kind === 'project-bullet' ? 'bullet'
      : unit.kind === 'skill-entry' ? 'skill-list'
      : unit.kind === 'summary' ? 'paragraph'
      : unit.kind === 'education-entry' || unit.kind === 'certification-entry' || unit.kind === 'confirmed-fact' ? 'other'
      : 'other',
    section: unit.section,
    source: { kind: 'evidence', evidenceId: unit.id },
    dates: unit.dates ? { ...unit.dates } : undefined,
  }))
}

const WEAK_OPENERS = [
  'worked', 'helped', 'responsible for', 'assisted', 'involved in', 'participated in',
  'duties included', 'tasked with', 'helped with', 'was part of', 'in charge of',
]

const STOPWORDS = new Set([
  'a', 'an', 'and', 'the', 'to', 'of', 'in', 'on', 'for', 'with', 'at', 'by', 'from', 'as', 'is',
  'are', 'was', 'were', 'be', 'been', 'that', 'this', 'it', 'its', 'our', 'their', 'his', 'her',
  'your', 'we', 'you', 'they', 'he', 'she', 'or', 'but', 'not', 'no', 'so', 'if', 'then', 'than',
  'while', 'when', 'where', 'who', 'what', 'which', 'how', 'all', 'any', 'each', 'both', 'more',
  'most', 'other', 'some', 'such', 'only', 'own', 'same', 'too', 'very', 'can', 'will', 'just',
  'should', 'now', 'also', 'across', 'into', 'over', 'under', 'after', 'before', 'during',
])

function jaccard(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  let intersection = 0
  for (const token of left) if (right.has(token)) intersection += 1
  return intersection / (left.size + right.size - intersection)
}

function qualityFinding(
  code: string,
  severity: Finding['severity'],
  points: number,
  rationale: string,
  evidence: Finding['evidence'],
  guidance?: string,
  target?: Finding['target'],
  requiresConfirmation?: boolean,
): Finding {
  return { code, severity, dimension: 'quality', points, evidence, rationale, guidance, target, requiresConfirmation }
}

function blockRef(block: ContentBlock): Finding['evidence'][number] {
  return { ...block.source, excerpt: block.text.slice(0, 120) }
}

export type QualityCheckOptions = {
  readonly weights: Readonly<Record<string, number>>
  readonly maxBulletWords: number
  readonly minQuantifiedRatio: number
  readonly repeatedWordRatio: number
  readonly nearDuplicateThreshold: number
  readonly stuffingUnitSkillThreshold: number
}

/**
 * Assess English scoring-language coverage over substantive blocks.
 * Coverage limitations produce a LanguageCoverage report, never a deduction.
 */
export function assessCoverage(
  blocks: readonly ContentBlock[],
  languagePolicy: Readonly<{ minBlockTokens: number; englishMinRatio: number; inconclusiveBand: readonly [number, number]; incidentalNonLatinMax: number }>,
  budget?: WorkBudget,
): LanguageCoverage {
  const uncoveredBlocks: Array<LanguageCoverage['uncoveredBlocks'][number]> = []
  for (const block of blocks) {
    if (block.incidental) continue
    const verdict = assessBlockLanguage(
      block.text,
      languagePolicy,
      isTechnicalTerm, budget,
      block.source.kind === 'line' && block.allowHeaderEntity === true,
    )
    if (verdict.verdict !== 'supported') {
      const language = { language: verdict.language, confidence: verdict.confidence }
      const source = { ...block.source }
      if (source.kind === 'line') uncoveredBlocks.push({ ...language, source, page: source.page, line: source.line })
      else uncoveredBlocks.push({ ...language, source })
    }
  }
  return {
    scoringLanguage: uncoveredBlocks.length === 0 ? 'english' : 'mixed-with-uncovered',
    uncoveredBlocks,
  }
}

/** Run Layer B checks over content blocks. */
export function checkQuality(blocks: readonly ContentBlock[], options: QualityCheckOptions, now: { year: number; month: number }, budget: WorkBudget): readonly Finding[] {
  const findings: Finding[] = []
  const deduct = (code: string) => options.weights[code]
  for (const block of blocks) budget.use(block.text.length * 3 + 1)
  const bullets = blocks.filter((block) => block.kind === 'bullet')
  const substantive = blocks.filter((block) => block.kind === 'bullet' || block.kind === 'paragraph')
  const evidenceRef = (block: ContentBlock) => blockRef(block)

  // --- Summary presence (content completeness) ---
  if (!blocks.some((block) => block.section === 'summary' && block.text.trim())) {
    findings.push(qualityFinding('summary.missing', 'low', deduct('summary.missing'),
      'No summary section was found. A summary gives readers and parsers an immediate picture of your profile.',
      [], 'Add a 2–3 sentence summary of your role, strengths and domain.',
      { type: 'summary' }))
  }

  // --- Weak verb openings ---
  const weakBullets = bullets.filter((bullet) => {
    const first = normalizeKey(bullet.text).split(/\s+/)[0] ?? ''
    const firstTwo = normalizeKey(bullet.text).split(/\s+/).slice(0, 2).join(' ')
    return WEAK_OPENERS.includes(first) || WEAK_OPENERS.includes(firstTwo)
  })
  if (bullets.length > 0 && weakBullets.length / Math.max(1, bullets.length) > 0.3) {
    findings.push(qualityFinding('bullets.weak-openers', 'medium', deduct('bullets.weak-openers'),
      `${weakBullets.length} of ${bullets.length} bullet(s) open with a passive or weak verb (for example "worked on" or "responsible for"). Strong, specific action verbs communicate ownership.`,
      weakBullets.slice(0, 5).map(evidenceRef),
      'Rewrite to lead with a specific action you owned, such as "Designed", "Led" or "Reduced".',
      { type: 'bullet' }))
  }

  // --- Excessive bullet length ---
  const longBullets = bullets.filter((bullet) => wordTokens(bullet.text).length > options.maxBulletWords)
  if (bullets.length > 0 && longBullets.length > 0) {
    findings.push(qualityFinding('bullets.too-long', 'low', Math.min(deduct('bullets.too-long') + longBullets.length - 1, 8),
      `${longBullets.length} bullet(s) exceed ${options.maxBulletWords} words. Very long bullets are hard to scan.`,
      longBullets.slice(0, 5).map(evidenceRef),
      `Split the bullet or trim detail so each stays under ${options.maxBulletWords} words.`,
      { type: 'bullet' }))
  }

  // --- Quantified achievements ---
  const quantified = bullets.filter((bullet) => hasOutcomeNumber(bullet.text))
  const ratio = bullets.length ? quantified.length / bullets.length : 0
  if (bullets.length >= 3 && ratio < options.minQuantifiedRatio) {
    findings.push(qualityFinding('bullets.low-quantification', 'medium', deduct('bullets.low-quantification'),
      `Only ${quantified.length} of ${bullets.length} bullet(s) tie work to a measurable outcome (count, percentage, scale or time). Outcome numbers make achievements concrete and verifiable.`,
      bullets.filter((bullet) => !hasOutcomeNumber(bullet.text)).slice(0, 5).map(evidenceRef),
      'Where you know the real number, add the scale or result (for example users, percent, revenue, latency). Ask yourself what changed because of this work.',
      { type: 'bullet' }, true))
  }

  // --- Repetitive wording ---
  const wordCounts = new Map<string, number>()
  for (const bullet of bullets) {
    for (const token of new Set(wordTokens(bullet.text))) {
      if (token.length < 5 || STOPWORDS.has(token)) continue
      wordCounts.set(token, (wordCounts.get(token) ?? 0) + 1)
    }
  }
  const repeated = [...wordCounts.entries()].filter(([token, count]) => count / Math.max(1, bullets.length) > options.repeatedWordRatio && count >= 3)
  if (repeated.length > 0 && bullets.length >= 3) {
    findings.push(qualityFinding('bullets.repeated-words', 'low', Math.min(deduct('bullets.repeated-words'), 6),
      `Words repeated across most bullets: ${repeated.slice(0, 5).map(([token, count]) => `"${token}" (${count}×)`).join(', ')}. Repetition weakens the impact of every statement.`,
      [], 'Vary your vocabulary or consolidate repeated detail into a single, stronger statement.',
      { type: 'bullet' }))
  }

  // --- Duplicate and near-duplicate bullets ---
  const representatives = new Map<string, Array<ReadonlySet<string>>>()
  const exact = new Map<string, Set<string>>()
  const nearDuplicates: ContentBlock[] = []
  for (const bullet of bullets) {
    const tokens = new Set(wordTokens(bullet.text))
    if (!tokens.size) continue
    const previous = representatives.get(bullet.section) ?? []
    const seen = exact.get(bullet.section) ?? new Set<string>()
    const normalized = normalizeKey(bullet.text)
    let duplicate = seen.has(normalized)
    if (!duplicate) {
      for (const candidate of previous) {
        budget.use(tokens.size + candidate.size + 1)
        if (Math.min(tokens.size, candidate.size) / Math.max(tokens.size, candidate.size) >= options.nearDuplicateThreshold
          && jaccard(tokens, candidate) >= options.nearDuplicateThreshold) {
          duplicate = true
          break
        }
      }
    }
    seen.add(normalized)
    exact.set(bullet.section, seen)
    if (duplicate) nearDuplicates.push(bullet)
    else {
      previous.push(tokens)
      representatives.set(bullet.section, previous)
    }
  }
  if (nearDuplicates.length > 0) {
    findings.push(qualityFinding('bullets.duplicate', 'medium', Math.min(deduct('bullets.duplicate') + 2 * (nearDuplicates.length - 1), 10),
      `${nearDuplicates.length} bullet(s) are exact or near duplicates of earlier bullets. Duplicate content adds length without adding evidence.`,
      nearDuplicates.slice(0, 4).map(evidenceRef),
      'Merge duplicated bullets into one strong statement, or differentiate them with distinct outcomes.',
      { type: 'bullet' }))
  }

  // --- Chronology ---
  const dateBlocks = blocks.filter((block) => block.dates && !('reason' in block.dates || block.dates.raw === ''))
  const ranges = dateBlocks.map((block) => block.dates).filter((range): range is DateRange => Boolean(range))
  const chronologyIssues: ChronologyIssue[] = checkChronology(ranges, now)
  for (const issue of chronologyIssues) {
    if (issue.kind === 'impossible-range') {
      findings.push(qualityFinding('dates.impossible-range', 'medium', deduct('dates.impossible-range'),
        `A date range ends before it starts ("${issue.raw}"). Parsers and readers flag impossible chronology.`,
        [], 'Fix the end date of this entry.',
        { type: 'dates' }))
    } else if (issue.kind === 'future-start') {
      findings.push(qualityFinding('dates.future-start', 'medium', deduct('dates.future-start'),
        `An entry starts in the future ("${issue.raw}").`,
        [], 'Correct the start date.',
        { type: 'dates' }))
    } else if (issue.kind === 'inconsistent-formats') {
      findings.push(qualityFinding('dates.inconsistent-formats', 'low', deduct('dates.inconsistent-formats'),
        'Date formats are mixed (some entries use month-year, others year-only). Consistent formats parse more reliably.',
        [], 'Use one date format across all entries.',
        { type: 'dates' }))
    }
  }

  // --- Keyword stuffing (content quality side) ---
  const stuffed = bullets.filter((bullet) => new Set(findSkillMentions(bullet.text).map((hit) => hit.skillId)).size >= options.stuffingUnitSkillThreshold)
  if (stuffed.length > 0) {
    findings.push(qualityFinding('content.keyword-stuffing', 'medium', Math.min(deduct('content.keyword-stuffing') + 3 * (stuffed.length - 1), 12),
      `${stuffed.length} bullet(s) pack ${options.stuffingUnitSkillThreshold}+ different skills into a single line. Lists of uncontextualized keywords read as stuffing and do not demonstrate experience with each skill.`,
      stuffed.slice(0, 4).map(evidenceRef),
      'Keep skill lists in the skills section; in bullets, show how you used one or two skills to achieve something.',
      { type: 'bullet' }))
  }

  // --- Depth: entries with no bullets at all (structure completeness) ---
  const entryHeaders = blocks.filter((block) => block.kind === 'entry-header')
  if (entryHeaders.length > 0) {
    const sectionsWithBullets = new Set(bullets.map((bullet) => bullet.section))
    const unsupported = entryHeaders.filter((header) => !sectionsWithBullets.has(header.section))
    if (unsupported.length > 0 && bullets.length > 0) {
      findings.push(qualityFinding('entries.thin', 'low', Math.min(deduct('entries.thin'), 6),
        `${unsupported.length} dated entry/entries have no bullet content detected. Empty entries read as gaps rather than experience.`,
        unsupported.slice(0, 4).map(evidenceRef),
        'Add 2–4 bullets per entry describing what you did and achieved.',
        { type: 'bullet' }))
    }
  }
  return findings
}

/**
 * Detect a number tied to scope or outcome. Excludes standalone years,
 * version numbers, and phone-like sequences (approved signal definition).
 */
export function hasOutcomeNumber(text: string): boolean {
  const withoutDates = text.replace(/\b(19|20)\d{2}\b/g, ' ')
  const withoutVersions = withoutDates.replace(/\b[vV]?\d+(\.\d+)+\b/g, ' ')
  const withoutRanges = withoutVersions.replace(/\bQ[1-4]\b/g, ' ')
  return /(?:\d+(?:[.,]\d+)?\s*(?:%|percent|k|m|bn|million|billion|x\b)|[$€£]\s?\d|(?:^|\s)\d{2,}(?:\s|$))/.test(withoutRanges)
}
