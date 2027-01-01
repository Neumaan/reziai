/**
 * Engine and rubric versions.
 *
 * Every assessment output embeds the full effective version bundle so a stored
 * result can be traced to the exact rules that produced it. The overall
 * score reproducility requirement (same PDF, same effective engine version,
 * same result) is satisfied by making every scoring decision a pure function
 * of (input, profile) with the version bundle below carried by the profile.
 */
export const ENGINE_NAME = 'resume-studio-ats' as const

/** Core scoring/parsing code version. Bump on any behavior-affecting change. */
export const ENGINE_VERSION = '0.1.0-prototype.1' as const

/** Deterministic language detector version (English-only V1.0 profile). */
export const LANGUAGE_DETECTOR_VERSION = 'script-heuristic.1' as const

/** Deterministic skill taxonomy shipped with the engine (curated seed). */
export const TAXONOMY_VERSION = 'curated-seed.1' as const
