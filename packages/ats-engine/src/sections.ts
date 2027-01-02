/**
 * Section header recognition and contact field detection over extracted
 * lines. Deterministic: a section header is a short line whose normalized
 * text matches a known heading label (including common synonyms).
 */

import { normalizeKey } from './unicode.ts'

export type ResumeSection =
  | 'summary'
  | 'experience'
  | 'education'
  | 'skills'
  | 'projects'
  | 'certifications'
  | 'unknown'

const SECTION_LABELS: ReadonlyArray<readonly [string, ResumeSection]> = [
  ['summary', 'summary'], ['professional summary', 'summary'], ['profile', 'summary'],
  ['objective', 'summary'], ['about', 'summary'], ['about me', 'summary'],
  ['experience', 'experience'], ['work experience', 'experience'], ['professional experience', 'experience'],
  ['employment', 'experience'], ['employment history', 'experience'], ['work history', 'experience'],
  ['education', 'education'], ['academic background', 'education'], ['education and training', 'education'],
  ['skills', 'skills'], ['technical skills', 'skills'], ['core competencies', 'skills'],
  ['competencies', 'skills'], ['skills and abilities', 'skills'], ['relevant skills', 'skills'],
  ['projects', 'projects'], ['selected projects', 'projects'], ['personal projects', 'projects'],
  ['key projects', 'projects'],
  ['certifications', 'certifications'], ['certificates', 'certifications'], ['licenses', 'certifications'],
  ['certifications and licenses', 'certifications'], ['training', 'certifications'],
]

const SECTION_LABEL_KEYS = new Map(SECTION_LABELS.map(([label, section]) => [normalizeKey(label), section]))

const MAX_HEADER_WORDS = 6

export type SectionCandidate = {
  readonly section: ResumeSection
  readonly page: number
  readonly line: number
  readonly text: string
}

/** Recognize section headings in reconstructed lines. */
export function detectSections(lines: ReadonlyArray<{ page: number; line: number; text: string }>): SectionCandidate[] {
  const candidates: SectionCandidate[] = []
  for (const { page, line, text } of lines) {
    const trimmed = text.trim()
    if (!trimmed || trimmed.length > 40) continue
    const words = trimmed.split(/\s+/)
    if (words.length > MAX_HEADER_WORDS) continue
    const key = normalizeKey(trimmed.replace(/[:•|]+$/, ''))
    const section = SECTION_LABEL_KEYS.get(key)
    if (section) candidates.push({ section, page, line, text: trimmed })
  }
  return candidates
}

export type ContactFields = {
  readonly name?: { readonly text: string; readonly page: number; readonly line: number }
  readonly email?: { readonly text: string; readonly page: number; readonly line: number }
  readonly phone?: { readonly text: string; readonly page: number; readonly line: number }
  readonly location?: { readonly text: string; readonly page: number; readonly line: number }
  readonly links: ReadonlyArray<{ readonly text: string; readonly page: number; readonly line: number }>
}

// Deterministic patterns; deliberately conservative to avoid false positives.
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/
const PHONE_PATTERN = /(?:\+?\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/
const LINK_PATTERN = /\b(?:https?:\/\/|www\.)[^\s,;]+|\b[a-z0-9-]+\.(?:com|net|org|io|dev|me|co|ai)\b[^\s,;]*/i
const LOCATION_PATTERN = /\b([A-Z][a-zA-Z.'-]+(?:\s[A-Z][a-zA-Z.'-]+)*),\s*([A-Z]{2}|[A-Z][a-z]+)\b/
// Grammatical cues disqualify a header candidate while the positional and
// name-shape checks use the same limits regardless of script.
const HEADER_PROSE = /^(?:i\b|we\b|responsible\b|built\b|managed\b|led\b|developed\b|负责|負責|擅长|擅長|参与|參與|曾任)|\b(?:experience with|responsible for|worked on|speciali[sz]ed in)\b/u
const NAME_PATTERN = /^\p{L}[\p{L}\p{M}'’.-]*(?:\s+\p{L}[\p{L}\p{M}'’.-]*){0,8}$/u

/** Detect contact fields over the first page's leading lines. */
export function detectContact(lines: ReadonlyArray<{ page: number; line: number; text: string }>): ContactFields {
  const result: {
    name?: { text: string; page: number; line: number }
    email?: { text: string; page: number; line: number }
    phone?: { text: string; page: number; line: number }
    location?: { text: string; page: number; line: number }
    links: { text: string; page: number; line: number }[]
  } = { links: [] }
  const leading = lines.filter(({ page }) => page === 1).slice(0, 8)
  const first = leading[0]
  const hasNearbyContact = leading.slice(1, 5).some(({ text }) => EMAIL_PATTERN.test(text) || PHONE_PATTERN.test(text))
  for (const { page, line, text } of leading) {
    const email = EMAIL_PATTERN.exec(text)
    if (email && !result.email) result.email = { text: email[0], page, line }
    const phone = PHONE_PATTERN.exec(text)
    if (phone && !result.phone) result.phone = { text: phone[0], page, line }
    const link = LINK_PATTERN.exec(text)
    if (link) result.links.push({ text: link[0], page, line })
    const location = LOCATION_PATTERN.exec(text)
    if (location && !result.location) result.location = { text: location[0], page, line }
    const trimmed = text.trim()
    const candidate = trimmed.split(/\s+\|\s+/, 1)[0]
    const compact = [...candidate].length <= 96 && !/[!?]$/.test(candidate) && !HEADER_PROSE.test(normalizeKey(candidate))
    if (line === first?.line && hasNearbyContact && compact && NAME_PATTERN.test(candidate) && !SECTION_LABEL_KEYS.has(normalizeKey(candidate))) {
      result.name = { text: candidate, page, line }
    }
  }
  return result
}
