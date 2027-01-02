/** Conservative English block eligibility for the experimental profile. */

import { classifyChar, normalizeKey, scriptProfile, tokenize } from './unicode.ts'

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
  'using', 'used', 'use', 'new', 'more', 'most', 'other', 'others', 'where', 'when',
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
  'communication', 'strong', 'stuff', 'concurrent', 'consultant', 'expert', 'excited', 'did', 'things', 'computer', 'science', 'state', 'serving', 'requests', 'daily', 'deployed', 'configured', 'review', 'reviews', 'authorized', 'citizen', 'looking', 'tools', 'tests', 'interviews', 'responses',
  'also', 'but', 'not', 'no', 'nor', 'so', 'if', 'because', 'however', 'through', 'throughout',
])

const INCIDENTAL = /^(?:[\p{N} ./+():-]+|[^\s@]+@[^\s@]+|(?:https?:\/\/|www\.)[^\s]+)$/iu

function supported(confidence = 1): LanguageVerdict {
  return { language: 'en', confidence, verdict: 'supported' }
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
): LanguageVerdict {
  const normalized = normalizeKey(text)
  if (!normalized || INCIDENTAL.test(normalized)) return supported()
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
  const clauses = text.normalize('NFKC').split(/[;；]|[!?]+(?=\s|$)|(?<!\b[A-Za-z])\.(?=\s+\p{L})|\s+[—–]\s+/u)
  if (clauses.length > 1) {
    for (const clause of clauses) {
      const verdict = assessBlockLanguage(clause, options, exemptChecker)
      if (verdict.verdict !== 'supported') return verdict
    }
    return supported()
  }
  // Commas also separate lists and names. Assess only substantial runs
  // independently, then assess the original block for shared context.
  if (normalized.includes(',')) {
    for (const fragment of normalized.split(',')) {
      if (tokenize(fragment).filter((token) => token.isWordLike).length < 5) continue
      const verdict = assessBlockLanguage(fragment, options, exemptChecker)
      if (verdict.verdict !== 'supported') return verdict
    }
  }
  // Full identifiers and exact lists may be incidental. A taxonomy hit in
  // prose never exempts the remaining text.
  if (normalized.split(/\s*[,|/]\s*/).every((part) => part && exemptChecker(part.replace(/[.!?]+$/, '')))) return supported()
  const meaningful = tokenize(normalized).filter((token) => token.isWordLike && /\p{L}/u.test(token.text)
    && !exemptChecker(token.text))
  if (!meaningful.length) {
    return nonLatinLetters === 0 ? supported() : { language: topFamily, confidence: 0, verdict: 'inconclusive' }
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
