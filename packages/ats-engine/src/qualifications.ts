/** Conservative, bounded grammar over recognized posting qualifications. */
import type { Qualification } from './types.ts'
import { degreeRank } from './degrees.ts'
import { findSkillMentions } from './taxonomy.ts'
import { normalizeKey } from './unicode.ts'

const UNSUPPORTED: Qualification = { type: 'unsupported' }
const MAX_DEPTH = 5
const MAX_NODES = 24
const DURATION = /^(\d{1,2})\+?\s*(?:-\s*(\d{1,2})\+?\s*)?years?\s*(?:of\s+|in\s+|with\s+)?\s*/i
const WRAPPER = /^(?:(?:must have|must possess|you must have|minimum of|at least|experience (?:in|with)|proficiency (?:in|with)|proficient in|knowledge of|strong|working knowledge of|looking for|familiarity with)\s+)+/
const SUFFIX = /(?:\s+(?:is |are )?(?:required|essential|preferred|desired|a plus|is a bonus|nice to have))+$/
const TRAILING_EXPERIENCE = /\s+(?:professional |practical |hands-on |development )?experience$/
const SKILL_MODIFIERS = /^(?:practical |hands-on |professional )?(?:(?:experience|skills|proficiency)(?:\s+(?:in|with))?)?$/
const UNSUPPORTED_WORDING = /\b(?:not|no|without|except|unless|excluded|optional|equivalent|and\/or|including|such as)\b|[?:;&]/

function trimWrappers(source: string): string {
  return source.trim().replace(/[.!\s]+$/, '').replace(WRAPPER, '').replace(SUFFIX, '').trim()
}

export function parseQualification(text: string): Qualification {
  const source = trimWrappers(normalizeKey(text).replace(/^[-•▪●*·◦]\s+|^\d+[.)]\s+/, '').replace(/^either\s+/, ''))
  if (!source || UNSUPPORTED_WORDING.test(source) || source.length > 1_024) return UNSUPPORTED
  let nodes = 0
  function parse(raw: string, inherited: number | undefined, depth: number): Qualification {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) return UNSUPPORTED
    let body = trimWrappers(raw)
    let minimum = inherited
    const duration = DURATION.exec(body)
    if (duration) {
      if (inherited !== undefined || +duration[1] < 1 || (duration[2] !== undefined && +duration[2] < +duration[1])) return UNSUPPORTED
      minimum = Number(duration[1]) * 12
      body = body.slice(duration[0].length).trim()
      if (/^(?:professional )?experience$/.test(body)) return { type: 'experience', minimumMonths: minimum }
    }
    const fragments: string[] = []
    const operators = new Set<'and' | 'or'>()
    let balance = 0
    let start = 0
    let wrapped = false
    const aliases = findSkillMentions(body)
    let aliasIndex = 0
    // Scan grammar punctuation, including connectors at the current depth.
    for (const token of body.matchAll(/\(|\)|,\s+(?:and|or)\b|\b(?:and|or)\b|[,/]/g)) {
      const at = token.index
      while (aliasIndex < aliases.length && aliases[aliasIndex].end <= at) aliasIndex++
      const alias = aliases[aliasIndex]
      if (alias && at >= alias.start && at + token[0].length <= alias.end) continue
      if (token[0] === '(') { balance++; continue }
      if (token[0] === ')') {
        balance--
        if (balance < 0) return UNSUPPORTED
        if (balance === 0 && at === body.length - 1 && body[0] === '(' && !fragments.length) wrapped = true
        continue
      }
      if (balance !== 0) continue
      if (token[0] !== ',') operators.add(token[0].endsWith('or') || token[0] === '/' ? 'or' : 'and')
      fragments.push(body.slice(start, at))
      if (fragments.length >= MAX_NODES) return UNSUPPORTED
      start = at + token[0].length
    }
    if (balance !== 0 || operators.size > 1) return UNSUPPORTED
    if (wrapped) return parse(body.slice(1, -1), minimum, depth + 1)
    if (fragments.length) {
      fragments.push(body.slice(start))
      // A separately quantified branch has its own duration. A leading
      // duration with no later local qualifier distributes over the group.
      const localDurations = duration && fragments.slice(1).some((part) => DURATION.test(trimWrappers(part)))
      if (localDurations) fragments[0] = duration[0] + fragments[0]
      const children = fragments.map((part) => parse(part, localDurations ? undefined : minimum, depth + 1))
      if (children.some((part) => part.type === 'unsupported')) return UNSUPPORTED
      return { type: operators.has('and') ? 'and' : 'or', children }
    }
    const withoutExperience = body.replace(TRAILING_EXPERIENCE, '').trim()
    if (withoutExperience !== body && withoutExperience.startsWith('(')) return parse(withoutExperience, minimum, depth + 1)

    const degree = degreeRank(body)
    if (degree !== undefined && minimum === undefined) {
      const parts = body.split(/\s+(?:in|of)\s+/)
      const prefix = parts[0]
      if (parts.length <= 2 && /^(?:(?:high school|graduate|undergraduate|master'?s?|bachelor'?s?|associate'?s?|doctoral|doctorate)(?:\s+(?:degree|diploma))?|ged|ph\.?d\.?|mba|[mb]\.?[sa]\.?c?\.?)$/.test(prefix)) {
        const field = parts[1]
        if (field === undefined || /^[a-z][a-z -]{0,63}$/.test(field)) return { type: 'education', level: degree, field }
      }
      return UNSUPPORTED
    }
    if (aliases.length !== 1) return UNSUPPORTED
    const [hit] = aliases
    if (!SKILL_MODIFIERS.test(body.slice(0, hit.start).trim()) || !SKILL_MODIFIERS.test(body.slice(hit.end).trim())) {
      return UNSUPPORTED
    }
    return { type: 'skill', skillId: hit.skillId, minimumMonths: minimum }
  }
  return parse(source, undefined, 0)
}

/** Identity of grammar-supported requirements only. Commutative groups canonicalize. */
export function qualificationKey(value: Qualification): string {
  switch (value.type) {
    case 'skill': return JSON.stringify(['skill', value.skillId, value.minimumMonths ?? 0])
    case 'education': return JSON.stringify(['education', value.level, value.field ?? ''])
    case 'experience': return JSON.stringify(['experience', value.minimumMonths])
    case 'and':
    case 'or': {
      const children = [...new Set(value.children.map(qualificationKey))].sort()
      return children.length === 1 ? children[0] : JSON.stringify([value.type, children])
    }
    case 'unsupported': return ''
  }
}
