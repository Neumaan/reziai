# @resume-studio/ats-engine — isolated prototype (checkpoint C-1, remediated)

Deterministic, explainable ATS assessment engine prototype for RS-007/RS-012/RS-014. **Isolated: not wired to any production route, browser surface, entitlement or export path.** Zero runtime dependencies; the engine is a pure library (no I/O, no environment reads, no clocks, no randomness).

## Layers

| Layer | Module | What it does |
| --- | --- | --- |
| Foundations | `unicode.ts`, `language.ts`, `taxonomy.ts`, `dates.ts`, `sections.ts`, `degrees.ts` | NFKC lookup keys (display text untouched), script classification for all approved V1.0 script families, a single fixed regex tokenizer (identical behavior in every runtime; versioned as `uax29-regex.1`), deterministic English-coverage detection, curated skill taxonomy with alias/context rules, date parsing, overlap-merged duration, section/contact detection, word-boundary-anchored degree detection. |
| A — Document readability | `readability.ts` | Line reconstruction from positioned items; extraction/reading-order/section/field/formatting checks; withholding for encrypted and image-only input. |
| B — Structure & quality | `quality.ts` | Content blocks; summary/weak-verb/length/quantification/repetition/duplicate/chronology/stuffing checks; language-coverage report. |
| C — Requirement extraction | `requirements.ts` | Span-traceable posting segmentation (exact offsets incl. CRLF and full-width content); exact-equality heading recognition; mandatory/preferred classification; anchored education detection; canonical deduplication with strongest-priority merge; assessability marking. |
| D — Evidence matching | `matching.ts` | Approved four statuses; provenance tiers (`mention`/`claim`/`attested-fact`/`verified-fact`) gate confirmation; conservative AND/OR/unclear conjunction evaluation; consistent negation across skill, duration and education paths; duration tied to the affirmatively mentioned skill with overlapping periods counted once; related-taxonomy suggestions never confirm; eligibility always ambiguous. |
| E — Scoring | `scoring.ts` | Validated profile-driven deductions; independent 0–100 dimension scores; experimental 70/30 blend (policy evidence, not a freeze); weighted match coverage over assessable requirements only; locator-aware deduplication; finite/range assertions; zero-denominator withholding. |
| F — Findings | `findings.ts` | Versioned catalog; export-blockers-first ordering. |
| Profile gate | `profile.ts` | Typed validation of every untrusted profile value; `ProfileValidationError` lists the exact issues; invalid profiles are rejected, never clamped. |

## Evidence and provenance contract

- **Evidence tiers** (RS-011 semantics): a skills-list `mention` never confirms a requirement; contextual bullet `claim`s confirm; `attested-fact`s confirm but rationale text always says "candidate-attested fact" — never "verified"; only `verified-fact`s may be called independently verified. The engine never manufactures confirmation authority.
- **Essential-field preservation** (RS-014): the caller supplies explicit validation verdicts (`preserved`/`lost`/`replaced`/`unknown`) per field. A missing verdict is `unknown` and withholds the combined assessment. Presence of a field-shaped string never implies preservation; separate findings stay separate per field. **Synthetic extraction comparison here does not implement RS-017** — authoritative production validation compares the actual exported bytes against the synced revision, current confirmed facts and the applicable validated digest.
- **Language coverage** (RS-007 Q18): the original extracted content is always assessed — structured evidence adds to, never substitutes for, the extraction. Substantive non-Latin blocks (above the configured incidental maximum) are never exempted by the short-block rule; coverage limitations withhold quality and overall with zero penalty while readability stays visible.
- **Tokenizer determinism**: one fixed regex tokenizer in every environment; the qualified implementation and version (`uax29-regex.1`) are reported in the engine provenance.
- **Reported provenance**: every assessment reports the effective engine, detector, tokenizer, taxonomy AND profile `{id, version, audience, experimental}` actually used.
- **Input trust**: actual collection sizes are authoritative over caller-reported counts; bounds are enforced before line reconstruction; postings, evidence sets and requirement counts are bounded and rejected/withheld when over limit.
- **Fairness**: career gaps, concurrent roles and nontraditional paths are never penalized; inapplicable sections are excluded from deductions; no demographic or name-based signals exist.

## Approved invariants verified by tests (57) and mutation controls (24)

See `tests/*.test.ts` and `MUTATIONS.md`. Highlights: empty/encrypted/image-only/oversized withholding; essential-field replacement/loss/unknown with per-field findings; short substantive Chinese blocks; empty structured evidence; all approved script families; conjunction conservativeness; negation everywhere; duration overlap merging; duplicate-requirement merging; boilerplate withholding; zero-weight withholding; profile validation; 70/30 blend; actual-count bounds; provenance reporting.

## Run

```bash
pnpm --filter @resume-studio/ats-engine typecheck
pnpm --filter @resume-studio/ats-engine test
pnpm --filter @resume-studio/ats-engine test:mutations
```

## Checkpoint dependency boundaries (updated per independent review)

- **C-1 (this package):** corrected isolated experimental engine. Everything above is experimental; nothing is frozen or published.
- **C-2:** development-only fixture corpus, reproducible benchmarks and evaluation infrastructure. Not started; tuning against the locked set remains forbidden.
- **C-3:** coordinated RS-003 scoring-profile integration — only after the applicable specification (commercial topic 10.2) is approved.
- **C-4a:** isolated extraction adapters (PDF.js worker output, bounded DOCX OOXML reads) behind the `ExtractedDocument` interface, qualified independently.
- **C-4b:** product wiring — only after the applicable commercial and product decisions (public/free checker vs paid-only model remains an unresolved product-owner decision).
- **C-5:** independently annotated locked 60-case validation dataset (requires product-owner approval of the case set, job families and reviewer panel; no ranking-accuracy claim exists or is implied).
- **C-6:** proposed paid assessment and authoritative export integration — requires explicit scope, dependencies and applicable approvals (RS-014/RS-017).

Topics 10.2, 10.13 and 10.14 require approved follow-up specifications before their production behavior is implemented. No scoring weights are frozen, no job families approved, no locked evaluation set constructed, no ranking accuracy claimed. RS-003 remains the authoritative future publication mechanism for scoring profiles; this package's `ScoringProfile` is an isolated experimental type, not a competing production configuration engine.
