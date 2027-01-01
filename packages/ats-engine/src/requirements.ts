/**
 * Layer C — job requirement extraction from a pasted posting.
 *
 * Approved behavior (RS-012):
 * - Present source spans and editable requirements; distinguish required and
 *   preferred where supported.
 * - Never invent requirements: every extracted requirement is a verbatim
 *   span of the posting text with character offsets for traceability.
 * - Ambiguous or unverifiable requirements are flagged as ambiguous rather
 *   than guessed.
 * - Treat the posting as untrusted input: bounded size, no telemetry.
 */

import type { Requirement, RequirementCategory, RequirementKind } from './types.ts'
import { findSkillMentions } from './taxonomy.ts'
import { normalizeKey } from './unicode.ts'

const MANDATORY_SIGNALS = [
  'required', 'must have', 'must be', 'you must', 'minimum of', 'at least', 'needs to have',
  'you need', 'we require', 'requirements', 'qualifications',
]
const PREFERRED_SIGNALS = [
  'preferred', 'preferably', 'nice to have', 'nice-to-have', 'a plus', 'plus', 'bonus',
  'ideally', 'desired', 'advantageous', 'not required', 'optional',
]

const EXPERIENCE_PATTERN = /(\d{1,2})\+?\s*(?:-\s*\d{1,2}\+?\s*)?years?(?:\s+of\s+experience)?/i

const EDUCATION_LEVELS: ReadonlyArray<readonly [RegExp, string]> = [
  [/ph\.?d|doctorate|doctoral/i, 'doctorate'],
  [/master'?s?(?:\s+degree)?|m\.?s\.?c?|mba\b/i, 'masters'],
  [/bachelor'?s?(?:\s+degree)?|b\.?s\.?c?\.?|b\.?a\.?\.?|undergraduate\s+degree/i, 'bachelors'],
  [/associate'?s?(?:\s+degree)?|a\.?a\.?\.?/i, 'associates'],
  [/high\s*school(?:\s+diploma)?|ged\b/i, 'high-school'],
]

const ELIGIBILITY_SIGNALS = [
  /authori[sz]ed\s+to\s+work/i, /work\s+(?:authorization|permit)/i, /visa\s+sponsor/i,
  /security\s+clearance/i, /able\s+to\s+(?:relocate|travel)/i, /driver'?s?\s+licen[cs]e/i,
  /background\s+check/i, /citizen/i, /onsite|on-site|hybrid|remote-only/i,
]

const RESPONSIBILITY_OPENERS = /^(?:you\s+will|we\s+expect|the\s+\w+\s+will|you'?ll|your\s+role|responsibilities\s+include)\b/i

/** Imperative verbs that mark responsibility bullets ("Manage the pipeline"). */
const IMPERATIVE_VERBS = /^(?:manage|lead|build|develop|drive|own|partner|design|create|maintain|support|analyze|write|coordinate|execute|implement|improve|optimize|scale|launch|collaborate|oversee|deliver|define|establish|run|handle|review|test|debug|troubleshoot|mentor|coach|hire|report|present|work|help|ensure|drive|contribute|participate|prepare|monitor|track|communicate|facilitate|translate|prototype|research|iterate|ship|operate|administer|architect|integrate|migrate|refactor|automate|document|train|advise|align|translate)\b/i

/** Split a posting into candidate requirement segments (sentences / bullets). */
export type PostingSegment = {
  readonly text: string
  readonly start: number
  readonly end: number
  /** True when the segment sits under a "Requirements"-style heading. */
  readonly inRequirementsSection: boolean
  readonly inPreferredSection: boolean
}

const SECTION_HEADING_PATTERN = /^(?:requirements|qualifications|what\s+you'?ll\s+need|must\s+have|who\s+you\s+are|about\s+you|what\s+we'?re\s+looking\s+for|your\s+profile|preferred(?:\s+qualifications)?|nice\s+to\s+have|bonus|bonus\s+points|desired|skills|you\s+have|experience\s+with|responsibilities|what\s+you'?ll\s+do|the\s+role|about\s+the\s+role|duties)\b[^\n]{0,40}$/i

const PREFERRED_HEADING_PATTERN = /^(?:preferred(?:\s+qualifications)?|nice\s+to\s+have|bonus|bonus\s+points|desired|pluses?)\b/i

/**
 * Segment the posting deterministically: split on newlines first (postings
 * are bullet-heavy), then split overlong lines on sentence boundaries. Each
 * segment keeps exact character offsets into the original text.
 */
export function segmentPosting(posting: string): PostingSegment[] {
  const segments: PostingSegment[] = []
  let inRequirements = false
  let inPreferred = false
  let cursor = 0
  for (const line of posting.split(/\r?\n/)) {
    const lineStart = cursor
    const lineEnd = lineStart + line.length
    cursor = lineEnd + (posting[lineEnd] === '\r' && posting[lineEnd + 1] === '\n' ? 2 : posting[lineEnd] === '\n' ? 1 : 0)
    const trimmed = line.trim()
    if (!trimmed) continue
    const headingKey = normalizeKey(trimmed).replace(/[:•]+$/, '')
    if (trimmed.length <= 60 && SECTION_HEADING_PATTERN.test(headingKey)) {
      inPreferred = PREFERRED_HEADING_PATTERN.test(headingKey)
      inRequirements = !inPreferred
      continue
    }
    // Sentence-split long lines; keep offsets exact relative to the line.
    const sentences = trimmed.split(/(?<=[.!?])\s+(?=[A-Z])/)
    let withinLine = 0
    for (const sentence of sentences) {
      const startInLine = line.indexOf(sentence, withinLine)
      if (startInLine < 0) { withinLine += sentence.length + 1; continue }
      const start = lineStart + startInLine
      const end = start + sentence.length
      if (sentence.trim().length > 0) {
        segments.push({
          text: sentence.trim(),
          start,
          end,
          inRequirementsSection: inRequirements,
          inPreferredSection: inPreferred,
        })
      }
      withinLine = startInLine + sentence.length + 1
    }
  }
  return segments
}

function classifyKind(segment: PostingSegment): RequirementKind {
  const lower = segment.text.toLowerCase()
  for (const signal of PREFERRED_SIGNALS) {
    if (lower.includes(signal)) return 'preferred'
  }
  if (segment.inPreferredSection) return 'preferred'
  for (const signal of MANDATORY_SIGNALS) {
    if (lower.includes(signal)) return 'mandatory'
  }
  if (segment.inRequirementsSection) return 'mandatory'
  return 'unlabeled'
}

function classifyCategory(segment: PostingSegment, skillIds: readonly string[], experienceYears: boolean, educationLevel: string | undefined, eligibility: boolean): { category: RequirementCategory; ambiguous: boolean } {
  if (eligibility) return { category: 'eligibility', ambiguous: false }
  if (educationLevel) return { category: 'education', ambiguous: false }
  if (experienceYears) return { category: 'experience', ambiguous: false }
  if (skillIds.length > 0) {
    // A pure skill line in a requirements section is a skill requirement; a
    // skill mentioned inside a responsibility sentence stays a responsibility.
    if (segment.inRequirementsSection) return { category: 'skill', ambiguous: false }
    if (RESPONSIBILITY_OPENERS.test(segment.text) || IMPERATIVE_VERBS.test(segment.text)) return { category: 'responsibility', ambiguous: false }
    return { category: 'skill', ambiguous: !segment.inRequirementsSection }
  }
  if (RESPONSIBILITY_OPENERS.test(segment.text) || IMPERATIVE_VERBS.test(segment.text)) return { category: 'responsibility', ambiguous: false }
  const lower = segment.text.toLowerCase()
  const looksLikeBullet = /^\s*[-•▪●*·]|^\d+[.)]\s/.test(segment.text)
  if (looksLikeBullet && /experience|proficiency|familiar|knowledge|understanding|degree|skills?|years|ability|strong|excellent|proven|track\s+record|background\s+in/.test(lower)) {
    return { category: 'other', ambiguous: true }
  }
  return { category: 'other', ambiguous: true }
}

/**
 * Extract requirements from a posting. Deterministic, span-traceable, and
 * conservative: segments that carry no recognizable requirement signal are
 * emitted as ambiguous 'other' so the UI can present them for candidate
 * review instead of silently dropping them.
 */
export function extractRequirements(posting: string, maxPostingChars: number): readonly Requirement[] {
  if (!posting.trim() || posting.length > maxPostingChars) return []
  const requirements: Requirement[] = []
  let counter = 0
  for (const segment of segmentPosting(posting)) {
    const skillHits = findSkillMentions(segment.text)
    const experience = EXPERIENCE_PATTERN.exec(segment.text)
    let educationLevel: string | undefined
    for (const [pattern, level] of EDUCATION_LEVELS) {
      if (pattern.test(segment.text)) { educationLevel = level; break }
    }
    const eligibility = ELIGIBILITY_SIGNALS.some((pattern) => pattern.test(segment.text))
    const { category, ambiguous } = classifyCategory(segment, skillHits.map((hit) => hit.skillId), Boolean(experience), educationLevel, eligibility)
    // Skip company-marketing boilerplate only when a segment carries no
    // requirement signal at all: long prose, not a bullet, not in a
    // requirements/preferred section, no category evidence.
    const looksLikeBullet = /^\s*[-•▪●*·]|^\d+[.)]\s/.test(segment.text)
    if (category === 'other' && ambiguous && !experience && !educationLevel && !eligibility && skillHits.length === 0
      && !looksLikeBullet && !segment.inRequirementsSection && !segment.inPreferredSection
      && segment.text.length > 200) {
      continue
    }
    requirements.push({
      id: `req-${counter += 1}`,
      category,
      kind: classifyKind(segment),
      text: segment.text,
      span: { start: segment.start, end: segment.end },
      skillIds: [...new Set(skillHits.map((hit) => hit.skillId))],
      experienceYears: experience ? { min: Number(experience[1]) } : undefined,
      educationLevel,
      ambiguous,
    })
  }
  return requirements
}
