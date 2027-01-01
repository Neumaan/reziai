/**
 * Deterministic language detection for the V1.0 English-only scoring profile.
 *
 * Approved behavior (RS-007 Q18, PRD "Scoring language coverage"):
 * - Detect language deterministically at section and block level.
 * - For unsupported or inconclusive substantive content, identify the block
 *   and withhold each affected score — including the overall score.
 * - Apply zero coverage penalty (a coverage limitation is not a deduction).
 * - Proper and company names, technical words, certifications and incidental
 *   phrases are exempt.
 * - Candidate language hints cannot change the score.
 *
 * Method (deterministic, offline, versioned as `script-heuristic.2`):
 * 1. Script classification first: a block whose non-Latin letters exceed the
 *    configured incidental maximum is substantive non-English content and is
 *    NEVER exempted by the short-block rule (independent review finding:
 *    short substantive Chinese blocks must not be classified as English).
 *    1–3 non-Latin letters are treated as incidental (names, identifiers).
 * 2. For Latin blocks: common-English word coverage ratio over word-like
 *    tokens, after removing exempt tokens (taxonomy hits, obvious proper
 *    nouns/acronyms, numbers).
 * 3. Confidence is the ratio itself; a band around the threshold is
 *    "inconclusive" (withhold, zero penalty).
 *
 * Tokenization uses the single fixed regex tokenizer (unicode.ts), so
 * verdicts are identical across execution environments under the same
 * reported tokenizer version.
 */

import { classifyChar, normalizeKey, NON_LATIN_FAMILIES, scriptProfile, tokenize } from './unicode.ts'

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
  'also', 'but', 'not', 'no', 'nor', 'so', 'if', 'because', 'however', 'through', 'throughout',
])

/** Is this token exempt from language coverage (RS-007 Q18 exemptions)? */
function isExemptToken(token: string, exemptChecker: (normalized: string) => boolean): boolean {
  const normalized = normalizeKey(token)
  if (!normalized) return true
  if (/^\d+([.,:/-]\d+)*$/.test(normalized)) return true
  // Acronyms and capitalized proper/company names: no lowercase letters at all
  // (e.g. "AWS", "GmbH", CJK names). The caller also passes taxonomy/technical hits.
  if (/^[^\p{Ll}]+$/u.test(normalized)) return true
  if (exemptChecker(normalized)) return true
  return false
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
  // 1. Script check FIRST: substantive non-Latin content is never exempted by
  //    the short-block rule (independent review finding).
  const profile = scriptProfile(text)
  let nonLatinLetters = 0
  let topFamily = 'other'
  let topCount = 0
  for (const [family, count] of profile.scripts) {
    if (NON_LATIN_FAMILIES.has(family)) {
      nonLatinLetters += count
      if (count > topCount) { topCount = count; topFamily = family }
    }
  }
  if (nonLatinLetters > options.incidentalNonLatinMax) {
    return { language: topFamily, confidence: nonLatinLetters / (profile.letters || 1), verdict: 'unsupported' }
  }
  const tokens = tokenize(normalizeKey(text)).filter((token) => token.isWordLike)
  const meaningful = tokens.filter((token) => !isExemptToken(token.text, exemptChecker))
  if (meaningful.length < options.minBlockTokens) {
    return { language: 'en', confidence: 1, verdict: 'supported' }
  }
  let englishHits = 0
  for (const token of meaningful) {
    if (ENGLISH_MARKERS.has(token.text)) englishHits += 1
  }
  const ratio = englishHits / meaningful.length
  if (ratio >= options.englishMinRatio) {
    return { language: 'en', confidence: ratio, verdict: 'supported' }
  }
  if (ratio >= options.inconclusiveBand[0]) {
    return { language: 'unknown', confidence: ratio, verdict: 'inconclusive' }
  }
  // Confidently not English but Latin script (Spanish/French/German/...).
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
