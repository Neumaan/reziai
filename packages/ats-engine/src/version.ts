/**
 * Engine, tokenizer and rubric versions.
 *
 * Every assessment output embeds the full effective version bundle so a stored
 * result can be traced to the exact rules that produced it. Score
 * reproducibility (same input, same effective version, same result) requires
 * that every behavior-affecting change bumps a version here.
 */
export const ENGINE_NAME = 'resume-studio-ats' as const

/** Core scoring/parsing code version. Bump on any behavior-affecting change. */
export const ENGINE_VERSION = '0.2.0-prototype.2' as const

/**
 * Tokenization implementation and version. The engine deliberately uses a
 * single fixed regular-expression tokenizer (UAX #29-style boundaries) in
 * every execution environment, so identical inputs cannot produce different
 * scores across runtimes that do or do not ship Intl.Segmenter. The fixed
 * tokenizer is the qualified implementation; this constant is its version.
 */
export const TOKENIZER_VERSION = 'uax29-regex.1' as const

/** Deterministic language detector version (English-only V1.0 profile). */
export const LANGUAGE_DETECTOR_VERSION = 'script-heuristic.2' as const

/** Deterministic skill taxonomy shipped with the engine (curated seed). */
export const TAXONOMY_VERSION = 'curated-seed.1' as const
