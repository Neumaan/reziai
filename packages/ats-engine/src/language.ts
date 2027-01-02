/** Conservative English block eligibility for the experimental profile. */

import { classifyChar, normalizeKey, scriptProfile, tokenize } from './unicode.ts'
import { parseDateRange } from './dates.ts'
import type { WorkBudget } from './bounds.ts'

export type LanguageVerdict = {
  /** 'en' when confidently English; else a script family label or 'unknown'. */
  readonly language: string
  /** 0–1 deterministic confidence = coverage ratio for Latin text, script share for non-Latin scripts. */
  readonly confidence: number
  readonly verdict: 'supported' | 'unsupported' | 'inconclusive'
}

/**
 * Compact deterministic English marker set. Chosen for high frequency in
 * resumes and low overlap with other Latin-script languages; the detector's
 * job is not fine language identification, it is the coverage decision.
 */
const ENGLISH_MARKERS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'by', 'for', 'from', 'had', 'has', 'have', 'he',
  'in', 'is', 'it', 'of', 'on', 'or', 'our', 'she', 'that', 'the', 'their', 'they', 'this', 'to',
  'was', 'we', 'were', 'will', 'with', 'you', 'your', 'team', 'teams', 'work', 'worked', 'working',
  'led', 'lead', 'leading', 'managed', 'managing', 'built', 'build', 'building', 'designed',
  'design', 'developed', 'developing', 'develop', 'experience', 'experienced', 'years', 'year',
  'skills', 'skill', 'proficient', 'including', 'included', 'include', 'includes', 'across',
  'using', 'used', 'use', 'new', 'digital', 'accessible', 'experiences', 'more', 'most', 'other', 'others', 'where', 'when',
  'while', 'who', 'what', 'which', 'how', 'all', 'any', 'each', 'than', 'then', 'them', 'its',
  'about', 'into', 'over', 'under', 'after', 'before', 'during', 'within', 'without', 'between',
  'senior', 'junior', 'engineer', 'engineering', 'manager', 'management', 'project', 'projects',
  'product', 'products', 'business', 'company', 'school', 'university', 'college', 'bachelor',
  'master', 'degree', 'certification', 'certified', 'present', 'current', 'currently', 'role',
  'position', 'responsible', 'responsibilities', 'achieved', 'improved', 'increased', 'reduced',
  'result', 'results', 'performance', 'quality', 'customer', 'customers', 'client', 'clients',
  'data', 'analysis', 'analytics', 'research', 'development', 'environment', 'environments',
  'application', 'applications', 'system', 'systems', 'process', 'processes', 'support',
  'supported', 'supporting', 'collaboration', 'collaborated', 'partner', 'partners', 'delivered',
  'delivery', 'launch', 'launched', 'shipped', 'shipping', 'grew', 'growth', 'helped', 'helping',
  'requirements', 'required', 'preferred', 'qualifications', 'nice', 'welcome', 'excited', 'must',
  'designer', 'diploma', 'maintain', 'stakeholder', 'expectations', 'training', 'offer', 'employees',
  'communication', 'strong', 'stuff', 'concurrent', 'consultant', 'expert', 'did', 'things', 'computer', 'science', 'state', 'serving', 'requests', 'daily', 'colleague', 'coworker', 'teammate', 'wanted', 'coursework', 'toward', 'completed', 'earned', 'conferred', 'awarded', 'may', 'expected', 'dropped', 'graduated', 'hold', 'deployed', 'configured', 'review', 'reviews', 'authorized', 'citizen', 'looking', 'tools', 'tests', 'interviews', 'responses',
  'also', 'but', 'not', 'no', 'nor', 'so', 'if', 'because', 'however', 'through', 'throughout',
])

// A compact set of contrasting function words helps detect a language switch
// in the middle of a Latin-script sentence. It is deliberately an abstention
// signal and does not classify the language or exempt a token by itself.
const CONTRAST_WORDS = new Set(['con', 'los', 'las', 'del', 'para', 'por', 'y', 'también', 'pero',
  'avec', 'dans', 'pour', 'et', 'les', 'des', 'und', 'für', 'mit', 'das', 'dem', 'oder', 'nicht'])
const MONTH_YEAR = /^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{4}$/
const INCIDENTAL = /^(?:[\p{N} ./+():-]+|[^\s@]+@[^\s@]+|(?:https?:\/\/|www\.)[^\s]+)$/iu
const HEADER_ENTITY = /^[\p{Lu}][\p{L}\p{M}'’‘ʼ\p{Pd}.]*(?:\s+(?:[\p{Lu}][\p{L}\p{M}'’‘ʼ\p{Pd}.]*|&)){0,2}$/u

function supported(confidence = 1): LanguageVerdict {
  return { language: 'en', confidence, verdict: 'supported' }
}

function stripTrailingSentencePunct(value: string): string {
  let end = value.length
  while (end > 0 && '.!?'.includes(value[end - 1])) end -= 1
  return value.slice(0, end)
}

/**
 * Deterministic single-pass O(n) clause splitter. Avoids backtracking regexes
 * on long whitespace or punctuation runs while handling pipes, spaced slashes,
 * dashes, semicolons, exclamation/question marks, and sentence periods.
 */
export function splitClauses(raw: string): string[] {
  const s = raw.normalize('NFKC').replace(/\s+/g, ' ').trim()
  if (!s) return []
  const clauses: string[] = []
  let start = 0
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === ';' || ch === '；' || ch === '|' || ch === '—') {
      clauses.push(s.slice(start, i))
      start = i + 1
      continue
    }
    if (ch === '!' || ch === '?' || ch === '！' || ch === '？') {
      clauses.push(s.slice(start, i))
      while (i + 1 < s.length && '!?！？'.includes(s[i + 1])) i += 1
      start = i + 1
      continue
    }
    if ((ch === '–' || ch === '-' || ch === '/') && i > 0 && s[i - 1] === ' ' && i + 1 < s.length && s[i + 1] === ' ') {
      clauses.push(s.slice(start, i - 1))
      start = i + 2
      i += 1
      continue
    }
    if (ch === '/' && i >= 3 && i + 3 < s.length && /\p{L}{3}/u.test(s.slice(i - 3, i)) && /\p{L}{3}/u.test(s.slice(i + 1, i + 4))) {
      let wordStart = i - 1
      while (wordStart >= 0 && s[wordStart] !== ' ' && i - wordStart <= 48) wordStart -= 1
      const token = s.slice(wordStart + 1, i)
      if (!/[@:]|\b(?:https?|www)\b/i.test(token)) {
        clauses.push(s.slice(start, i))
        start = i + 1
        continue
      }
    }
    if (ch === '–' && i > 0 && i + 1 < s.length && /\p{L}/u.test(s[i - 1]) && /\p{L}/u.test(s[i + 1])) {
      clauses.push(s.slice(start, i))
      start = i + 1
      continue
    }
    if (ch === '.' && i + 2 < s.length && s[i + 1] === ' ' && /\p{L}/u.test(s[i + 2])) {
      let wordStart = i - 1
      while (wordStart >= 0 && s[wordStart] !== ' ' && i - wordStart <= 48) wordStart -= 1
      const token = s.slice(wordStart + 1, i)
      const isAbbreviation = /^(?:[A-Za-z](?:\.[A-Za-z])*|[Pp]h\.?[Dd]|[Ss]t|[Dd]r|[Mm]rs?|[Jj]r|[Ss]r)$/.test(token)
      const isDomainLike = /[@/]|\b(?:https?|www)\b/i.test(token)
      if (!isAbbreviation && !isDomainLike) {
        clauses.push(s.slice(start, i))
        start = i + 2
        i += 1
      }
    }
  }
  if (start <= s.length) clauses.push(s.slice(start))
  return clauses.map((part) => part.trim()).filter(Boolean)
}

export type LanguagePolicy = Readonly<{
  minBlockTokens: number
  englishMinRatio: number
  inconclusiveBand: readonly [number, number]
  incidentalNonLatinMax: number
}>

/**
 * Assess one text block. `exemptChecker` receives normalized tokens and
 * reports technical-term hits (taxonomy membership) — the approved
 * exemption for "technical words".
 */
export function assessBlockLanguage(
  text: string,
  options: LanguagePolicy,
  exemptChecker: (normalized: string) => boolean = () => false,
  budget?: WorkBudget,
  allowHeaderEntity = false,
): LanguageVerdict {
  budget?.use(text.length * 2 + 1)
  const normalized = normalizeKey(text)
  if (!normalized || INCIDENTAL.test(normalized) || MONTH_YEAR.test(normalized)) return supported()
  const scripts = scriptProfile(normalized)
  let nonLatinLetters = 0
  let topFamily = 'other'
  let topCount = 0
  for (const [family, count] of scripts.scripts) {
    if (family === 'latin') continue
    nonLatinLetters += count
    if (count > topCount) { topCount = count; topFamily = family }
  }

  if (nonLatinLetters > options.incidentalNonLatinMax) {
    return { language: topFamily, confidence: nonLatinLetters / (scripts.letters || 1), verdict: 'unsupported' }
  }
  const contactParts = normalized.split(/\s*\|\s*/)
  if (contactParts.length === 2 && /@/.test(contactParts[0]) && INCIDENTAL.test(contactParts[0])
    && /^[\p{L} .'-]{1,48},\s*[a-z]{2,3}$/u.test(contactParts[1])) return supported()
  // Exact registered terms may contain punctuation. Check each list term
  // as a whole before splitting clauses or tokenizing prose.
  const terms = stripTrailingSentencePunct(normalized).split(/\s*[,|]\s*|\s+\/\s+/)
  if (terms.every((part) => part && exemptChecker(part))) return supported()

  const clauses = splitClauses(text)
  if (clauses.length > 1) {
    const pipeHeaderWithDates = allowHeaderEntity && text.includes('|')
      && text.split(/\s*\|\s*/).some((part) => !('reason' in parseDateRange(part.trim())))
    const verdicts = clauses.map((clause) => ({ clause, verdict: assessBlockLanguage(clause, options, exemptChecker, budget, false) }))
    const hasSupported = verdicts.some(({ verdict }) => verdict.verdict === 'supported')
    for (const { clause, verdict } of verdicts) {
      if (verdict.verdict === 'supported') continue
      if (pipeHeaderWithDates && hasSupported && HEADER_ENTITY.test(clause)
        && !clause.toLowerCase().split(/\s+/).some((word) => CONTRAST_WORDS.has(word))) {
        continue
      }
      return verdict
    }
    return supported()
  }

  // Commas also delimit non-prose fragments. Three word-like tokens, a contrast
  // word, or two non-technical non-English words require independent coverage.
  if (normalized.includes(',')) {
    for (const fragment of normalized.split(',')) {
      budget?.use(fragment.length + 1)
      const words = tokenize(fragment).filter((token) => token.isWordLike && /\p{L}/u.test(token.text))
      const nonTech = words.filter((word) => !exemptChecker(word.text))
      if (words.length < 3 && !words.some((word) => CONTRAST_WORDS.has(word.text))) {
        if (nonTech.length === 2 && !nonTech.some((word) => ENGLISH_MARKERS.has(word.text))) {
          return { language: 'unknown', confidence: 0, verdict: 'inconclusive' }
        }
        continue
      }
      const verdict = assessBlockLanguage(fragment, options, exemptChecker, budget)
      if (verdict.verdict !== 'supported') return verdict
    }
  }
  const meaningful = tokenize(normalized).filter((token) => token.isWordLike && /\p{L}/u.test(token.text)
    && !exemptChecker(token.text))
  if (!meaningful.length) {
    return nonLatinLetters === 0 ? supported() : { language: topFamily, confidence: 0, verdict: 'inconclusive' }
  }
  let contrast = 0
  for (const token of meaningful) {
    if (CONTRAST_WORDS.has(token.text)) contrast += 1
    else if (ENGLISH_MARKERS.has(token.text)) contrast = 0
    if (contrast >= 2) return { language: 'unknown', confidence: 0, verdict: 'inconclusive' }
  }
  const englishHits = meaningful.filter((token) => ENGLISH_MARKERS.has(token.text)).length
  const ratio = englishHits / meaningful.length
  const longBlock = meaningful.length >= options.minBlockTokens
  const minimum = longBlock ? options.englishMinRatio : options.inconclusiveBand[1]
  if (englishHits > 0 && ratio >= minimum && (nonLatinLetters === 0 || englishHits >= 2)) return supported(ratio)
  if (ratio >= options.inconclusiveBand[0] || !longBlock) {
    return { language: 'unknown', confidence: ratio, verdict: 'inconclusive' }
  }
  return { language: 'latin-non-english', confidence: 1 - ratio, verdict: 'unsupported' }
}

/** True when a character suggests Arabic/Hebrew script (RTL) concerns. */
export function hasRtlText(text: string): boolean {
  for (const char of text) {
    const family = classifyChar(char)
    if (family === 'arabic' || family === 'hebrew') return true
  }
  return false
}
