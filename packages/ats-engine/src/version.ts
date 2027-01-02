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
export const ENGINE_VERSION = '0.3.0-prototype.2' as const

export const TOKENIZER_VERSION = 'unicode-word-regex.2' as const

/** Deterministic language detector version (English-only V1.0 profile). */
export const LANGUAGE_DETECTOR_VERSION = 'english-block-heuristic.4' as const

/** Deterministic skill taxonomy shipped with the engine (curated seed). */
export const TAXONOMY_VERSION = 'curated-seed.2' as const
