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
const NAME_PATTERN = /^\p{L}[\p{L}\p{M}'’‘ʼ\p{Pd}.]*(?:\s+\p{L}[\p{L}\p{M}'’‘ʼ\p{Pd}.]*){0,8}$/u
const NAME_PARTICLES = new Set([
  'de', 'del', 'la', 'da', 'do', 'dos', 'das', 'di', 'du', 'des', 'le',
  'el', 'al', 'ben', 'bin', 'bint', 'ibn', 'van', 'von', 'der', 'den',
  'ter', 'ten', 'af', 'av', 'zu', 'zum', 'zur',
])
const NAME_SUFFIX = /^(?:jr|sr|ii|iii|iv|ph\.?d|m\.?d)\.?$/i

function isReliableNameShape(candidate: string): boolean {
  if (!NAME_PATTERN.test(candidate)) return false
  const words = candidate.split(/\s+/)
  const last = words[words.length - 1]
  // Reject sentence-final periods on non-initials/non-suffixes.
  if (/[.。،؛!?]$/.test(candidate) && !(last.length <= 2 && /^\p{L}\.$/u.test(last)) && !NAME_SUFFIX.test(last)) {
    return false
  }
  const hasCased = /\p{Lu}|\p{Ll}/u.test(candidate)
  if (hasCased) {
    if (words.length < 2 || words.length > 6) return false
    let capitalized = 0
    let particles = 0
    for (let i = 0; i < words.length; i++) {
      const word = words[i]
      if (/^\p{Lu}/u.test(word)) {
        capitalized += 1
      } else if (i > 0 && i < words.length - 1 && NAME_PARTICLES.has(normalizeKey(word))) {
        particles += 1
      } else {
        return false
      }
    }
    return capitalized >= 2 && particles <= 2
  }
  // Uncased scripts (Han, Kana, Hangul, Arabic, Hebrew, Indic, Thai).
  const nonSpaceChars = [...candidate.replace(/\s+/g, '')].length
  const isCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(candidate)
  if (isCjk) {
    return words.length === 1 ? nonSpaceChars >= 2 && nonSpaceChars <= 4 : words.length <= 3 && nonSpaceChars <= 12
  }
  return words.length >= 2 && words.length <= 6 && nonSpaceChars <= 36
}

/** Detect contact fields over the first page's leading lines. */
export function detectContact(
  lines: ReadonlyArray<{ page: number; line: number; text: string }>,
  expectedName?: string,
): ContactFields {
  const result: {
    name?: { text: string; page: number; line: number }
    email?: { text: string; page: number; line: number }
    phone?: { text: string; page: number; line: number }
    location?: { text: string; page: number; line: number }
    links: { text: string; page: number; line: number }[]
  } = { links: [] }
  const leading = lines.filter(({ page }) => page === 1).slice(0, 8)
  const first = leading[0]
  const hasNearbyContact = leading.slice(1, 5).some(({ text }) =>
    (text.includes('@') && EMAIL_PATTERN.test(text)) || (/\d/.test(text) && PHONE_PATTERN.test(text)))
  const expectedKey = expectedName && expectedName.trim() ? normalizeKey(expectedName) : undefined
  for (const { page, line, text } of leading) {
    const email = text.includes('@') ? EMAIL_PATTERN.exec(text) : null
    if (email && !result.email) result.email = { text: email[0], page, line }
    const phone = /\d/.test(text) ? PHONE_PATTERN.exec(text) : null
    if (phone && !result.phone) result.phone = { text: phone[0], page, line }
    const link = text.includes('.') ? LINK_PATTERN.exec(text) : null
    if (link) result.links.push({ text: link[0], page, line })
    const location = text.includes(',') && text.length <= 512 ? LOCATION_PATTERN.exec(text) : null
    if (location && !result.location) result.location = { text: location[0], page, line }
    const trimmed = text.trim()
    const candidate = trimmed.split(/\s+\|\s+/, 1)[0]
    const compact = [...candidate].length <= 96
    const explicitMatch = expectedKey !== undefined && normalizeKey(candidate) === expectedKey
    if (line === first?.line && hasNearbyContact && compact && !SECTION_LABEL_KEYS.has(normalizeKey(candidate))
      && (explicitMatch || (!/[!?]$/.test(candidate) && !HEADER_PROSE.test(normalizeKey(candidate)) && isReliableNameShape(candidate)))) {
      result.name = { text: candidate, page, line }
    }
  }
  return result
}
