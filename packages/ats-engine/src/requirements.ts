/** Traceable extraction of a deliberately limited posting grammar. */

import type { Requirement, RequirementCategory, RequirementKind } from './types.ts'
import { findSkillMentions } from './taxonomy.ts'
import { normalizeKey } from './unicode.ts'
import { parseQualification, qualificationKey } from './qualifications.ts'
import type { WorkBudget } from './bounds.ts'
import { BOUND_CEILINGS } from './profile.ts'

const MANDATORY_SIGNALS = [
  'required', 'must have', 'must be', 'you must', 'minimum of', 'at least', 'needs to have',
  'you need', 'we require', 'requirements', 'qualifications',
]
const PREFERRED_SIGNALS = [
  'preferred', 'preferably', 'nice to have', 'nice-to-have', 'a plus', 'plus', 'bonus',
  'ideally', 'desired', 'advantageous', 'not required', 'optional',
]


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
  'nice-to-have', 'bonus', 'bonus points', 'desired', 'preferred', 'skills', 'experience',
  'responsibilities', 'what you\'ll do', 'the role', 'about the role', 'duties',
  'must haves', 'minimum qualifications', 'basic qualifications',
])

const PREFERRED_HEADING_LABELS = new Set([
  'preferred qualifications', 'nice to have', 'nice-to-have', 'bonus', 'bonus points', 'desired', 'preferred',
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
export function segmentPosting(posting: string, maxSegments: number = BOUND_CEILINGS.maxRequirements): PostingSegment[] {
  const segments: PostingSegment[] = []
  let inRequirements = false
  let inPreferred = false
  let inResponsibilities = false
  let cursor = 0
  for (const line of posting.split(/\r?\n/)) {
    const lineStart = cursor
    const lineEnd = lineStart + line.length
    cursor = lineEnd + (posting[lineEnd] === '\r' && posting[lineEnd + 1] === '\n' ? 2 : posting[lineEnd] === '\n' ? 1 : 0)
    let trimmed = line.trim()
    if (!trimmed) continue
    const colon = /[:：]/.exec(line)?.index
    const heading = colon === undefined ? trimmed : line.slice(0, colon)
    const headingKey = normalizeKey(heading).replace(/[:•-]+$/, '').trim()
    let withinLine = 0
    if (heading.length <= 60 && HEADING_LABELS.has(headingKey)) {
      inPreferred = PREFERRED_HEADING_LABELS.has(headingKey)
      inRequirements = !inPreferred && (headingKey !== 'responsibilities' && headingKey !== 'what you\'ll do' && headingKey !== 'duties' && headingKey !== 'the role' && headingKey !== 'about the role')
      inResponsibilities = headingKey === 'responsibilities' || headingKey === 'what you\'ll do' || headingKey === 'duties' || headingKey === 'the role' || headingKey === 'about the role'
      if (colon === undefined) continue
      withinLine = colon + 1
      trimmed = line.slice(withinLine).trim()
      if (!trimmed) continue
    }
    // Sentence-split long lines; keep offsets exact relative to the line.
    const sentences = trimmed.split(/(?<=[.!?])\s+(?=[A-Z])/)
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
        if (segments.length > maxSegments) return segments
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
  for (const signal of MANDATORY_SIGNALS) {
    if (lower.includes(signal)) return 'mandatory'
  }
  if (segment.inPreferredSection) return 'preferred'
  if (segment.inRequirementsSection) return 'mandatory'
  return 'unlabeled'
}

const KIND_RANK: Readonly<Record<RequirementKind, number>> = { unlabeled: 0, preferred: 1, mandatory: 2 }

const BENEFIT = /^(?:(?:we|our company)\s+(?:offer|provide|cover|sponsor|pay for)|(?:benefits|perks|training provided)\b)/i

export function extractRequirements(posting: string): readonly Requirement[] {
  const segments = segmentPosting(posting)
  return segments.length > BOUND_CEILINGS.maxRequirements ? [] : requirementsFromSegments(segments)
}

export function requirementsFromSegments(segments: readonly PostingSegment[], budget?: WorkBudget): readonly Requirement[] {
  const requirements: Requirement[] = []
  const byCanonical = new Map<string, number>()
  const spansByIndex: Array<Requirement['span'][]> = []
  for (const segment of segments) {
    budget?.use(segment.text.length * 3 + 1)
    const clause = segment.text.replace(/^[-•▪●*·◦]\s+|^\d+[.)]\s+/, '')
    const skillIds = [...new Set(findSkillMentions(segment.text).map((hit) => hit.skillId))]
    const benefit = BENEFIT.test(clause)
    const eligibility = ELIGIBILITY_SIGNALS.some((pattern) => pattern.test(segment.text))
    const responsibility = segment.inResponsibilitiesSection || RESPONSIBILITY_OPENERS.test(clause) || IMPERATIVE_VERBS.test(clause)
    const qualified = benefit || eligibility || responsibility ? { type: 'unsupported' } as const : parseQualification(segment.text, budget)
    const category: RequirementCategory = benefit ? 'benefit' : eligibility ? 'eligibility' : responsibility ? 'responsibility'
      : qualified.type === 'education' ? 'education' : qualified.type === 'experience' || (qualified.type === 'skill' && qualified.minimumMonths !== undefined) ? 'experience'
      : qualified.type === 'skill' ? 'skill' : qualified.type === 'and' || qualified.type === 'or' ? 'compound' : 'other'
    const kind = classifyKind(segment)
    const span = { start: segment.start, end: segment.end }
    const canonical = qualificationKey(qualified, budget)
    const existing = canonical ? byCanonical.get(canonical) : undefined
    if (existing !== undefined) {
      const previous = requirements[existing]
      const stronger = KIND_RANK[kind] > KIND_RANK[previous.kind]
      requirements[existing] = {
        ...previous, kind: stronger ? kind : previous.kind,
        text: stronger ? segment.text : previous.text, span: stronger ? span : previous.span,
      }
      spansByIndex[existing].push(span)
      continue
    }
    if (canonical) byCanonical.set(canonical, requirements.length)
    const years = qualified.type === 'skill' || qualified.type === 'experience' ? qualified.minimumMonths : undefined
    const educationLevel = qualified.type === 'education' ? ['high-school', 'associates', 'bachelors', 'masters', 'doctorate'][qualified.level - 1] : undefined
    const sourceSpans = [span]
    spansByIndex.push(sourceSpans)
    requirements.push({
      id: `req-${requirements.length + 1}`, category, kind, text: segment.text,
      span, sourceSpans, skillIds, qualification: qualified,
      experienceYears: years === undefined ? undefined : { min: years / 12 }, educationLevel,
      ambiguous: qualified.type === 'unsupported', assessable: qualified.type !== 'unsupported',
    })
  }
  return requirements
}
