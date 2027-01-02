/**
 * Core domain types for the isolated ATS assessment engine prototype.
 *
 * Layers (per REZI-ARCHITECTURE "Deterministic ATS engine" and RS-007/012/014):
 *   A. Document readability — `readability.ts` over `ExtractedDocument`.
 *   B. Resume structure and writing quality — `quality.ts` over content blocks.
 *   C. Job requirement extraction — `requirements.ts` over posting text.
 *   D. Evidence-based requirement matching — `matching.ts`.
 *   E. Versioned deterministic scoring — `scoring.ts` driven by `ScoringProfile`.
 *   F. Actionable findings — `findings.ts`.
 *
 * The engine is a pure library: no I/O, no environment reads, no clocks, no
 * randomness. Every emitted score is a pure function of (input, profile).
 */

// ---------------------------------------------------------------------------
// Provenance tiers (RS-011 semantics; see matching.ts for how they gate status)
// ---------------------------------------------------------------------------

/**
 * Source descriptors on the input. Fact labels are untrusted fixture metadata.
 * C-1 derives match support only from the supplied resume text.
 */
export type Provenance = 'mention' | 'claim' | 'attested-fact' | 'verified-fact'

export type EvidenceSupport = 'textual-mention' | 'resume-claim' | 'unverified-fixture-label'

// ---------------------------------------------------------------------------
// Layer A input — what an extraction adapter (PDF.js / DOCX reader) produces.
// ---------------------------------------------------------------------------

/** One positioned text run as reported by the extraction adapter. */
export type ExtractedItem = {
  /** The item's text content, unmodified from the extractor. */
  readonly text: string
  /** Horizontal position of the text baseline start, in PDF points. */
  readonly x: number
  /** Vertical position of the text baseline, in PDF points (origin bottom-left). */
  readonly y: number
  /** Item width in PDF points when the extractor reports it. */
  readonly width?: number
  /** 1-based page number. */
  readonly page: number
}

/**
 * Adapter-level extraction metadata. ALL counts here are advisory:
 * the engine always enforces bounds and emptiness against the actual
 * `items` collection, never against these reported numbers.
 */
export type ExtractionMetadata = {
  readonly format: 'pdf' | 'docx' | 'text'
  readonly pageCount: number
  readonly itemCount: number
  /** Extractor reported the document as encrypted or access-restricted. */
  readonly encrypted?: boolean
  /** No extractable text items at all (image-only or empty). */
  readonly imageOnly?: boolean
  /** Extractor-provided byte size of the source file, when known. */
  readonly sourceBytes?: number
}

/** The actual exported document as this application's extraction reads it. */
export type ExtractedDocument = {
  readonly metadata: ExtractionMetadata
  /**
   * Items in the order the extractor returned them. The engine never trusts
   * this order to be the visual order; readability checks compare both.
   */
  readonly items: readonly ExtractedItem[]
}

/** A visual line reconstructed by the engine from raw items. */
export type ExtractedLine = {
  readonly page: number
  /** Zero-based index of the line on its page, top to bottom. */
  readonly line: number
  readonly text: string
  /** Item indices on the same baseline, left to right. */
  readonly itemIndices: readonly number[]
  readonly y: number
  readonly x: number
}

/** Document-level essential fields the engine tracks for preservation. */
export type EssentialField =
  | 'name'
  | 'email'
  | 'phone'
  | 'location'
  | 'headline'
  | 'experience'
  | 'education'
  | 'skills'

/**
 * Authoritative verdict for one expected essential field, supplied by the
 * validated export pipeline (RS-017) or, in isolated tests, by the fixture.
 *
 * `preserved`    — the exact expected value survived the export.
 * `lost`         — the field disappeared from the actual file.
 * `replaced`     — a field-shaped value exists but differs from the expected
 *                  value (replacement is still a preservation failure).
 * `unknown`      — preservation could not be established authoritatively.
 *
 * The engine NEVER infers authoritative preservation from the presence of a
 * field-shaped string in the extraction; a missing verdict is `unknown`.
 */
export type FieldValidationVerdict = 'preserved' | 'lost' | 'replaced' | 'unknown'

/** One expected essential field with its authoritative validation verdict. */
export type ExpectedFieldEntry = {
  readonly value: string
  readonly verdict?: FieldValidationVerdict
}

/** Expected essential fields for export preservation detection (RS-014). */
export type ExpectedFields = Partial<Record<EssentialField, ExpectedFieldEntry>>

// ---------------------------------------------------------------------------
// Layer B input — structured evidence units (built by the editor adapter).
// ---------------------------------------------------------------------------

export type EvidenceKind =
  | 'bullet'
  | 'project-bullet'
  | 'skill-entry'
  | 'summary'
  | 'headline'
  | 'education-entry'
  | 'certification-entry'
  | 'confirmed-fact'

/** One unit of supplied text. This type grants no fact or approval authority. */
export type EvidenceUnit = {
  readonly id: string
  readonly text: string
  readonly kind: EvidenceKind
  /** Section name the unit belongs to ('experience', 'skills', ...). */
  readonly section: string
  /** Entry (role/project) id when the unit belongs to a titled entry. */
  readonly entryId?: string
  /** Date range attached to the entry, when parsed. */
  readonly dates?: DateRange
  /**
   * Caller annotation. Attestation and verification labels remain unverified.
   */
  readonly provenance?: Provenance
}

/** Parsed date range (start optional for open-ended roles like "2022 – Present"). */
export type DateRange = {
  readonly startYear?: number
  readonly startMonth?: number
  readonly endYear?: number
  readonly endMonth?: number
  readonly present?: boolean
  /** Raw date string as written in the resume. */
  readonly raw: string
}

// ---------------------------------------------------------------------------
// Layer C output — requirements extracted from a pasted job posting.
// ---------------------------------------------------------------------------

export type RequirementKind = 'mandatory' | 'preferred' | 'unlabeled'
export type RequirementCategory =
  | 'skill'
  | 'experience'
  | 'education'
  | 'responsibility'
  | 'eligibility'
  | 'benefit'
  | 'compound'
  | 'other'

export type Qualification =
  | { readonly type: 'skill'; readonly skillId: string; readonly minimumMonths?: number }
  | { readonly type: 'experience'; readonly minimumMonths: number }
  | { readonly type: 'education'; readonly level: number; readonly field?: string }
  | { readonly type: 'and' | 'or'; readonly children: readonly Qualification[] }
  | { readonly type: 'unsupported' }

export type PostingSpan = { readonly start: number; readonly end: number }

/** One requirement extracted from a posting, traceable to its source text. */
export type Requirement = {
  readonly id: string
  readonly category: RequirementCategory
  /** mandatory / preferred as the posting labels it; unlabeled when unsupported. */
  readonly kind: RequirementKind
  /** Full clause text, exactly as it appears in the posting. */
  readonly text: string
  /** Character offsets into the original posting text (traceability). */
  readonly span: PostingSpan
  /** Every original span merged into this requirement, in posting order. */
  readonly sourceSpans: readonly PostingSpan[]
  readonly qualification: Qualification
  /** Taxonomy skill ids referenced by the requirement. */
  readonly skillIds: readonly string[]
  /** Parsed minimum years of experience, when present. */
  readonly experienceYears?: { readonly min: number }
  /** Parsed education level, when present. */
  readonly educationLevel?: string
  /** The extractor could not confidently classify this segment. */
  readonly ambiguous: boolean
  /**
   * Whether the qualification has supported, unambiguous scoring semantics.
   */
  readonly assessable: boolean
}

// ---------------------------------------------------------------------------
// Layer D output — evidence-based matching results (RS-012 approved statuses).
// ---------------------------------------------------------------------------

/**
 * Approved match statuses from RS-012: confirmed, related (or transferable),
 * ambiguous, missing. Score withholding ("not assessable") is a separate
 * result-level state, not a per-requirement status.
 */
export type MatchStatus = 'confirmed' | 'related' | 'ambiguous' | 'missing'

/** How strong the supporting evidence for a matched requirement is. */
export type EvidenceStrength = 'demonstrated' | 'listed' | 'mentioned'

export type RequirementMatch = {
  readonly requirementId: string
  readonly status: MatchStatus
  /** Ids of evidence units supporting the status (empty for `missing`). */
  readonly evidenceIds: readonly string[]
  readonly evidenceStrength?: EvidenceStrength
  /** Source class of every cited unit, in evidence ID order. */
  readonly evidenceSupport?: readonly { readonly id: string; readonly source: EvidenceSupport }[]
  /** Deterministic human-readable rationale referencing concrete spans. */
  readonly rationale: string
  readonly skillId?: string
}

// ---------------------------------------------------------------------------
// Layers E/F output — findings, scores, assessments.
// ---------------------------------------------------------------------------

export type Dimension = 'readability' | 'quality' | 'match'

export type WithheldReason =
  | 'essential-field-loss'
  | 'language-coverage'
  | 'unassessable-input'
  | 'empty-input'
  | 'unsupported-format'
  | 'evidence-oversized'
  | 'posting-oversized'
  | 'work-limit'
  | 'invalid-evidence'

export type FindingSeverity = 'export-blocker' | 'high' | 'medium' | 'low'

/** A measured, evidence-linked observation emitted by a check. */
export type Finding = {
  /** Stable catalog code (see findings.ts); never invented ad hoc. */
  readonly code: string
  readonly severity: FindingSeverity
  readonly dimension: Dimension | 'structure'
  /**
   * Points deducted from the dimension score (always 0 for coverage
   * limitations — the approved zero-coverage-penalty rule).
   */
  readonly points: number
  /** Traceable evidence: line indices, item indices or character spans. */
  readonly evidence: readonly FindingEvidenceRef[]
  /** Deterministic explanation of what was measured and why it matters. */
  readonly rationale: string
  /** Which improvement may help (never fabrication guidance). */
  readonly guidance?: string
  /** Editor/preview target hint for navigation (RS-014). */
  readonly target?: {
    readonly type: 'contact' | 'section' | 'bullet' | 'skills' | 'dates' | 'summary' | 'preview'
    readonly locator?: string
  }
  /** True when resolving the finding requires candidate confirmation. */
  readonly requiresConfirmation?: boolean
}

export type FindingEvidenceRef =
  | { readonly kind: 'line'; readonly page: number; readonly line: number; readonly excerpt: string }
  | { readonly kind: 'span'; readonly start: number; readonly end: number; readonly excerpt: string }
  | { readonly kind: 'evidence'; readonly evidenceId: string; readonly excerpt: string }
  | { readonly kind: 'requirement'; readonly requirementId: string; readonly excerpt: string }

export type DimensionScore = {
  readonly dimension: Dimension
  /** 0–100, integer. Undefined when the dimension is withheld. */
  readonly score?: number
  readonly available: boolean
  readonly withheldReason?: WithheldReason
  readonly deductions: readonly Finding[]
}

export type CoverageSource =
  | { readonly kind: 'line'; readonly page: number; readonly line: number }
  | { readonly kind: 'evidence'; readonly evidenceId: string }

export type UncoveredBlock = { readonly language: string; readonly confidence: number } & (
  | { readonly source: Extract<CoverageSource, { kind: 'line' }>; readonly page: number; readonly line: number }
  | { readonly source: Extract<CoverageSource, { kind: 'evidence' }> }
)

export type LanguageCoverage = {
  /**
   * English coverage verdict for scoring (V1.0 English-only profile).
   * Substantive non-English or inconclusive blocks withhold quality/overall.
   */
  readonly scoringLanguage: 'english' | 'mixed-with-uncovered' | 'uncovered'
  /** Blocks whose language is unsupported or inconclusive. */
  readonly uncoveredBlocks: readonly UncoveredBlock[]
}

/** Effective engine provenance reported with every assessment. */
export type EngineProvenance = {
  readonly name: string
  readonly engine: string
  readonly detector: string
  readonly tokenizer: string
  readonly taxonomy: string
  readonly profile: Readonly<{
    readonly id: string
    readonly version: string
    readonly audience: 'public' | 'paid'
    readonly experimental: boolean
    readonly effectiveIdentity: string
  }>
}

/** Full document assessment (Layers A + B + E + F). */
export type DocumentAssessment = {
  readonly engine: EngineProvenance
  readonly readability: DimensionScore
  readonly quality: DimensionScore
  /** Overall = 0.70·readability + 0.30·quality when both are available. */
  readonly overall?: { readonly score: number; readonly weights: Readonly<{ readability: number; quality: number }> }
  readonly findings: readonly Finding[]
  readonly language: LanguageCoverage
  readonly lines: readonly ExtractedLine[]
}

/** Full job-match assessment (Layers C + D + E + F). */
export type MatchAssessment = {
  readonly engine: EngineProvenance
  readonly requirements: readonly Requirement[]
  readonly matches: readonly RequirementMatch[]
  readonly match: DimensionScore
  readonly findings: readonly Finding[]
}

// ---------------------------------------------------------------------------
// Layer E input — versioned scoring profile (policy, not code).
// ---------------------------------------------------------------------------

/** Quality-threshold policy carried by the profile (single source, no fallbacks). */
export type ProfileQuality = {
  readonly weights: Readonly<Record<string, number>>
  readonly maxBulletWords: number
  readonly minQuantifiedRatio: number
  readonly repeatedWordRatio: number
  readonly nearDuplicateThreshold: number
}

/**
 * Versioned scoring configuration. Final weights, thresholds and the frozen
 * rubric are product-owner decisions gated on the independent validation
 * protocol (60-case locked set, ≥90% ranking agreement, zero unfair
 * deductions). The development profile below is for engine development and
 * tuning fixtures only and is marked experimental. Profiles are validated by
 * `packages/ats-engine/src/profile.ts` before any assessment runs; invalid
 * profiles are rejected, never silently clamped.
 */
export type ScoringProfile = {
  readonly id: string
  readonly version: string
  /** 'public' (RS-007 free checker) or 'paid' (RS-014 separately qualified). */
  readonly audience: 'public' | 'paid'
  /** Experimental profiles must not back any published score. */
  readonly experimental: boolean
  readonly bounds: Readonly<{
    readonly maxItems: number
    readonly maxItemChars: number
    readonly maxDocumentChars: number
    readonly maxLineChars: number
    readonly maxPages: number
    readonly maxPostingChars: number
    readonly maxEvidenceUnits: number
    readonly maxEvidenceUnitChars: number
    readonly maxEvidenceChars: number
    readonly maxWork: number
    readonly maxRequirements: number
  }>
  readonly readability: Readonly<Record<string, number>>
  readonly quality: ProfileQuality
  readonly language: Readonly<{
    readonly scoringTarget: 'en'
    readonly minBlockTokens: number
    readonly englishMinRatio: number
    readonly inconclusiveBand: readonly [number, number]
    readonly incidentalNonLatinMax: number
  }>
  readonly match: Readonly<{
    readonly mandatoryWeight: number
    readonly preferredWeight: number
    readonly unlabeledWeight: number
    readonly statusCredit: Readonly<Record<MatchStatus, number>>
    readonly strengthFactor: Readonly<Record<EvidenceStrength, number>>
    readonly stuffingUnitSkillThreshold: number
    readonly stuffingSuspicionRatio: number
  }>
  readonly overall: Readonly<{ readonly readabilityWeight: number; readonly qualityWeight: number }>
}
