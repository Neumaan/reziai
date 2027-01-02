/**
 * Education-level detection with word-boundary-anchored patterns.
 *
 * Anchoring is mandatory: unanchored fragments like /ms/ would match the
 * tail of ordinary words such as "systems" and manufacture a degree
 * requirement out of an incidental substring (independent review finding).
 */

const DEGREE_PATTERNS: ReadonlyArray<readonly [RegExp, number]> = [
  [/\bph\.?d\b|\bdoctora(?:l|te)\b/i, 5],
  // "master" alone is not matched: imperative uses ("Master the pipeline")
  // share the base form; degree usage is possessive/plural or abbreviated.
  [/\bmaster'?s\b|\bmba\b|\bm\.?s\.?c?\.?(?!\w)|\bmaster\s+(?:of|degree)\b|\bgraduate\s+degree\b/i, 4],
  [/\bbachelor'?s?\b|\bb\.?s\.?c?\.?(?!\w)|\bba\b|\bb\.?a\.?(?!\w)|\bundergraduate\s+degree\b/i, 3],
  [/\bassociate'?s?\b|\ba\.?a\.?(?!\w)/i, 2],
  [/\bhigh\s*school\b|\bged\b|\bdiploma\b/i, 1],
]

/**
 * Rank the highest education level mentioned in `text` (1 = high school …
 * 5 = doctorate), or undefined when no anchored degree phrase is present.
 */
export function degreeRank(text: string): number | undefined {
  return degreeMention(text)?.level
}

export function degreeMention(text: string): { level: number; start: number; end: number } | undefined {
  for (const [pattern, level] of DEGREE_PATTERNS) {
    const match = pattern.exec(text)
    if (match) return { level, start: match.index, end: match.index + match[0].length }
  }
  return undefined
}

export function degreeName(rank: number): string {
  const names: Readonly<Record<number, string>> = {
    1: 'high-school diploma', 2: 'associate degree', 3: 'bachelor’s degree', 4: 'master’s degree', 5: 'doctorate',
  }
  return names[rank] ?? 'degree'
}
