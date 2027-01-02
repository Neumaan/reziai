/** Evidence indexing and deterministic evaluation of supported qualifications. */
import type {
  EvidenceStrength, EvidenceSupport, EvidenceUnit, MatchStatus, Qualification, Requirement, RequirementMatch, ScoringProfile,
} from './types.ts'
import { findSkillMentions, SKILL_ENTRIES, skillById } from './taxonomy.ts'
import { normalizeKey } from './unicode.ts'
import { degreeMention, degreeName } from './degrees.ts'
import { totalMonthsMerged } from './dates.ts'
import type { WorkBudget } from './bounds.ts'

type Policy = ScoringProfile['match']
type Polarity = 'affirmative' | 'negative' | 'qualified'
type EvidenceRecord = { readonly unit: EvidenceUnit; readonly source: EvidenceSupport; readonly stuffed: boolean }
type Signal = { readonly record: EvidenceRecord; readonly polarity: Polarity; readonly clause: string }
type DegreeSignal = Signal & { readonly level: number; readonly field?: string }
type EvidenceIndex = {
  readonly skills: ReadonlyMap<string, readonly Signal[]>
  readonly degrees: readonly DegreeSignal[]
  readonly datedClaims: readonly EvidenceRecord[]
  readonly stuffedIds: ReadonlySet<string>
}
type Match = {
  readonly status: MatchStatus
  readonly records: readonly EvidenceRecord[]
  readonly rationale: string
  readonly strength?: EvidenceStrength
  readonly skillId?: string
}

const NEGATION = /\b(?:no|not|never|without|neither|lacks?|lacking|none|didn't|don't|doesn't|haven't|hasn't|cannot|can't)\b/
const QUALIFICATION = /\b(?:limited|basic|beginner|familiar with|exposure to|aware of|learning|currently enrolled|in progress|pursuing|candidate for|expected|plan(?:s|ned|ning)? to|a plan to|a proposal to|intend(?:s|ed)? to|asked (?:us|me) to|requested (?:us|me) to|would (?:use|build|implement)|will (?:complete|earn|graduate|be (?:completed|awarded)))\b/
const AFTER_NEGATION = /^(?:\s*[:,–—-]\s*|\s+)(?:(?:i |we )?(?:have |had |was |were |is |are |am |do |did |has )?)(?:no\b|not\b(?! only\b)|never\b|none\b|without\b)/
const AFTER_QUALIFICATION = /^(?:\s*[:,–—-]\s*|\s+)(?:(?:experience|proficiency|knowledge)\s+)?(?:is |was )?(?:in progress|pending|expected|incomplete|unfinished|candidate|coursework only|limited|basic|reading only)\b/
const CLAIM_CONTEXT = /\b(?:built|designed|used|ran|developed|deployed|implemented|improved|created|configured|worked|managed|led|tested|maintained|shipped|automated|operated|wrote|analyzed|debugged|migrated|supported|applied|demonstrated|completed|earned|graduated|received|experience|engineer|developer|consultant|analyst|designer|manager|administrator)\b/i
const OTHER_ACTOR = /\b(?:(?:another|other)\s+\p{L}+(?:\s+\p{L}+)?|(?:our|the|a|my)\s+(?:team|teammate|colleague|coworker|vendor)s?|they|he|she|who)\s+(?:(?:has|have|had|did|does|is|was|never|not|to)\s+)*(?:used|use|built|build|designed|deployed|worked|developed|implemented|maintained|managed|led|administered|configured|earned|completed)\b/u
const CLAUSE_BOUNDARY = /[;!?\r\n]+|(?<!\b[a-z])\.(?=\s|$)|\b(?:but|however|whereas|although|instead)\b|(?:,|\band)\s+(?:(?:i|we|they)\s+)?(?=(?:built|designed|used|ran|developed|deployed|implemented|created|worked|managed|led|have)\b)/

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function source(unit: EvidenceUnit): EvidenceSupport {
  if (unit.kind === 'confirmed-fact' || unit.provenance === 'attested-fact' || unit.provenance === 'verified-fact') {
    return 'unverified-fixture-label'
  }
  if (unit.provenance === 'mention' || unit.kind === 'skill-entry') return 'textual-mention'
  if (unit.kind === 'education-entry' || unit.kind === 'bullet' || unit.kind === 'project-bullet') return 'resume-claim'
  return 'textual-mention'
}

function polarity(clause: string, start: number, end: number): Polarity {
  const before = clause.slice(0, start).replace(/\bnot only\b/g, '')
  const after = clause.slice(end)
  if (NEGATION.test(before) || AFTER_NEGATION.test(after) || /^(?:\s+\w+){0,2}\s+not\s+(?:completed|earned|used)\b/.test(after)) {
    return 'negative'
  }
  return QUALIFICATION.test(before) || AFTER_QUALIFICATION.test(after) ? 'qualified' : 'affirmative'
}

function quote(record: EvidenceRecord): string {
  const label = record.source === 'resume-claim' ? 'resume claim'
    : record.source === 'textual-mention' ? 'keyword mention' : 'unverified fixture label'
  return `${label} "${record.unit.text.trim().slice(0, 100)}"`
}

export function prepareEvidence(units: readonly EvidenceUnit[], policy: Policy, budget: WorkBudget): EvidenceIndex {
  const skills = new Map<string, Signal[]>()
  const degrees: DegreeSignal[] = []
  const datedClaims: EvidenceRecord[] = []
  const stuffedIds = new Set<string>()
  for (const unit of units) {
    budget.use(4 * unit.text.length + 1)
    const clauses = normalizeKey(unit.text.replace(/[\r\n]+/g, ';')).split(CLAUSE_BOUNDARY)
    const occurrences = clauses.map((clause) => ({ clause, hits: findSkillMentions(clause) }))
    const stuffed = new Set(occurrences.flatMap(({ hits }) => hits.map((hit) => hit.skillId))).size >= policy.stuffingUnitSkillThreshold
    const record = { unit, source: source(unit), stuffed }
    if (stuffed) stuffedIds.add(unit.id)
    if (record.source === 'resume-claim' && unit.dates && unit.kind !== 'education-entry' && !stuffed
      && clauses.some((clause) => CLAIM_CONTEXT.test(clause) && !NEGATION.test(clause) && !QUALIFICATION.test(clause))) {
      datedClaims.push(record)
    }
    for (const { clause, hits } of occurrences) {
      for (const hit of hits) {
        const signals = skills.get(hit.skillId) ?? []
        const precedent = clause.slice(Math.max(0, hit.start - 120), hit.start)
        const state = OTHER_ACTOR.test(precedent) ? 'qualified' : polarity(clause, hit.start, hit.end)
        signals.push({ record, clause, polarity: state })
        skills.set(hit.skillId, signals)
      }
      if (unit.kind !== 'education-entry' && unit.kind !== 'bullet' && unit.kind !== 'project-bullet' && unit.kind !== 'confirmed-fact') continue
      const degree = degreeMention(clause)
      if (degree) {
        const clean = clause.replace(/\bnot only\b/g, '')
        const state = OTHER_ACTOR.test(clean) ? 'qualified' : NEGATION.test(clean) ? 'negative' : QUALIFICATION.test(clean) || /\b(?:incomplete|unfinished|pending|coursework only)\b/.test(clean)
          ? 'qualified' : 'affirmative'
        const field = clause.slice(degree.end).trim().replace(/^(?:degree|diploma)\b\s*/, '')
          .replace(/^(?:in|of)\s+/, '').split(/[,|]|\b(?:and|or|from|at|with|will|was|is|completed|earned)\b/)[0].trim()
        degrees.push({ record, clause, level: degree.level, field, polarity: state })
      }
    }
  }
  return { skills, degrees, datedClaims, stuffedIds }
}

const STATUS_RANK: Readonly<Record<MatchStatus, number>> = { missing: 0, ambiguous: 1, related: 2, confirmed: 3 }
const STRENGTH_RANK: Readonly<Record<EvidenceStrength, number>> = { mentioned: 0, listed: 1, demonstrated: 2 }

export function matchCredit(policy: Policy, status: MatchStatus, strength?: EvidenceStrength): number {
  if (status === 'missing') return 0
  if (status === 'ambiguous') return policy.statusCredit.ambiguous * policy.strengthFactor.mentioned
  return policy.statusCredit[status] * policy.strengthFactor[strength ?? 'mentioned']
}

function compareSupport(left: Match, right: Match, policy: Policy): number {
  return matchCredit(policy, left.status, left.strength) - matchCredit(policy, right.status, right.strength)
    || STATUS_RANK[left.status] - STATUS_RANK[right.status]
    || STRENGTH_RANK[left.strength ?? 'mentioned'] - STRENGTH_RANK[right.strength ?? 'mentioned']
    || compareIds(right.records[0]?.unit.id ?? '', left.records[0]?.unit.id ?? '')
}

function best(candidates: readonly Match[], policy: Policy): Match | undefined {
  let winner: Match | undefined
  for (const candidate of candidates) {
    if (!winner || compareSupport(candidate, winner, policy) > 0) winner = candidate
  }
  return winner
}

function supports({ record, polarity: state, clause }: Signal): boolean {
  return state === 'affirmative' && !record.stuffed && record.source === 'resume-claim'
    && (record.unit.kind === 'education-entry' || CLAIM_CONTEXT.test(clause))
}

function conflict(signals: readonly Signal[], hasPositiveClaim: boolean): Match | undefined {
  if (!hasPositiveClaim || !signals.some((signal) => signal.polarity === 'negative')) return
  const records = signals.filter((signal) => signal.polarity === 'negative' || supports(signal)).map((signal) => signal.record)
  return { status: 'ambiguous', records, rationale: 'The cited resume inputs contain conflicting statements. Resolve the discrepancy before relying on a match.' }
}

function evaluateSkill(skillId: string, index: EvidenceIndex, policy: Policy, budget: WorkBudget): Match {
  const signals = index.skills.get(skillId) ?? []
  budget.use(signals.length + 1)
  const disputed = conflict(signals, signals.some(supports))
  if (disputed) return disputed
  const candidates: Match[] = signals.map((signal) => {
    const { record } = signal
    if (supports(signal)) {
      return { status: 'confirmed', records: [record], strength: 'demonstrated', skillId,
        rationale: `Affirmative ${quote(record)} supports this qualification.` }
    }
    if (signal.polarity !== 'affirmative' || record.stuffed) {
      return { status: 'ambiguous', records: [record], skillId,
        rationale: `The cited ${quote(record)} is negated, qualified, or keyword-stuffed.` }
    }
    return { status: 'related', records: [record], skillId, strength: record.unit.kind === 'skill-entry' ? 'listed' : 'mentioned',
      rationale: `The cited ${quote(record)} does not demonstrate use.` }
  })
  if (candidates.some((candidate) => candidate.status === 'confirmed')) return best(candidates.filter((candidate) => candidate.status === 'confirmed'), policy)!
  const related = RELATED_SKILLS.get(skillId) ?? []
  // A negative exact statement is not resolved by an adjacent technology.
  if (!signals.some((signal) => signal.polarity === 'negative')) {
    for (const adjacent of related) {
      const adjacentSignals = index.skills.get(adjacent) ?? []
      budget.use(adjacentSignals.length + 1)
      if (adjacentSignals.some((signal) => signal.polarity === 'negative')) continue
      for (const signal of adjacentSignals) {
        if (!supports(signal)) continue
        candidates.push({ status: 'related', records: [signal.record], strength: 'demonstrated', skillId: adjacent,
          rationale: `The cited ${quote(signal.record)} demonstrates ${skillById(adjacent)?.name}, an adjacent skill to review.` })
      }
    }
  }
  return best(candidates, policy) ?? { status: 'missing', records: [], rationale: 'No affirmative evidence supports the requested skill.' }
}

const RELATED_SKILLS: ReadonlyMap<string, readonly string[]> = new Map(SKILL_ENTRIES.map((skill) =>
  [skill.id, SKILL_ENTRIES.filter((candidate) => candidate.id !== skill.id && candidate.category === skill.category)
    .map((candidate) => candidate.id).slice(0, 12)]))

function evaluateDuration(minimumMonths: number, skillId: string | undefined, index: EvidenceIndex, now: { year: number; month: number }, budget: WorkBudget): Match {
  const signals = skillId ? index.skills.get(skillId) ?? [] : []
  budget.use(signals.length + index.datedClaims.length + 1)
  const disputed = conflict(signals, signals.some(supports))
  if (disputed) return disputed
  const records = skillId ? [...new Set(signals.filter(supports).map((signal) => signal.record))]
    .filter((record) => record.unit.dates && ['bullet', 'project-bullet'].includes(record.unit.kind)) : index.datedClaims
  const dated = records.filter(({ unit }) => totalMonthsMerged([unit.dates!], now) > 0)
  const months = totalMonthsMerged(dated.map(({ unit }) => unit.dates!), now)
  if (!months) return { status: 'missing', records: [], rationale: 'No valid dates are attached to affirmative evidence of this qualification.' }
  return { status: months >= minimumMonths ? 'confirmed' : 'related', records: dated, strength: 'demonstrated', skillId,
    rationale: `The cited resume claims cover about ${Math.round(months / 12)} year(s) (${months} months), with overlapping periods counted once. The posting asks for ${minimumMonths} months.` }
}

function evaluateEducation(level: number, field: string | undefined, index: EvidenceIndex, policy: Policy, budget: WorkBudget): Match {
  budget.use(index.degrees.length + 1)
  const applicable = index.degrees.filter((signal) => !field || signal.field === field)
  const disputed = conflict(applicable.filter((signal) => signal.level >= level), applicable.some((signal) => signal.level >= level && supports(signal)))
  if (disputed) return disputed
  const candidates: Match[] = []
  for (const signal of applicable) {
    if (supports(signal)) {
      candidates.push({ status: signal.level >= level ? 'confirmed' : 'related', records: [signal.record],
        strength: 'demonstrated', rationale: `The cited ${quote(signal.record)} names ${degreeName(signal.level)}.` })
    } else if (signal.polarity !== 'negative') {
      candidates.push({ status: 'ambiguous', records: [signal.record], strength: 'mentioned',
        rationale: `The cited ${quote(signal.record)} leaves completion unestablished.` })
    }
  }
  return best(candidates, policy) ?? { status: 'missing', records: [], rationale: 'No affirmative education evidence supports the required qualification.' }
}

export function matchRequirement(requirement: Requirement, index: EvidenceIndex, policy: Policy, now: { year: number; month: number }, budget: WorkBudget): RequirementMatch {
  function evaluate(value: Qualification): Match {
    budget.use(1)
    switch (value.type) {
      case 'unsupported':
        return { status: 'ambiguous', records: [], rationale: 'Review this posting phrase manually. Its qualification semantics are outside the supported grammar.' }
      case 'skill':
        return value.minimumMonths === undefined ? evaluateSkill(value.skillId, index, policy, budget)
          : evaluateDuration(value.minimumMonths, value.skillId, index, now, budget)
      case 'experience':
        return evaluateDuration(value.minimumMonths, undefined, index, now, budget)
      case 'education':
        return evaluateEducation(value.level, value.field, index, policy, budget)
      case 'or': {
        const selected = best(value.children.map(evaluate), policy)!
        return { ...selected, rationale: `OR alternatives assessed independently. ${selected.rationale}` }
      }
      case 'and': {
        const children = value.children.map(evaluate)
        const weakest = children.reduce((first, candidate) => STATUS_RANK[candidate.status] < STATUS_RANK[first.status]
          || (candidate.status === first.status && matchCredit(policy, candidate.status, candidate.strength) < matchCredit(policy, first.status, first.strength)) ? candidate : first)
        return { status: weakest.status, strength: weakest.strength,
          records: children.flatMap((child) => child.records),
          rationale: `AND requires each component. ${children.map((child) => `${child.status}: ${child.rationale}`).join(' ')}` }
      }
    }
  }
  const match = evaluate(requirement.qualification)
  const records = [...new Set(match.records)].sort((a, b) => compareIds(a.unit.id, b.unit.id))
  budget.use(records.length)
  return { requirementId: requirement.id, status: match.status, evidenceIds: records.map((record) => record.unit.id),
    evidenceSupport: records.map((record) => ({ id: record.unit.id, source: record.source })),
    evidenceStrength: match.strength, skillId: match.skillId, rationale: match.rationale }
}
