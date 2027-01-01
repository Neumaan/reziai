/**
 * Layer D — evidence-based requirement matching.
 *
 * Approved behavior (RS-012, RS-011) plus the independent-review corrections:
 * - Statuses are the approved four: confirmed / related (transferable) /
 *   ambiguous / missing; withholding is a result-level state, not a status.
 * - Evidence tiers gate status: a raw keyword mention (skills-list line)
 *   NEVER confirms a requirement; contextual bullet claims confirm;
 *   candidate-attested facts confirm but are labeled "candidate-attested",
 *   never "verified"; only independently verified facts may be called
 *   verified. Provenance is recorded, never manufactured.
 * - Conjunctions are evaluated conservatively: AND requires affirmative
 *   evidence for every component; OR accepts an eligible alternative;
 *   mixed or unclear connectors stay ambiguous instead of simplifying.
 * - Negation applies consistently across direct skill, alias, duration and
 *   education matching: negated evidence never supports any status.
 * - Duration is tied to the actual required skill: only bullets that
 *   affirmatively mention that skill contribute months, and overlapping
 *   employment periods (including concurrent roles and repeated bullets
 *   for the same period) are counted once.
 * - Related technologies surface as related suggestions for candidate
 *   review — never as exact confirmation.
 * - Eligibility and authorization statements are never confirmed from
 *   phrase overlap; they are ambiguous (cannot be verified from the resume).
 * - Each requirement is counted once; repeated keywords earn no extra credit.
 */

import type { EvidenceStrength, EvidenceUnit, MatchStatus, Provenance, Requirement, RequirementMatch } from './types.ts'
import { findSkillMentions, SKILL_ENTRIES, skillById } from './taxonomy.ts'
import { normalizeKey } from './unicode.ts'
import { degreeRank, degreeName } from './degrees.ts'
import { totalMonthsMerged } from './dates.ts'

/** Negation and qualification cues that make a mention unverified (ambiguous). */
const NEGATION_CUES = ['no ', 'not ', 'never ', 'without ', 'lacks ', 'lacking ', 'limited ', 'basic ', 'familiar with', 'exposure to', 'aware of', 'not yet', "doesn't", 'does not', "don't", 'do not', 'beginner']

const SKILL_BY_CATEGORY: ReadonlyMap<string, readonly string[]> = (() => {
  const map = new Map<string, string[]>()
  for (const skill of SKILL_ENTRIES) {
    const bucket = map.get(skill.category) ?? []
    bucket.push(skill.id)
    map.set(skill.category, bucket)
  }
  return map
})()

/**
 * Taxonomic adjacency: skills in the same category are related evidence for
 * each other (e.g. Tableau vs Power BI are related tools with separate ids —
 * the approved alias-layer example). Adjacency is a candidate review hint,
 * never a confirmed match.
 */
function relatedSkills(skillId: string): readonly string[] {
  const skill = skillById(skillId)
  if (!skill) return []
  return (SKILL_BY_CATEGORY.get(skill.category) ?? []).filter((candidate) => candidate !== skillId).slice(0, 12)
}

export type EvidenceHit = {
  readonly evidenceId: string
  readonly skillId: string
  readonly negated: boolean
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Provenance tier of an evidence unit (RS-011 semantics; see types.ts). */
function provenanceOf(unit: EvidenceUnit): Provenance {
  if (unit.provenance) return unit.provenance
  return unit.kind === 'skill-entry' ? 'mention' : 'claim'
}

/**
 * Does this unit demonstrate its content? Contextual resume claims (bullets,
 * project bullets) and attested/verified facts do; bare skills-list mentions
 * and passing summary mentions do not.
 */
function isDemonstrated(unit: EvidenceUnit): boolean {
  if (unit.kind === 'bullet' || unit.kind === 'project-bullet') return true
  if (unit.kind === 'confirmed-fact') {
    return provenanceOf(unit) === 'attested-fact' || provenanceOf(unit) === 'verified-fact'
  }
  return false
}

/** Human phrase for the provenance tier, used in rationale text. */
function provenancePhrase(unit: EvidenceUnit): string {
  const provenance = provenanceOf(unit)
  if (provenance === 'verified-fact') return 'an independently verified fact'
  if (provenance === 'attested-fact') return 'a candidate-attested fact'
  if (provenance === 'mention') return 'a skills-list mention'
  return 'the resume'
}

/** Is the degree phrase in this text negated ("No master's degree...")? */
function hasNegatedDegree(text: string): boolean {
  const normalized = normalizeKey(text)
  const patterns = [/\bmaster'?s\b/i, /\bmba\b/i, /\bm\.?s\.?c?\.?(?!\w)/i, /\bbachelor'?s?\b/i, /\bb\.?s\.?c?\.?(?!\w)/i, /\bb\.?a\.?(?!\w)/i, /\bassociate'?s?\b/i, /\bph\.?d\b/i, /\bdoctora(?:l|te)\b/i]
  for (const pattern of patterns) {
    const match = pattern.exec(normalized)
    if (!match) continue
    const start = match.index
    const window = normalized.slice(Math.max(0, start - 34), start)
    if (NEGATION_CUES.some((cue) => window.includes(cue))) return true
  }
  return false
}

/** Evidence strength for scoring (drives the strength factor). */
function strengthFor(unit: EvidenceUnit): EvidenceStrength {
  if (isDemonstrated(unit)) return 'demonstrated'
  if (unit.kind === 'skill-entry') return 'listed'
  return 'mentioned'
}

/** Find skill mentions in one evidence unit with per-occurrence negation. */
function findEvidenceHits(unit: EvidenceUnit): EvidenceHit[] {
  const normalized = normalizeKey(unit.text)
  const hits: EvidenceHit[] = []
  for (const hit of findSkillMentions(normalized)) {
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(hit.normalized)}(?=$|[^\\p{L}\\p{N}_])`, 'gu')
    let affirmative = false
    let anyMention = false
    for (const match of normalized.matchAll(pattern)) {
      anyMention = true
      const start = match.index ?? 0
      const window = normalized.slice(Math.max(0, start - 34), start)
      if (!NEGATION_CUES.some((cue) => window.includes(cue))) affirmative = true
    }
    hits.push({ evidenceId: unit.id, skillId: hit.skillId, negated: anyMention && !affirmative })
  }
  return hits
}

/**
 * Does the unit affirmatively (non-negated) mention any of the given skills?
 * Used to tie duration evidence to the actual required skill.
 */
function affirmativelyMentions(unit: EvidenceUnit, skillIds: readonly string[]): boolean {
  const mentioned = findEvidenceHits(unit).filter((hit) => !hit.negated).map((hit) => hit.skillId)
  return skillIds.some((skillId) => mentioned.includes(skillId))
}

type SkillAssessment = {
  readonly status: MatchStatus
  readonly unit?: EvidenceUnit
  readonly hit?: EvidenceHit
}

const STATUS_RANK: Readonly<Record<MatchStatus, number>> = { missing: 0, ambiguous: 1, related: 2, confirmed: 3 }

/**
 * Assess one skill component against the evidence.
 * - Demonstrated-tier affirmative evidence confirms (subject to stuffing).
 * - Listed/mentioned-only evidence is related, never confirmed.
 * - Negated-only or stuffed evidence is ambiguous.
 */
function assessSkill(skillId: string, hits: readonly EvidenceHit[], evidence: readonly EvidenceUnit[], stuffingUnitSkillThreshold: number): SkillAssessment {
  const exact = hits.filter((hit) => hit.skillId === skillId && !hit.negated)
  const demonstrated = exact.find((hit) => {
    const unit = evidence.find((candidate) => candidate.id === hit.evidenceId)
    return unit !== undefined && isDemonstrated(unit)
  })
  if (demonstrated) {
    const unit = evidence.find((candidate) => candidate.id === demonstrated.evidenceId)
    // A keyword-stuffed unit does not demonstrate each listed skill.
    if (unit && new Set(findSkillMentions(unit.text).map((hit) => hit.skillId)).size >= stuffingUnitSkillThreshold) {
      return { status: 'ambiguous', unit, hit: demonstrated }
    }
    return { status: 'confirmed', unit, hit: demonstrated }
  }
  if (exact.length > 0) {
    // Keyword mentions without demonstrated use: related, not confirmed.
    const unit = evidence.find((candidate) => candidate.id === exact[0].evidenceId)
    return { status: 'related', unit, hit: exact[0] }
  }
  if (hits.some((hit) => hit.skillId === skillId)) return { status: 'ambiguous' }
  return { status: 'missing' }
}

/**
 * Determine the connector between the requirement's skill components:
 * 'and' | 'or' | 'unclear' | 'single'. Connector text between consecutive
 * distinct skill mentions decides; mixed signals stay 'unclear' so nested or
 * ambiguous conjunctions never silently simplify.
 */
function connectorOf(normalizedText: string, skillIds: readonly string[]): 'and' | 'or' | 'unclear' | 'single' {
  if (skillIds.length <= 1) return 'single'
  const spans: Array<{ start: number; end: number }> = []
  for (const skillId of skillIds) {
    const skill = skillById(skillId)
    if (!skill) continue
    for (const alias of skill.aliases) {
      const key = normalizeKey(alias)
      const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(key)}(?=$|[^\\p{L}\\p{N}_])`, 'gu')
      for (const match of normalizedText.matchAll(pattern)) {
        spans.push({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length })
      }
    }
  }
  spans.sort((left, right) => left.start - right.start)
  const distinct: typeof spans = []
  for (const span of spans) {
    const last = distinct[distinct.length - 1]
    if (!last || span.start >= last.end) distinct.push(span)
  }
  if (distinct.length < 2) return 'single'
  let sawAnd = false
  let sawOr = false
  for (let index = 1; index < distinct.length; index += 1) {
    const between = normalizedText.slice(distinct[index - 1].end, distinct[index].start)
    if (/\bor\b|\beither\b|\//.test(between)) sawOr = true
    else if (/\band\b|,/.test(between)) sawAnd = true
  }
  if (sawOr && sawAnd) return 'unclear'
  if (sawOr) return 'or'
  if (sawAnd) return 'and'
  return 'unclear'
}

/** Build a deterministic per-component rationale fragment. */
function componentRationale(componentStatuses: ReadonlyArray<{ skillId: string } & SkillAssessment>): string {
  return componentStatuses
    .map(({ skillId, status, unit }) => `${skillById(skillId)?.name ?? skillId}: ${status}${unit ? ` ("${unit.text.trim().slice(0, 90)}" — ${provenancePhrase(unit)})` : ''}`)
    .join('; ')
}

/**
 * Match one requirement against candidate evidence. Deterministic and
 * order-stable. Experience and education requirements additionally check
 * merged durations and degree text.
 */
export function matchRequirement(
  requirement: Requirement,
  evidence: readonly EvidenceUnit[],
  options: Readonly<{ stuffingUnitSkillThreshold: number }>,
  now: { year: number; month: number },
): RequirementMatch {
  if (requirement.ambiguous && !requirement.assessable) {
    return {
      requirementId: requirement.id,
      status: 'ambiguous',
      evidenceIds: [],
      rationale: `The posting phrase could not be classified with confidence: "${requirement.text.slice(0, 140)}". Review and edit the requirement if needed.`,
    }
  }

  // Eligibility/authorization statements can never be verified from resume
  // text (phrase overlap is not verification) — always ambiguous.
  if (requirement.category === 'eligibility') {
    return {
      requirementId: requirement.id,
      status: 'ambiguous',
      evidenceIds: [],
      rationale: 'This is an eligibility or authorization constraint that cannot be verified from resume content. Confirm it separately before relying on it.',
    }
  }

  const hits = evidence.flatMap((unit) => findEvidenceHits(unit))
  const requestedSkillIds = requirement.skillIds

  // --- Experience requirements: duration tied to the required skill(s) ---
  if (requirement.category === 'experience' && requirement.experienceYears) {
    const requiredMonths = requirement.experienceYears.min * 12
    const componentStatuses = requestedSkillIds.map((skillId) => ({ skillId, ...assessSkill(skillId, hits, evidence, options.stuffingUnitSkillThreshold) }))
    const connector = connectorOf(normalizeKey(requirement.text), requestedSkillIds)
    if (connector === 'and' && componentStatuses.some((component) => STATUS_RANK[component.status] === 0)) {
      return {
        requirementId: requirement.id,
        status: 'missing',
        evidenceIds: [],
        rationale: `This experience requirement combines several skills with AND; at least one has no resume evidence (${componentRationale(componentStatuses)}).`,
      }
    }
    // Only dated bullets that affirmatively mention the required skill(s)
    // contribute months; negated mentions are excluded and overlapping
    // periods (concurrent roles, repeated bullets) are counted once.
    const relevant = evidence.filter((unit) => (unit.kind === 'bullet' || unit.kind === 'project-bullet') && unit.dates
      && (requestedSkillIds.length === 0 || affirmativelyMentions(unit, requestedSkillIds)))
    const months = totalMonthsMerged(relevant.map((unit) => unit.dates!), now)
    if (months >= requiredMonths && relevant.length > 0) {
      return {
        requirementId: requirement.id,
        status: 'confirmed',
        evidenceIds: relevant.map((unit) => unit.id),
        evidenceStrength: 'demonstrated',
        rationale: `Posting asks for ${requirement.experienceYears.min}+ years; dated resume evidence affirmatively tied to this area covers about ${Math.round(months / 12)} year(s) with overlaps counted once.`,
      }
    }
    if (months > 0) {
      return {
        requirementId: requirement.id,
        status: 'related',
        evidenceIds: relevant.map((unit) => unit.id),
        evidenceStrength: 'demonstrated',
        rationale: `Posting asks for ${requirement.experienceYears.min}+ years; dated resume evidence affirmatively tied to this area covers about ${Math.round(months / 12)} year(s), which does not clearly meet the requirement.`,
      }
    }
    return {
      requirementId: requirement.id,
      status: 'missing',
      evidenceIds: [],
      rationale: 'No dated resume evidence affirmatively tied to this requirement could be found.',
    }
  }

  // --- Education requirements ---
  if (requirement.category === 'education' && requirement.educationLevel) {
    const rank: Readonly<Record<string, number>> = { 'high-school': 1, associates: 2, bachelors: 3, masters: 4, doctorate: 5 }
    const required = rank[requirement.educationLevel] ?? 0
    let best: { unit: EvidenceUnit; level: number } | undefined
    for (const unit of evidence) {
      if (unit.kind !== 'education-entry' && unit.kind !== 'bullet' && unit.kind !== 'confirmed-fact') continue
      if (hasNegatedDegree(unit.text)) continue
      const level = degreeRank(unit.text)
      if (level && (!best || level > best.level)) best = { unit, level }
    }
    if (best && best.level >= required) {
      return {
        requirementId: requirement.id,
        status: 'confirmed',
        evidenceIds: [best.unit.id],
        evidenceStrength: strengthFor(best.unit),
        rationale: `Resume evidence includes ${degreeName(best.level)} (${provenancePhrase(best.unit)}), meeting or exceeding the required ${requirement.educationLevel} level.`,
      }
    }
    if (best) {
      return {
        requirementId: requirement.id,
        status: 'related',
        evidenceIds: [best.unit.id],
        evidenceStrength: strengthFor(best.unit),
        rationale: `Resume evidence includes ${degreeName(best.level)} (${provenancePhrase(best.unit)}), below the required ${requirement.educationLevel} level.`,
      }
    }
    return {
      requirementId: requirement.id,
      status: 'missing',
      evidenceIds: [],
      rationale: 'No education evidence matching the required level was found in the resume.',
    }
  }

  // --- Skill / responsibility requirements: taxonomy evidence ---
  if (requestedSkillIds.length > 0) {
    const componentStatuses = requestedSkillIds.map((skillId) => ({ skillId, ...assessSkill(skillId, hits, evidence, options.stuffingUnitSkillThreshold) }))
    const connector = connectorOf(normalizeKey(requirement.text), requestedSkillIds)
    if (connector === 'and') {
      // AND requires affirmative evidence for every component.
      const rank = componentStatuses.reduce((minimum, component) => Math.min(minimum, STATUS_RANK[component.status]), 3)
      const status: MatchStatus = (['missing', 'ambiguous', 'related', 'confirmed'] as const)[rank]
      const units = componentStatuses.filter((component) => component.unit)
      if (status === 'confirmed') {
        return {
          requirementId: requirement.id,
          status: 'confirmed',
          evidenceIds: units.map((component) => component.hit!.evidenceId),
          evidenceStrength: 'demonstrated',
          rationale: `All components are affirmatively evidenced (${componentRationale(componentStatuses)}).`,
        }
      }
      return {
        requirementId: requirement.id,
        status,
        evidenceIds: units.map((component) => component.hit!.evidenceId),
        evidenceStrength: units.length ? strengthFor(units[0].unit!) : undefined,
        rationale: `This requirement combines skills with AND, so every component needs evidence; current coverage is (${componentRationale(componentStatuses)}).`,
      }
    }
    if (connector === 'or') {
      // OR accepts an eligible alternative: the best component decides.
      const best = componentStatuses.reduce((leader, component) => STATUS_RANK[component.status] > STATUS_RANK[leader.status] ? component : leader, componentStatuses[0])
      if (best.unit && best.hit) {
        return {
          requirementId: requirement.id,
          status: best.status,
          evidenceIds: [best.hit.evidenceId],
          evidenceStrength: strengthFor(best.unit),
          skillId: best.skillId,
          rationale: `This requirement lists alternatives with OR; the strongest evidence is ${componentRationale([best])}.`,
        }
      }
      return {
        requirementId: requirement.id,
        status: best.status === 'confirmed' ? 'related' : best.status,
        evidenceIds: [],
        rationale: `This requirement lists alternatives with OR; current coverage is (${componentRationale(componentStatuses)}).`,
      }
    }
    if (connector === 'unclear') {
      return {
        requirementId: requirement.id,
        status: 'ambiguous',
        evidenceIds: [],
        rationale: `The requirement mixes or leaves unclear how these skills combine ("${requirement.text.slice(0, 140)}"); it is treated as unverified rather than simplified (${componentRationale(componentStatuses)}).`,
      }
    }
    // Single component.
    const single = componentStatuses[0]
    if (single.unit && single.hit) {
      return {
        requirementId: requirement.id,
        status: single.status,
        evidenceIds: [single.hit.evidenceId],
        evidenceStrength: strengthFor(single.unit),
        skillId: single.skillId,
        rationale: single.status === 'confirmed'
          ? `Affirmative evidence from ${provenancePhrase(single.unit)} references the requested skill ("${single.unit.text.trim().slice(0, 140)}").`
          : `Evidence for this skill is ${single.status === 'related' ? 'a keyword mention without demonstrated use' : 'negated, qualified or stuffed'} ("${single.unit.text.trim().slice(0, 140)}").`,
      }
    }
    if (single.status === 'missing') {
      // Related-taxonomy suggestion for candidate review — never confirmation.
      const relatedHit = findRelatedHit(requestedSkillIds, evidence, hits)
      if (relatedHit) {
        return {
          requirementId: requirement.id,
          status: 'related',
          evidenceIds: [relatedHit.unit.id],
          evidenceStrength: strengthFor(relatedHit.unit),
          skillId: relatedHit.skillId,
          rationale: `No exact match, but resume evidence mentions ${skillById(relatedHit.skillId)?.name ?? relatedHit.skillId} in the same area ("${relatedHit.unit.text.trim().slice(0, 140)}"). Confirm whether this related experience applies.`,
        }
      }
    }
    if (single.status === 'ambiguous') {
      return {
        requirementId: requirement.id,
        status: 'ambiguous',
        evidenceIds: [],
        rationale: 'The skill appears in resume content only in a negated, qualified or keyword-stuffed context; treat it as unverified.',
      }
    }
    return {
      requirementId: requirement.id,
      status: 'missing',
      evidenceIds: [],
      rationale: 'No resume evidence mentions the requested skill in an affirmative context.',
    }
  }

  // Responsibilities without taxonomy links cannot be verified from resume
  // text (phrase overlap is not verification) — ambiguous, never confirmed.
  return {
    requirementId: requirement.id,
    status: 'ambiguous',
    evidenceIds: [],
    rationale: 'This requirement cannot be verified from resume text alone; review it manually and confirm whether your evidence covers it.',
  }
}

function findRelatedHit(requestedSkillIds: readonly string[], evidence: readonly EvidenceUnit[], hits: readonly EvidenceHit[]): { unit: EvidenceUnit; skillId: string } | undefined {
  for (const skillId of requestedSkillIds) {
    for (const relatedId of relatedSkills(skillId)) {
      const hit = hits.find((candidate) => candidate.skillId === relatedId && !candidate.negated)
      if (!hit) continue
      const unit = evidence.find((candidate) => candidate.id === hit.evidenceId)
      if (!unit) continue
      if (new Set(findSkillMentions(unit.text).map((mention) => mention.skillId)).size < 5) return { unit, skillId: relatedId }
    }
  }
  return undefined
}

export type { MatchStatus }
