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
 * Method (deterministic, offline, versioned as `script-heuristic.1`):
 * 1. Script classification per block via Unicode ranges (non-Latin scripts
 *    other than incidental amounts → not English).
 * 2. For Latin blocks: common-English word coverage ratio over word-like
 *    tokens, after removing exempt tokens (taxonomy hits, obvious proper
 *    nouns/acronyms, numbers).
 * 3. Confidence is the ratio itself; a band around the threshold is
 *    "inconclusive" (withhold, zero penalty).
 */

import { classifyChar, normalizeKey, scriptProfile, tokenize, type ScriptFamily } from './unicode.ts'

export type LanguageVerdict = {
  /** 'en' when confidently English; else a script family label or 'unknown'. */
  readonly language: string
  /** 0–1 deterministic confidence = coverage ratio for Latin text, 1 for pure non-Latin scripts. */
  readonly confidence: number
  readonly verdict: 'supported' | 'unsupported' | 'inconclusive'
  readonly exemptTokens: readonly string[]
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
  'using', 'used', 'use', 'used', 'new', 'more', 'most', 'other', 'others', 'where', 'when',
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

const LATIN_FAMILY: ScriptFamily = 'latin'

/** Is this token exempt from language coverage (RS-007 Q18 exemptions)? */
function isExemptToken(token: string, exemptChecker: (normalized: string) => boolean): boolean {
  const normalized = normalizeKey(token)
  if (!normalized) return true
  if (/^\d+([.,:/-]\d+)*$/.test(normalized)) return true
  // Acronyms and capitalized proper/company names: no lowercase letters at all
  // (e.g. "AWS", "GmbH") or an initial-capital single word is treated as a
  // candidate proper noun. The caller also passes taxonomy/technical hits.
  if (/^[^\p{Ll}]+$/u.test(normalized)) return true
  if (exemptChecker(normalized)) return true
  return false
}

/**
 * Assess one text block. `exemptChecker` receives normalized tokens and
 * reports technical-term hits (taxonomy membership) — the approved
 * exemption for "technical words".
 */
export function assessBlockLanguage(
  text: string,
  options: { readonly minTokens: number; readonly englishMinRatio: number; readonly inconclusiveBand: readonly [number, number] },
  exemptChecker: (normalized: string) => boolean = () => false,
): LanguageVerdict {
  const tokens = tokenize(normalizeKey(text)).filter((token) => token.isWordLike)
  const meaningful = tokens.filter((token) => !isExemptToken(token.text, exemptChecker))
  if (meaningful.length < options.minTokens) {
    return { language: 'en', confidence: 1, verdict: 'supported', exemptTokens: [] }
  }
  const profile = scriptProfile(text)
  const nonLatin = [...profile.scripts.entries()].filter(([family]) => family !== LATIN_FAMILY && family !== 'whitespace' && family !== 'punctuation' && family !== 'symbols' && family !== 'digits' && family !== 'other')
  if (nonLatin.length > 0) {
    const total = profile.letters || 1
    const nonLatinLetters = nonLatin.reduce((sum, [, count]) => sum + count, 0)
    if (nonLatinLetters / total > 0.1) {
      const [family] = nonLatin.sort((left, right) => right[1] - left[1])[0]
      return { language: family, confidence: nonLatinLetters / total, verdict: 'unsupported', exemptTokens: [] }
    }
  }
  let englishHits = 0
  for (const token of meaningful) {
    if (ENGLISH_MARKERS.has(token.text)) englishHits += 1
  }
  const ratio = englishHits / meaningful.length
  if (ratio >= options.englishMinRatio) {
    return { language: 'en', confidence: ratio, verdict: 'supported', exemptTokens: [] }
  }
  if (ratio >= options.inconclusiveBand[0]) {
    return { language: 'unknown', confidence: ratio, verdict: 'inconclusive', exemptTokens: [] }
  }
  // Confidently not English but Latin script (Spanish/French/German/...).
  return { language: 'latin-non-english', confidence: 1 - ratio, verdict: 'unsupported', exemptTokens: [] }
}

/** True when a character suggests Arabic-script shaping concerns (RTL). */
export function hasRtlText(text: string): boolean {
  for (const char of text) {
    const family = classifyChar(char)
    if (family === 'arabic' || family === 'hebrew') return true
  }
  return false
}

/**
 * Map a block verdict to a scoring-coverage entry. Substantive blocks are
 * decided per the policy; incidental fragments stay supported.
 */
export type BlockCoverage = {
  readonly language: string
  readonly confidence: number
  readonly covered: boolean
}
