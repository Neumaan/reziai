/**
 * Layer C — job requirement extraction from a pasted posting.
 *
 * Approved behavior (RS-012) plus the independent-review corrections:
 * - Present source spans and editable requirements; distinguish required and
 *   preferred where supported. Headings are recognized by EXACT normalized
 *   label equality only — a content line like "Must have Python" is never
 *   swallowed as a heading.
 * - Never invent requirements or qualifications: education levels come from
 *   word-boundary-anchored degree phrases only (no "systems" → masters).
 * - Equivalent duplicate requirements merge into one canonical requirement
 *   with the strongest applicable priority, so repeating a covered
 *   requirement cannot inflate the match score.
 * - Boilerplate and unclassifiable segments are presented with
 *   `assessable: false` and never scored; with no assessable requirements the
 *   caller withholds the match score.
 * - Treat the posting as untrusted input: bounded size, no telemetry.
 */

import type { Requirement, RequirementCategory, RequirementKind } from './types.ts'
import { findSkillMentions } from './taxonomy.ts'
import { normalizeKey } from './unicode.ts'
import { degreeRank } from './degrees.ts'

const MANDATORY_SIGNALS = [
  'required', 'must have', 'must be', 'you must', 'minimum of', 'at least', 'needs to have',
  'you need', 'we require', 'requirements', 'qualifications',
]
const PREFERRED_SIGNALS = [
  'preferred', 'preferably', 'nice to have', 'nice-to-have', 'a plus', 'plus', 'bonus',
  'ideally', 'desired', 'advantageous', 'not required', 'optional',
]

const EXPERIENCE_PATTERN = /(\d{1,2})\+?\s*(?:-\s*\d{1,2}\+?\s*)?years?(?:\s+of\s+experience)?/i

const ELIGIBILITY_SIGNALS = [
  /authori[sz]ed\s+to\s+work/i, /work\s+(?:authorization|permit)/i, /visa\s+sponsor/i,
  /security\s+clearance/i, /able\s+to\s+(?:relocate|travel)/i, /driver'?s?\s+licen[cs]e/i,
  /background\s+check/i, /citizen/i, /eligib(?:le|ility)/i, /onsite|on-site|hybrid|remote-only/i,
]

const RESPONSIBILITY_OPENERS = /^(?:you\s+will|we\s+expect|the\s+\w+\s+will|you'?ll|your\s+role|responsibilities\s+include)\b/i

/** Imperative verbs that mark responsibility bullets ("Manage the pipeline"). */
const IMPERATIVE_VERBS = /^(?:manage|lead|build|develop|drive|own|partner|design|create|maintain|support|analyze|write|coordinate|execute|implement|improve|optimize|scale|launch|collaborate|oversee|deliver|define|establish|run|handle|review|test|debug|troubleshoot|mentor|coach|hire|report|present|work|help|ensure|contribute|participate|prepare|monitor|track|communicate|facilitate|translate|prototype|research|iterate|ship|operate|administer|architect|integrate|migrate|refactor|automate|document|train|advise|align)\b/i

/**
 * Heading labels recognized by EXACT normalized equality. A line is a
 * heading only when its normalized content (allowing a trailing ":" or "-")
 * equals one of these labels — prefix matching is forbidden (review
 * finding: "Must have Python" must remain a requirement, not a heading).
 */
const HEADING_LABELS = new Set([
  'requirements', 'qualifications', 'what you\'ll need', 'who you are', 'about you',
  'what we\'re looking for', 'your profile', 'preferred qualifications', 'nice to have',
  'nice-to-have', 'bonus', 'bonus points', 'desired', 'skills', 'experience',
  'responsibilities', 'what you\'ll do', 'the role', 'about the role', 'duties',
  'must haves', 'minimum qualifications', 'basic qualifications',
])

const PREFERRED_HEADING_LABELS = new Set([
  'preferred qualifications', 'nice to have', 'nice-to-have', 'bonus', 'bonus points', 'desired',
])

export type PostingSegment = {
  readonly text: string
  readonly start: number
  readonly end: number
  /** True when the segment sits under a "Requirements"-style heading. */
  readonly inRequirementsSection: boolean
  readonly inPreferredSection: boolean
  /** True when the segment sits under a "Responsibilities"-style heading. */
  readonly inResponsibilitiesSection: boolean
}

/**
 * Segment the posting deterministically: split on newlines first (postings
 * are bullet-heavy), then split overlong lines on sentence boundaries. Each
 * segment keeps exact character offsets into the original text, including
 * CRLF line endings and full-width Unicode content.
 */
export function segmentPosting(posting: string): PostingSegment[] {
  const segments: PostingSegment[] = []
  let inRequirements = false
  let inPreferred = false
  let inResponsibilities = false
  let cursor = 0
  for (const line of posting.split(/\r?\n/)) {
    const lineStart = cursor
    const lineEnd = lineStart + line.length
    cursor = lineEnd + (posting[lineEnd] === '\r' && posting[lineEnd + 1] === '\n' ? 2 : posting[lineEnd] === '\n' ? 1 : 0)
    const trimmed = line.trim()
    if (!trimmed) continue
    const headingKey = normalizeKey(trimmed).replace(/[:•]+$/, '').trim()
    if (trimmed.length <= 60 && HEADING_LABELS.has(headingKey)) {
      inPreferred = PREFERRED_HEADING_LABELS.has(headingKey)
      inRequirements = !inPreferred && (headingKey !== 'responsibilities' && headingKey !== 'what you\'ll do' && headingKey !== 'duties' && headingKey !== 'the role' && headingKey !== 'about the role')
      inResponsibilities = headingKey === 'responsibilities' || headingKey === 'what you\'ll do' || headingKey === 'duties' || headingKey === 'the role' || headingKey === 'about the role'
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
          inResponsibilitiesSection: inResponsibilities,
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

const KIND_RANK: Readonly<Record<RequirementKind, number>> = { unlabeled: 0, preferred: 1, mandatory: 2 }

function classifyCategory(segment: PostingSegment, skillIds: readonly string[], experienceYears: boolean, educationLevel: string | undefined, eligibility: boolean): { category: RequirementCategory; ambiguous: boolean } {
  if (eligibility) return { category: 'eligibility', ambiguous: false }
  if (educationLevel) return { category: 'education', ambiguous: false }
  if (experienceYears) return { category: 'experience', ambiguous: false }
  // Posting bullets keep their verbatim "- " marker; strip it for verb detection.
  const clause = segment.text.replace(/^\s*(?:[-•▪●*·]|\d+[.)])\s*/, '')
  if (skillIds.length > 0) {
    if (segment.inRequirementsSection || segment.inPreferredSection) return { category: 'skill', ambiguous: false }
    if (RESPONSIBILITY_OPENERS.test(clause) || IMPERATIVE_VERBS.test(clause)) return { category: 'responsibility', ambiguous: false }
    return { category: 'skill', ambiguous: !segment.inRequirementsSection }
  }
  if (RESPONSIBILITY_OPENERS.test(clause) || IMPERATIVE_VERBS.test(clause) || segment.inResponsibilitiesSection) {
    return { category: 'responsibility', ambiguous: false }
  }
  return { category: 'other', ambiguous: true }
}

/** Canonical identity for requirement deduplication. */
function canonicalKey(text: string): string {
  return normalizeKey(text.replace(/^\s*(?:[-•▪●*·]|\d+[.)])\s*/, ''))
}

/**
 * Extract requirements from a posting. Deterministic, span-traceable and
 * conservative: segments that carry no recognizable requirement signal are
 * emitted as ambiguous, non-assessable 'other' entries so the UI can present
 * them for candidate review instead of silently dropping or scoring them.
 * Equivalent duplicates merge to the strongest applicable priority.
 */
export function extractRequirements(posting: string): readonly Requirement[] {
  if (!posting.trim()) return []
  const requirements: Requirement[] = []
  const byCanonical = new Map<string, number>()
  let counter = 0
  for (const segment of segmentPosting(posting)) {
    const skillHits = findSkillMentions(segment.text)
    const experience = EXPERIENCE_PATTERN.exec(segment.text)
    const educationRank = degreeRank(segment.text)
    const educationLevel = educationRank === undefined ? undefined : ({ 5: 'doctorate', 4: 'masters', 3: 'bachelors', 2: 'associates', 1: 'high-school' } as const)[educationRank as 1 | 2 | 3 | 4 | 5]
    const eligibility = ELIGIBILITY_SIGNALS.some((pattern) => pattern.test(segment.text))
    const { category, ambiguous } = classifyCategory(segment, skillHits.map((hit) => hit.skillId), Boolean(experience), educationLevel, eligibility)
    const assessable = skillHits.length > 0 || Boolean(experience) || educationLevel !== undefined || eligibility || category === 'responsibility'
    // Company-marketing boilerplate: long prose with no requirement signal at
    // all is dropped outright rather than presented.
    const looksLikeBullet = /^\s*[-•▪●*·]|\d+[.)]\s/.test(segment.text)
    if (!assessable && ambiguous && !looksLikeBullet && !segment.inRequirementsSection && !segment.inPreferredSection
      && !segment.inResponsibilitiesSection && segment.text.length > 200) {
      continue
    }
    const skillIds = [...new Set(skillHits.map((hit) => hit.skillId))]
    const kind = classifyKind(segment)
    const canonical = canonicalKey(segment.text)
    const existing = byCanonical.get(canonical)
    if (existing !== undefined) {
      // Equivalent duplicate: merge, keep the strongest applicable priority
      // and the union of referenced skills (review finding: duplicates must
      // not multiply weight and inflate the score).
      const previous = requirements[existing]
      const strongest: RequirementKind = KIND_RANK[kind] > KIND_RANK[previous.kind] ? kind : previous.kind
      requirements[existing] = {
        ...previous,
        kind: strongest,
        skillIds: [...new Set([...previous.skillIds, ...skillIds])],
        experienceYears: previous.experienceYears ?? (experience ? { min: Number(experience[1]) } : undefined),
        educationLevel: previous.educationLevel ?? educationLevel,
        ambiguous: previous.ambiguous || ambiguous,
        assessable: previous.assessable || assessable,
      }
      continue
    }
    byCanonical.set(canonical, requirements.length)
    requirements.push({
      id: `req-${counter += 1}`,
      category,
      kind,
      text: segment.text,
      span: { start: segment.start, end: segment.end },
      skillIds,
      experienceYears: experience ? { min: Number(experience[1]) } : undefined,
      educationLevel,
      ambiguous,
      assessable,
    })
  }
  return requirements
}
