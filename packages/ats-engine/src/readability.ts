/**
 * Layer A — document readability checks over the actual extracted document.
 *
 * Per the approved rubric definition (REZI-ARCHITECTURE): technical
 * readability covers extraction, reading order, section structure, field
 * detection and formatting. All checks are measured on this application's
 * own extraction (PDF.js items with geometry) — the output never claims to
 * predict a specific employer's ATS behavior.
 */

import type { ExtractedDocument, ExtractedLine, Finding } from './types.ts'
import { detectContact, detectSections } from './sections.ts'
import { normalizeKey, suspiciousGlyphCount } from './unicode.ts'

/** Y tolerance in points when grouping items into visual lines. */
const LINE_TOLERANCE = 3.5

/**
 * Reconstruct visual lines from raw items, per page: group items whose
 * baseline y is within tolerance, sort by x. This mirrors the prototype's
 * PDF.js line reconstruction (`inspection.ts`) so dev fixtures stay
 * representative.
 */
export function reconstructLines(document: ExtractedDocument): ExtractedLine[] {
  type PositionedItem = { item: ExtractedDocument['items'][number]; index: number }
  const pages = new Map<number, PositionedItem[]>()
  for (const [index, item] of document.items.entries()) {
    const bucket = pages.get(item.page) ?? []
    bucket.push({ item, index })
    pages.set(item.page, bucket)
  }
  const lines: ExtractedLine[] = []
  for (const page of [...pages.keys()].sort((left, right) => left - right)) {
    const items = (pages.get(page) ?? []).slice()
      .sort((left, right) => right.item.y - left.item.y || left.item.x - right.item.x)
    let bucket: PositionedItem[] = []
    let bucketY: number | undefined
    const flush = () => {
      if (bucket.length) {
        const ordered = bucket.slice().sort((left, right) => left.item.x - right.item.x)
        lines.push({
          page,
          line: lines.filter((existing) => existing.page === page).length,
          text: ordered.map(({ item }) => item.text).join(' ').trim(),
          itemIndices: ordered.map(({ index }) => index),
          y: ordered[0].item.y,
          x: ordered[0].item.x,
        })
      }
      bucket = []
    }
    for (const positioned of items) {
      if (bucketY === undefined || Math.abs(positioned.item.y - bucketY) <= LINE_TOLERANCE) {
        bucket.push(positioned)
        bucketY = bucketY ?? positioned.item.y
      } else {
        flush()
        bucketY = positioned.item.y
        bucket.push(positioned)
      }
    }
    flush()
  }
  return lines
}

export type ReadabilityCheckResult = {
  readonly findings: Finding[]
  readonly contact: ReturnType<typeof detectContact>
  readonly sections: ReturnType<typeof detectSections>
  readonly lines: ExtractedLine[]
  readonly withheld: 'unassessable-input' | 'empty-input' | undefined
}

function finding(
  code: string,
  severity: Finding['severity'],
  points: number,
  rationale: string,
  evidence: Finding['evidence'],
  guidance?: string,
  target?: Finding['target'],
): Finding {
  return { code, severity, dimension: 'readability', points, evidence, rationale, guidance, target }
}

function lineRef(line: ExtractedLine): { kind: 'line'; page: number; line: number; excerpt: string } {
  return { kind: 'line', page: line.page, line: line.line, excerpt: line.text.slice(0, 120) }
}

/**
 * Run Layer A checks. `weights` maps finding codes to deduction points;
 * `inapplicableSections` carries candidate/editor-marked inapplicable core
 * sections (fairness rule: an entry-level resume may legitimately lack
 * professional experience, and education may be marked inapplicable).
 */
export function checkReadability(
  document: ExtractedDocument,
  weights: Readonly<Record<string, number>>,
  bounds: Readonly<{ maxItems: number; maxPages: number }>,
  inapplicableSections: ReadonlySet<string> = new Set(),
): ReadabilityCheckResult {
  const findings: Finding[] = []
  const { metadata } = document
  const lines = reconstructLines(document)

  // --- Withholding conditions (no score, still explained) ---
  if (metadata.encrypted) {
    return {
      findings: [finding('doc.encrypted', 'export-blocker', 0, 'The document is encrypted, so no text can be extracted or assessed.', [])],
      contact: detectContact(lines), sections: detectSections(lines), lines,
      withheld: 'unassessable-input',
    }
  }
  if (metadata.imageOnly || metadata.itemCount === 0) {
    return {
      findings: [finding('doc.no-text', 'export-blocker', 0, 'No selectable text was found. The file may be image-only; text extraction and scoring cannot run.', [], undefined, undefined)],
      contact: detectContact(lines), sections: detectSections(lines), lines,
      withheld: metadata.imageOnly ? 'unassessable-input' : 'empty-input',
    }
  }
  if (metadata.pageCount > bounds.maxPages || metadata.itemCount > bounds.maxItems) {
    return {
      findings: [finding('doc.bounds', 'high', 0, `The document exceeds the supported bounds (${metadata.pageCount} pages / ${metadata.itemCount} items).`, [])],
      contact: detectContact(lines), sections: detectSections(lines), lines,
      withheld: 'unassessable-input',
    }
  }

  const deduct = (code: string, defaultPoints: number) => weights[code] ?? defaultPoints

  // --- Contact field detection (field-detection rubric row) ---
  const contact = detectContact(lines)
  if (!contact.email) {
    findings.push(finding('contact.email-missing', 'high', deduct('contact.email-missing', 8),
      'No email address was detected in the document header area.', [],
      'Add a professional email address in the contact block so recruiters and parsers can reach you.',
      { type: 'contact', locator: 'email' }))
  }
  if (!contact.phone) {
    findings.push(finding('contact.phone-missing', 'medium', deduct('contact.phone-missing', 4),
      'No phone number was detected in the document header area.', [],
      'Add a phone number if you want recruiters to call you; some application workflows expect one.',
      { type: 'contact', locator: 'phone' }))
  }
  if (!contact.name) {
    findings.push(finding('contact.name-missing', 'high', deduct('contact.name-missing', 10),
      'No candidate name was detected at the top of the document.', [],
      'Put your full name as the first line of the resume.',
      { type: 'contact', locator: 'name' }))
  }

  // --- Section structure ---
  const sections = detectSections(lines)
  const recognized: ReadonlySet<string> = new Set(sections.map((section) => section.section))
  const coreSections: ReadonlyArray<[string, string]> = [
    ['experience', 'work experience'], ['education', 'education'], ['skills', 'skills'],
  ]
  for (const [key, label] of coreSections) {
    if (!recognized.has(key) && !inapplicableSections.has(key)) {
      findings.push(finding('section.missing', 'medium', deduct('section.missing', 5),
        `No recognizable ${label} section heading was found. Extraction tools rely on standard headings to map your content.`,
        [],
        `Use a standard heading like "${label[0].toUpperCase()}${label.slice(1)}" so the section is reliably recognized.`,
        { type: 'section', locator: key }))
    }
  }
  const order = sections.filter((section) => section.section !== 'unknown').map((section) => section.section)
  for (let index = 1; index < order.length; index += 1) {
    if (order[index] === 'summary' && order[index - 1] !== 'summary' && order.indexOf('summary') < index) {
      // Summary appearing after other sections is unusual but not always wrong; measured note only.
      findings.push(finding('section.summary-late', 'low', deduct('section.summary-late', 2),
        'A summary heading appears after other content sections.', [],
        'Most parsers and readers expect the summary near the top of the resume.',
        { type: 'section', locator: 'summary' }))
      break
    }
  }

  // --- Reading order: multi-column interleaving detection ---
  // Compare extraction order to visual order within each page: if consecutive
  // items in extraction order jump repeatedly between far-apart x positions on
  // the same line band, the extraction is interleaving columns.
  let interleaved = 0
  for (let index = 1; index < document.items.length; index += 1) {
    const previous = document.items[index - 1]
    const current = document.items[index]
    if (previous.page !== current.page) continue
    if (Math.abs(previous.y - current.y) <= LINE_TOLERANCE && Math.abs(current.x - previous.x) > 150) {
      interleaved += 1
    }
  }
  if (interleaved >= 4) {
    const affected = lines.filter((line) => line.itemIndices.length > 1).slice(0, 3).map(lineRef)
    findings.push(finding('order.column-interleave', 'high', deduct('order.column-interleave', 12),
      `The extracted text interleaves ${interleaved} side-by-side text runs. Multi-column layouts can merge into unreadable lines when parsed.`,
      affected,
      'Use a single-column layout, or verify the extracted text at the top of this report reads correctly.',
      { type: 'preview' }))
  }

  // --- Unsupported glyphs ---
  const glyphHits = lines.filter((line) => suspiciousGlyphCount(line.text) > 0)
  if (glyphHits.length > 0) {
    findings.push(finding('glyphs.suspicious', 'medium', Math.min(deduct('glyphs.suspicious', 6), 10),
      `${glyphHits.length} line(s) contain replacement, private-use or zero-width characters, which usually means the font is not embedded or the encoding is broken.`,
      glyphHits.slice(0, 5).map(lineRef),
      'Embed the fonts in your PDF export and avoid icon fonts for essential content.',
      { type: 'preview' }))
  }

  // --- Duplicated or hidden text ---
  const seen = new Map<string, number>()
  let duplicateLines = 0
  for (const line of lines) {
    const key = normalizeKey(line.text)
    if (key.length > 20) {
      if (seen.has(key)) duplicateLines += 1
      else seen.set(key, line.line)
    }
  }
  if (duplicateLines > 0) {
    const examples = lines.filter((line) => normalizeKey(line.text).length > 20 && seen.get(normalizeKey(line.text)) !== line.line).slice(0, 4).map(lineRef)
    findings.push(finding('text.duplicated', 'high', Math.min(deduct('text.duplicated', 10) + duplicateLines, 20),
      `${duplicateLines} long line(s) are exact duplicates of earlier lines. Duplicated text may be hidden layers or repeated content and pollutes keyword parsing.`,
      examples,
      'Remove duplicated text layers from the document (common with some template exporters).',
      { type: 'preview' }))
  }

  // --- Header/footer repetition ---
  const pageFooters = new Map<string, number>()
  for (const line of lines) {
    if (line.text.length > 0 && line.text.length <= 30) {
      const key = `${normalizeKey(line.text)}@${Math.round(line.y / 10)}`
      pageFooters.set(key, (pageFooters.get(key) ?? 0) + 1)
    }
  }
  const repeatedFooters = [...pageFooters.values()].filter((count) => count >= Math.max(2, Math.ceil(metadata.pageCount / 2))).length
  if (repeatedFooters > 0 && metadata.pageCount > 1) {
    findings.push(finding('text.header-footer-repeat', 'low', deduct('text.header-footer-repeat', 0),
      'Repeating header/footer text was detected across pages. Some parsers ingest it into your content; page numbers and headers are otherwise harmless.',
      [], undefined, undefined))
  }

  return { findings, contact, sections, lines, withheld: undefined }
}
