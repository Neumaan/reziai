/**
 * Unicode foundations: normalization, script classification, tokenization.
 *
 * Design decisions (see research notes for sources):
 * - Display text is never rewritten. Normalization exists only to build
 *   lookup keys: a matching key is NFKC(casefold) with unified separators,
 *   so `PostgreSQL`, `postgre-sql` and full-width `ＰｏｓｔｇｒｅＳＱＬ` from a
 *   PDF all resolve to the same taxonomy entry.
 * - Script classification uses the Unicode script property ranges needed by
 *   the approved V1.0 multilingual export matrix (Extended Latin, Greek,
 *   Cyrillic, Arabic, Hebrew, Devanagari, Bengali, Thai, Han, Kana, Hangul).
 * - Tokenization prefers Intl.Segmenter when available (UAX #29 word
 *   boundaries) and falls back to a conservative regex so results are stable
 *   across Node and Worker runtimes.
 */

/** Unicode script families the engine distinguishes. */
export type ScriptFamily =
  | 'latin'
  | 'greek'
  | 'cyrillic'
  | 'arabic'
  | 'hebrew'
  | 'devanagari'
  | 'bengali'
  | 'thai'
  | 'han'
  | 'kana'
  | 'hangul'
  | 'digits'
  | 'punctuation'
  | 'symbols'
  | 'whitespace'
  | 'other'

const SCRIPT_RANGES: ReadonlyArray<readonly [number, number, ScriptFamily]> = [
  // Latin: basic + Latin-1 supplement letters + Extended-A/B + fullwidth forms are
  // normalized by NFKC first, so raw ranges suffice for classification.
  [0x41, 0x5a, 'latin'], [0x61, 0x7a, 'latin'], [0xc0, 0x24f, 'latin'], [0x1e00, 0x1eff, 'latin'],
  [0x2c60, 0x2c7f, 'latin'], [0xa720, 0xa7ff, 'latin'],
  [0x370, 0x3ff, 'greek'], [0x1f00, 0x1fff, 'greek'],
  [0x400, 0x4ff, 'cyrillic'], [0x500, 0x52f, 'cyrillic'],
  [0x600, 0x6ff, 'arabic'], [0x750, 0x77f, 'arabic'], [0xfb50, 0xfdff, 'arabic'],
  [0x590, 0x5ff, 'hebrew'],
  [0x900, 0x97f, 'devanagari'],
  [0x980, 0x9ff, 'bengali'],
  [0xe00, 0xe7f, 'thai'],
  [0x4e00, 0x9fff, 'han'], [0x3400, 0x4dbf, 'han'], [0xf900, 0xfaff, 'han'],
  [0x3040, 0x30ff, 'kana'],
  [0x1100, 0x11ff, 'hangul'], [0x3130, 0x318f, 'hangul'], [0xac00, 0xd7af, 'hangul'],
]

export function classifyChar(char: string): ScriptFamily {
  const code = char.codePointAt(0) ?? 0
  if (/\s/.test(char)) return 'whitespace'
  if (code >= 0x30 && code <= 0x39) return 'digits'
  for (const [start, end, family] of SCRIPT_RANGES) {
    if (code >= start && code <= end) return family
  }
  if (char === '_' || (code >= 0x2000 && code <= 0x206f)) return 'punctuation'
  if ((code >= 0x20 && code <= 0x2f) || (code >= 0x3000 && code <= 0x303f)) return 'punctuation'
  if (code >= 0x2190 && code <= 0x2bff) return 'symbols'
  return 'other'
}

/** NFKC normalization for lookup keys only; display text stays untouched. */
export function normalizeKey(text: string): string {
  // toLowerCase without a locale argument is deterministic (Default Case
  // Conversion, no host-locale sensitivity) — see research notes.
  return text.normalize('NFKC').toLowerCase().replace(/[\u2010-\u2015]/g, '-').replace(/\s+/g, ' ').trim()
}

export type ScriptProfile = Readonly<Record<'letters', number>> & { scripts: Map<ScriptFamily, number> }

/** Count scripts over the letters of a text block (digits/punct ignored). */
export function scriptProfile(text: string): ScriptProfile {
  const scripts = new Map<ScriptFamily, number>()
  let letters = 0
  for (const char of text) {
    const family = classifyChar(char)
    if (family === 'whitespace' || family === 'punctuation' || family === 'symbols' || family === 'digits') continue
    letters += 1
    scripts.set(family, (scripts.get(family) ?? 0) + 1)
  }
  return { letters, scripts }
}

const SEGMENTER_LOCALES = ['en']
let segmenter: Intl.Segmenter | undefined
let segmenterProbed = false

function getSegmenter(): Intl.Segmenter | undefined {
  if (!segmenterProbed) {
    segmenterProbed = true
    try {
      segmenter = new Intl.Segmenter(SEGMENTER_LOCALES[0], { granularity: 'word' })
    } catch {
      segmenter = undefined
    }
  }
  return segmenter
}

export type Token = { readonly text: string; readonly isWordLike: boolean }

/**
 * Deterministic word tokenization. Uses Intl.Segmenter (UAX #29) when present,
 * otherwise a Unicode-word fallback. Whitespace-only tokens are dropped.
 */
export function tokenize(text: string): Token[] {
  const segmenterInstance = getSegmenter()
  if (segmenterInstance) {
    const tokens: Token[] = []
    for (const segment of segmenterInstance.segment(text)) {
      const value = segment.segment
      if (!value.trim()) continue
      tokens.push({ text: value, isWordLike: Boolean(segment.isWordLike) })
    }
    return tokens
  }
  const tokens: Token[] = []
  const pattern = /[\p{L}\p{N}][\p{L}\p{N}''-]*|\S+/gu
  for (const match of text.matchAll(pattern)) {
    const value = match[0]
    tokens.push({ text: value, isWordLike: /^[\p{L}\p{N}]/u.test(value) })
  }
  return tokens
}

/** Word-like tokens only, normalized as lookup keys. */
export function wordTokens(text: string): string[] {
  return tokenize(normalizeKey(text)).filter((token) => token.isWordLike).map((token) => token.text)
}

/**
 * Character-extraction guards used by Layer A:
 * - U+FFFD replacement characters mean the extractor replaced broken bytes.
 * - Private Use Area and zero-width chars frequently mark PDF "hidden" text.
 */
export function suspiciousGlyphCount(text: string): number {
  let count = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (code === 0xfffd) count += 1
    else if (code >= 0xe000 && code <= 0xf8ff) count += 1
    else if (code === 0x200b || code === 0xfeff) count += 1
  }
  return count
}
