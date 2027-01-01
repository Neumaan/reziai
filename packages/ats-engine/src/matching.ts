/**
 * Layer D — evidence-based requirement matching.
 *
 * Approved behavior (RS-012, REZI-ARCHITECTURE job-match table):
 * - Statuses are the approved four: confirmed, related (or transferable),
 *   ambiguous, missing. Withholding ("cannot assess") is a result-level
 *   state handled by scoring, not a status.
 * - Count each recognized requirement once; a repeated keyword earns no
 *   extra credit.
 * - Every match carries the posting phrase, the resume line, the match type
 *   and a deterministic rationale.
 * - Negated or qualified mentions are ambiguous, never confirmed.
 * - Semantic similarity is NOT proof of possession: only exact and verified
 *   alias matches confirm; taxonomically adjacent skills surface as
 *   related suggestions for candidate review (the approved deterministic
 *   alias baseline; qualified semantic expansion is a separate later gate).
 */

import type { EvidenceStrength, EvidenceUnit, MatchStatus, Requirement, RequirementMatch } from './types.ts'
import { findSkillMentions, SKILL_ENTRIES, skillById } from './taxonomy.ts'
import { normalizeKey } from './unicode.ts'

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

function strengthFor(kind: EvidenceUnit['kind']): EvidenceStrength {
  if (kind === 'bullet' || kind === 'project-bullet' || kind === 'confirmed-fact') return 'demonstrated'
  if (kind === 'skill-entry') return 'listed'
  return 'mentioned'
}

/**
 * Match one requirement against candidate evidence. Deterministic and
 * order-stable. Experience and education requirements additionally check
 * parsed durations and degree text.
 */
export function matchRequirement(
  requirement: Requirement,
  evidence: readonly EvidenceUnit[],
  options: Readonly<{ stuffingUnitSkillThreshold: number }>,
  now: { year: number; month: number },
  rangeMonths: (range: NonNullable<EvidenceUnit['dates']>, now: { year: number; month: number }) => number | undefined,
): RequirementMatch {
  if (requirement.ambiguous) {
    return {
      requirementId: requirement.id,
      status: 'ambiguous',
      evidenceIds: [],
      rationale: `The posting phrase could not be classified with confidence: "${requirement.text.slice(0, 140)}". Review and edit the requirement if needed.`,
    }
  }

  const hits = evidence.flatMap((unit) => findEvidenceHits(unit))
  const requestedSkillIds = requirement.skillIds

  const bestForSkill = (skillId: string): { status?: MatchStatus; hit?: EvidenceHit; unit?: EvidenceUnit } => {
    const exact = hits.filter((hit) => hit.skillId === skillId && !hit.negated)
    if (exact.length > 0) {
      const unit = evidence.find((candidate) => candidate.id === exact[0].evidenceId)
      // Keyword-stuffed bullets do not demonstrate each listed skill.
      if (unit && new Set(findSkillMentions(unit.text).map((hit) => hit.skillId)).size >= options.stuffingUnitSkillThreshold) {
        return { status: 'ambiguous', hit: exact[0], unit }
      }
      return { status: 'confirmed', hit: exact[0], unit }
    }
    if (hits.some((hit) => hit.skillId === skillId)) return { status: 'ambiguous' }
    return {}  // no mention at all: caller treats as missing
  }

  // --- Experience requirements: duration evidence ---
  if (requirement.category === 'experience' && requirement.experienceYears) {
    const requiredMonths = requirement.experienceYears.min * 12
    const relevantIds: ReadonlySet<string> | null = requestedSkillIds.length > 0
      ? new Set(requestedSkillIds.flatMap((id) => [id, ...relatedSkills(id)]))
      : null
    let totalMonths = 0
    const supporting: string[] = []
    for (const unit of evidence) {
      if (unit.kind !== 'bullet' && unit.kind !== 'project-bullet') continue
      if (relevantIds) {
        const unitSkills = new Set(findSkillMentions(unit.text).map((hit) => hit.skillId))
        if (![...relevantIds].some((id) => unitSkills.has(id))) continue
      }
      if (unit.dates) {
        const months = rangeMonths(unit.dates, now)
        if (months !== undefined) { totalMonths += months; supporting.push(unit.id) }
      }
    }
    if (totalMonths >= requiredMonths && supporting.length > 0) {
      return {
        requirementId: requirement.id,
        status: 'confirmed',
        evidenceIds: supporting,
        evidenceStrength: 'demonstrated',
        rationale: `Posting asks for ${requirement.experienceYears.min}+ years; dated resume evidence in this area covers about ${Math.round(totalMonths / 12)} year(s).`,
      }
    }
    if (totalMonths > 0) {
      return {
        requirementId: requirement.id,
        status: 'related',
        evidenceIds: supporting,
        evidenceStrength: 'demonstrated',
        rationale: `Posting asks for ${requirement.experienceYears.min}+ years; dated resume evidence in this area covers about ${Math.round(totalMonths / 12)} year(s), which does not clearly meet the requirement.`,
      }
    }
    return {
      requirementId: requirement.id,
      status: 'missing',
      evidenceIds: [],
      rationale: 'No dated resume evidence could be attributed to this experience requirement.',
    }
  }

  // --- Education requirements ---
  if (requirement.category === 'education' && requirement.educationLevel) {
    const rank: Readonly<Record<string, number>> = { 'high-school': 1, associates: 2, bachelors: 3, masters: 4, doctorate: 5 }
    const required = rank[requirement.educationLevel] ?? 0
    let best: { unit: EvidenceUnit; level: number } | undefined
    for (const unit of evidence) {
      if (unit.kind !== 'education-entry' && unit.kind !== 'bullet' && unit.kind !== 'confirmed-fact') continue
      const level = educationLevelOf(unit.text)
      if (level && (!best || level > best.level)) best = { unit, level }
    }
    if (best && best.level >= required) {
      return {
        requirementId: requirement.id,
        status: 'confirmed',
        evidenceIds: [best.unit.id],
        evidenceStrength: strengthFor(best.unit.kind),
        rationale: `Resume evidence includes a ${levelName(best.level)}, meeting or exceeding the required ${requirement.educationLevel} level.`,
      }
    }
    if (best) {
      return {
        requirementId: requirement.id,
        status: 'related',
        evidenceIds: [best.unit.id],
        evidenceStrength: strengthFor(best.unit.kind),
        rationale: `Resume evidence includes a ${levelName(best.level)}, below the required ${requirement.educationLevel} level.`,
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
    const statuses = requestedSkillIds.map((skillId) => ({ skillId, ...bestForSkill(skillId) }))
    const confirmed = statuses.find((entry) => entry.status === 'confirmed')
    if (confirmed?.hit && confirmed.unit) {
      return {
        requirementId: requirement.id,
        status: 'confirmed',
        evidenceIds: [confirmed.hit.evidenceId],
        evidenceStrength: strengthFor(confirmed.unit.kind),
        skillId: confirmed.skillId,
        rationale: `Resume states "${confirmed.unit.text.trim().slice(0, 160)}" which affirmatively references the requested skill.`,
      }
    }
    const ambiguousHit = statuses.find((entry) => entry.status === 'ambiguous')
    if (ambiguousHit) {
      return {
        requirementId: requirement.id,
        status: 'ambiguous',
        evidenceIds: [],
        skillId: ambiguousHit.skillId,
        rationale: 'The skill appears in resume content only in a negated, qualified or keyword-stuffed context; treat it as unverified.',
      }
    }
    const relatedHit = findRelatedHit(requestedSkillIds, evidence, hits)
    if (relatedHit) {
      return {
        requirementId: requirement.id,
        status: 'related',
        evidenceIds: [relatedHit.unit.id],
        evidenceStrength: strengthFor(relatedHit.unit.kind),
        skillId: relatedHit.skillId,
        rationale: `No exact match, but resume evidence mentions ${skillById(relatedHit.skillId)?.name ?? relatedHit.skillId} in the same area ("${relatedHit.unit.text.trim().slice(0, 140)}"). Confirm whether this related experience applies.`,
      }
    }
    return {
      requirementId: requirement.id,
      status: 'missing',
      evidenceIds: [],
      rationale: 'No resume evidence mentions the requested skill in an affirmative context.',
    }
  }

  // Requirements without taxonomy links: verbatim phrase containment keeps a
  // traceable evidence trail for responsibilities.
  const phrase = normalizeKey(requirement.text.replace(/^(?:you\s+will|we\s+expect|must\s+have|experience\s+with|proficiency\s+in|familiarity\s+with|knowledge\s+of|strong|excellent|proven)\s+/i, ''))
  for (const unit of evidence) {
    if (phrase.length > 8 && normalizeKey(unit.text).includes(phrase)) {
      return {
        requirementId: requirement.id,
        status: 'confirmed',
        evidenceIds: [unit.id],
        evidenceStrength: strengthFor(unit.kind),
        rationale: `Resume line contains the requested phrase: "${unit.text.trim().slice(0, 160)}".`,
      }
    }
  }
  return {
    requirementId: requirement.id,
    status: 'missing',
    evidenceIds: [],
    rationale: 'No resume evidence matches this requirement.',
  }
}

function findRelatedHit(requestedSkillIds: readonly string[], evidence: readonly EvidenceUnit[], hits: readonly EvidenceHit[]): { unit: EvidenceUnit; skillId: string } | undefined {
  for (const skillId of requestedSkillIds) {
    for (const relatedId of relatedSkills(skillId)) {
      const hit = hits.find((candidate) => candidate.skillId === relatedId && !candidate.negated)
      if (!hit) continue
      const unit = evidence.find((candidate) => candidate.id === hit.evidenceId)
      if (!unit) continue
      if (findSkillMentions(unit.text).length < 5) return { unit, skillId: relatedId }
    }
  }
  return undefined
}

function educationLevelOf(text: string): number | undefined {
  const lower = text.toLowerCase()
  if (/ph\.?d|doctorate|doctoral/.test(lower)) return 5
  if (/master'?s|mba\b|graduate\s+degree/.test(lower)) return 4
  if (/bachelor'?s|b\.?s\.?c?\.?|b\.?a\.?\b|undergraduate\s+degree/.test(lower)) return 3
  if (/associate'?s/.test(lower)) return 2
  if (/high\s*school|ged\b|diploma/.test(lower)) return 1
  return undefined
}

function levelName(level: number): string {
  const names: Readonly<Record<number, string>> = {
    1: 'high-school diploma', 2: 'associate degree', 3: 'bachelor’s degree', 4: 'master’s degree', 5: 'doctorate',
  }
  return names[level] ?? 'degree'
}

export type { MatchStatus }
