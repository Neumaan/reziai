/** Evidence indexing and deterministic evaluation of supported qualifications. */
import type {
  EvidenceStrength, EvidenceSupport, EvidenceUnit, MatchStatus, Qualification, Requirement, RequirementMatch, ScoringProfile,
} from './types.ts'
import { findSkillMentions, isTechnicalTerm, SKILL_ENTRIES, skillById } from './taxonomy.ts'
import { normalizeKey } from './unicode.ts'
import { degreeMention, degreeName } from './degrees.ts'
import { hasFutureOrOngoingDate, totalMonthsMerged } from './dates.ts'
import type { WorkBudget } from './bounds.ts'

type Policy = ScoringProfile['match']
type Polarity = 'affirmative' | 'negative' | 'qualified'
type EvidenceRecord = { readonly unit: EvidenceUnit; readonly source: EvidenceSupport; readonly stuffed: boolean }
type Signal = { readonly record: EvidenceRecord; readonly polarity: Polarity; readonly demonstrated: boolean; readonly clause: string }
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

const NEGATION = /\b(?:no|not|never|without|neither|lacks?|lacking|none|didn't|don't|doesn't|haven't|hasn't|cannot|can't|rather than|instead of)\b/
const QUALIFICATION = /\b(?:limited|basic|beginner|familiar with|exposure to|aware of|learning|currently enrolled|in progress|pursuing|candidate for|expected|anticipated|projected|scheduled|forthcoming|prospective|plan(?:s|ned|ning)? to|a plan to|a proposal to|intend(?:s|ed)? to|asked (?:us|me) to|requested (?:us|me) to|wanted (?:us|me) to|would (?:use|build|implement)|will (?:complete|earn|graduate|be (?:completed|awarded|conferred|granted)))\b/
const AFTER_NEGATION = /^(?:\s*[:–—-]\s*|\s+(?:(?:i |we )?(?:have |had |was |were |is |are |am |do |did |has )?)(?:no\b|not\b(?! only\b)|never\b|none\b))/
const AFTER_QUALIFICATION = /^(?:\s*[:–—-]\s*|\s+)(?:(?:experience|proficiency|knowledge)\s+)?(?:is |was )?(?:in progress|pending|expected|incomplete|unfinished|candidate|coursework only|limited|basic|reading only)\b/
const ACTION = /^(?:(?:also|then|recently|successfully|previously|directly|personally|have|had)\s+)*(?:built|designed|used|ran|developed|deployed|implemented|improved|created|configured|worked|managed|led|tested|maintained|shipped|automated|operated|wrote|analyzed|debugged|migrated|supported|applied|demonstrated|collaborated|contributed|completed|earned|graduated|received)\b/
const ROLE = /^(?:(?:concurrent|senior|junior|lead|staff|principal|freelance|part-time)\s+)*(?:\S+\s+){0,2}(?:engineer|developer|consultant|analyst|designer|manager|administrator)\b(?!\s+(?:job|application|candidate|opening|vacancy)\b)/
const COORDINATED = new RegExp(
  String.raw`(?:,|\band\b|\bthen\b|\s+-\s+)\s*(?=(?:(?:i|we|he|she|they|my|our|the|another)\b|(?:[\p{L}']+\s+){0,4}${ACTION.source.slice(1)}|(?:[\p{L}'./+-]+\s+){1,4}(?:is|are|was|were|has|have|had)\b))`, 'u',
)
const CLAUSE_BOUNDARY = /[;!?\r\n]+|(?<!\b[a-z])\.(?=\s|$)|\b(?:but|however|whereas|although|though|instead(?!\s+of\b)|because|unless|until|whenever|wherever)\b|\b(?:while|when|where|before|after)\b(?!\s+(?:using|building|writing|developing|implementing|configuring|maintaining|operating|deploying|testing|running|designing|migrating|analyzing|debugging|shipping|creating|working)\b)|\bsince\b(?=\s+(?:i|we|he|she|they|my|our|the|a|an|his|her|their|another)\b)/
const CONTRASTIVE_NEGATION = /,\s*(?=(?:not|never|nor)\b(?!\s+only\b))|(?:,\s*)?(?=\b(?:without|rather than|instead of)\b)|\(\s*(?=(?:not|never)\b(?!\s+only\b))/
const RESUME_DENIAL = /^(?:(?:no|not|never|without|didn't|don't|haven't|rather than|instead of)\b|(?:did|do|have|had)\s+(?:not|never)\b)/
const NOMINATIVE_TOPIC = /^(.{1,48}?)(?=\s*(?:[:-]|\s+(?:is|was|were|has|had)\b))/
const RELATIVE = /\b(?:who|whose|whom|which|where|that)\b/
const ATTACHED_ACTION = /\b(?:with|alongside|for|by|under|supporting|mentoring|leading|helping|assisting|managing|supervising|managed|supervised|led|directed|oversaw|mentored|trained|guided|coached|supported|assisted|helped|coordinated)\s+(?:[\p{L}']+\s+){1,6}(?:using|building|writing|developing|implementing|configuring|maintaining|operating|learning|studying|working)\b/u
const OBJECT_INFINITIVE = /\b(?:led|lead|leading|asked|told|mentored|trained|guided|helped|enabled|allowed|encouraged|directed|hired|instructed|persuaded|required|requiring|wanted|expected|needed|forced|advised|coached|empowered|invited)\s+(?:[\p{L}']+\s+){1,5}to\s+(?:use|build|write|develop|implement|configure|maintain|operate|adopt|learn|run|deploy|master|study)\b/u
const INCOMPLETE_DEGREE = /\b(?:coursework|courses?|study|studies|studied|studying|student|attending|attended|all but dissertation|abd|program|enrolled|pursuing|expected|anticipated|projected|scheduled|forthcoming|prospective|pending|incomplete|unfinished|dropped out|withdrew|withdrawal|toward|towards|prerequisites?|equivalent|training|accepted|admitted|transferred|candidate|ongoing|in progress|graduating|class of)\b|\bto be (?:conferred|awarded|completed|granted)\b/
const AWARD = /^(?:(?:successfully|recently|have|had)\s+)*(?:earned|received|have|hold|holds|obtained|completed|conferred|was awarded|graduated with)\s+(?:(?:a|an|the|my)\s+)?/
const FIRST_PERSON = /^(?:(?:i|we)\s+|(?:[\p{L}']+\s+){1,5}and i\s+)/u
const SUBORDINATE_PARTICIPLE = /\b(?:while|when|before|after)\s+(?:using|building|writing|developing|implementing|configuring|maintaining|operating|deploying|testing|running|designing|migrating|analyzing|debugging|shipping|creating|working)\b/

type Scope = { readonly clause: string; readonly candidate: boolean; readonly body: string; readonly inheritedDenial: boolean; readonly predicate?: string }

/**
 * Carry the grammatical subject across coordinated or verbless continuations.
 * A resume-style action at the start can omit its subject. An explicit first
 * person can restore it after a third-party or unrecognized subject.
 */
function scopes(text: string): Scope[] {
  const normalized = normalizeKey(text.replace(/[\r\n]+/g, ';'))
  const result: Scope[] = []
  let candidate = true
  for (const sentence of normalized.split(CLAUSE_BOUNDARY)) {
    let inheritedDenial = false
    for (const clause of sentence.split(COORDINATED)) {
      const subclauses = clause.split(CONTRASTIVE_NEGATION)
      for (let index = 0; index < subclauses.length; index++) {
        const contrastive = index > 0
        const clean = subclauses[index].trim().replace(/^[-•]\s*/, '')
        if (!clean) continue
        if (contrastive) {
          result.push({ clause: clean, candidate, body: clean, inheritedDenial: false, predicate: undefined })
          continue
        }
        const first = FIRST_PERSON.exec(clean)
        const body = first ? clean.slice(first[0].length) : clean
        const subParticiple = SUBORDINATE_PARTICIPLE.test(body)
        const action = ACTION.exec(body)
        const explicitOther = /^(?:he|she|they|my|our|the|a|an|his|her|their|another)\b/.test(body)
        const role = !explicitOther && ROLE.test(body) && (
          /^(?:(?:concurrent|senior|junior|lead|staff|principal|freelance|part-time|software|data|backend|frontend|cloud|systems|platform|product)\s+)*(?:engineer|developer|consultant|analyst|designer|manager|administrator)\b/.test(body)
          || findSkillMentions(body).some((hit) => /^(?:(?:concurrent|senior|junior|lead|staff|principal|freelance|part-time)\s+)*$/.test(body.slice(0, hit.start)))
        )
        const topic = NOMINATIVE_TOPIC.exec(body)?.[1]
        const selfDenial = RESUME_DENIAL.test(body) || (!!topic && isTechnicalTerm(topic.trim()) && NEGATION.test(body))
        if (first) {
          candidate = true
          inheritedDenial = false
        } else if (!subParticiple && (explicitOther || (!action && !role && !selfDenial && degreeMention(body)?.start !== 0))) {
          candidate = false
        }
        result.push({ clause: clean, candidate, body, inheritedDenial, predicate: action?.[0] ?? (role || subParticiple ? '' : undefined) })
        if (RELATIVE.test(body)) candidate = false
        inheritedDenial ||= selfDenial
      }
    }
  }
  return result
}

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

export function prepareEvidence(
  units: readonly EvidenceUnit[],
  policy: Policy,
  budget: WorkBudget,
  now?: { readonly year: number; readonly month: number },
): EvidenceIndex {
  const skills = new Map<string, Signal[]>()
  const degrees: DegreeSignal[] = []
  const datedClaims: EvidenceRecord[] = []
  const stuffedIds = new Set<string>()
  for (const unit of units) {
    budget.use(4 * unit.text.length + 1)
    const clauses = scopes(unit.text)
    const occurrences = clauses.map((scope) => {
      budget.use(scope.clause.length + 1)
      return { ...scope, hits: findSkillMentions(scope.clause) }
    })
    const stuffed = new Set(occurrences.flatMap(({ hits }) => hits.map((hit) => hit.skillId))).size >= policy.stuffingUnitSkillThreshold
    const record = { unit, source: source(unit), stuffed }
    if (stuffed) stuffedIds.add(unit.id)
    const professional = unit.kind === 'bullet' || unit.kind === 'project-bullet'
    if (record.source === 'resume-claim' && unit.dates && professional && !stuffed
      && clauses.some(({ candidate, predicate, body, inheritedDenial }) => candidate && predicate !== undefined && !inheritedDenial && !NEGATION.test(body)
        && !QUALIFICATION.test(body) && !/^completed\s+(?:coursework|courses?|training)\b/.test(body))) {
      datedClaims.push(record)
    }
    for (const { clause, candidate, body, predicate, inheritedDenial, hits } of occurrences) {
      let rawClause = clause
      while (rawClause.length > 0 && '.!?'.includes(rawClause[rawClause.length - 1])) rawClause = rawClause.slice(0, -1)
      const unadorned = rawClause.split(/\s*[,|]\s*|\s+\/\s+/)
        .every(isTechnicalTerm)
      const bodyStart = clause.length - body.length
      for (const hit of hits) {
        budget.use(clause.length + 1)
        const signals = skills.get(hit.skillId) ?? []
        const precedesPredicate = predicate !== undefined && hit.start < bodyStart + predicate.length
        const prefix = clause.slice(0, hit.start)
        const relative = RELATIVE.test(prefix) || ATTACHED_ACTION.test(prefix) || OBJECT_INFINITIVE.test(prefix)
        const state = (candidate || unadorned) && !relative ? inheritedDenial ? 'negative' : polarity(clause, hit.start, hit.end) : 'qualified'
        const demonstrated = professional && candidate && predicate !== undefined && !precedesPredicate
        signals.push({ record, clause, polarity: state, demonstrated })
        skills.set(hit.skillId, signals)
      }
      if (unit.kind !== 'education-entry' && !professional && unit.kind !== 'confirmed-fact') continue
      const degree = degreeMention(body)
      if (!degree) continue
      const before = body.slice(0, degree.start)
      const after = body.slice(degree.end)
      const award = AWARD.exec(body)
      const suppliedCredential = unit.kind === 'education-entry' && !before.trim() && !ACTION.test(after.trim())
      const explicitCompletion = !!award && award[0].length === degree.start
      const futureUnitDate = now !== undefined && unit.dates !== undefined && (
        Boolean(unit.dates.present)
        || (unit.dates.endYear !== undefined && (unit.dates.endYear > now.year || (unit.dates.endYear === now.year && (unit.dates.endMonth ?? (explicitCompletion ? 1 : 12)) > now.month)))
        || (unit.dates.startYear !== undefined && unit.dates.endYear === undefined && (unit.dates.startYear > now.year || (unit.dates.startYear === now.year && (unit.dates.startMonth ?? 12) > now.month)))
      )
      const futureTextDate = now !== undefined && hasFutureOrOngoingDate(body, now, explicitCompletion)
      const completed = (suppliedCredential || explicitCompletion) && !INCOMPLETE_DEGREE.test(body)
        && !QUALIFICATION.test(body) && !/\b(?:will|would|could|might|hope|hopes|hoping|plan|plans|planned|planning|pending|expect|expects|expecting)\b/.test(body)
        && !futureUnitDate && !futureTextDate
      const state = !candidate || RELATIVE.test(before) ? 'qualified'
        : polarity(body, degree.start, degree.end) === 'negative' || NEGATION.test(after) ? 'negative'
        : completed ? 'affirmative' : 'qualified'
      const field = after.trim().replace(/^(?:degree|diploma)\b\s*/, '')
        .replace(/^(?:in|of)\s+/, '')
        .replace(/\s+(?:in\s+)?(?:(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+)?\d{4}\b.*$/, '')
        .split(/[,|()]|\b(?:and|or|from|at|with|will|was|is|completed|earned|conferred|expected|to)\b/)[0]
        .trim().replace(/[.!?]+$/, '')
      degrees.push({ record, clause, level: degree.level, field, polarity: state, demonstrated: completed })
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

function supports({ record, polarity: state, demonstrated }: Signal): boolean {
  return state === 'affirmative' && demonstrated && !record.stuffed && record.source === 'resume-claim'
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
  budget.sort(dated.length)
  const months = totalMonthsMerged(dated.map(({ unit }) => unit.dates!), now)
  if (!months) return { status: 'missing', records: [], rationale: 'No valid dates are attached to affirmative evidence of this qualification.' }
  return { status: months >= minimumMonths ? 'confirmed' : 'related', records: dated, strength: 'demonstrated', skillId,
    rationale: `The cited resume claims cover about ${Math.round(months / 12)} year(s) (${months} months), with overlapping periods counted once. The posting asks for ${minimumMonths} months.` }
}

function evaluateEducation(level: number, field: string | undefined, index: EvidenceIndex, policy: Policy, budget: WorkBudget): Match {
  budget.use(index.degrees.length + 1)
  const applicable = index.degrees.filter((signal) => !field || signal.field === field)
  const denials = new Map<string, DegreeSignal[]>()
  const key = (level: number, field = '') => `${level}:${field}`
  for (const signal of index.degrees) {
    if (signal.polarity === 'negative') {
      const identity = key(signal.level, signal.field)
      const group = denials.get(identity) ?? []
      group.push(signal)
      denials.set(identity, group)
    }
  }
  const contradictory = new Set<DegreeSignal>()
  const usedDenials = new Set<readonly DegreeSignal[]>()
  for (const credential of applicable) {
    if (credential.level < level || !supports(credential)) continue
    const general = denials.get(key(credential.level))
    const specific = credential.field && denials.get(key(credential.level, credential.field))
    if (general) usedDenials.add(general)
    if (specific) usedDenials.add(specific)
    if (general || specific) contradictory.add(credential)
  }
  for (const related of usedDenials) for (const signal of related) contradictory.add(signal)
  const disputed = conflict([...contradictory], contradictory.size > 0)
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
  budget.sort(match.records.length)
  const records = [...new Set(match.records)].sort((a, b) => compareIds(a.unit.id, b.unit.id))
  budget.use(records.length)
  return { requirementId: requirement.id, status: match.status, evidenceIds: records.map((record) => record.unit.id),
    evidenceSupport: records.map((record) => ({ id: record.unit.id, source: record.source })),
    evidenceStrength: match.strength, skillId: match.skillId, rationale: match.rationale }
}
